package gitproxy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func discovery(remote string) string { return remote + "/info/refs?service=git-upload-pack" }

func httpStatus(t *testing.T, u string) int {
	t.Helper()
	res, err := http.Get(u)
	if err != nil {
		t.Fatal("git listener unavailable")
	}
	res.Body.Close()
	return res.StatusCode
}

func TestSessionScope(t *testing.T) {
	p := proxy(t, 0)
	r := request("http://127.0.0.1")
	for _, ref := range []string{"refs/heads/main", "refs/heads/factory/run-11/stage", "refs/tags/factory/run-1/a", "refs/heads/factory/run-1/", "refs/heads/factory/run-1/../main", "refs/heads/factory/run-1/a\x00b"} {
		r.PushRefs = []string{branch, ref}
		if _, err := p.Open(r); err != ErrInvalid {
			t.Fatal("accepted invalid ref scope")
		}
	}
	r.PushRefs = nil // fetch-only
	s := open(t, p, r)
	if again := open(t, p, r); again != s {
		t.Fatal("retry minted another capability")
	}
	r.PushRefs = []string{branch}
	if _, err := p.Open(r); err != ErrConflict {
		t.Fatal("retry changed scope")
	}
	for _, bad := range []string{"http://example.invalid/owner/project.git", "https://example.invalid/owner/other.git", "https://test-token-user@example.invalid/owner/project.git", "https://example.invalid/owner/project.git?service=other"} {
		r.Upstream = bad
		if _, err := p.Open(r); err != ErrInvalid {
			t.Fatal("accepted invalid upstream")
		}
	}
	// The TCP surface never serves the administrative API.
	if httpStatus(t, "http://"+p.loopAddr+"/git/sessions") != 404 {
		t.Fatal("exposed control plane")
	}
	if _, err := Start(Config{DockerGateway: "0.0.0.0"}); err == nil {
		t.Fatal("accepted wildcard gateway")
	}
}

func TestAzureUpstreamPath(t *testing.T) {
	var got atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.Store(r.URL.Path)
		w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
	}))
	defer upstream.Close()
	p := proxy(t, 0)
	r := request("")
	r.Upstream = upstream.URL + "/contoso/owner/_git/project"
	if status := httpStatus(t, discovery(open(t, p, r).RemoteURL)); status != 200 {
		t.Fatalf("Azure remote returned %d", status)
	}
	if path := got.Load(); path != "/contoso/owner/_git/project/info/refs" {
		t.Fatalf("forwarded to %v", path)
	}

	valid := request("")
	valid.Upstream = "https://dev.azure.com/contoso/owner/_git/project"
	if !validRequest(valid) {
		t.Fatal("refused an Azure upstream")
	}
	for _, path := range []string{
		"/owner/_git/project",                       // no organization
		"//owner/_git/project",                      // empty organization
		"/../owner/_git/project",                    // traversal
		"/./owner/_git/project",                     // traversal
		"/contoso/../owner/_git/project",            // traversal
		"/contoso/owner/_git/../project",            // traversal
		"/%2e%2e/owner/_git/project",                // encoded traversal
		"/contoso%2Fextra/owner/_git/project",       // encoded separator
		"/con toso/owner/_git/project",              // organization outside the pattern
		"/extra/contoso/owner/_git/project",         // extra leading segment
		"/contoso/owner/extra/_git/project",         // extra middle segment
		"/contoso/owner/_git/project/extra",         // extra trailing segment
		"/contoso/owner/_git/project/",              // trailing slash
		"/contoso/owner/_git/project.git",           // Azure has no suffix
		"/contoso/other/_git/project",               // another project
		"/contoso/other-owner/_git/project",         // project only ends the same
		"/contoso/owner/_git/other",                 // another repository
		"/contoso/owner/_git/project-2",             // repository only starts the same
		"/contoso/Owner/_git/project",               // case variant
		"/contoso/owner/_GIT/project",               // case variant
		"/contoso/owner/git/project",                // not _git
		"/contoso/owner/project",                    // no _git
		"/contoso/owner/_git/project?service=other", // query
	} {
		bad := valid
		bad.Upstream = "https://dev.azure.com" + path
		if validRequest(bad) {
			t.Errorf("accepted %s", path)
		}
	}
}

func TestNamedSessionRetention(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		p := &Proxy{
			ctx: ctx, loopAddr: "127.0.0.1:9",
			registry: registry{sessions: map[string]*session{}, attempts: map[attempt]*session{}},
		}
		id := "gs:run-1"
		r := request("http://127.0.0.1")
		r.ID = &id
		r.ExpiresAt = time.Now().Add(time.Second).UnixMilli()
		r.MaxExpiresAt = time.Now().Add(2 * time.Hour).UnixMilli()
		first := open(t, p, r)
		time.Sleep(time.Second)
		if _, err := p.Open(r); err != ErrConflict {
			t.Fatalf("expired session replay: %v", err)
		}
		// Retain the ID beyond the evidence window when the cap requires it.
		time.Sleep(time.Hour)
		r.ExpiresAt = time.Now().Add(time.Minute).UnixMilli()
		r.Credential.ExpiresAt = r.ExpiresAt
		if _, err := p.Open(r); err != ErrConflict {
			t.Fatalf("session ID reused before cap: %v", err)
		}
		time.Sleep(time.Until(time.UnixMilli(r.MaxExpiresAt)))
		synctest.Wait()
		r.ExpiresAt = time.Now().Add(time.Minute).UnixMilli()
		r.MaxExpiresAt = 0
		r.Credential.ExpiresAt = r.ExpiresAt
		second := open(t, p, r)
		synctest.Wait()
		if second.RemoteURL == first.RemoteURL {
			t.Fatal("reused the expired remote")
		}
		if again := open(t, p, r); again != second {
			t.Fatal("expiry cleanup removed the replacement session")
		}
	})
}

func TestNamedSessionPreservesEvidencePastCap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		p := &Proxy{
			ctx: ctx, loopAddr: "127.0.0.1:9",
			registry: registry{sessions: map[string]*session{}, attempts: map[attempt]*session{}},
		}
		id := "gs:evidence"
		r := request("http://127.0.0.1")
		r.ID = &id
		r.ExpiresAt = time.Now().Add(time.Second).UnixMilli()
		open(t, p, r)
		push := Push{Ref: branch, At: time.Now().UnixMilli(), Accepted: true}
		p.mu.Lock()
		p.sessions[id].record([]Push{push})
		p.mu.Unlock()
		time.Sleep(2 * time.Second)
		synctest.Wait()
		r.ExpiresAt = time.Now().Add(time.Minute).UnixMilli()
		r.Credential.ExpiresAt = r.ExpiresAt
		_, openErr := p.Open(r)
		records, err := p.Pushes(id)
		if openErr != ErrConflict || err != nil || len(records) != 1 || records[0] != push {
			t.Fatalf("reopen error = %v, retained pushes = %v, pushes error = %v", openErr, records, err)
		}
		time.Sleep(time.Hour)
		synctest.Wait()
		if _, err := p.Pushes(id); err != ErrMissing {
			t.Fatalf("push evidence remained past its retention window: %v", err)
		}
		r.ExpiresAt = time.Now().Add(time.Minute).UnixMilli()
		r.Credential.ExpiresAt = r.ExpiresAt
		open(t, p, r)
	})
}

func TestUnknownSessionRevocationsAreBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := &Proxy{
			ctx: t.Context(), loopAddr: "127.0.0.1:9",
			registry: registry{sessions: map[string]*session{}, attempts: map[attempt]*session{}},
		}
		for i := range maxSessionRevocations {
			if err := p.Revoke(fmt.Sprintf("gs:%d", i)); err != nil {
				t.Fatal(err)
			}
		}
		if err := p.Revoke("gs:overflow"); err != ErrRevocationCapacity {
			t.Fatalf("revoke at capacity: %v", err)
		}
		id := "gs:0"
		if err := p.Revoke(id); err != nil {
			t.Fatal(err)
		}
		time.Sleep(6*time.Hour + 9*time.Minute)
		r := request("http://127.0.0.1")
		r.ID = &id
		if _, err := p.Open(r); err != ErrConflict {
			t.Fatalf("replay before TTL: %v", err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if len(p.revoked) != 0 {
			t.Fatal("revoked IDs retained after their TTL")
		}
		r.ExpiresAt = time.Now().Add(time.Minute).UnixMilli()
		r.Credential.ExpiresAt = r.ExpiresAt
		open(t, p, r)
	})
}

func TestRefreshExpiryAndRevocation(t *testing.T) {
	var value atomic.Value
	var calls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		user, token, _ := r.BasicAuth()
		if user != "x-access-token" || r.URL.RequestURI() != "/owner/project.git/info/refs?service=git-upload-pack" {
			t.Error("unexpected upstream identity or path")
		}
		value.Store(token)
		w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
		w.Write([]byte("0000"))
	}))
	defer up.Close()
	p := proxy(t, 0)
	r := request(up.URL)
	s := open(t, p, r)
	wrong := s.RemoteURL[:strings.LastIndex(s.RemoteURL, "/")] + "/test-wrong-secret"
	if httpStatus(t, discovery(wrong)) != 404 || calls.Load() != 0 {
		t.Fatal("unauthorized session reached forge")
	}
	if httpStatus(t, discovery(s.RemoteURL)) != 200 || value.Load() != token {
		t.Fatal("initial credential missing")
	}
	if err := p.Update(s.ID, Credential{"test-token-new", time.Now().Add(time.Minute).UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	if httpStatus(t, discovery(s.RemoteURL)) != 200 || value.Load() != "test-token-new" {
		t.Fatal("refresh did not take effect")
	}
	p.Revoke(s.ID)
	p.Revoke(s.ID)
	if httpStatus(t, discovery(s.RemoteURL)) != 404 || p.Update(s.ID, r.Credential) != ErrMissing {
		t.Fatal("revoked session still active")
	}
	r.ExpiresAt = time.Now().Add(500 * time.Millisecond).UnixMilli()
	s = open(t, p, r)
	<-time.After(time.Until(time.UnixMilli(r.ExpiresAt)))
	if httpStatus(t, discovery(s.RemoteURL)) != 404 {
		t.Fatal("expired session still active")
	}
	r.ExpiresAt = time.Now().Add(time.Hour).UnixMilli()
	r.Credential.ExpiresAt = time.Now().Add(500 * time.Millisecond).UnixMilli()
	s = open(t, p, r)
	<-time.After(time.Until(time.UnixMilli(r.Credential.ExpiresAt)))
	if httpStatus(t, discovery(s.RemoteURL)) != 404 || calls.Load() != 2 {
		t.Fatal("used expired credential")
	}
}

func TestCancelInFlight(t *testing.T) {
	started, canceled := make(chan struct{}), make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(started); <-r.Context().Done(); close(canceled) }))
	defer up.Close()
	p := proxy(t, 0)
	s := open(t, p, request(up.URL))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", discovery(s.RemoteURL), nil)
	done := make(chan struct{})
	go func() {
		defer close(done)
		res, err := http.DefaultClient.Do(req)
		if err == nil {
			res.Body.Close()
		}
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("upstream did not start")
	}
	p.Revoke(s.ID)
	select {
	case <-canceled:
	case <-ctx.Done():
		t.Fatal("revoke did not cancel upstream")
	}
	<-done
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestFreezeDrainsForwardedPush(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		p := &Proxy{
			ctx:          ctx,
			registry:     registry{sessions: map[string]*session{}, attempts: map[attempt]*session{}},
			config:       Config{MaxPackBytes: 1024},
			client:       &http.Client{},
			loopAddr:     "127.0.0.1:9",
			receiveSlots: make(chan struct{}, 1),
		}
		release := make(chan struct{})
		p.client.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			r.Body.Close()
			<-release
			var result bytes.Buffer
			writePacket(&result, "unpack ok\n")
			writePacket(&result, "ok "+branch+"\n")
			result.WriteString("0000")
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": {"application/x-git-receive-pack-result"}},
				Body:       io.NopCloser(&result),
			}, nil
		})
		remote := open(t, p, request("http://127.0.0.1"))
		line := fmt.Sprintf("%s %s %s\x00report-status", strings.Repeat("a", 40), strings.Repeat("b", 40), branch)
		req := httptest.NewRequest("POST", remote.RemoteURL+"/git-receive-pack", strings.NewReader(fmt.Sprintf("%04x%s0000PACK", len(line)+4, line)))
		req.Header.Set("Content-Type", "application/x-git-receive-pack-request")
		go p.serve(httptest.NewRecorder(), req, false)
		synctest.Wait()

		freezeCtx, cancelFreeze := context.WithCancel(context.Background())
		frozen := make(chan error, 1)
		go func() { frozen <- p.Freeze(freezeCtx, remote.ID) }()
		synctest.Wait()
		select {
		case <-frozen:
			close(release)
			t.Fatal("freeze acknowledged a push still upstream")
		default:
		}
		cancelFreeze()
		synctest.Wait()
		select {
		case err := <-frozen:
			if !errors.Is(err, context.Canceled) {
				close(release)
				t.Fatalf("canceled freeze: %v", err)
			}
		default:
			close(release)
			t.Fatal("freeze ignored request cancellation")
		}
		p.mu.Lock()
		stillFrozen := p.sessions[remote.ID].frozen
		p.mu.Unlock()
		if !stillFrozen {
			close(release)
			t.Fatal("canceling the wait reopened the write path")
		}

		go func() { frozen <- p.Freeze(t.Context(), remote.ID) }()
		synctest.Wait()
		select {
		case <-frozen:
			close(release)
			t.Fatal("freeze retry skipped the in-flight push")
		default:
		}
		close(release)
		if err := <-frozen; err != nil {
			t.Fatal(err)
		}
		records, err := p.Pushes(remote.ID)
		if err != nil || len(records) != 1 || !records[0].Accepted {
			t.Fatal("freeze returned before the accepted push was recorded")
		}
		p.Revoke(remote.ID)
		synctest.Wait()
	})
}

func TestRedirectsAndSensitiveResponses(t *testing.T) {
	var calls atomic.Int32
	dest := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { calls.Add(1) }))
	defer dest.Close()
	r := request("http://127.0.0.1")
	var mode atomic.Value
	mode.Store("redirect")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("X-Test", req.Header.Get("Authorization"))
		switch mode.Load() {
		case "redirect":
			http.Redirect(w, req, dest.URL, 307)
		case "error":
			http.Error(w, req.Header.Get("Authorization"), 403)
		case "reflect":
			w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
			// Force a credential across two reads in the buffered copier.
			io.WriteString(w, strings.Repeat("x", 32765)+token)
		}
	}))
	defer up.Close()
	r.Upstream = up.URL + "/owner/project.git"
	p := proxy(t, 0)
	s := open(t, p, r)
	for _, m := range []string{"redirect", "error", "reflect"} {
		mode.Store(m)
		res, err := http.Get(discovery(s.RemoteURL))
		if err != nil {
			if m != "reflect" {
				t.Fatal("unexpected connection error")
			}
			continue
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.Header.Get("Location") != "" || res.Header.Get("X-Test") != "" || bytes.Contains(body, []byte(token)) || strings.Contains(string(body), "Basic ") || strings.Contains(string(body), s.RemoteURL) {
			t.Fatal("upstream response disclosed sensitive data")
		}
		if m != "reflect" && res.StatusCode != 502 {
			t.Fatal("expected generic upstream refusal")
		}
	}
	if calls.Load() != 0 {
		t.Fatal("followed an upstream redirect")
	}
}

func TestUnparsedPushAudit(t *testing.T) {
	p := proxy(t, 0)
	remote := open(t, p, request("http://127.0.0.1:9"))
	s := p.sessions[remote.ID]
	svc := service{name: "git-receive-pack"}
	for _, tc := range []struct{ body, encoding, reason string }{
		{"0000", "", ""}, // Git's flush-only discovery request
		{"", "", "malformed"},
		{"", "gzip", "unsupported_encoding"},
	} {
		req := httptest.NewRequest("POST", "/", strings.NewReader(tc.body))
		if tc.encoding != "" {
			req.Header.Set("Content-Encoding", tc.encoding)
		}
		p.receive(httptest.NewRecorder(), req, s, svc, "")
		records, err := p.Pushes(remote.ID)
		if err != nil {
			t.Fatal(err)
		}
		if tc.reason == "" {
			if len(records) != 0 {
				t.Fatal("flush-only probe recorded as a push")
			}
			continue
		}
		if len(records) == 0 {
			t.Fatal("missing refusal record")
		}
		last := records[len(records)-1]
		if last.Accepted || last.Reason != tc.reason || last.Ref != "[unparsed]" || last.At == 0 {
			t.Fatalf("unexpected refusal record: %+v", last)
		}
	}
}
