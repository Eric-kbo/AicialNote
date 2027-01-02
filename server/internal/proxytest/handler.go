package proxytest

import (
	"encoding/json"
	"net/http"
	"sync"
	"time"
)

const (
	perMinute     = 30 // tests per account
	maxConcurrent = 32 // tests running at once, all accounts together
	maxRequest    = 4 << 10
)

// Authorize returns a key for the signed-in account, or answers the request
// itself and returns false.
type Authorize func(w http.ResponseWriter, r *http.Request) (account string, ok bool)

type Handler struct {
	authorize Authorize
	tester    *tester
	limit     limiter
	slots     chan struct{}
}

func NewHandler(authorize Authorize) *Handler {
	return &Handler{authorize: authorize, tester: newTester(), slots: make(chan struct{}, maxConcurrent)}
}

// Register puts the route under /auth/, the only path the session cookie is sent to.
func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("POST /auth/proxy-test", h.test)
}

func (h *Handler) test(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	account, ok := h.authorize(w, r)
	if !ok {
		return
	}
	var req request
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequest)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_request"})
		return
	}
	if !h.limit.allow(account, time.Now()) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate_limited"})
		return
	}
	select {
	case h.slots <- struct{}{}:
		defer func() { <-h.slots }()
	default:
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate_limited"})
		return
	}
	writeJSON(w, http.StatusOK, h.tester.run(r.Context(), req))
}

// limiter counts tests per account within the current minute. It lives in
// memory, so a restart resets it.
type limiter struct {
	mu     sync.Mutex
	minute int64
	counts map[string]int
}

func (l *limiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if m := now.Unix() / 60; l.counts == nil || m != l.minute {
		l.minute, l.counts = m, map[string]int{}
	}
	if l.counts[key] >= perMinute {
		return false
	}
	l.counts[key]++
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
