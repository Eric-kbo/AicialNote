package auth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"aicialnote/internal/session"
)

// Sign-in for a program on the user's own computer (the MCP server), which has no cookie jar.
//
//  1. The program listens on 127.0.0.1:<port>, makes a random verifier and a random state, and opens the browser
//     at /auth/{provider}/login?device_port=<port>&device_challenge=<base64url(sha256(verifier))>&device_state=<state>.
//  2. The server shows a page of its own: a program on this computer is asking for access, with a short code that
//     the program also printed. Nothing goes to the provider until the user presses Continue on that page.
//  3. After the provider's consent screen, the callback redirects the browser to
//     http://127.0.0.1:<port>/callback?grant=<sealed>&state=<state>. The grant lives for two minutes and is
//     useless by itself.
//  4. The program posts the grant with its verifier to /auth/device/session and gets a sealed session back.
//  5. With that session as a bearer token, /auth/{provider}/device-token returns access tokens, exactly as
//     /auth/{provider}/token does for the cookie.
//
// The server stays stateless and still never sees user data. What each piece is for:
//
//   - The verifier keeps the grant from being used by anyone who only saw the redirect URL (browser history,
//     another program on the same port). It never leaves the program that started the sign-in.
//   - A grant can only be delivered to the loopback address, so a link sent by someone else cannot carry a sign-in
//     off the user's machine.
//   - The confirmation page makes a device sign-in look different from signing in to the website, and it cannot be
//     skipped: Continue is a same-site POST that needs a SameSite=Strict cookie set by the page itself. A link, a
//     redirect or another site cannot press it.
//   - The code ties the page to one run of the program, so the user can tell their own request from someone else's.
//   - The state lets the program ignore callbacks that are not the answer to its own request.

const (
	grantName     = "an_grant"
	deviceSession = "an_dev_" // + provider; a different name than the cookie, so neither can stand in for the other
	askCookie     = "an_dev_ask"
	grantTTL      = 2 * time.Minute
	// Shorter than the browser's: a copied session that is not used dies after three months. Every token request
	// renews it, so a program in regular use never has to sign in again.
	deviceSessionTTL = 90 * 24 * time.Hour
)

type deviceRequest struct {
	Provider  string `json:"p"`
	Port      int    `json:"dp"`
	Challenge string `json:"dc"`
	State     string `json:"ds"`
}

type grantState struct {
	Provider  string       `json:"p"`
	Challenge string       `json:"c"`
	Session   sessionState `json:"s"`
}

// deviceParams validates the query parameters that start a device sign-in.
func deviceParams(q url.Values) (deviceRequest, bool) {
	port, err := strconv.Atoi(q.Get("device_port"))
	if err != nil || port < 1024 || port > 65535 {
		return deviceRequest{}, false
	}
	challenge := q.Get("device_challenge")
	// base64url of a SHA-256 digest, unpadded.
	if raw, err := base64.RawURLEncoding.DecodeString(challenge); err != nil || len(raw) != sha256.Size {
		return deviceRequest{}, false
	}
	state := q.Get("device_state")
	if raw, err := base64.RawURLEncoding.DecodeString(state); err != nil || len(raw) < 16 || len(raw) > 64 {
		return deviceRequest{}, false
	}
	return deviceRequest{Port: port, Challenge: challenge, State: state}, true
}

// DeviceCode is the short code shown on the confirmation page and printed by the program. Both derive it from
// the challenge, so it matches only when the page belongs to this run of the program.
func DeviceCode(challenge string) string {
	sum := sha256.Sum256([]byte("aicialnote-device-code:" + challenge))
	code := strings.ToUpper(hex.EncodeToString(sum[:4]))
	return code[:4] + "-" + code[4:]
}

// loopbackURL is the only place a device sign-in ever redirects to.
func loopbackURL(port int, q url.Values) string {
	return fmt.Sprintf("http://127.0.0.1:%d/callback?%s", port, q.Encode())
}

// deviceAsk shows the confirmation page. It starts nothing.
func (h *Handler) deviceAsk(w http.ResponseWriter, r *http.Request, p *Provider) {
	req, ok := deviceParams(r.URL.Query())
	if !ok {
		http.Error(w, "invalid device_port, device_challenge or device_state", http.StatusBadRequest)
		return
	}
	req.Provider = p.ID
	// Strict: only a click on this page can send it back.
	err := h.sealer.Set(w, askCookie, req, session.CookieOptions{Path: cookiePath, TTL: flowTTL, SameSite: http.SameSiteStrictMode})
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	text := askEnglish
	if strings.HasPrefix(strings.ToLower(r.Header.Get("Accept-Language")), "zh") {
		text = askChinese
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", askCSP(p))
	_ = askPage.Execute(w, map[string]any{
		"T":        text,
		"Lang":     text.Lang,
		"Drive":    p.Name,
		"Code":     DeviceCode(req.Challenge),
		"Action":   h.cfg.PublicURL.Path + "/auth/" + p.ID + "/device-confirm",
		"Provider": p.ID,
	})
}

// deviceConfirm is the Continue button of the confirmation page.
func (h *Handler) deviceConfirm(w http.ResponseWriter, r *http.Request) {
	p, ok := h.providers[r.PathValue("provider")]
	if !ok {
		http.NotFound(w, r)
		return
	}
	var req deviceRequest
	err := h.sealer.Get(r, askCookie, &req)
	h.sealer.Clear(w, askCookie, cookiePath)
	if err != nil || req.Provider != p.ID || !h.fromOurPage(r) {
		http.Error(w, "This sign-in request has expired. Start it again from the program that asked for it.", http.StatusForbidden)
		return
	}
	h.startFlow(w, r, p, flowState{
		Provider:        p.ID,
		DevicePort:      req.Port,
		DeviceChallenge: req.Challenge,
		DeviceState:     req.State,
	})
}

// fromOurPage is a second check behind the SameSite=Strict cookie, which is what actually keeps other sites out.
//
// Origin cannot be required to equal ours: the site sends Referrer-Policy: no-referrer, and browsers then put
// "null" in the Origin of a same-origin form post. Sec-Fetch-Site is not affected by that and says plainly where
// the request came from, so it decides when the browser sends it.
func (h *Handler) fromOurPage(r *http.Request) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return false
	}
	origin := r.Header.Get("Origin")
	return origin == "" || origin == "null" || origin == h.cfg.Origin()
}

// askCSP is the policy of the confirmation page: nothing loads, and the form may go to this server and, through
// its redirect, to the provider's sign-in page. Browsers apply form-action to redirects of a form post too, which
// is why the provider has to be named; the site-wide policy only allows 'self'.
func askCSP(p *Provider) string {
	target := "'self'"
	if u, err := url.Parse(p.OAuth.Endpoint.AuthURL); err == nil && u.Scheme == "https" {
		target += " https://" + u.Host
	}
	return "default-src 'none'; style-src 'unsafe-inline'; form-action " + target + "; frame-ancestors 'none'; base-uri 'none'"
}

func (h *Handler) finishDevice(w http.ResponseWriter, r *http.Request, flow flowState, s sessionState) {
	grant, err := h.sealer.Seal(grantName, grantState{Provider: flow.Provider, Challenge: flow.DeviceChallenge, Session: s}, grantTTL)
	if err != nil {
		h.failFlow(w, r, flow, "internal", err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, loopbackURL(flow.DevicePort, url.Values{"grant": {grant}, "state": {flow.DeviceState}}), http.StatusSeeOther)
}

// failFlow reports a failed sign-in to whoever started it: the local program, or the web app.
func (h *Handler) failFlow(w http.ResponseWriter, r *http.Request, flow flowState, code string, err error) {
	if flow.DevicePort == 0 {
		h.fail(w, r, code, err)
		return
	}
	if err != nil {
		slog.Warn("device auth failed", "code", code, "err", err)
	}
	http.Redirect(w, r, loopbackURL(flow.DevicePort, url.Values{"error": {code}, "state": {flow.DeviceState}}), http.StatusSeeOther)
}

// deviceSession trades a grant plus the matching verifier for a long-lived sealed session.
func (h *Handler) deviceSession(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Grant    string `json:"grant"`
		Verifier string `json:"verifier"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_request"})
		return
	}
	var g grantState
	if err := h.sealer.Open(grantName, in.Grant, &g); err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "expired"})
		return
	}
	sum := sha256.Sum256([]byte(in.Verifier))
	if subtle.ConstantTimeCompare([]byte(base64.RawURLEncoding.EncodeToString(sum[:])), []byte(g.Challenge)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "verifier"})
		return
	}
	sealed, err := h.sealer.Seal(deviceSession+g.Provider, g.Session, deviceSessionTTL)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal"})
		return
	}
	slog.Info("device signed in", "provider", g.Provider)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"provider": g.Provider, "session": sealed, "account": g.Session.Account})
}

// deviceToken is /auth/{provider}/token for a local program: the session arrives as a bearer token instead of a
// cookie, and the renewed session goes back in the body. No ambient credential is involved, so there is nothing
// for a cross-site request to ride on.
func (h *Handler) deviceToken(w http.ResponseWriter, r *http.Request) {
	p, ok := h.providers[r.PathValue("provider")]
	if !ok {
		http.NotFound(w, r)
		return
	}
	bearer, found := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	var s sessionState
	if !found || h.sealer.Open(deviceSession+p.ID, bearer, &s) != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "signed_out"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	tok, err := refresh(ctx, p, s.RefreshToken)
	if err != nil {
		if errors.As(err, new(errReauth)) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "signed_out"})
			return
		}
		slog.Warn("device token refresh failed", "provider", p.ID, "err", err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "provider_unavailable"})
		return
	}
	// Microsoft rotates refresh tokens; the caller must store the session returned here.
	if tok.RefreshToken != "" {
		s.RefreshToken = tok.RefreshToken
	}
	sealed, err := h.sealer.Seal(deviceSession+p.ID, s, deviceSessionTTL)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal"})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"accessToken": tok.AccessToken,
		"expiresAt":   tok.Expiry.UnixMilli(),
		"account":     s.Account,
		"session":     sealed,
	})
}

// --- confirmation page -------------------------------------------------------------

type askText struct {
	Lang, Title, Lead, Stop, CodeLabel, CodeHelp, Grants, Check, Continue, Cancel string
}

var askEnglish = askText{
	Lang:      "en",
	Title:     "Connect a program on this computer",
	Lead:      "A program on this computer is asking for access to your AicialNote vault in",
	Stop:      ".",
	CodeLabel: "Code",
	CodeHelp:  "The program that asked shows this same code. If you see a different code, or you did not start this yourself, close this tab.",
	Grants:    "It will be able to read and change everything in your vault, including passwords, until you remove its access in your account settings.",
	Check:     "Only continue if you just ran the sign-in yourself.",
	Continue:  "Continue",
	Cancel:    "To cancel, close this tab.",
}

var askChinese = askText{
	Lang:      "zh",
	Title:     "连接这台电脑上的程序",
	Lead:      "这台电脑上的一个程序正在申请访问你的 AicialNote 保管库，位于",
	Stop:      "。",
	CodeLabel: "校验码",
	CodeHelp:  "发起申请的程序会显示同一个校验码。如果校验码不一致，或者这不是你自己发起的，请关闭此页面。",
	Grants:    "它将可以读取和修改保管库中的全部内容（包括密码），直到你在账号设置中移除它的访问权限。",
	Check:     "仅当你刚刚亲自发起了登录时才继续。",
	Continue:  "继续",
	Cancel:    "要取消，请关闭此页面。",
}

// Plain HTML and inline CSS: the page must work under script-src 'self' with nothing to load.
var askPage = template.Must(template.New("ask").Parse(`<!doctype html>
<html lang="{{.Lang}}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>{{.T.Title}} · AicialNote</title>
<style>
:root{color-scheme:light dark;--bg:#fafafa;--surface:#fff;--fg:#18181b;--fg2:#52525b;--line:#e4e4e7;--accent:#2563eb;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0f0f10;--surface:#18181b;--fg:#f4f4f5;--fg2:#a1a1aa;--line:#2e2e33;--accent:#3b82f6}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{width:100%;max-width:440px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:28px}
.brand{font-size:13px;color:var(--fg2);margin:0 0 20px}
h1{font-size:19px;line-height:1.35;margin:0 0 10px;font-weight:600}
p{margin:0 0 14px;color:var(--fg2)}
p strong{color:var(--fg);font-weight:600}
.code{border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:18px 0 10px}
.code span{display:block;font-size:12px;color:var(--fg2)}
.code b{font:600 26px/1.3 ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.08em}
.small{font-size:13px}
button{width:100%;margin-top:8px;padding:10px 16px;border:0;border-radius:8px;background:var(--accent);color:var(--on);font:inherit;font-weight:600;cursor:pointer}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.cancel{text-align:center;margin:14px 0 0;font-size:13px}
</style>
</head>
<body>
<main>
<p class="brand">AicialNote</p>
<h1>{{.T.Title}}</h1>
<p>{{.T.Lead}} <strong>{{.Drive}}</strong>{{.T.Stop}}</p>
<div class="code"><span>{{.T.CodeLabel}}</span><b>{{.Code}}</b></div>
<p class="small">{{.T.CodeHelp}}</p>
<p class="small">{{.T.Grants}}</p>
<form method="post" action="{{.Action}}">
<p class="small"><strong>{{.T.Check}}</strong></p>
<button type="submit">{{.T.Continue}}</button>
</form>
<p class="cancel">{{.T.Cancel}}</p>
</main>
</body>
</html>
`))
