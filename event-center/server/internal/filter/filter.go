// Package filter evaluates V0.1 structured subscription filters (type allowlist and actor exclusions only).
package filter

import "encoding/json"

// Filter is the stored structured whitelist filter.
type Filter struct {
	Types         []string `json:"types,omitempty"`
	ExcludeActors []string `json:"exclude_actors,omitempty"`
}

// Parse decodes a stored filter JSON.
func Parse(raw []byte) Filter {
	var f Filter
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &f)
	}
	return f
}

// Matches reports whether event type/actor passes the filter. Empty type list matches every type; excluded actors are
// matched case-insensitively by exact login.
func (f Filter) Matches(eventType, actor string) bool {
	if len(f.Types) > 0 {
		ok := false
		for _, t := range f.Types {
			if t == eventType {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	for _, a := range f.ExcludeActors {
		if a == actor {
			return false
		}
	}
	return true
}
