package filter

import (
	"strings"
	"testing"
)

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

func TestConditionsMatchValuesAndTypedComparison(t *testing.T) {
	f := Parse([]byte(`{"types":["generic.event"],"conditions":[{"field":"conclusion","operator":"in","values":["failure","cancelled"]},{"field":"run_attempt","operator":"in","values":[1]}]}`))
	summary := func(conclusion any, attempt any) map[string]any {
		m := map[string]any{}
		if conclusion != nil {
			m["conclusion"] = conclusion
		}
		if attempt != nil {
			m["run_attempt"] = attempt
		}
		return m
	}
	if !f.MatchesEvent("generic.event", "alice", summary("failure", float64(1))) {
		t.Error("first listed value did not match")
	}
	if !f.MatchesEvent("generic.event", "alice", summary("cancelled", float64(1))) {
		t.Error("second listed value did not match (values must be OR)")
	}
	if f.MatchesEvent("generic.event", "alice", summary("success", float64(1))) {
		t.Error("unlisted value matched")
	}
	if f.MatchesEvent("generic.event", "alice", summary("failure", float64(2))) {
		t.Error("failing second condition matched (conditions must be AND)")
	}
	if f.MatchesEvent("generic.event", "alice", summary("failure", nil)) {
		t.Error("missing second attribute matched")
	}
	if f.MatchesEvent("generic.event", "alice", summary("Failure", float64(1))) {
		t.Error("string match must be exact case")
	}
	if f.MatchesEvent("generic.event", "alice", summary("failure", "1")) {
		t.Error("string attribute must not match numeric condition value")
	}
	if f.MatchesEvent("generic.event", "alice", summary("failure", true)) {
		t.Error("boolean attribute must not match numeric condition value")
	}
	if f.MatchesEvent("generic.event", "alice", summary("failure", float64(1.5))) {
		t.Error("fractional attribute must not match integer condition value")
	}

	number := Parse([]byte(`{"conditions":[{"field":"count","operator":"in","values":[1]}]}`))
	if !number.MatchesEvent("x", "", map[string]any{"count": float64(1)}) {
		t.Error("number 1 did not match numeric 1")
	}
	for name, value := range map[string]any{"string": "1", "bool": true, "null": nil, "fraction": 1.5, "object": map[string]any{}, "array": []any{1.0}} {
		if number.MatchesEvent("x", "", map[string]any{"count": value}) {
			t.Errorf("%s attribute unexpectedly matched numeric condition", name)
		}
	}
	stringy := Parse([]byte(`{"conditions":[{"field":"count","operator":"in","values":["1"]}]}`))
	if stringy.MatchesEvent("x", "", map[string]any{"count": float64(1)}) {
		t.Error("number attribute must not match string condition value")
	}
	if !stringy.MatchesEvent("x", "", map[string]any{"count": "1"}) {
		t.Error("string attribute did not match string condition value")
	}
	boolean := Parse([]byte(`{"conditions":[{"field":"ok","operator":"in","values":[true]}]}`))
	if !boolean.MatchesEvent("x", "", map[string]any{"ok": true}) {
		t.Error("boolean true did not match")
	}
	for name, value := range map[string]any{"string": "true", "number": float64(1), "false": false} {
		if boolean.MatchesEvent("x", "", map[string]any{"ok": value}) {
			t.Errorf("%s attribute unexpectedly matched boolean true", name)
		}
	}
	maxInt := Parse([]byte(`{"conditions":[{"field":"big","operator":"in","values":[9007199254740991]}]}`))
	if !maxInt.MatchesEvent("x", "", map[string]any{"big": float64(9007199254740991)}) {
		t.Error("maximum safe integer did not match")
	}
	if maxInt.MatchesEvent("x", "", map[string]any{"big": float64(9007199254740990)}) {
		t.Error("different integer matched")
	}
}

func TestConditionsUseLiteralTopLevelKeysAndMissingNoMatch(t *testing.T) {
	f := Parse([]byte(`{"conditions":[{"field":"conclusion","operator":"in","values":["failure"]},{"field":"draft","operator":"in","values":[true]}]}`))
	if !f.MatchesEvent("x", "", map[string]any{"conclusion": "failure", "draft": true}) {
		t.Error("literal top-level attributes did not match")
	}
	if f.MatchesEvent("x", "", map[string]any{"conclusion": "failure", "draft": false}) {
		t.Error("false did not fail boolean condition")
	}
	if f.MatchesEvent("x", "", map[string]any{"conclusion": "failure"}) {
		t.Error("missing attribute matched")
	}
	if f.MatchesEvent("x", "", map[string]any{"conclusion": "failure", "draft": nil}) {
		t.Error("null attribute matched")
	}
	if f.MatchesEvent("x", "", map[string]any{"conclusion": "failure", "draft": map[string]any{"value": true}}) {
		t.Error("object attribute matched")
	}
	if f.MatchesEvent("x", "", map[string]any{"conclusion": "failure", "draft": []any{true}}) {
		t.Error("array attribute matched")
	}
	if f.MatchesEvent("x", "", nil) {
		t.Error("nil summary matched conditions")
	}
	composite := Parse([]byte(`{"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`))
	if composite.MatchesEvent("x", "", map[string]any{"nested": map[string]any{"conclusion": "failure"}}) {
		t.Error("nested attribute matched non-literal key")
	}
	empty := Parse([]byte(`{"conditions":[]}`))
	if !empty.MatchesEvent("x", "alice", nil) {
		t.Error("empty conditions must impose no restriction")
	}
	missing := Parse([]byte(`{}`))
	if !missing.MatchesEvent("x", "alice", nil) {
		t.Error("missing conditions must impose no restriction")
	}
}

func TestConditionsPreserveExistingRulesAndReasons(t *testing.T) {
	current := Parse([]byte(`{"types":["github.pull_request.*"],"exclude_actors":["bot"],"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`))
	decision := current.EvaluateGitHubEvent("current", "github.pull_request.opened", "alice", false, map[string]any{"conclusion": "failure"})
	if !decision.Matched || len(decision.Reasons) != 0 {
		t.Fatalf("matching decision = %+v, want clean match", decision)
	}
	decision = current.EvaluateGitHubEvent("current", "github.issue.opened", "bot", false, map[string]any{"conclusion": "success"})
	want := []string{ReasonType, ReasonActor, ReasonCondition}
	if decision.Matched || len(decision.Reasons) != len(want) {
		t.Fatalf("reasons = %v, want %v", decision.Reasons, want)
	}
	for i := range want {
		if decision.Reasons[i] != want[i] {
			t.Fatalf("reasons = %v, want %v", decision.Reasons, want)
		}
	}
	// One condition reason only, without field names or values.
	multi := Parse([]byte(`{"conditions":[{"field":"conclusion","operator":"in","values":["failure"]},{"field":"workflow_name","operator":"in","values":["Secret Workflow"]}]}`))
	decision = multi.EvaluateEvent("x", "", map[string]any{"conclusion": "success", "workflow_name": "Other"})
	if decision.Matched || len(decision.Reasons) != 1 || decision.Reasons[0] != ReasonCondition {
		t.Fatalf("multi-condition reasons = %v, want single condition reason", decision.Reasons)
	}

	legacy := Parse([]byte(`{"types":["github.pull_request.opened"],"exclude_actors":["bot"],"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`))
	decision = legacy.EvaluateGitHubEvent("legacy_v1", "github.pull_request.opened", "alice", false, map[string]any{"conclusion": "success"})
	if decision.Matched || len(decision.Reasons) != 1 || decision.Reasons[0] != ReasonCondition {
		t.Fatalf("legacy condition reasons = %v, want [condition]", decision.Reasons)
	}
	decision = legacy.EvaluateGitHubEvent("legacy_v1", "github.pull_request.edited", "alice", false, map[string]any{"conclusion": "failure"})
	if decision.Matched || len(decision.Reasons) != 2 || decision.Reasons[0] != ReasonLegacyScope || decision.Reasons[1] != ReasonType {
		t.Fatalf("legacy scope reason lost: %+v", decision)
	}
	if legacy.MatchesGitHub("legacy_v1", "github.pull_request.opened", "alice", false) {
		t.Error("old MatchesGitHub without a summary must not ignore conditions")
	}
	if current.MatchesGitHubEvent("current", "github.pull_request.opened", "alice", false, map[string]any{"conclusion": "failure"}) != true {
		t.Error("MachtesGitHubEvent mismatch")
	}
	if current.Matches("github.pull_request.opened", "alice") {
		t.Error("old Matches must not ignore conditions")
	}
	generic := Parse([]byte(`{"types":["deploy.finished"],"exclude_actors":["bot"],"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`))
	if !generic.MatchesEvent("deploy.finished", "alice", map[string]any{"conclusion": "failure"}) {
		t.Error("MatchesEvent did not match exact type, actor and condition")
	}
	if generic.MatchesEvent("deploy.finished", "bot", map[string]any{"conclusion": "failure"}) {
		t.Error("MatchesEvent ignored actor exclusion")
	}
	if generic.MatchesEvent("deploy.finished", "alice", map[string]any{"conclusion": "success"}) {
		t.Error("MatchesEvent ignored condition")
	}
}

func TestValidateRawConditions(t *testing.T) {
	longField := strings.Repeat("a", 65)
	longString := strings.Repeat("x", 257)
	longStringOK := strings.Repeat("x", 256)
	unicodeOK := strings.Repeat("界", 256)
	unicodeTooLong := strings.Repeat("界", 257)
	manyConditions := make([]string, 17)
	for i := range manyConditions {
		manyConditions[i] = `{"field":"f","operator":"in","values":["v"]}`
	}
	manyValues := make([]string, 33)
	for i := range manyValues {
		manyValues[i] = `1`
	}
	sixteenConditions := make([]string, 16)
	for i := range sixteenConditions {
		sixteenConditions[i] = `{"field":"f","operator":"in","values":["v"]}`
	}
	thirtyTwoValues := make([]string, 32)
	for i := range thirtyTwoValues {
		thirtyTwoValues[i] = `1`
	}
	valid := []string{
		`{}`,
		`{"types":["a"],"conditions":[]}`,
		`{"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`,
		`{"conditions":[{"field":"Conclusion_2","operator":"in","values":["Failure","ok",true,false,0,-1,9007199254740991,-9007199254740991]}]}`,
		`{"conditions":[{"field":"s","operator":"in","values":["` + longStringOK + `"]}]}`,
		`{"conditions":[{"field":"s","operator":"in","values":["` + unicodeOK + `"]}]}`,
		`{"conditions":[` + strings.Join(sixteenConditions, ",") + `]}`,
		`{"conditions":[{"field":"n","operator":"in","values":[` + strings.Join(thirtyTwoValues, ",") + `]}]}`,
	}
	for _, raw := range valid {
		if err := ValidateRaw([]byte(raw)); err != nil {
			t.Errorf("ValidateRaw(%s) = %v, want nil", raw, err)
		}
	}
	invalid := []string{
		`{"conditions":null}`,
		`{"conditions":{}}`,
		`{"conditions":"x"}`,
		`{"conditions":[` + strings.Join(manyConditions, ",") + `]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[` + strings.Join(manyValues, ",") + `]}]}`,
		`{"conditions":["x"]}`,
		`{"conditions":[{"operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"a","values":["v"]}]}`,
		`{"conditions":[{"field":"a","operator":"in"}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":["v"],"extra":1}]}`,
		`{"conditions":[{"field":"a","operator":"equals","values":["v"]}]}`,
		`{"conditions":[{"field":"a","operator":"IN","values":["v"]}]}`,
		`{"conditions":[{"field":1,"operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"","operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"` + longField + `","operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"a.b","operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"a-b","operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"a b","operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"字段","operator":"in","values":["v"]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":null}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":{}}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[""]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":["` + longString + `"]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":["` + unicodeTooLong + `"]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[null]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[["x"]]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[{"x":1}]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[1.5]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[9007199254740992]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[-9007199254740992]}]}`,
		`{"conditions":[{"field":"a","operator":"in","values":[1e20]}]}`,
	}
	for _, raw := range invalid {
		if err := ValidateRaw([]byte(raw)); err == nil {
			t.Errorf("ValidateRaw(%s) = nil, want validation error", raw)
		}
	}
}
