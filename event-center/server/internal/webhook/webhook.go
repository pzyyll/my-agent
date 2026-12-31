// Package webhook verifies Generic and GitHub webhook requests and normalizes them to Event Center events.
package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Normalized is provider-independent event data ready for storage.
type Normalized struct {
	ExternalID string
	Type       string
	Subject    string
	Payload    map[string]any
	SourceURI  string
	OccurredAt time.Time
	Actor      string
}

// Ping reports a GitHub ping (connection verified, no event stored).
var Ping = errors.New("github ping")

var githubSegment = regexp.MustCompile(`^[a-z0-9_]+$`)

// VerifyGeneric checks Bearer or HMAC-SHA256 (X-Event-Center-Signature: sha256=<hex>) credentials.
func VerifyGeneric(h http.Header, body []byte, verificationType, secret string) bool {
	if verificationType == "bearer" {
		auth := h.Get("Authorization")
		const p = "Bearer "
		if !strings.HasPrefix(auth, p) {
			return false
		}
		return hmac.Equal([]byte(strings.TrimPrefix(auth, p)), []byte(secret))
	}
	sig := h.Get("X-Event-Center-Signature")
	if !strings.HasPrefix(sig, "sha256=") {
		return false
	}
	want := hmacSHA256(secret, body)
	return hmac.Equal([]byte(strings.TrimPrefix(sig, "sha256=")), []byte(want))
}

// VerifyGitHub checks X-Hub-Signature-256.
func VerifyGitHub(h http.Header, body []byte, secret string) bool {
	sig := h.Get("X-Hub-Signature-256")
	if !strings.HasPrefix(sig, "sha256=") {
		return false
	}
	want := hmacSHA256(secret, body)
	return hmac.Equal([]byte(strings.TrimPrefix(sig, "sha256=")), []byte(want))
}

func hmacSHA256(secret string, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write(body)
	return hex.EncodeToString(m.Sum(nil))
}

// NormalizeGeneric reads a generic JSON webhook: optional X-Event-Center-Event-Id, X-Event-Center-Type, JSON id/type/time.
func NormalizeGeneric(h http.Header, body []byte) (Normalized, error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return Normalized{}, fmt.Errorf("payload must be a JSON object: %w", err)
	}
	ext := strings.TrimSpace(h.Get("X-Event-Center-Event-Id"))
	if ext == "" {
		if v, ok := payload["id"].(string); ok {
			ext = strings.TrimSpace(v)
		}
	}
	if ext == "" {
		sum := sha256.Sum256(body)
		ext = "sha256:" + hex.EncodeToString(sum[:])
	}
	typ := strings.TrimSpace(h.Get("X-Event-Center-Type"))
	if typ == "" {
		if v, ok := payload["type"].(string); ok && strings.TrimSpace(v) != "" {
			typ = strings.TrimSpace(v)
		}
	}
	if typ == "" {
		typ = "generic.event"
	}
	occurred := time.Now().UTC()
	if v, ok := payload["time"].(string); ok {
		if t, err := time.Parse(time.RFC3339, v); err == nil {
			occurred = t.UTC()
		}
	}
	actor, _ := payload["actor"].(string)
	subject, _ := payload["subject"].(string)
	return Normalized{ExternalID: ext, Type: typ, Subject: subject, Payload: payload, SourceURI: "generic", OccurredAt: occurred, Actor: actor}, nil
}

// NormalizeGitHub maps a GitHub webhook delivery to a normalized event; Ping returns the Ping sentinel.
func NormalizeGitHub(eventType string, body []byte) (Normalized, error) {
	if eventType == "ping" {
		return Normalized{}, Ping
	}
	if !githubSegment.MatchString(eventType) {
		return Normalized{}, errors.New("invalid GitHub event type")
	}
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil {
		return Normalized{}, fmt.Errorf("invalid GitHub payload: %w", err)
	}
	if raw == nil {
		return Normalized{}, fmt.Errorf("invalid GitHub payload: expected a JSON object")
	}
	action := ""
	if v, ok := raw["action"]; ok {
		s, ok := v.(string)
		if !ok {
			return Normalized{}, fmt.Errorf("invalid GitHub action: expected a string")
		}
		if !githubSegment.MatchString(s) {
			return Normalized{}, errors.New("invalid GitHub action")
		}
		action = s
	}
	event := eventType
	if eventType == "issues" {
		event = "issue"
	}
	typ := "github." + event
	if action != "" {
		typ += "." + action
	}
	repo, _ := raw["repository"].(map[string]any)
	fullName, _ := repo["full_name"].(string)
	htmlURL, _ := repo["html_url"].(string)
	if fullName == "" {
		fullName = htmlURLToRepo(htmlURL)
	}
	sender, _ := raw["sender"].(map[string]any)
	actor, _ := sender["login"].(string)
	now := time.Now().UTC()
	genericPayload := map[string]any{"repository": fullName, "actor": actor}
	if action != "" {
		genericPayload["action"] = action
	}
	if eventType == "release" {
		// Legacy filters inspect payload.draft, so every release summary must carry the boolean.
		genericPayload["draft"] = false
	}
	base := Normalized{Type: typ, Payload: genericPayload, SourceURI: "https://github.com/" + fullName, OccurredAt: now, Actor: actor}
	if base.SourceURI == "https://github.com/" {
		base.SourceURI = "https://github.com"
	}
	setTimes := func(obj map[string]any) time.Time {
		for _, k := range []string{"published_at", "created_at", "updated_at"} {
			if v, ok := obj[k].(string); ok && v != "" {
				if t, err := time.Parse(time.RFC3339, v); err == nil {
					return t.UTC()
				}
			}
		}
		return now
	}
	switch eventType {
	case "issues":
		issue, ok := raw["issue"].(map[string]any)
		if !ok {
			return base, nil
		}
		num := number(issue["number"])
		title, _ := issue["title"].(string)
		url, _ := issue["html_url"].(string)
		base.Subject = fmt.Sprintf("issue/%d", num)
		base.OccurredAt = setTimes(issue)
		base.Payload = map[string]any{"repository": fullName, "number": num, "title": title, "actor": actor, "url": url, "issue_id": number(issue["id"])}
		if action != "" {
			base.Payload["action"] = action
		}
		return base, nil
	case "pull_request":
		pr, ok := raw["pull_request"].(map[string]any)
		if !ok {
			return base, nil
		}
		num := number(pr["number"])
		title, _ := pr["title"].(string)
		url, _ := pr["html_url"].(string)
		base.Subject = fmt.Sprintf("pull/%d", num)
		if action == "opened" {
			base.OccurredAt = setTimes(pr)
		} else {
			// Update actions describe a change to an existing pull request, so its creation time is not when this
			// action happened. GitHub has no event timestamp in the payload; updated_at is the closest value.
			base.OccurredAt = updatedTime(pr, now)
		}
		reqReviewer := ""
		if rr, ok := raw["requested_reviewer"].(map[string]any); ok {
			reqReviewer, _ = rr["login"].(string)
		}
		base.Payload = map[string]any{"repository": fullName, "number": num, "title": title, "actor": actor, "url": url}
		if action != "" {
			base.Payload["action"] = action
		}
		if reqReviewer != "" {
			base.Payload["reviewer"] = reqReviewer
		}
		return base, nil
	case "workflow_run":
		run, ok := raw["workflow_run"].(map[string]any)
		if !ok { return base, nil }
		base.Subject = fmt.Sprintf("workflow-run/%d", number(run["run_number"]))
		base.OccurredAt = setTimes(run)
		base.Payload = map[string]any{"repository": fullName, "actor": actor, "action": action, "run_id": number(run["id"]), "workflow_id": number(run["workflow_id"]), "workflow_name": run["name"], "run_number": number(run["run_number"]), "run_attempt": number(run["run_attempt"]), "event": run["event"], "status": run["status"], "conclusion": run["conclusion"], "html_url": run["html_url"], "head_branch": run["head_branch"], "head_sha": run["head_sha"], "path": run["path"], "display_title": run["display_title"]}
		return base, nil
	case "release":
		rel, ok := raw["release"].(map[string]any)
		if !ok {
			return base, nil
		}
		tag, _ := rel["tag_name"].(string)
		name, _ := rel["name"].(string)
		url, _ := rel["html_url"].(string)
		pre, _ := rel["prerelease"].(bool)
		draft, _ := rel["draft"].(bool)
		base.Subject = tag
		base.OccurredAt = setTimes(rel)
		base.Payload = map[string]any{"repository": fullName, "tag": tag, "name": name, "url": url, "prerelease": pre, "draft": draft, "actor": actor}
		if action != "" {
			base.Payload["action"] = action
		}
		return base, nil
	default:
		return base, nil
	}
}

// updatedTime returns the object's updated_at when it parses, otherwise fallback.
func updatedTime(obj map[string]any, fallback time.Time) time.Time {
	if v, ok := obj["updated_at"].(string); ok && v != "" {
		if t, err := time.Parse(time.RFC3339, v); err == nil {
			return t.UTC()
		}
	}
	return fallback
}

func number(v any) int64 {
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int:
		return int64(n)
	case int64:
		return n
	case json.Number:
		i, _ := n.Int64()
		return i
	case string:
		i, _ := strconv.ParseInt(n, 10, 64)
		return i
	default:
		return 0
	}
}

func htmlURLToRepo(u string) string {
	const prefix = "https://github.com/"
	if strings.HasPrefix(u, prefix) {
		return strings.TrimSuffix(strings.TrimPrefix(u, prefix), "/")
	}
	return ""
}
