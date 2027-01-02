// Package proxytest checks whether a proxy works by fetching a fixed address
// through it. It is the one place where something the user saved (a proxy's
// address and login) reaches this server: it is used for the one test, then
// dropped. Never log or store a request, or an error made from one.
package proxytest

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	dialTimeout = 10 * time.Second
	// testTimeout stays below the server's 30s WriteTimeout, so the browser always gets an answer.
	testTimeout = 20 * time.Second
	maxBody     = 16 << 10
)

// Error codes the web app turns into text (`proxy.err.*`).
const (
	codeAddress     = "address"
	codeAuth        = "auth"
	codeDNS         = "dns"
	codeNoReply     = "no_reply" // connected, then silence: often the wrong protocol
	codeProtocol    = "protocol"
	codeRejected    = "rejected"
	codeTimeout     = "timeout"
	codeTLS         = "tls"
	codeUnreachable = "unreachable"
)

type request struct {
	Protocol string `json:"protocol"`
	Host     string `json:"host"`
	Port     string `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

type result struct {
	OK        bool   `json:"ok"`
	Error     string `json:"error,omitempty"`
	LatencyMS int64  `json:"latencyMs,omitempty"`
	// Where the proxy comes out. Empty when it works but no lookup service answered.
	IP      string `json:"ip,omitempty"`
	Country string `json:"country,omitempty"` // ISO code
	Region  string `json:"region,omitempty"`
	City    string `json:"city,omitempty"`
	Org     string `json:"org,omitempty"`
}

// proxyURL returns nil when the request doesn't describe a proxy.
func (r request) proxyURL() *url.URL {
	switch r.Protocol {
	case "socks5", "http", "https":
	default:
		return nil
	}
	port, err := strconv.ParseUint(r.Port, 10, 16)
	if err != nil || port == 0 {
		return nil
	}
	host := strings.TrimSuffix(strings.TrimPrefix(r.Host, "["), "]")
	if host == "" || len(host) > 253 || strings.ContainsAny(host, "/\\@?#%[] \t\r\n") {
		return nil
	}
	if strings.Contains(host, ":") {
		if _, err := netip.ParseAddr(host); err != nil {
			return nil
		}
	}
	u := &url.URL{Scheme: r.Protocol, Host: net.JoinHostPort(host, strconv.FormatUint(port, 10))}
	if r.Username != "" || r.Password != "" {
		u.User = url.UserPassword(r.Username, r.Password)
	}
	return u
}

// lookup is a service that tells a caller its own IP address.
type lookup struct {
	url   string
	parse func(body []byte, res *result) bool
}

type tester struct {
	lookups []lookup
	allowed func(netip.Addr) bool
	tls     *tls.Config
	timeout time.Duration
}

func newTester() *tester {
	return &tester{
		allowed: isPublic,
		timeout: testTimeout,
		lookups: []lookup{
			{"https://ipinfo.io/json", parseIPInfo},
			// Country only, but rarely blocked or rate limited.
			{"https://www.cloudflare.com/cdn-cgi/trace", parseTrace},
		},
	}
}

func parseIPInfo(body []byte, res *result) bool {
	var v struct {
		IP      string `json:"ip"`
		City    string `json:"city"`
		Region  string `json:"region"`
		Country string `json:"country"`
		Org     string `json:"org"`
	}
	if json.Unmarshal(body, &v) != nil {
		return false
	}
	if _, err := netip.ParseAddr(v.IP); err != nil {
		return false
	}
	res.IP, res.City, res.Region, res.Country, res.Org = v.IP, v.City, v.Region, v.Country, v.Org
	return true
}

func parseTrace(body []byte, res *result) bool {
	var ip, country string
	for line := range strings.Lines(string(body)) {
		k, v, _ := strings.Cut(strings.TrimSpace(line), "=")
		switch k {
		case "ip":
			ip = v
		case "loc":
			country = v
		}
	}
	if _, err := netip.ParseAddr(ip); err != nil {
		return false
	}
	res.IP, res.Country = ip, country
	return true
}

func (t *tester) run(ctx context.Context, req request) result {
	proxy := req.proxyURL()
	if proxy == nil {
		return result{Error: codeAddress}
	}
	ctx, cancel := context.WithTimeout(ctx, t.timeout)
	defer cancel()
	client := t.client(proxy)

	var res result
	for _, l := range t.lookups {
		status, body, latency, err := get(ctx, client, l.url)
		if err != nil {
			if res.OK {
				return res // an earlier answer already showed that the proxy works
			}
			res.Error = classify(err)
			if res.Error != codeRejected {
				return res
			}
			continue // the proxy may refuse just this one site
		}
		res.OK, res.Error, res.LatencyMS = true, "", max(1, latency.Milliseconds())
		if status == http.StatusOK && l.parse(body, &res) {
			return res
		}
	}
	return res
}

// client sends everything through proxy. Host names of the target are resolved by the proxy.
func (t *tester) client(proxy *url.URL) *http.Client {
	dialer := &net.Dialer{
		Timeout: dialTimeout,
		// Runs on the resolved address right before connecting, so a host name
		// can't pass the check and then point somewhere else.
		Control: func(_, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil || !t.allowed(ap.Addr().Unmap()) {
				return errBlocked
			}
			return nil
		},
	}
	return &http.Client{
		Transport: &http.Transport{
			Proxy: http.ProxyURL(proxy),
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				conn, err := dialer.DialContext(ctx, network, addr)
				if err != nil {
					return nil, &dialError{err}
				}
				return conn, nil
			},
			OnProxyConnectResponse: func(_ context.Context, _ *url.URL, _ *http.Request, res *http.Response) error {
				if res.StatusCode != http.StatusOK {
					return &statusError{res.StatusCode}
				}
				return nil
			},
			TLSClientConfig:        t.tls,
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: maxBody,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// get reports the time until the response headers arrived over a new connection.
func get(ctx context.Context, c *http.Client, target string) (int, []byte, time.Duration, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return 0, nil, 0, err
	}
	req.Header.Set("User-Agent", "AicialNote-proxy-test")
	start := time.Now()
	res, err := c.Do(req)
	if err != nil {
		return 0, nil, 0, err
	}
	defer res.Body.Close()
	latency := time.Since(start)
	// A body cut short fails to parse; the proxy itself has answered by now.
	body, _ := io.ReadAll(io.LimitReader(res.Body, maxBody))
	return res.StatusCode, body, latency, nil
}

var errBlocked = errors.New("proxytest: address not allowed")

// dialError marks a failure to reach the proxy itself.
type dialError struct{ err error }

func (e *dialError) Error() string { return "dial proxy: " + e.err.Error() }
func (e *dialError) Unwrap() error { return e.err }

// statusError is a proxy's answer to CONNECT other than 200.
type statusError struct{ code int }

func (e *statusError) Error() string { return "proxy answered " + strconv.Itoa(e.code) }

func classify(err error) string {
	var (
		dns     *net.DNSError
		dial    *dialError
		status  *statusError
		cert    *tls.CertificateVerificationError
		timeout net.Error
	)
	switch {
	case errors.Is(err, errBlocked):
		return codeAddress
	case errors.As(err, &dns):
		return codeDNS
	case errors.As(err, &status):
		if status.code == http.StatusProxyAuthRequired {
			return codeAuth
		}
		return codeRejected
	case errors.As(err, &dial):
		if errors.As(err, &timeout) && timeout.Timeout() {
			return codeTimeout
		}
		return codeUnreachable
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return codeNoReply
	case errors.As(err, &cert):
		return codeTLS
	}
	// net/http's SOCKS client only has plain-text errors.
	msg := err.Error()
	if strings.Contains(msg, "socks connect") {
		switch {
		case strings.Contains(msg, "username/password"), strings.Contains(msg, "no acceptable authentication"):
			return codeAuth
		case strings.Contains(msg, "unknown error"): // a well-formed SOCKS reply that says no
			return codeRejected
		}
	}
	return codeProtocol
}

// nonPublic lists ranges that IsGlobalUnicast and IsPrivate let through.
var nonPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // carrier NAT, also some clouds' metadata services
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	// IPv6 forms that can carry an IPv4 address.
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("fec0::/10"),
}

// isPublic keeps tests away from this machine and its private network.
func isPublic(a netip.Addr) bool {
	if !a.IsGlobalUnicast() || a.IsPrivate() {
		return false
	}
	for _, p := range nonPublic {
		if p.Contains(a) {
			return false
		}
	}
	// This machine's own public address reaches services its firewall hides from outside.
	own, err := net.InterfaceAddrs()
	if err != nil {
		return false
	}
	for _, o := range own {
		if n, ok := o.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(n.IP); ok && ip.Unmap() == a {
				return false
			}
		}
	}
	return true
}
