// Package migrations embeds the Event Center SQL migrations for Goose.
package migrations

import "embed"

// FS holds every migration SQL file.
//
//go:embed *.sql
var FS embed.FS
