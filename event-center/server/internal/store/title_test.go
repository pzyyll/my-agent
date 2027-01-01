package store

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalizeTitleValidationAndBounds(t *testing.T) {
	valid := []struct {
		name, input, want string
	}{
		{"plain", "Release alerts", "Release alerts"},
		{"trimmed", "  Release alerts  ", "Release alerts"},
		{"max ascii", strings.Repeat("a", MaxTitleRunes), strings.Repeat("a", MaxTitleRunes)},
		{"max CJK", strings.Repeat("界", MaxTitleRunes), strings.Repeat("界", MaxTitleRunes)},
		{"max astral", strings.Repeat("😀", MaxTitleRunes), strings.Repeat("😀", MaxTitleRunes)},
		{"inner spaces", "  A  B  ", "A  B"},
	}
	for _, tc := range valid {
		got, err := NormalizeTitle(tc.input)
		if err != nil {
			t.Fatalf("%s: NormalizeTitle(%q) error = %v, want nil", tc.name, tc.input, err)
		}
		if got != tc.want {
			t.Fatalf("%s: NormalizeTitle(%q) = %q, want %q", tc.name, tc.input, got, tc.want)
		}
		if err := ValidateTitle(tc.input); err != nil {
			t.Fatalf("%s: ValidateTitle(%q) = %v, want nil", tc.name, tc.input, err)
		}
	}

	invalid := []struct {
		name, input string
	}{
		{"empty", ""},
		{"spaces only", "   "},
		{"controls only", "\t\n"},
		{"NUL", "SECRET\x00title"},
		{"newline", "SECRET\ntitle"},
		{"carriage return", "SECRET\rtitle"},
		{"tab", "SECRET\ttitle"},
		{"C0 unit separator", "SECRET\x1ftitle"},
		{"DEL", "SECRET\x7ftitle"},
		{"C1 control", "SECRET\u0085title"},
		{"invalid UTF-8", "SECRET" + string([]byte{0xff, 0xfe})},
		{"over ascii", strings.Repeat("a", MaxTitleRunes+1)},
		{"over CJK", strings.Repeat("界", MaxTitleRunes+1)},
		{"over astral", strings.Repeat("😀", MaxTitleRunes+1)},
	}
	for _, tc := range invalid {
		got, err := NormalizeTitle(tc.input)
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("%s: NormalizeTitle error = %v, want ErrInvalid (got %q)", tc.name, err, got)
		}
		if got != "" {
			t.Fatalf("%s: NormalizeTitle returned %q on error", tc.name, got)
		}
		if err := ValidateTitle(tc.input); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%s: ValidateTitle error = %v, want ErrInvalid", tc.name, err)
		}
		if strings.Contains(err.Error(), "SECRET") {
			t.Fatalf("%s: error echoed submitted title: %v", tc.name, err)
		}
	}
}

func TestApplyTitleValidationAndNoMutation(t *testing.T) {
	base := SubscriptionRow{
		Title: "Old title", Enabled: true, Filter: []byte(`{"types":["deploy.finished"]}`),
		Instructions: "keep", InstructionsRevision: 3, InstructionsUpdatedBy: "mcp",
	}

	unchanged := base
	changed, err := ApplyTitle(&unchanged, "  Old title  ")
	if err != nil || changed {
		t.Fatalf("same ApplyTitle = (%v, %v), want (false, nil)", changed, err)
	}
	if unchanged.Title != base.Title || unchanged.Instructions != base.Instructions || unchanged.InstructionsRevision != base.InstructionsRevision {
		t.Fatalf("same ApplyTitle mutated row: %+v", unchanged)
	}

	for _, bad := range []string{"", "   ", "Bad\nTitle", "Bad\x00Title", strings.Repeat("a", MaxTitleRunes+1)} {
		candidate := base
		changed, err := ApplyTitle(&candidate, bad)
		if changed || !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid ApplyTitle(%q) = (%v, %v), want (false, ErrInvalid)", bad, changed, err)
		}
		if candidate.Title != base.Title || candidate.Instructions != base.Instructions || candidate.InstructionsRevision != base.InstructionsRevision {
			t.Fatalf("invalid ApplyTitle(%q) mutated row: %+v", bad, candidate)
		}
	}

	next := base
	changed, err = ApplyTitle(&next, "  New title  ")
	if err != nil || !changed {
		t.Fatalf("ApplyTitle change = (%v, %v), want (true, nil)", changed, err)
	}
	if next.Title != "New title" || next.Instructions != base.Instructions || next.InstructionsRevision != base.InstructionsRevision || next.InstructionsUpdatedBy != base.InstructionsUpdatedBy {
		t.Fatalf("ApplyTitle changed row = %+v", next)
	}
}
