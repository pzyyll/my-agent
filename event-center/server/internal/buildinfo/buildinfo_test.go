package buildinfo

import "testing"

func TestCurrent(t *testing.T) {
	previous := Version
	t.Cleanup(func() { Version = previous })

	Version = ""
	if got := Current(); got != "dev" {
		t.Fatalf("Current() = %q, want dev when unstamped", got)
	}
	Version = " 0.8.0\n"
	if got := Current(); got != "0.8.0" {
		t.Fatalf("Current() = %q, want trimmed 0.8.0", got)
	}
}
