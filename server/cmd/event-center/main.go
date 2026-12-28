// Command event-center runs the Event Center server.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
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

// adminCommand implements `event-center admin create-key --name <name>`: it migrates the database and prints a new
// administrator API key once. The plaintext key is never stored or logged.
func adminCommand(cfg config.Config, args []string) error {
	if len(args) < 1 || args[0] != "create-key" {
		return fmt.Errorf("usage: event-center admin create-key --name <name>")
	}
	name := "admin"
	for i := 1; i+1 < len(args); i++ {
		if args[i] == "--name" {
			name = args[i+1]
		}
	}
	ctx := context.Background()
	pool, err := database.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := database.Migrate(ctx, pool); err != nil {
		return err
	}
	key, row, err := auth.CreateKey(ctx, store.New(pool), name, auth.AllScopes, nil)
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	_ = enc.Encode(map[string]any{"id": row.ID.String(), "name": row.Name, "prefix": row.Prefix, "scopes": row.Scopes, "key": key})
	return nil
}
