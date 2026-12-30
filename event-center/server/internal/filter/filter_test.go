package filter

import "testing"

func TestValidateGitHubTypes(t *testing.T) {
	valid := [][]string{
		nil,
		{},
		{"*"},
		{"github.pull_request.*"},
		{"github.issue.*"},
		{"github.pull_request.labeled"},
		{"github.push"},
		{"github.pull_request.opened", "github.pull_request.*", "github.issue.opened"},
	}
	for _, types := range valid {
		if err := ValidateGitHubTypes(types); err != nil {
			t.Errorf("ValidateGitHubTypes(%v) = %v, want nil", types, err)
		}
	}
	invalid := [][]string{
		{"github.pull_request.*.edited"},
		{"github.*.opened"},
		{"github.pull*.opened"},
		{"github.pull_request.open*"},
		{"github.pull_request.**"},
		{"github.pull_request.*.*"},
		{"github..*"},
		{"github.*"},
		{"foo.*"},
		{"github.pull_request.opened.*"},
	}
	for _, types := range invalid {
		if err := ValidateGitHubTypes(types); err == nil {
			t.Errorf("ValidateGitHubTypes(%v) = nil, want malformed wildcard error", types)
		}
	}
}

func TestMatchesGitHubCurrentWildcards(t *testing.T) {
	pattern := Filter{Types: []string{"github.pull_request.*"}}
	for _, typ := range []string{"github.pull_request.opened", "github.pull_request.edited", "github.pull_request.labeled"} {
		if !pattern.MatchesGitHub("current", typ, "alice", false) {
			t.Errorf("pattern did not match %q", typ)
		}
	}
	for _, typ := range []string{"github.pull_request_review.submitted", "github.pull_request", "github.pull_request.a.b", "github.issue.opened", "github.push"} {
		if pattern.MatchesGitHub("current", typ, "alice", false) {
			t.Errorf("pattern unexpectedly matched %q", typ)
		}
	}
	star := Filter{Types: []string{"*"}}
	for _, typ := range []string{"github.push", "github.issue.opened", "github.pull_request.labeled", "generic.event"} {
		if !star.MatchesGitHub("current", typ, "alice", false) {
			t.Errorf("star did not match %q", typ)
		}
	}
	exact := Filter{Types: []string{"github.pull_request.labeled", "github.push"}}
	if !exact.MatchesGitHub("current", "github.pull_request.labeled", "alice", false) || !exact.MatchesGitHub("current", "github.push", "alice", false) {
		t.Error("exact unknown action did not match")
	}
	if exact.MatchesGitHub("current", "github.pull_request.opened", "alice", false) {
		t.Error("exact filter unexpectedly matched an unlisted action")
	}
}

func TestMatchesGitHubCurrentEmptyAndActors(t *testing.T) {
	all := Filter{}
	for _, typ := range []string{"github.push", "github.issue.opened", "github.release.published"} {
		if !all.MatchesGitHub("current", typ, "alice", false) {
			t.Errorf("empty filter did not match %q", typ)
		}
	}
	if !all.MatchesGitHub("current", "github.release.published", "alice", true) {
		t.Error("current scope must deliver draft-flagged release events")
	}
	excluded := Filter{Types: []string{"github.pull_request.*"}, ExcludeActors: []string{"dependabot[bot]"}}
	if excluded.MatchesGitHub("current", "github.pull_request.labeled", "dependabot[bot]", false) {
		t.Error("excluded actor matched")
	}
	if !excluded.MatchesGitHub("current", "github.pull_request.labeled", "alice", false) {
		t.Error("non-excluded actor did not match")
	}
}

func TestMatchesGitHubLegacyScopes(t *testing.T) {
	all := Filter{}
	v1Allowed := []string{
		"github.issue.opened",
		"github.pull_request.opened",
		"github.pull_request.ready_for_review",
		"github.pull_request.review_requested",
	}
	for _, typ := range v1Allowed {
		if !all.MatchesGitHub("legacy_v1", typ, "alice", false) {
			t.Errorf("legacy_v1 all-scope did not match %q", typ)
		}
		if !all.MatchesGitHub("legacy_v2", typ, "alice", false) {
			t.Errorf("legacy_v2 all-scope did not match %q", typ)
		}
	}
	if !all.MatchesGitHub("legacy_v1", "github.release.published", "alice", false) {
		t.Error("legacy_v1 all-scope did not match non-draft release")
	}
	if all.MatchesGitHub("legacy_v1", "github.release.published", "alice", true) || all.MatchesGitHub("legacy_v2", "github.release.published", "alice", true) {
		t.Error("legacy scope must exclude draft-flagged release events")
	}
	for _, typ := range []string{"github.pull_request.edited", "github.pull_request.synchronize", "github.pull_request.labeled", "github.issue.closed", "github.push"} {
		if all.MatchesGitHub("legacy_v1", typ, "alice", false) {
			t.Errorf("legacy_v1 all-scope unexpectedly matched %q", typ)
		}
	}
	if !all.MatchesGitHub("legacy_v2", "github.pull_request.edited", "alice", false) || !all.MatchesGitHub("legacy_v2", "github.pull_request.synchronize", "alice", false) {
		t.Error("legacy_v2 all-scope must include edited and synchronize")
	}
	if all.MatchesGitHub("legacy_v2", "github.pull_request.labeled", "alice", false) {
		t.Error("legacy_v2 all-scope unexpectedly matched future action")
	}

	empty := Filter{Types: []string{}}
	if !empty.MatchesGitHub("legacy_v1", "github.issue.opened", "alice", false) {
		t.Error("explicit empty types must match within legacy scope")
	}
	if empty.MatchesGitHub("legacy_v1", "github.pull_request.edited", "alice", false) {
		t.Error("explicit empty types escaped legacy_v1 scope")
	}

	explicitV1Edit := Filter{Types: []string{"github.pull_request.edited"}}
	if explicitV1Edit.MatchesGitHub("legacy_v1", "github.pull_request.edited", "alice", false) {
		t.Error("legacy_v1 explicit old filter must not match edited")
	}
	if !explicitV1Edit.MatchesGitHub("legacy_v2", "github.pull_request.edited", "alice", false) {
		t.Error("legacy_v2 explicit exact filter should match edited")
	}

	for _, wildcard := range []Filter{{Types: []string{"github.pull_request.*"}}, {Types: []string{"*"}}} {
		if wildcard.MatchesGitHub("legacy_v1", "github.pull_request.opened", "alice", false) {
			t.Errorf("legacy_v1 treated inert wildcard %v as active", wildcard.Types)
		}
		if wildcard.MatchesGitHub("legacy_v2", "github.pull_request.edited", "alice", false) {
			t.Errorf("legacy_v2 treated inert wildcard %v as active", wildcard.Types)
		}
	}

	excluded := Filter{Types: []string{"github.issue.opened"}, ExcludeActors: []string{"bot"}}
	if excluded.MatchesGitHub("legacy_v1", "github.issue.opened", "bot", false) {
		t.Error("legacy actor exclusion did not apply")
	}
}

func TestOldMatchesKeepsExactSemantics(t *testing.T) {
	star := Filter{Types: []string{"*"}}
	if star.Matches("deploy.finished", "alice") || !star.Matches("*", "alice") {
		t.Error("old matcher changed literal * semantics")
	}
	pattern := Filter{Types: []string{"github.pull_request.*"}}
	if pattern.Matches("github.pull_request.opened", "alice") || !pattern.Matches("github.pull_request.*", "alice") {
		t.Error("old matcher changed literal pattern semantics")
	}
}

func TestEvaluateGitHubReasons(t *testing.T) {
	legacy := Filter{Types: []string{"github.pull_request.opened"}, ExcludeActors: []string{"bot"}}
	decision := legacy.EvaluateGitHub("legacy_v1", "github.pull_request.edited", "bot", false)
	if decision.Matched {
		t.Fatal("legacy_v1 edited event unexpectedly matched")
	}
	want := []string{ReasonLegacyScope, ReasonType, ReasonActor}
	if len(decision.Reasons) != len(want) {
		t.Fatalf("reasons = %v, want %v", decision.Reasons, want)
	}
	for i := range want {
		if decision.Reasons[i] != want[i] {
			t.Fatalf("reasons = %v, want %v", decision.Reasons, want)
		}
	}

	current := Filter{Types: []string{"github.pull_request.*"}, ExcludeActors: []string{"bot"}}
	decision = current.EvaluateGitHub("current", "github.pull_request.a.b", "bot", false)
	if decision.Matched {
		t.Fatal("current multi-segment suffix unexpectedly matched")
	}
	if len(decision.Reasons) != 2 || decision.Reasons[0] != ReasonType || decision.Reasons[1] != ReasonActor {
		t.Fatalf("current reasons = %v, want [type actor]", decision.Reasons)
	}
	if d := current.EvaluateGitHub("current", "github.pull_request.labeled", "alice", false); !d.Matched || len(d.Reasons) != 0 {
		t.Fatalf("matching decision = %+v, want clean match", d)
	}

	draft := Filter{}
	decision = draft.EvaluateGitHub("legacy_v2", "github.release.published", "alice", true)
	if decision.Matched || len(decision.Reasons) != 1 || decision.Reasons[0] != ReasonLegacyScope {
		t.Fatalf("legacy draft reasons = %v, want [legacy_scope]", decision.Reasons)
	}
}
