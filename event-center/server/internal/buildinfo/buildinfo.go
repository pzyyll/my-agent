// Package buildinfo reports the Event Center version stamped into the binary at build time.
package buildinfo

import "strings"

// Version is the release version from event-center/version.txt. Builds set it with
// -ldflags "-X github.com/czllo/event-center/server/internal/buildinfo.Version=<version>".
var Version = ""

// Current returns the running binary version, or "dev" for a build without a stamped version.
func Current() string {
	if v := strings.TrimSpace(Version); v != "" {
		return v
	}
	return "dev"
}
