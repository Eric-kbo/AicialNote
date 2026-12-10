package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func challengeFor(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func postJSON(mux *http.ServeMux, path string, body any, bearer string) (*http.Response, map[string]any) {
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest("POST", path, strings.NewReader(string(raw)))
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	res := do(mux, req, nil)
	out := map[string]any{}
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res, out
}

const deviceState = "c3RhdGUtc3RhdGUtc3RhdGUtMDE" // 20 bytes, base64url

// deviceAsk opens the sign-in the way the program does and returns the confirmation page.
func deviceAsk(mux *http.ServeMux, challenge string) *http.Response {
	q := "device_port=51789&device_state=" + deviceState + "&device_challenge=" + challenge
	return do(mux, httptest.NewRequest("GET", "/auth/microsoft/login?"+q, nil), nil)
}

// deviceGrant asks, presses Continue, and runs the callback. It returns where the browser was sent.
func deviceGrant(t *testing.T, mux *http.ServeMux, challenge, code string) (*http.Response, *url.URL) {
	t.Helper()
	page := deviceAsk(mux, challenge)
	if page.StatusCode != http.StatusOK {
		t.Fatalf("confirmation page status %d", page.StatusCode)
	}
	res := do(mux, httptest.NewRequest("POST", "/auth/microsoft/device-confirm", nil), []*http.Cookie{cookie(page, askCookie)})
	if res.StatusCode != http.StatusFound {
		t.Fatalf("confirm status %d", res.StatusCode)
	}
	idp, _ := url.Parse(res.Header.Get("Location"))
	cb := httptest.NewRequest("GET", "/auth/microsoft/callback?code="+code+"&state="+idp.Query().Get("state"), nil)
	res = do(mux, cb, []*http.Cookie{cookie(res, flowCookie)})
	loc, _ := url.Parse(res.Header.Get("Location"))
	return res, loc
}

func TestDeviceFlow(t *testing.T) {
	idp, calls := fakeProvider(t)
	_, mux := newTestHandler(t, idp.URL)
	verifier := "a-verifier-that-only-the-local-program-knows"

	// 1. The callback hands the grant to the loopback address and gives the browser no session.
	res, loc := deviceGrant(t, mux, challengeFor(verifier), "c")
	if loc.Scheme != "http" || loc.Host != "127.0.0.1:51789" || loc.Path != "/callback" {
		t.Fatalf("grant must go to the loopback address, got %s", loc)
	}
	if cookie(res, sessionPref+"microsoft") != nil {
		t.Fatal("a device sign-in must not sign the browser in")
	}
	grant := loc.Query().Get("grant")
	if grant == "" || strings.Contains(grant, "rt1") {
		t.Fatal("grant must be present and sealed")
	}

	// 2. The grant is worthless without the verifier, and it is not a session.
	if res, _ := postJSON(mux, "/auth/device/session", map[string]string{"grant": grant, "verifier": "guess"}, ""); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong verifier: status %d", res.StatusCode)
	}
	if res, _ := postJSON(mux, "/auth/microsoft/device-token", nil, grant); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("grant used as a session: status %d", res.StatusCode)
	}

	// 3. Grant + verifier → session.
	res, body := postJSON(mux, "/auth/device/session", map[string]string{"grant": grant, "verifier": verifier}, "")
	if res.StatusCode != http.StatusOK || body["provider"] != "microsoft" {
		t.Fatalf("session exchange: status %d body %v", res.StatusCode, body)
	}
	sess, _ := body["session"].(string)
	if sess == "" || strings.Contains(sess, "rt1") {
		t.Fatal("session must be present and sealed")
	}
	if account, _ := body["account"].(map[string]any); account["email"] != "a@b.com" {
		t.Fatalf("account %v", body["account"])
	}

	// 4. Session → access token, and a renewed session that carries the rotated refresh token.
	res, body = postJSON(mux, "/auth/microsoft/device-token", nil, sess)
	if res.StatusCode != http.StatusOK || body["accessToken"] != "at2" {
		t.Fatalf("device token: status %d body %v", res.StatusCode, body)
	}
	if last := (*calls)[len(*calls)-1]; last.Get("refresh_token") != "rt1" {
		t.Fatalf("refresh request %v", last)
	}
	renewed, _ := body["session"].(string)
	if renewed == "" || renewed == sess {
		t.Fatal("a renewed session must be returned")
	}
	if _, _ = postJSON(mux, "/auth/microsoft/device-token", nil, renewed); (*calls)[len(*calls)-1].Get("refresh_token") != "rt2" {
		t.Fatal("the renewed session must hold the rotated refresh token")
	}

	// 5. A device session is not a browser session, and the other way round.
	req := httptest.NewRequest("POST", "/auth/microsoft/token", nil)
	req.Header.Set(csrfHeader, "1")
	if res := do(mux, req, []*http.Cookie{{Name: sessionPref + "microsoft", Value: sess}}); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("device session accepted as a cookie: status %d", res.StatusCode)
	}
	if res, _ := postJSON(mux, "/auth/microsoft/device-token", nil, ""); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no bearer: status %d", res.StatusCode)
	}
}

func TestDeviceLoginValidatesItsParameters(t *testing.T) {
	idp, _ := fakeProvider(t)
	_, mux := newTestHandler(t, idp.URL)
	good := challengeFor("v")
	for _, query := range []string{
		"device_port=80&device_challenge=" + good,    // privileged port
		"device_port=70000&device_challenge=" + good, // not a port
		"device_port=evil.example&device_challenge=" + good,
		"device_port=51789", // no challenge
		"device_port=51789&device_challenge=short",
		"device_challenge=" + good, // no port
	} {
		res := do(mux, httptest.NewRequest("GET", "/auth/microsoft/login?device_state="+deviceState+"&"+query, nil), nil)
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", query, res.StatusCode)
		}
	}
	for _, state := range []string{"", "&device_state=short", "&device_state=not*base64*at*all*"} {
		res := do(mux, httptest.NewRequest("GET", "/auth/microsoft/login?device_port=51789&device_challenge="+good+state, nil), nil)
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("state %q: status %d, want 400", state, res.StatusCode)
		}
	}
}

func TestDeviceSignInNeedsAClickOnTheConfirmationPage(t *testing.T) {
	idp, _ := fakeProvider(t)
	_, mux := newTestHandler(t, idp.URL)
	challenge := challengeFor("v")

	// Opening the link shows a page of ours. It does not go to the provider and starts no flow.
	page := deviceAsk(mux, challenge)
	if page.StatusCode != http.StatusOK || page.Header.Get("Location") != "" || cookie(page, flowCookie) != nil {
		t.Fatalf("the link alone must not start a sign-in: status %d", page.StatusCode)
	}
	html := new(strings.Builder)
	_, _ = io.Copy(html, page.Body)
	if !strings.Contains(html.String(), DeviceCode(challenge)) || !strings.Contains(html.String(), `action="/auth/microsoft/device-confirm"`) {
		t.Fatal("the page must show the code and post to device-confirm")
	}
	if strings.Contains(html.String(), "<script") {
		t.Fatal("the page must not contain script")
	}
	ask := cookie(page, askCookie)
	if ask == nil || ask.SameSite != http.SameSiteStrictMode || !ask.HttpOnly {
		t.Fatal("the request must be kept in an HttpOnly, SameSite=Strict cookie")
	}

	// Continue cannot be pressed without the cookie, from another site, or for another provider's request.
	if res := do(mux, httptest.NewRequest("POST", "/auth/microsoft/device-confirm", nil), nil); res.StatusCode != http.StatusForbidden {
		t.Fatalf("confirm without the cookie: status %d", res.StatusCode)
	}
	cross := httptest.NewRequest("POST", "/auth/microsoft/device-confirm", nil)
	cross.Header.Set("Origin", "https://evil.example")
	if res := do(mux, cross, []*http.Cookie{ask}); res.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-site confirm: status %d", res.StatusCode)
	}
	fetched := httptest.NewRequest("POST", "/auth/microsoft/device-confirm", nil)
	fetched.Header.Set("Sec-Fetch-Site", "cross-site")
	fetched.Header.Set("Origin", "null")
	if res := do(mux, fetched, []*http.Cookie{ask}); res.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-site confirm with a hidden origin: status %d", res.StatusCode)
	}
	// What a browser really sends from our own page: Referrer-Policy: no-referrer turns Origin into "null".
	own := httptest.NewRequest("POST", "/auth/microsoft/device-confirm", nil)
	own.Header.Set("Sec-Fetch-Site", "same-origin")
	own.Header.Set("Origin", "null")
	if res := do(mux, own, []*http.Cookie{ask}); res.StatusCode != http.StatusFound {
		t.Fatalf("confirm from our own page: status %d", res.StatusCode)
	}
	// The form's redirect to the provider must be allowed by the page's own policy, and nothing else.
	if csp := page.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "form-action 'self' https://idp.example;") || !strings.Contains(csp, "default-src 'none'") {
		t.Fatalf("confirmation page policy: %q", csp)
	}
	// There is no GET route that confirms: a link cannot do what the button does.
	if res := do(mux, httptest.NewRequest("GET", "/auth/microsoft/device-confirm", nil), []*http.Cookie{ask}); res.StatusCode == http.StatusFound {
		t.Fatal("device-confirm must not answer GET")
	}

	// The code differs per request, so a page for someone else's request shows a different one.
	if DeviceCode(challenge) == DeviceCode(challengeFor("other")) {
		t.Fatal("codes must differ between requests")
	}
}

// The program computes the code by itself; packages/mcp/test/login.test.ts pins the same vector.
// aicialnote-mcp login posts an empty exchange first (checkDeviceSupport in packages/mcp/src/login.ts) and takes
// 404 or 405 to mean a server from before the device sign-in. This server must answer it with something else.
func TestDeviceSessionAnswersTheProgramsProbe(t *testing.T) {
	idp, _ := fakeProvider(t)
	_, mux := newTestHandler(t, idp.URL)
	res, _ := postJSON(mux, "/auth/device/session", map[string]string{}, "")
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("probe status %d, want 401", res.StatusCode)
	}
}

func TestDeviceCodeVector(t *testing.T) {
	if got := DeviceCode("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"); got != "EE3C-A946" {
		t.Fatalf("DeviceCode = %s", got)
	}
}

func TestDeviceCallbackEchoesTheState(t *testing.T) {
	idp, _ := fakeProvider(t)
	_, mux := newTestHandler(t, idp.URL)
	_, loc := deviceGrant(t, mux, challengeFor("v"), "c")
	if loc.Query().Get("state") != deviceState {
		t.Fatalf("state not echoed: %s", loc)
	}
}

func TestDeviceFlowReportsFailuresToTheLocalProgram(t *testing.T) {
	idp, _ := fakeProvider(t)
	h, mux := newTestHandler(t, idp.URL)
	h.providers["microsoft"].RequiredScopes = []string{"Files.ReadWrite.AppFolder"}

	res, loc := deviceGrant(t, mux, challengeFor("v"), "partial")
	if loc.Host != "127.0.0.1:51789" || loc.Query().Get("error") != "missing_scope" || loc.Query().Get("grant") != "" {
		t.Fatalf("failure redirect %s", loc)
	}
	if cookie(res, sessionPref+"microsoft") != nil {
		t.Fatal("a failed device sign-in must not create a session")
	}
}
