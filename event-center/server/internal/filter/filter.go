// Package filter evaluates V0.1 structured subscription filters (type allowlist and actor exclusions only).
package filter

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// Filter is the stored structured whitelist filter.
type Filter struct {
	Types         []string `json:"types,omitempty"`
	ExcludeActors []string `json:"exclude_actors,omitempty"`
}

// Decision is one match result with ordered exclusion reasons for dispatch and preview parity.
type Decision struct {
	Matched bool
	Reasons []string
}

const (
	ReasonLegacyScope = "legacy_scope"
	ReasonType        = "type"
	ReasonActor       = "actor"
)

// Parse decodes a stored filter JSON.
func Parse(raw []byte) Filter {
	var f Filter
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &f)
	}
	return f
}

// Matches reports whether event type/actor passes the legacy exact filter. Empty type list matches every type;
// excluded actors are matched by exact login.
func (f Filter) Matches(eventType, actor string) bool {
	return f.Evaluate(eventType, actor).Matched
}

// Evaluate returns the old exact-match decision used by generic and watcher subscriptions. Actor exclusions are
// evaluated after the type allowlist.
func (f Filter) Evaluate(eventType, actor string) Decision {
	return f.evaluateExact(eventType, actor, nil)
}

var githubTypeSegment = regexp.MustCompile(`^[a-z0-9_]+$`)

// ValidateGitHubTypes rejects malformed wildcard patterns for GitHub webhook subscriptions. Accepted wildcards are
// exactly "*" or github.<event>.* with one valid event segment. Exact strings are kept as given so unknown future
// actions remain valid.
func ValidateGitHubTypes(types []string) error {
	for _, raw := range types {
		if raw == "*" {
			continue
		}
		if !strings.Contains(raw, "*") {
			continue
		}
		parts := strings.Split(raw, ".")
		if len(parts) == 3 && parts[0] == "github" && githubTypeSegment.MatchString(parts[1]) && parts[2] == "*" {
			continue
		}
		return fmt.Errorf("malformed wildcard type %q: wildcard must be * or github.<event>.* with one whole action segment", raw)
	}
	return nil
}

// MatchesGitHub evaluates a subscription on a GitHub webhook source. Current scope supports exact types, "*" and
// github.<event>.* terminal action wildcards. Legacy scopes keep the old exact filter semantics, intersect it with
// the receiver eligibility of that deployed version, and exclude draft-flagged release events. Actor exclusions run
// last.
func (f Filter) MatchesGitHub(scopeMode, eventType, actor string, draft bool) bool {
	return f.EvaluateGitHub(scopeMode, eventType, actor, draft).Matched
}

// EvaluateGitHub returns the dispatch decision and ordered exclusion reasons for a GitHub webhook subscription.
func (f Filter) EvaluateGitHub(scopeMode, eventType, actor string, draft bool) Decision {
	var reasons []string
	switch scopeMode {
	case "legacy_v1", "legacy_v2":
		if !legacyAllows(scopeMode, eventType) || (eventType == "github.release.published" && draft) {
			reasons = append(reasons, ReasonLegacyScope)
		}
		return f.evaluateExact(eventType, actor, reasons)
	default: // current
		if !f.patternTypeAllowed(eventType) {
			reasons = append(reasons, ReasonType)
		}
		if f.actorExcluded(actor) {
			reasons = append(reasons, ReasonActor)
		}
		return Decision{Matched: len(reasons) == 0, Reasons: reasons}
	}
}

func (f Filter) evaluateExact(eventType, actor string, reasons []string) Decision {
	if !f.exactTypeAllowed(eventType) {
		reasons = append(reasons, ReasonType)
	}
	if f.actorExcluded(actor) {
		reasons = append(reasons, ReasonActor)
	}
	return Decision{Matched: len(reasons) == 0, Reasons: reasons}
}

func (f Filter) exactTypeAllowed(eventType string) bool {
	if len(f.Types) == 0 {
		return true
	}
	for _, t := range f.Types {
		if t == eventType {
			return true
		}
	}
	return false
}

func (f Filter) patternTypeAllowed(eventType string) bool {
	if len(f.Types) == 0 {
		return true
	}
	for _, pattern := range f.Types {
		if matchGitHubPattern(pattern, eventType) {
			return true
		}
	}
	return false
}

func (f Filter) actorExcluded(actor string) bool {
	for _, a := range f.ExcludeActors {
		if a == actor {
			return true
		}
	}
	return false
}

func matchGitHubPattern(pattern, eventType string) bool {
	if pattern == "*" {
		return true
	}
	parts := strings.Split(pattern, ".")
	if len(parts) == 3 && parts[0] == "github" && githubTypeSegment.MatchString(parts[1]) && parts[2] == "*" {
		eventParts := strings.Split(eventType, ".")
		return len(eventParts) == 3 && eventParts[0] == "github" && eventParts[1] == parts[1] && eventParts[2] != ""
	}
	return pattern == eventType
}

var legacyScopeTypes = map[string]map[string]bool{
	"legacy_v1": {
		"github.issue.opened":                  true,
		"github.pull_request.opened":           true,
		"github.pull_request.ready_for_review": true,
		"github.pull_request.review_requested": true,
		"github.release.published":             true,
	},
	"legacy_v2": {
		"github.issue.opened":                  true,
		"github.pull_request.opened":           true,
		"github.pull_request.edited":           true,
		"github.pull_request.synchronize":      true,
		"github.pull_request.ready_for_review": true,
		"github.pull_request.review_requested": true,
		"github.release.published":             true,
	},
}

func legacyAllows(scopeMode, eventType string) bool {
	return legacyScopeTypes[scopeMode][eventType]
}
