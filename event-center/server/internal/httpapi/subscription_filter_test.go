package httpapi

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/czllo/event-center/server/internal/filter"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
)

// TestFilterJSONPreservesRulesPresence guards the strict-server round trip: a valid rules filter and an explicit
// empty rules array must survive generated-model decoding so filter.ValidateRaw can reject invalid input and the
// server never stores a widened filter with silently dropped rules.
func TestFilterJSONPreservesRulesPresence(t *testing.T) {
	cases := []struct {
		name       string
		body       string
		wantRaw    []string
		wantValid  bool
		checkValid bool
	}{
		{
			name:       "valid single-type rules",
			body:       `{"exclude_actors":["bot"],"rules":[{"type":"github.issue.opened"},{"type":"github.pull_request.*","conditions":[{"field":"conclusion","operator":"in","values":["failure",1,true]}]}]}`,
			wantRaw:    []string{`"rules":[`, `"type":"github.issue.opened"`, `"type":"github.pull_request.*"`, `"conditions":[{"field":"conclusion","operator":"in","values":["failure",1,true]}]`},
			wantValid:  true,
			checkValid: true,
		},
		{
			name:       "empty rules stays present and invalid",
			body:       `{"rules":[]}`,
			wantRaw:    []string{`"rules":[]`},
			checkValid: true,
		},
		{
			name:       "rules with empty top-level types stays present and invalid",
			body:       `{"rules":[{"type":"github.issue.opened"}],"types":[]}`,
			wantRaw:    []string{`"rules":[`, `"types":[]`},
			checkValid: true,
		},
		{
			name:       "rules with empty top-level conditions stays present and invalid",
			body:       `{"rules":[{"type":"github.issue.opened"}],"conditions":[]}`,
			wantRaw:    []string{`"rules":[`, `"conditions":[]`},
			checkValid: true,
		},
		{
			name:       "legacy types rule stays present and invalid",
			body:       `{"rules":[{"types":["github.issue.opened"]}]}`,
			wantRaw:    []string{`"rules":[`, `"type":""`},
			checkValid: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var decoded gen.SubscriptionFilter
			if err := json.Unmarshal([]byte(tc.body), &decoded); err != nil {
				t.Fatalf("unmarshal generated filter: %v", err)
			}
			raw, err := filterJSON(&decoded)
			if err != nil {
				t.Fatalf("filterJSON: %v", err)
			}
			for _, token := range tc.wantRaw {
				if !strings.Contains(string(raw), token) {
					t.Fatalf("filterJSON output %s missing %q", raw, token)
				}
			}
			if tc.checkValid {
				err := filter.ValidateRaw(raw)
				if tc.wantValid && err != nil {
					t.Fatalf("ValidateRaw(%s) = %v, want nil", raw, err)
				}
				if !tc.wantValid && err == nil {
					t.Fatalf("ValidateRaw(%s) = nil, want validation error", raw)
				}
			}
		})
	}
}
