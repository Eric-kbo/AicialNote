package proxytest

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

const ipInfoBody = `{"ip":"8.8.4.4","city":"Los Angeles","region":"California","country":"US","org":"AS1 Example"}`

// site is an HTTPS server standing in for a lookup service.
func site(t *testing.T, status int, body string) *httptest.Server {
	t.Helper()
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(s.Close)
	return s
}

func testerFor(sites ...*httptest.Server) *tester {
	pool := x509.NewCertPool()
	pool.AddCert(sites[0].Certificate()) // httptest uses one certificate for every server
	parsers := []func([]byte, *result) bool{parseIPInfo, parseTrace}
	t := &tester{allowed: func(netip.Addr) bool { return true }, tls: &tls.Config{RootCAs: pool}, timeout: 5 * time.Second}
	for i, s := range sites {
		t.lookups = append(t.lookups, lookup{s.URL, parsers[i]})
	}
	return t
}

func pipe(a net.Conn, ar io.Reader, b net.Conn) {
	go func() {
		_, _ = io.Copy(b, ar)
		_ = b.Close()
	}()
	_, _ = io.Copy(a, b)
	_ = a.Close()
}

// httpProxy handles CONNECT for user:p@ss and refuses the addresses in deny.
func httpProxy(deny ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := &http.Request{Header: http.Header{"Authorization": r.Header["Proxy-Authorization"]}}
		if user, pass, _ := auth.BasicAuth(); user != "user" || pass != "p@ss" {
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		for _, d := range deny {
			if r.Host == d {
				w.WriteHeader(http.StatusForbidden)
				return
			}
		}
		up, err := net.Dial("tcp", r.Host)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		conn, rw, _ := w.(http.Hijacker).Hijack()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
		pipe(conn, rw, up)
	})
}

// socksProxy is a minimal SOCKS5 server for user:p@ss. It returns its address.
func socksProxy(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	serve := func(c net.Conn) {
		defer c.Close()
		r := bufio.NewReader(c)
		read := func(n int) []byte {
			b := make([]byte, n)
			_, _ = io.ReadFull(r, b)
			return b
		}
		if head := read(2); head[0] != 5 {
			return
		} else {
			read(int(head[1]))
		}
		_, _ = c.Write([]byte{5, 2})
		user := string(read(int(read(2)[1])))
		pass := string(read(int(read(1)[0])))
		if user != "user" || pass != "p@ss" {
			_, _ = c.Write([]byte{1, 1})
			return
		}
		_, _ = c.Write([]byte{1, 0})
		if read(4)[3] != 1 { // the tests only use IPv4 targets
			return
		}
		ip, port := net.IP(read(4)), read(2)
		up, err := net.DialTCP("tcp", nil, &net.TCPAddr{IP: ip, Port: int(port[0])<<8 | int(port[1])})
		if err != nil {
			_, _ = c.Write([]byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
			return
		}
		_, _ = c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
		pipe(c, r, up)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go serve(c)
		}
	}()
	return ln.Addr().String()
}

func req(protocol, addr, password string) request {
	host, port, _ := net.SplitHostPort(addr)
	return request{Protocol: protocol, Host: host, Port: port, Username: "user", Password: password}
}

func TestEveryProtocol(t *testing.T) {
	tr := testerFor(site(t, 200, ipInfoBody))
	plain := httptest.NewServer(httpProxy())
	defer plain.Close()
	secure := httptest.NewTLSServer(httpProxy())
	defer secure.Close()

	addrs := map[string]string{
		"http":   plain.Listener.Addr().String(),
		"https":  secure.Listener.Addr().String(),
		"socks5": socksProxy(t),
	}
	for protocol, addr := range addrs {
		t.Run(protocol, func(t *testing.T) {
			got := tr.run(t.Context(), req(protocol, addr, "p@ss"))
			if !got.OK || got.IP != "8.8.4.4" || got.Country != "US" || got.City != "Los Angeles" || got.LatencyMS < 1 {
				t.Fatalf("unexpected result %+v", got)
			}
			if got := tr.run(t.Context(), req(protocol, addr, "wrong")); got.OK || got.Error != codeAuth {
				t.Fatalf("wrong password: %+v", got)
			}
		})
	}

	t.Run("wrong protocol", func(t *testing.T) {
		// An HTTP proxy keeps waiting for the rest of a request line.
		impatient := *tr
		impatient.timeout = 300 * time.Millisecond
		if got := impatient.run(t.Context(), req("socks5", addrs["http"], "p@ss")); got.OK || got.Error != codeNoReply {
			t.Errorf("socks5 to an HTTP proxy: %+v", got)
		}
		for _, r := range []request{
			req("https", addrs["http"], "p@ss"),
			req("http", addrs["socks5"], "p@ss"),
		} {
			if got := tr.run(t.Context(), r); got.OK || got.Error != codeProtocol {
				t.Errorf("%s: %+v", r.Protocol, got)
			}
		}
	})

	t.Run("untrusted certificate", func(t *testing.T) {
		strict := testerFor(site(t, 200, ipInfoBody))
		strict.tls = nil
		if got := strict.run(t.Context(), req("https", addrs["https"], "p@ss")); got.Error != codeTLS {
			t.Fatalf("%+v", got)
		}
	})
}

func TestSecondLookup(t *testing.T) {
	first := site(t, 429, "slow down")
	second := site(t, 200, "fl=1\nip=8.8.4.4\nloc=JP\n")
	broken := site(t, 500, "")

	run := func(tr *tester, deny ...string) result {
		p := httptest.NewServer(httpProxy(deny...))
		defer p.Close()
		return tr.run(t.Context(), req("http", p.Listener.Addr().String(), "p@ss"))
	}
	if got := run(testerFor(first, second)); !got.OK || got.IP != "8.8.4.4" || got.Country != "JP" {
		t.Errorf("first is rate limited: %+v", got)
	}
	if got := run(testerFor(first, second), first.Listener.Addr().String()); !got.OK || got.IP != "8.8.4.4" || got.Error != "" {
		t.Errorf("proxy refuses the first: %+v", got)
	}
	if got := run(testerFor(first, broken)); !got.OK || got.IP != "" {
		t.Errorf("the proxy works even if no lookup does: %+v", got)
	}
	both := []string{first.Listener.Addr().String(), second.Listener.Addr().String()}
	if got := run(testerFor(first, second), both...); got.OK || got.Error != codeRejected {
		t.Errorf("proxy refuses everything: %+v", got)
	}
}

func TestUnreachable(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	if got := testerFor(site(t, 200, "")).run(t.Context(), req("http", addr, "p@ss")); got.Error != codeUnreachable {
		t.Fatalf("%+v", got)
	}
}

func TestPrivateAddressesAreNeverContacted(t *testing.T) {
	hit := make(chan struct{}, 10)
	p := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit <- struct{}{} }))
	defer p.Close()
	_, port, _ := net.SplitHostPort(p.Listener.Addr().String())
	for _, host := range []string{"127.0.0.1", "localhost", "[::ffff:127.0.0.1]", "0.0.0.0"} {
		got := newTester().run(t.Context(), request{Protocol: "http", Host: host, Port: port})
		if got.OK || got.Error != codeAddress {
			t.Errorf("%s: %+v", host, got)
		}
	}
	if len(hit) > 0 {
		t.Fatal("a request reached the local server")
	}

	for _, a := range []string{
		"10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "198.18.0.1", "224.0.0.1",
		"255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "64:ff9b::7f00:1", "2002:7f00:1::",
	} {
		if isPublic(netip.MustParseAddr(a)) {
			t.Errorf("%s must be blocked", a)
		}
	}
	for _, a := range []string{"8.8.8.8", "173.44.182.159", "2606:4700::1111"} {
		if !isPublic(netip.MustParseAddr(a)) {
			t.Errorf("%s must be allowed", a)
		}
	}
}

func TestBadAddresses(t *testing.T) {
	for _, r := range []request{
		{Protocol: "ftp", Host: "8.8.8.8", Port: "80"},
		{Protocol: "http", Host: "8.8.8.8"},
		{Protocol: "http", Host: "8.8.8.8", Port: "0"},
		{Protocol: "http", Host: "8.8.8.8", Port: "70000"},
		{Protocol: "http", Port: "80"},
		{Protocol: "http", Host: "a/b", Port: "80"},
		{Protocol: "http", Host: "u@h", Port: "80"},
		{Protocol: "http", Host: "a:b", Port: "80"},
	} {
		if r.proxyURL() != nil {
			t.Errorf("%+v accepted", r)
		}
	}
	if u := (request{Protocol: "socks5", Host: "[2606:4700::1111]", Port: "1080"}).proxyURL(); u == nil || u.Port() != "1080" {
		t.Errorf("IPv6: %v", u)
	}
}

func TestHandler(t *testing.T) {
	signedIn := true
	h := NewHandler(func(w http.ResponseWriter, _ *http.Request) (string, bool) {
		if !signedIn {
			w.WriteHeader(http.StatusUnauthorized)
		}
		return "a", signedIn
	})
	mux := http.NewServeMux()
	h.Register(mux)
	post := func(body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("POST", "/auth/proxy-test", strings.NewReader(body)))
		return rec
	}

	rec := post(`{"protocol":"http","host":"127.0.0.1","port":"1"}`)
	var got result
	_ = json.NewDecoder(rec.Body).Decode(&got)
	if rec.Code != 200 || got.Error != codeAddress || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%d %+v", rec.Code, got)
	}
	if rec := post("nope"); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad JSON: %d", rec.Code)
	}
	if rec := post(`{"host":"` + strings.Repeat("a", maxRequest) + `"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("huge body: %d", rec.Code)
	}
	signedIn = false
	if rec := post(`{}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", rec.Code)
	}
}

func TestLimiter(t *testing.T) {
	var l limiter
	now := time.Unix(600, 0)
	for range perMinute {
		if !l.allow("a", now) {
			t.Fatal("blocked too early")
		}
	}
	if l.allow("a", now) {
		t.Fatal("limit not applied")
	}
	if !l.allow("b", now) || !l.allow("a", now.Add(time.Minute)) {
		t.Fatal("other accounts and the next minute must pass")
	}
}
