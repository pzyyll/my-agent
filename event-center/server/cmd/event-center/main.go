// Command event-center runs the Event Center server.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/czllo/event-center/server/internal/app"
	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/database"
	"github.com/czllo/event-center/server/internal/logging"
	"github.com/czllo/event-center/server/internal/store"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if len(os.Args) >= 2 && os.Args[1] == "admin" {
		return adminCommand(cfg, os.Args[2:])
	}
	logger, err := logging.New(cfg.LogLevel)
	if err != nil {
		return err
	}
	defer func() { _ = logger.Sync() }()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	a, err := app.New(ctx, cfg, logger)
	if err != nil {
		return err
	}
	return a.Run(ctx)
}

// adminCommand implements host maintenance commands:
//   - event-center admin create-key --name <name>
//   - event-center admin create-user --username <u> [--email <e>] --password-stdin
//   - event-center admin reset-2fa --username <u>
func adminCommand(cfg config.Config, args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: event-center admin <create-key|create-user|reset-2fa> ...")
	}
	flagValue := func(name string) string {
		for i := 1; i+1 < len(args); i++ {
			if args[i] == name {
				return args[i+1]
			}
		}
		return ""
	}
	hasFlag := func(name string) bool {
		for i := 1; i < len(args); i++ {
			if args[i] == name {
				return true
			}
		}
		return false
	}
	ctx := context.Background()
	openMigrated := func() (*store.Store, func(), error) {
		pool, err := database.Open(ctx, cfg.DatabaseURL)
		if err != nil {
			return nil, nil, err
		}
		if err := database.Migrate(ctx, pool); err != nil {
			pool.Close()
			return nil, nil, err
		}
		return store.New(pool), pool.Close, nil
	}
	switch args[0] {
	case "create-key":
		name := flagValue("--name")
		if name == "" {
			name = "admin"
		}
		st, closeDB, err := openMigrated()
		if err != nil {
			return err
		}
		defer closeDB()
		key, row, err := auth.CreateKey(ctx, st, name, auth.AllScopes, nil)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]any{"id": row.ID.String(), "name": row.Name, "prefix": row.Prefix, "scopes": row.Scopes, "key": key})
	case "create-user":
		rawUser := flagValue("--username")
		if rawUser == "" || !hasFlag("--password-stdin") {
			return fmt.Errorf("usage: event-center admin create-user --username <u> [--email <e>] --password-stdin")
		}
		username, err := auth.ValidateUsername(rawUser)
		if err != nil {
			return err
		}
		pwBytes, err := io.ReadAll(io.LimitReader(os.Stdin, auth.MaxPasswordLen*4+2))
		if err != nil {
			return err
		}
		pw := strings.TrimRight(string(pwBytes), "\r\n")
		hash, err := auth.HashPassword(pw)
		if err != nil {
			return err
		}
		var email *string
		if e := strings.TrimSpace(flagValue("--email")); e != "" {
			email = &e
		}
		st, closeDB, err := openMigrated()
		if err != nil {
			return err
		}
		defer closeDB()
		user, err := st.CreateAdminUser(ctx, username, email, hash)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]any{"id": user.ID.String(), "username": user.Username, "email": user.Email, "status": user.Status})
	case "reset-2fa":
		rawUser := flagValue("--username")
		if rawUser == "" {
			return fmt.Errorf("usage: event-center admin reset-2fa --username <u>")
		}
		st, closeDB, err := openMigrated()
		if err != nil {
			return err
		}
		defer closeDB()
		user, err := st.ResetAdmin2FA(ctx, rawUser)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]any{"id": user.ID.String(), "username": user.Username, "reset": true})
	default:
		return fmt.Errorf("unknown admin command %q; expected create-key, create-user or reset-2fa", args[0])
	}
}
