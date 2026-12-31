// Package filter evaluates structured subscription filters: type allowlists or event rules, actor exclusions and
// summary conditions.
package filter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Filter is the stored structured whitelist filter.
type Filter struct {
	Types         []string    `json:"types,omitempty"`
	ExcludeActors []string    `json:"exclude_actors,omitempty"`
	Conditions    []Condition `json:"conditions,omitempty"`
	Rules         []Rule      `json:"rules,omitempty"`
}

// Rule is one event rule of a subscription filter: one event type and every listed condition. Rules are OR
// alternatives.
type Rule struct {
	Type       string      `json:"type"`
	Conditions []Condition `json:"conditions,omitempty"`
}

// Condition matches one literal top-level summary attribute against any listed JSON-typed value.
type Condition struct {
	Field    string `json:"field"`
	Operator string `json:"operator"`
	Values   []any  `json:"values"`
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
	ReasonCondition   = "condition"
)

const (
	MaxConditions           = 16
	MaxRules                = 64
	MaxConditionValues      = 32
	MaxConditionStringRunes = 256
	maxSafeInteger          = int64(1<<53 - 1)
)

var conditionFieldPattern = regexp.MustCompile(`^[A-Za-z0-9_]{1,64}$`)

// ValidateRaw validates the event rules and conditions of a filter JSON document before it is stored. Older
// filters without rules and conditions stay valid. Missing or empty conditions are valid. Each condition must
// contain exactly field, operator "in" and 1-32 values; values must be strings of 1-256 characters, booleans or
// safe integers. A rules filter must contain 1-64 rules, each with one non-empty string type and optional
// conditions, and cannot be combined with top-level types or conditions even when those arrays are empty. Legacy
// rules with a types array are rejected.
func ValidateRaw(raw []byte) error {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil || top == nil {
		return fmt.Errorf("filter must be a JSON object")
	}
	if rulesRaw, ok := top["rules"]; ok {
		if _, exists := top["types"]; exists {
			return fmt.Errorf("rules cannot be combined with top-level types")
		}
		if _, exists := top["conditions"]; exists {
			return fmt.Errorf("rules cannot be combined with top-level conditions")
		}
		return validateRulesRaw(rulesRaw)
	}
	conditionsRaw, ok := top["conditions"]
	if !ok {
		return nil
	}
	return validateConditionsRaw(conditionsRaw)
}

func validateConditionsRaw(conditionsRaw json.RawMessage) error {
	if !hasJSONPrefix(conditionsRaw, '[') {
		return fmt.Errorf("conditions must be an array")
	}
	var items []json.RawMessage
	if err := json.Unmarshal(conditionsRaw, &items); err != nil {
		return fmt.Errorf("conditions must be an array")
	}
	if len(items) > MaxConditions {
		return fmt.Errorf("at most %d conditions are allowed", MaxConditions)
	}
	for i, item := range items {
		if err := validateCondition(item); err != nil {
			return fmt.Errorf("conditions[%d]: %w", i, err)
		}
	}
	return nil
}

func validateRulesRaw(rulesRaw json.RawMessage) error {
	if !hasJSONPrefix(rulesRaw, '[') {
		return fmt.Errorf("rules must be an array")
	}
	var items []json.RawMessage
	if err := json.Unmarshal(rulesRaw, &items); err != nil {
		return fmt.Errorf("rules must be an array")
	}
	if len(items) < 1 || len(items) > MaxRules {
		return fmt.Errorf("rules must contain 1-%d entries", MaxRules)
	}
	for i, item := range items {
		if err := validateRule(item); err != nil {
			return fmt.Errorf("rules[%d]: %w", i, err)
		}
	}
	return nil
}

func validateRule(raw json.RawMessage) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return fmt.Errorf("rule must be an object")
	}
	for key := range fields {
		switch key {
		case "type", "conditions":
		default:
			return fmt.Errorf("unexpected rule property %q", key)
		}
	}
	typeRaw, ok := fields["type"]
	if !ok {
		return fmt.Errorf("type is required")
	}
	trimmed := bytes.TrimSpace(typeRaw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return fmt.Errorf("type must be a string")
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return fmt.Errorf("type must be a string")
	}
	if value == "" {
		return fmt.Errorf("type must not be empty")
	}
	conditionsRaw, ok := fields["conditions"]
	if !ok {
		return nil
	}
	return validateConditionsRaw(conditionsRaw)
}

func validateCondition(raw json.RawMessage) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return fmt.Errorf("condition must be an object")
	}
	for key := range fields {
		switch key {
		case "field", "operator", "values":
		default:
			return fmt.Errorf("unexpected condition property %q", key)
		}
	}
	fieldRaw, ok := fields["field"]
	if !ok {
		return fmt.Errorf("field is required")
	}
	var field string
	if err := json.Unmarshal(fieldRaw, &field); err != nil {
		return fmt.Errorf("field must be a string")
	}
	if !conditionFieldPattern.MatchString(field) {
		return fmt.Errorf("field must be 1-64 ASCII letters, digits or underscores")
	}
	operatorRaw, ok := fields["operator"]
	if !ok {
		return fmt.Errorf("operator is required")
	}
	var operator string
	if err := json.Unmarshal(operatorRaw, &operator); err != nil {
		return fmt.Errorf("operator must be a string")
	}
	if operator != "in" {
		return fmt.Errorf("operator must be %q", "in")
	}
	valuesRaw, ok := fields["values"]
	if !ok {
		return fmt.Errorf("values is required")
	}
	if !hasJSONPrefix(valuesRaw, '[') {
		return fmt.Errorf("values must be an array")
	}
	var values []json.RawMessage
	if err := json.Unmarshal(valuesRaw, &values); err != nil {
		return fmt.Errorf("values must be an array")
	}
	if len(values) < 1 || len(values) > MaxConditionValues {
		return fmt.Errorf("values must contain 1-%d entries", MaxConditionValues)
	}
	for _, value := range values {
		if err := validateConditionValue(value); err != nil {
			return err
		}
	}
	return nil
}

func validateConditionValue(raw json.RawMessage) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return fmt.Errorf("value is invalid")
	}
	switch trimmed[0] {
	case '"':
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return fmt.Errorf("string value is invalid")
		}
		n := utf8.RuneCountInString(s)
		if n < 1 || n > MaxConditionStringRunes {
			return fmt.Errorf("string value must be 1-%d characters", MaxConditionStringRunes)
		}
		return nil
	case 't', 'f':
		var b bool
		if err := json.Unmarshal(trimmed, &b); err != nil {
			return fmt.Errorf("boolean value is invalid")
		}
		return nil
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		var number json.Number
		if err := json.Unmarshal(trimmed, &number); err != nil {
			return fmt.Errorf("integer value is invalid")
		}
		rat, ok := new(big.Rat).SetString(number.String())
		if !ok || !rat.IsInt() {
			return fmt.Errorf("value must be a string, boolean or safe integer")
		}
		limit := big.NewInt(maxSafeInteger)
		if new(big.Int).Abs(rat.Num()).Cmp(limit) > 0 {
			return fmt.Errorf("integer value must be between -%d and %d", maxSafeInteger, maxSafeInteger)
		}
		return nil
	default:
		return fmt.Errorf("value must be a string, boolean or safe integer")
	}
}

func hasJSONPrefix(raw json.RawMessage, first byte) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == first
}

// Parse decodes a stored filter JSON. A filter that declares a rules property always takes the rules path, even
// when the rules value is empty or malformed, so broken or legacy stored rules never widen to the top-level
// allowlist.
func Parse(raw []byte) Filter {
	var f Filter
	if len(raw) == 0 {
		return f
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil || top == nil {
		return f
	}
	var legacy struct {
		Types         []string    `json:"types"`
		ExcludeActors []string    `json:"exclude_actors"`
		Conditions    []Condition `json:"conditions"`
	}
	_ = json.Unmarshal(raw, &legacy)
	f.Types = legacy.Types
	f.ExcludeActors = legacy.ExcludeActors
	f.Conditions = legacy.Conditions
	if rulesRaw, ok := top["rules"]; ok {
		f.Rules = []Rule{}
		var rules []Rule
		if err := json.Unmarshal(rulesRaw, &rules); err == nil && len(rules) > 0 {
			f.Rules = rules
		}
	}
	return f
}

// Matches reports whether event type/actor passes the legacy exact filter without a summary. A filter with
// conditions or conditional rules never matches here because missing attributes do not match.
func (f Filter) Matches(eventType, actor string) bool {
	return f.Evaluate(eventType, actor).Matched
}

// Evaluate returns the old exact-match decision used by generic and watcher subscriptions without a summary.
// Actor exclusions are evaluated after the type allowlist.
func (f Filter) Evaluate(eventType, actor string) Decision {
	return f.evaluateExact(eventType, actor, nil, nil)
}

// MatchesEvent reports whether event type, actor and saved summary pass the exact-match filter.
func (f Filter) MatchesEvent(eventType, actor string, summary map[string]any) bool {
	return f.EvaluateEvent(eventType, actor, summary).Matched
}

// EvaluateEvent returns the exact-match decision used by generic and watcher subscriptions against a saved summary.
// Actor exclusions are evaluated after the type allowlist and before conditions.
func (f Filter) EvaluateEvent(eventType, actor string, summary map[string]any) Decision {
	return f.evaluateExact(eventType, actor, nil, summary)
}

var githubTypeSegment = regexp.MustCompile(`^[a-z0-9_]+$`)

// ValidateGitHubFilter validates wildcard patterns for top-level types and every rule's type.
func ValidateGitHubFilter(f Filter) error {
	if err := ValidateGitHubTypes(f.Types); err != nil {
		return err
	}
	for i, rule := range f.Rules {
		if rule.Type == "" {
			continue
		}
		if err := ValidateGitHubTypes([]string{rule.Type}); err != nil {
			return fmt.Errorf("rules[%d]: %w", i, err)
		}
	}
	return nil
}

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

// MatchesGitHub evaluates a subscription on a GitHub webhook source without a summary. A filter with conditions
// never matches here because missing attributes do not match.
func (f Filter) MatchesGitHub(scopeMode, eventType, actor string, draft bool) bool {
	return f.EvaluateGitHub(scopeMode, eventType, actor, draft).Matched
}

// EvaluateGitHub returns the dispatch decision for a GitHub webhook subscription without a summary.
func (f Filter) EvaluateGitHub(scopeMode, eventType, actor string, draft bool) Decision {
	return f.EvaluateGitHubEvent(scopeMode, eventType, actor, draft, nil)
}

// MatchesGitHubEvent evaluates a subscription on a GitHub webhook source against its saved summary. Current scope
// supports exact types, "*" and github.<event>.* terminal action wildcards. Legacy scopes keep the old exact filter
// semantics, intersect it with the receiver eligibility of that deployed version, and exclude draft-flagged release
// events. Event rules are OR alternatives; each rule requires its type and all its conditions. Actor exclusions
// run after the type check and before conditions.
func (f Filter) MatchesGitHubEvent(scopeMode, eventType, actor string, draft bool, summary map[string]any) bool {
	return f.EvaluateGitHubEvent(scopeMode, eventType, actor, draft, summary).Matched
}

// EvaluateGitHubEvent returns the dispatch decision and ordered exclusion reasons for a GitHub webhook subscription.
// With event rules, any rule may match: a rule requires its single type and all its conditions. When no rule type
// matches it reports type; when a rule type matches but no rule satisfies its conditions it reports condition. Actor
// exclusions stay global and keep the legacy reason order.
func (f Filter) EvaluateGitHubEvent(scopeMode, eventType, actor string, draft bool, summary map[string]any) Decision {
	var reasons []string
	switch scopeMode {
	case "legacy_v1", "legacy_v2":
		if !legacyAllows(scopeMode, eventType) || (eventType == "github.release.published" && draft) {
			reasons = append(reasons, ReasonLegacyScope)
		}
		return f.evaluateExact(eventType, actor, reasons, summary)
	default: // current
		return f.evaluatePattern(eventType, actor, reasons, summary)
	}
}

func (f Filter) evaluateExact(eventType, actor string, reasons []string, summary map[string]any) Decision {
	return f.evaluate(eventType, actor, reasons, summary, false)
}

func (f Filter) evaluatePattern(eventType, actor string, reasons []string, summary map[string]any) Decision {
	return f.evaluate(eventType, actor, reasons, summary, true)
}

func (f Filter) evaluate(eventType, actor string, reasons []string, summary map[string]any, pattern bool) Decision {
	if f.Rules != nil {
		typeMatched, ruleMatched := f.evaluateRules(eventType, summary, pattern)
		if !typeMatched {
			reasons = append(reasons, ReasonType)
		}
		if f.actorExcluded(actor) {
			reasons = append(reasons, ReasonActor)
		}
		if typeMatched && !ruleMatched {
			reasons = append(reasons, ReasonCondition)
		}
		return Decision{Matched: len(reasons) == 0, Reasons: reasons}
	}
	allowed := f.exactTypeAllowed(eventType)
	if pattern {
		allowed = f.patternTypeAllowed(eventType)
	}
	if !allowed {
		reasons = append(reasons, ReasonType)
	}
	if f.actorExcluded(actor) {
		reasons = append(reasons, ReasonActor)
	}
	if len(f.Conditions) > 0 && !conditionsMatch(f.Conditions, summary) {
		reasons = append(reasons, ReasonCondition)
	}
	return Decision{Matched: len(reasons) == 0, Reasons: reasons}
}

// evaluateRules ORs the rules: a rule matches when its type matches and all its conditions match. Empty rule lists
// and rules without a type (stored legacy types arrays or malformed rules) never match, so broken stored filters
// cannot widen matching.
func (f Filter) evaluateRules(eventType string, summary map[string]any, pattern bool) (typeMatched, matched bool) {
	for _, rule := range f.Rules {
		if rule.Type == "" {
			continue
		}
		allowed := rule.Type == eventType
		if pattern {
			allowed = matchGitHubPattern(rule.Type, eventType)
		}
		if !allowed {
			continue
		}
		typeMatched = true
		if len(rule.Conditions) == 0 || conditionsMatch(rule.Conditions, summary) {
			return true, true
		}
	}
	return typeMatched, false
}

// conditionsMatch requires every condition. A condition matches when its literal top-level summary attribute
// equals any listed value with the same JSON type. Missing, null and composite attributes never match.
func conditionsMatch(conditions []Condition, summary map[string]any) bool {
	for _, condition := range conditions {
		attr, ok := summary[condition.Field]
		if !ok || attr == nil {
			return false
		}
		matched := false
		for _, want := range condition.Values {
			if jsonValueMatches(attr, want) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

// jsonValueMatches compares strings, booleans and numbers by exact value and JSON type. It never converts a string
// to a number or boolean, and composites never match.
func jsonValueMatches(attr, want any) bool {
	switch a := attr.(type) {
	case string:
		w, ok := want.(string)
		return ok && a == w
	case bool:
		w, ok := want.(bool)
		return ok && a == w
	default:
		an, aok := numericValue(attr)
		wn, wok := numericValue(want)
		if aok && wok {
			return an == wn
		}
		return false
	}
}

func numericValue(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int32:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func (f Filter) exactTypeAllowed(eventType string) bool {
	return len(f.Types) == 0 || ruleExactTypeAllowed(f.Types, eventType)
}

func (f Filter) patternTypeAllowed(eventType string) bool {
	if len(f.Types) == 0 {
		return true
	}
	return rulePatternTypeAllowed(f.Types, eventType)
}

func ruleExactTypeAllowed(types []string, eventType string) bool {
	for _, t := range types {
		if t == eventType {
			return true
		}
	}
	return false
}

func rulePatternTypeAllowed(types []string, eventType string) bool {
	for _, pattern := range types {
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
