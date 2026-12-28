// Package watcher polls GitHub releases, keeps a per-watcher baseline of known eligible release ids and emits new ones.
package watcher

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/store"
)

// Release is the subset of GitHub's release JSON the watcher uses.
type Release struct {
	ID          int64      `json:"id"`
	TagName     string     `json:"tag_name"`
	Name        string     `json:"name"`
	Draft       bool       `json:"draft"`
	Prerelease  bool       `json:"prerelease"`
	HTMLURL     string     `json:"html_url"`
	Body        string     `json:"body"`
	PublishedAt *time.Time `json:"published_at"`
	CreatedAt   time.Time  `json:"created_at"`
	Author      struct {
		Login string `json:"login"`
	} `json:"author"`
}

// ErrRateLimited reports GitHub rate limiting with the delay GitHub asked for.
type ErrRateLimited struct {
	RetryAfter time.Duration
	Message    string
}

func (e *ErrRateLimited) Error() string { return e.Message }

// Client reads releases from the GitHub REST API (base URL configurable for tests or GitHub Enterprise).
type Client struct {
	BaseURL string
	Token   string
	HTTP    *http.Client
}

// NewClient builds a client with a bounded timeout.
func NewClient(baseURL, token string) *Client {
	return &Client{BaseURL: strings.TrimRight(baseURL, "/"), Token: token, HTTP: &http.Client{Timeout: 20 * time.Second}}
}

// ListReleases fetches every release page. With ifNoneMatch set, a 304 returns ErrNotModified.
func (c *Client) ListReleases(ctx context.Context, repo, ifNoneMatch string) ([]Release, string, error) {
	if !strings.Contains(repo, "/") {
		return nil, "", fmt.Errorf("invalid repository %q", repo)
	}
	var all []Release
	next := fmt.Sprintf("%s/repos/%s/releases?per_page=100", c.BaseURL, repo)
	etag := ""
	first := true
	for next != "" {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, next, nil)
		if err != nil {
			return nil, "", err
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
		if c.Token != "" {
			req.Header.Set("Authorization", "Bearer "+c.Token)
		}
		if first && ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		resp, err := c.HTTP.Do(req)
		if err != nil {
			return nil, "", err
		}
		if resp.StatusCode == http.StatusNotModified {
			resp.Body.Close()
			return nil, etag, nil
		}
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests ||
			(resp.StatusCode == http.StatusForbidden && resp.Header.Get("X-RateLimit-Remaining") == "0") {
			retry := parseRetry(resp)
			resp.Body.Close()
			return nil, "", &ErrRateLimited{RetryAfter: retry, Message: fmt.Sprintf("GitHub rate limited releases request (%d)", resp.StatusCode)}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			resp.Body.Close()
			return nil, "", fmt.Errorf("GitHub releases API returned HTTP %d", resp.StatusCode)
		}
		if first {
			etag = resp.Header.Get("ETag")
		}
		var page []Release
		if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
			resp.Body.Close()
			return nil, "", fmt.Errorf("decode GitHub releases: %w", err)
		}
		resp.Body.Close()
		all = append(all, page...)
		next = nextLink(resp.Header.Get("Link"))
		first = false
	}
	return all, etag, nil
}

func parseRetry(resp *http.Response) time.Duration {
	if v := resp.Header.Get("Retry-After"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Second
		}
	}
	if v := resp.Header.Get("X-RateLimit-Reset"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			if d := time.Until(time.Unix(n, 0)); d > 0 {
				return d
			}
		}
	}
	return time.Minute
}

func nextLink(link string) string {
	for _, part := range strings.Split(link, ",") {
		if strings.Contains(part, `rel="next"`) {
			start, end := strings.Index(part, "<"), strings.Index(part, ">")
			if start >= 0 && end > start {
				return part[start+1 : end]
			}
		}
	}
	return ""
}

// NewEvent is an event produced by a watcher check.
type NewEvent struct {
	ExternalID string
	Type       string
	Subject    string
	Payload    map[string]any
	SourceURI  string
	OccurredAt time.Time
}

// Eligible reports whether release passes the watcher's draft/prerelease rule.
func Eligible(r Release, includePrereleases bool) bool {
	if r.Draft {
		return false
	}
	return includePrereleases || !r.Prerelease
}

// EventsFor compares fetched releases with the known stable and known-prerelease id sets. A prerelease that was already
// collected (include_prereleases=true) is still emitted once more when the same release id turns stable: promotions are
// new github.release.published events. Prereleases ignored by configuration are not recorded, so a later promotion is
// emitted as well. Multiple new releases are ordered oldest first.
func EventsFor(repo string, releases []Release, knownStable, knownPrerelease []int64, includePrereleases bool, now time.Time) ([]NewEvent, []int64, []int64) {
	stableSet := map[int64]bool{}
	for _, id := range knownStable {
		stableSet[id] = true
	}
	preSet := map[int64]bool{}
	for _, id := range knownPrerelease {
		if !stableSet[id] {
			preSet[id] = true
		}
	}
	var newly []Release
	for _, r := range releases {
		if r.Draft {
			continue
		}
		if r.Prerelease {
			if !includePrereleases {
				continue // not recorded: if it later turns stable it will be emitted then
			}
			if !preSet[r.ID] && !stableSet[r.ID] {
				newly = append(newly, r)
				preSet[r.ID] = true
			}
			continue
		}
		// Stable release: unknown stable ids are new, including ids that were previously collected as prereleases.
		if !stableSet[r.ID] {
			newly = append(newly, r)
			stableSet[r.ID] = true
			delete(preSet, r.ID)
		}
	}
	for i := 0; i < len(newly); i++ {
		for j := i + 1; j < len(newly); j++ {
			if releaseTime(newly[j]).Before(releaseTime(newly[i])) {
				newly[i], newly[j] = newly[j], newly[i]
			}
		}
	}
	out := make([]NewEvent, 0, len(newly))
	for _, r := range newly {
		occ := releaseTime(r)
		payload := map[string]any{
			"repository": repo,
			"tag":        r.TagName,
			"name":       r.Name,
			"url":        r.HTMLURL,
			"prerelease": r.Prerelease,
			"actor":      r.Author.Login,
		}
		out = append(out, NewEvent{ExternalID: fmt.Sprintf("release:%d", r.ID), Type: "github.release.published", Subject: r.TagName, Payload: payload, SourceURI: "https://github.com/" + repo, OccurredAt: occ})
	}
	// Rebuild both sets as fresh sorted slices so callers can persist them deterministically.
	newStable := make([]int64, 0, len(stableSet))
	for id := range stableSet {
		newStable = append(newStable, id)
	}
	newPre := make([]int64, 0, len(preSet))
	for id := range preSet {
		if !stableSet[id] {
			newPre = append(newPre, id)
		}
	}
	return out, newStable, newPre
}

func releaseTime(r Release) time.Time {
	if r.PublishedAt != nil && !r.PublishedAt.IsZero() {
		return r.PublishedAt.UTC()
	}
	if !r.CreatedAt.IsZero() {
		return r.CreatedAt.UTC()
	}
	return time.Now().UTC()
}

// Service carries watcher poll logic and event persistence hooks.
type Service struct {
	Store   *store.Store
	Client  *Client
	MaxWait time.Duration
	// EmitEvents persists the new events and the updated watcher state in one transaction (the worker layer supplies it).
	EmitEvents func(ctx context.Context, sourceID uuid.UUID, events []NewEvent, baseURI string, knownStable, knownPrerelease []int64, etag *string, checkedAt, next time.Time) error
}

// CheckResult summarizes one watcher poll.
type CheckResult struct {
	CheckedAt time.Time
	NewEvents int
	Watcher   store.WatcherRow
}

// CheckNow polls source's watcher once and persists events (through Emit when set) and updated status.
func (svc *Service) CheckNow(ctx context.Context, sourceID uuid.UUID) (CheckResult, error) {
	w, err := svc.Store.GetWatcher(ctx, sourceID)
	if err != nil {
		return CheckResult{}, err
	}
	now := time.Now().UTC()
	next := now.Add(time.Duration(w.IntervalSeconds) * time.Second)
	releases, etag, err := svc.Client.ListReleases(ctx, w.Config.Repository, deref(w.ETag))
	if err != nil {
		var rl *ErrRateLimited
		if errors.As(err, &rl) {
			delay := rl.RetryAfter
			if delay < time.Second {
				delay = time.Second
			}
			if delay > time.Duration(w.IntervalSeconds)*time.Second {
				delay = time.Duration(w.IntervalSeconds) * time.Second
			}
			msg := err.Error()
			_ = svc.Store.UpdateWatcherCheck(ctx, sourceID, w.KnownIDs, w.KnownPrereleaseIDs, w.ETag, now, now.Add(delay), &msg)
			updated, _ := svc.Store.GetWatcher(ctx, sourceID)
			return CheckResult{CheckedAt: now, Watcher: updated}, err
		}
		msg := err.Error()
		_ = svc.Store.UpdateWatcherCheck(ctx, sourceID, w.KnownIDs, w.KnownPrereleaseIDs, w.ETag, now, next, &msg)
		updated, _ := svc.Store.GetWatcher(ctx, sourceID)
		return CheckResult{CheckedAt: now, Watcher: updated}, err
	}
	var events []NewEvent
	known := w.KnownIDs
	knownPre := w.KnownPrereleaseIDs
	newETag := etag
	if newETag == "" {
		newETag = deref(w.ETag)
	}
	var etagPtr *string
	if newETag != "" {
		etagPtr = &newETag
	}
	if releases != nil {
		events, known, knownPre = EventsFor(w.Config.Repository, releases, known, knownPre, w.Config.IncludePrereleases, now)
	}
	if svc.EmitEvents != nil {
		if err := svc.EmitEvents(ctx, sourceID, events, "https://github.com/"+w.Config.Repository, known, knownPre, etagPtr, now, next); err != nil {
			return CheckResult{}, err
		}
	} else if err := svc.Store.UpdateWatcherCheck(ctx, sourceID, known, knownPre, etagPtr, now, next, nil); err != nil {
		return CheckResult{}, err
	}
	updated, _ := svc.Store.GetWatcher(ctx, sourceID)
	return CheckResult{CheckedAt: now, NewEvents: len(events), Watcher: updated}, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// BaselineKnown filters releases at watcher creation: historical eligible stable ids are known stable, and when
// include_prereleases is true historical prereleases are recorded as known prereleases so a later promotion still emits.
func BaselineKnown(releases []Release, includePrereleases bool) (stable []int64, prerelease []int64) {
	stable, prerelease = []int64{}, []int64{}
	for _, r := range releases {
		if r.Draft {
			continue
		}
		if r.Prerelease {
			if includePrereleases {
				prerelease = append(prerelease, r.ID)
			}
			continue
		}
		stable = append(stable, r.ID)
	}
	return stable, prerelease
}

// SweepDue checks every active watcher whose next_check_at is due.
func (svc *Service) SweepDue(ctx context.Context) (int, error) {
	due, err := svc.Store.ListDueWatchers(ctx, time.Now().UTC(), 100)
	if err != nil {
		return 0, err
	}
	checked := 0
	for _, w := range due {
		if _, err := svc.CheckNow(ctx, w.SourceID); err != nil {
			// transient GitHub failures are recorded on the watcher; continue with others.
			continue
		}
		checked++
	}
	return checked, nil
}
