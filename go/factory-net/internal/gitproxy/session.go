// Package gitproxy serves smart HTTP remotes whose authority is limited to one
// repository and an exact set of writable refs. Only the Unix API creates them.
package gitproxy

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var (
	ErrInvalid            = errors.New("invalid session scope, upstream, credential or expiry")
	ErrMissing            = errors.New("git session not found or expired")
	ErrConflict           = errors.New("git session id or stage attempt conflicts with an existing session")
	ErrDocker             = errors.New("docker bridge gateway unavailable")
	ErrExpiry             = errors.New("git session expiry must stay between its current expiry and its original cap")
	ErrRevocationCapacity = errors.New("git session revocation capacity reached")
)

type Stage struct {
	ID        string `json:"id"`
	Attempt   int    `json:"attempt"`
	Iteration int    `json:"iteration,omitempty"`
	Branch    string `json:"branch,omitempty"`
}
type Credential struct {
	Token     string `json:"token"`
	ExpiresAt int64  `json:"expiresAt"`
}
type Request struct {
	ID        *string  `json:"id,omitempty"`
	RunID     string   `json:"runId"`
	Stage     Stage    `json:"stage"`
	Repo      string   `json:"repo"`
	Upstream  string   `json:"upstream"`
	PushRefs  []string `json:"pushRefs"`
	ExpiresAt int64    `json:"expiresAt"`
	// Omit the cap to open a fixed-expiry session.
	MaxExpiresAt int64      `json:"maxExpiresAt,omitempty"`
	Reach        string     `json:"reach"`
	Credential   Credential `json:"credential"`
}
type Remote struct {
	ID        string `json:"id"`
	RemoteURL string `json:"remoteUrl"`
	ExpiresAt int64  `json:"expiresAt"`
}
type Push struct {
	Ref      string `json:"ref"`
	OldSHA   string `json:"oldSha"`
	NewSHA   string `json:"newSha"`
	At       int64  `json:"at"`
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type attempt struct {
	run   string
	stage Stage
}

// Mutable session state is accessed under the registry lock. Canceling ctx
// also interrupts in-flight upstream requests.
type session struct {
	// Serialize pushes for this session so evidence follows upstream update order.
	receiveMu     sync.Mutex
	ctx           context.Context
	cancel        context.CancelFunc
	attempt       attempt
	repo          string
	upstream      string
	refs          []string
	reach         string
	secret        string
	remote        Remote
	initialExpiry int64
	maxExpiresAt  int64
	deadline      time.Time
	timer         *time.Timer
	frozen        bool
	pushInFlight  chan struct{}
	credential    Credential
	pushes        []Push
	dropped       uint64
	lastDroppedAt int64
}
type registry struct {
	mu       sync.Mutex
	sessions map[string]*session
	attempts map[attempt]*session
	revoked  map[string]*time.Timer
}

const (
	// Six-hour lease cap plus the coordinator's ten-minute slack.
	unknownSessionRevocationTTL = 6*time.Hour + 10*time.Minute
	maxSessionRevocations       = 4096
)

var component = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]*$`)
var sessionID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

func ValidSessionID(id string) bool {
	return id != "." && id != ".." && sessionID.MatchString(id)
}

func validRef(ref string) bool {
	if !utf8.ValidString(ref) || !strings.HasPrefix(ref, "refs/") || len(ref) > 1024 || strings.ContainsAny(ref, " ~^:?*[\\") || strings.Contains(ref, "..") || strings.Contains(ref, "@{") || strings.HasSuffix(ref, ".") {
		return false
	}
	for _, c := range []byte(ref) {
		if c < 0x21 || c == 0x7f {
			return false
		}
	}
	for _, p := range strings.Split(ref, "/") {
		if p == "" || p[0] == '.' || strings.HasSuffix(p, ".lock") {
			return false
		}
	}
	return true
}

func validCredential(c Credential) bool {
	return c.Token != "" && len(c.Token) <= 8192 && !strings.ContainsAny(c.Token, "\r\n\x00") && c.ExpiresAt > time.Now().UnixMilli()
}

// validUpstreamPath reports whether path serves owner/repo: /owner/repo, with or
// without .git, or Azure DevOps's /organization/owner/_git/repo, where owner is the
// project. Azure adds no .git, so the suffix there would name another repository.
func validUpstreamPath(path, owner, repo string) bool {
	if path == "/"+owner+"/"+repo || path == "/"+owner+"/"+repo+".git" {
		return true
	}
	organization, ok := strings.CutSuffix(path, "/"+owner+"/_git/"+repo)
	return ok && strings.HasPrefix(organization, "/") && component.MatchString(organization[1:])
}

func validRequest(r Request) bool {
	owner, repo, ok := strings.Cut(r.Repo, "/")
	if !ok || !component.MatchString(owner) || !component.MatchString(repo) || !component.MatchString(r.RunID) || !component.MatchString(r.Stage.ID) || r.Stage.Attempt < 1 || r.Stage.Iteration < 0 ||
		(r.Reach != "docker" && r.Reach != "loopback") {
		return false
	}
	u, err := url.Parse(r.Upstream)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || !validUpstreamPath(u.Path, owner, repo) {
		return false
	}
	ip, _ := netip.ParseAddr(u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && ip.IsLoopback()) {
		return false
	}
	for _, ref := range r.PushRefs {
		if !validRef(ref) || !strings.HasPrefix(ref, "refs/heads/factory/"+r.RunID+"/") {
			return false
		}
	}
	return true
}

func randomKey(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func (p *Proxy) Open(r Request) (Remote, error) {
	id := ""
	if r.ID != nil {
		id = *r.ID
		if !ValidSessionID(id) {
			return Remote{}, ErrInvalid
		}
	}
	if r.MaxExpiresAt == 0 {
		r.MaxExpiresAt = r.ExpiresAt
	}
	if r.MaxExpiresAt < r.ExpiresAt {
		return Remote{}, ErrExpiry
	}
	if !validRequest(r) {
		return Remote{}, ErrInvalid
	}

	key := attempt{r.RunID, r.Stage}
	refs := slices.Clone(r.PushRefs)
	slices.Sort(refs)
	refs = slices.Compact(refs)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ctx.Err() != nil {
		return Remote{}, ErrMissing
	}
	now := time.Now()
	existing := p.sessions[id]
	if p.revoked[id] != nil || existing != nil && !existing.live(now) {
		return Remote{}, ErrConflict
	}
	if existing == nil {
		existing = p.attempts[key]
		if existing != nil && !existing.live(now) {
			existing = nil
		}
	}
	if existing != nil {
		if (id != "" && id != existing.remote.ID) || existing.attempt != key || existing.repo != r.Repo ||
			existing.upstream != r.Upstream || existing.reach != r.Reach || !slices.Equal(existing.refs, refs) ||
			existing.initialExpiry != r.ExpiresAt || existing.maxExpiresAt != r.MaxExpiresAt {
			return Remote{}, ErrConflict
		}
		if !validCredential(r.Credential) {
			return Remote{}, ErrInvalid
		}
		if r.Credential.ExpiresAt >= existing.credential.ExpiresAt {
			existing.credential = r.Credential
		}
		return existing.remote, nil
	}
	if now.UnixMilli() >= r.ExpiresAt || !validCredential(r.Credential) {
		return Remote{}, ErrInvalid
	}
	addr, err := p.address(r.Reach)
	if err != nil {
		return Remote{}, err
	}
	if id == "" {
		for id == "" || p.sessions[id] != nil || p.revoked[id] != nil {
			id = randomKey(16)
		}
	}
	secret := randomKey(32)
	ctx, cancel := context.WithCancel(p.ctx)
	remote := Remote{id, "http://" + addr + "/" + id + "/" + secret, r.ExpiresAt}
	s := &session{ctx: ctx, cancel: cancel, attempt: key, repo: r.Repo, upstream: r.Upstream, refs: refs, reach: r.Reach, secret: secret, remote: remote, credential: r.Credential,
		initialExpiry: r.ExpiresAt, maxExpiresAt: r.MaxExpiresAt, deadline: now.Add(time.UnixMilli(r.ExpiresAt).Sub(now))}
	p.sessions[id], p.attempts[key] = s, s
	s.timer = time.AfterFunc(time.Until(s.deadline), func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		// A timer callback already queued when Extend reset the timer may
		// still run. Check the current deadline before canceling the session.
		if !s.live(time.Now()) {
			s.cancel()
		}
	})
	// Preserve evidence for one hour and reserve named IDs through their cap.
	context.AfterFunc(ctx, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		s.timer.Stop()
		s.credential = Credential{}
		s.secret = ""
		s.remote.RemoteURL = ""
		if p.attempts[key] == s {
			delete(p.attempts, key)
		}
		if p.ctx.Err() == nil && p.sessions[id] == s {
			time.AfterFunc(max(time.Hour, time.Until(time.UnixMilli(s.maxExpiresAt))), func() {
				p.mu.Lock()
				defer p.mu.Unlock()
				if p.sessions[id] == s {
					delete(p.sessions, id)
				}
			})
		}
	})
	return remote, nil
}

func (s *session) live(now time.Time) bool {
	return s.ctx.Err() == nil && now.UnixMilli() < s.remote.ExpiresAt && now.Before(s.deadline)
}

func (p *Proxy) Extend(id string, expiresAt int64) (int64, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	now := time.Now()
	if s == nil || !s.live(now) {
		return 0, ErrMissing
	}
	if expiresAt < s.remote.ExpiresAt || expiresAt > s.maxExpiresAt {
		return 0, ErrExpiry
	}
	if expiresAt > s.remote.ExpiresAt {
		s.remote.ExpiresAt = expiresAt
		s.deadline = now.Add(time.UnixMilli(expiresAt).Sub(now))
		s.timer.Reset(time.Until(s.deadline))
	}
	return s.remote.ExpiresAt, nil
}

func (p *Proxy) Freeze(ctx context.Context, id string) error {
	p.mu.Lock()
	s := p.sessions[id]
	if s == nil {
		p.mu.Unlock()
		return ErrMissing
	}
	if err := ctx.Err(); err != nil {
		p.mu.Unlock()
		return err
	}
	s.frozen = true
	inFlight := s.pushInFlight
	p.mu.Unlock()
	// A forwarded push may already have updated the forge. Wait until its
	// result has been recorded before letting the caller snapshot evidence.
	if inFlight != nil {
		select {
		case <-inFlight:
		case <-ctx.Done():
			// Keep writes frozen even when the caller stops waiting.
			return ctx.Err()
		}
	}
	return nil
}

func (p *Proxy) Update(id string, c Credential) error {
	if !validCredential(c) {
		return ErrInvalid
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	if s == nil || !s.live(time.Now()) {
		return ErrMissing
	}
	s.credential = c
	return nil
}

// Keep one extra summary when the detailed evidence budget is exhausted.
// validRef and oid bound field lengths; clone fields so short values do not
// retain the entire 64 KiB packet (including its capability list).
const maxPushRecords = 256

func (s *session) record(updates []Push) {
	for _, entry := range updates {
		if len(s.pushes) >= maxPushRecords {
			s.dropped++
			s.lastDroppedAt = entry.At
			continue
		}
		entry.Ref = strings.Clone(entry.Ref)
		entry.OldSHA = strings.Clone(entry.OldSHA)
		entry.NewSHA = strings.Clone(entry.NewSHA)
		s.pushes = append(s.pushes, entry)
	}
}

func (p *Proxy) Pushes(id string) ([]Push, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	if s == nil {
		return nil, ErrMissing
	}
	records := append([]Push{}, s.pushes...)
	if s.dropped > 0 {
		records = append(records, Push{Ref: "[omitted]", At: s.lastDroppedAt, Reason: fmt.Sprintf("record_limit: %d updates omitted", s.dropped)})
	}
	return records, nil
}

func (p *Proxy) Revoke(id string) error {
	if !ValidSessionID(id) {
		return ErrInvalid
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if s := p.sessions[id]; s != nil {
		s.cancel()
		return nil
	}
	if p.ctx.Err() != nil {
		return ErrMissing
	}
	if p.revoked[id] != nil {
		return nil
	}
	if len(p.revoked) >= maxSessionRevocations {
		return ErrRevocationCapacity
	}
	if p.revoked == nil {
		p.revoked = make(map[string]*time.Timer)
	}
	p.revoked[id] = time.AfterFunc(unknownSessionRevocationTTL, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		delete(p.revoked, id)
	})
	return nil
}

func (p *Proxy) authenticate(id, secret string, bridge bool) *session {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	if s == nil || !s.live(time.Now()) || (bridge && s.reach != "docker") || subtle.ConstantTimeCompare([]byte(s.secret), []byte(secret)) != 1 || !validCredential(s.credential) {
		return nil
	}
	return s
}
