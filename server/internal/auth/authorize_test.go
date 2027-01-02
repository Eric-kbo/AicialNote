package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAuthorize(t *testing.T) {
	h, _ := newTestHandler(t, "")
	rec := httptest.NewRecorder()
	if err := h.saveSession(rec, "microsoft", sessionState{RefreshToken: "rt", Account: Account{ID: "u1"}}); err != nil {
		t.Fatal(err)
	}
	session := rec.Result().Cookies()[0]

	try := func(csrf, origin string, c *http.Cookie) (string, int) {
		req := httptest.NewRequest("POST", "/auth/proxy-test", nil)
		req.Header.Set(csrfHeader, csrf)
		req.Header.Set("Origin", origin)
		if c != nil {
			req.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		key, ok := h.Authorize(rec, req)
		if ok != (key != "") {
			t.Fatalf("key %q with ok=%v", key, ok)
		}
		return key, rec.Code
	}
	const origin = "https://app.example"
	if key, _ := try("1", origin, session); key != "microsoft:u1" {
		t.Errorf("signed in: key %q", key)
	}
	if key, code := try("1", origin, nil); key != "" || code != http.StatusUnauthorized {
		t.Errorf("no session: %q %d", key, code)
	}
	if key, code := try("1", origin, &http.Cookie{Name: session.Name, Value: "forged"}); key != "" || code != http.StatusUnauthorized {
		t.Errorf("forged session: %q %d", key, code)
	}
	if key, code := try("", origin, session); key != "" || code != http.StatusForbidden {
		t.Errorf("no CSRF header: %q %d", key, code)
	}
	if key, code := try("1", "https://evil.example", session); key != "" || code != http.StatusForbidden {
		t.Errorf("cross-origin: %q %d", key, code)
	}
}
