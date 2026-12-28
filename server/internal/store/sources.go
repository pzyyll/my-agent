package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// SourceRow is a stored source.
type SourceRow struct {
	ID         uuid.UUID
	Name       string
	Kind       string
	Provider   string
	ExternalID string
	Status     string
	Metadata   map[string]any
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

// CreateSourceParams are the columns of a new source.
type CreateSourceParams struct {
	Name       string
	Kind       string
	Provider   string
	ExternalID string
	Metadata   map[string]any
}

// CreateSource inserts an active source; duplicate monitored GitHub repo is ErrConflict.
func (s *Store) CreateSource(ctx context.Context, p CreateSourceParams) (SourceRow, error) {
	row := SourceRow{ID: uuid.New(), Name: p.Name, Kind: p.Kind, Provider: p.Provider, ExternalID: p.ExternalID, Status: "active", Metadata: p.Metadata}
	if row.Metadata == nil {
		row.Metadata = map[string]any{}
	}
	meta, _ := json.Marshal(row.Metadata)
	err := s.pool.QueryRow(ctx, `INSERT INTO sources(id,name,kind,provider,external_id,status,metadata) VALUES($1,$2,$3,$4,$5,'active',$6) RETURNING created_at, updated_at`,
		row.ID, row.Name, row.Kind, row.Provider, row.ExternalID, meta).Scan(&row.CreatedAt, &row.UpdatedAt)
	if pgconnErr(err) == "23505" {
		return SourceRow{}, fmt.Errorf("%w: a %s source for %s already exists", ErrConflict, p.Provider, p.ExternalID)
	}
	return row, err
}

func scanSource(row pgx.Row) (SourceRow, error) {
	var out SourceRow
	var meta []byte
	err := row.Scan(&out.ID, &out.Name, &out.Kind, &out.Provider, &out.ExternalID, &out.Status, &meta, &out.CreatedAt, &out.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return SourceRow{}, fmt.Errorf("%w: source", ErrNotFound)
	}
	if err != nil {
		return SourceRow{}, err
	}
	if len(meta) > 0 {
		_ = json.Unmarshal(meta, &out.Metadata)
	}
	if out.Metadata == nil {
		out.Metadata = map[string]any{}
	}
	return out, nil
}

// GetSource reads a source by id.
func (s *Store) GetSource(ctx context.Context, id uuid.UUID) (SourceRow, error) {
	return scanSource(s.pool.QueryRow(ctx, `SELECT id,name,kind,provider,external_id,status,metadata,created_at,updated_at FROM sources WHERE id=$1`, id))
}

// ListSources lists sources with optional kind/status filters and keyset cursor.
func (s *Store) ListSources(ctx context.Context, limit int, cursor, kind, status string) ([]SourceRow, *string, error) {
	args := []any{}
	conds := []string{"1=1"}
	if kind != "" {
		args = append(args, kind)
		conds = append(conds, fmt.Sprintf("kind=$%d", len(args)))
	}
	if status != "" {
		args = append(args, status)
		conds = append(conds, fmt.Sprintf("status=$%d", len(args)))
	} else {
		conds = append(conds, "status <> 'archived'")
	}
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, t, id)
		conds = append(conds, fmt.Sprintf("(created_at, id) < ($%d, $%d)", len(args)-1, len(args)))
	}
	args = append(args, limit+1)
	q := fmt.Sprintf(`SELECT id,name,kind,provider,external_id,status,metadata,created_at,updated_at FROM sources WHERE %s ORDER BY created_at DESC, id DESC LIMIT $%d`, joinAnd(conds), len(args))
	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []SourceRow
	for rows.Next() {
		var r SourceRow
		var meta []byte
		if err := rows.Scan(&r.ID, &r.Name, &r.Kind, &r.Provider, &r.ExternalID, &r.Status, &meta, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, nil, err
		}
		_ = json.Unmarshal(meta, &r.Metadata)
		if r.Metadata == nil {
			r.Metadata = map[string]any{}
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	items, next := encodeNextCursor(out, limit, func(r SourceRow) (time.Time, uuid.UUID) { return r.CreatedAt, r.ID })
	return items, next, nil
}

func joinAnd(parts []string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += " AND "
		}
		out += p
	}
	return out
}

// PatchSource updates name/status/metadata when provided.
func (s *Store) PatchSource(ctx context.Context, id uuid.UUID, name, status *string, metadata map[string]any) (SourceRow, error) {
	cur, err := s.GetSource(ctx, id)
	if err != nil {
		return SourceRow{}, err
	}
	if status != nil && cur.Status == "archived" {
		return SourceRow{}, fmt.Errorf("%w: archived source cannot be changed", ErrConflict)
	}
	if name != nil {
		cur.Name = *name
	}
	if status != nil {
		cur.Status = *status
	}
	if metadata != nil {
		cur.Metadata = metadata
	}
	meta, _ := json.Marshal(cur.Metadata)
	err = s.pool.QueryRow(ctx, `UPDATE sources SET name=$2,status=$3,metadata=$4,updated_at=now() WHERE id=$1 RETURNING updated_at`, id, cur.Name, cur.Status, meta).Scan(&cur.UpdatedAt)
	if err != nil {
		return SourceRow{}, err
	}
	if cur.Status == "paused" {
		_, _ = s.pool.Exec(ctx, `UPDATE watchers SET next_check_at=NULL WHERE source_id=$1`, id)
	}
	if cur.Status == "active" && cur.Kind == "watcher" {
		_, _ = s.pool.Exec(ctx, `UPDATE watchers SET next_check_at=now() WHERE source_id=$1 AND next_check_at IS NULL`, id)
	}
	return cur, nil
}

// ArchiveSource soft-deletes a source (status archived).
func (s *Store) ArchiveSource(ctx context.Context, id uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `UPDATE sources SET status='archived', updated_at=now() WHERE id=$1 AND status <> 'archived'`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		if _, err := s.GetSource(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

// WebhookRow is a stored webhook endpoint.
type WebhookRow struct {
	SourceID         uuid.UUID
	PublicID         string
	VerificationType string
	SecretCiphertext string
	ExternalHookID   *string
	VerifiedAt       *time.Time
	LastReceivedAt   *time.Time
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// CreateWebhookEndpoint inserts the endpoint for a webhook source.
func (s *Store) CreateWebhookEndpoint(ctx context.Context, sourceID uuid.UUID, publicID, verificationType, ciphertext string) (WebhookRow, error) {
	row := WebhookRow{SourceID: sourceID, PublicID: publicID, VerificationType: verificationType, SecretCiphertext: ciphertext}
	err := s.pool.QueryRow(ctx, `INSERT INTO webhook_endpoints(source_id,public_id,verification_type,secret_ciphertext) VALUES($1,$2,$3,$4) RETURNING created_at, updated_at`,
		sourceID, publicID, verificationType, ciphertext).Scan(&row.CreatedAt, &row.UpdatedAt)
	return row, err
}

// GetWebhookBySource reads the webhook of source.
func (s *Store) GetWebhookBySource(ctx context.Context, sourceID uuid.UUID) (WebhookRow, error) {
	return scanWebhook(s.pool.QueryRow(ctx, `SELECT source_id,public_id,verification_type,secret_ciphertext,external_hook_id,verified_at,last_received_at,created_at,updated_at FROM webhook_endpoints WHERE source_id=$1`, sourceID))
}

// GetWebhookByPublicID reads a webhook endpoint and its source provider.
func (s *Store) GetWebhookByPublicID(ctx context.Context, publicID string) (WebhookRow, SourceRow, error) {
	row := s.pool.QueryRow(ctx, `SELECT source_id,public_id,verification_type,secret_ciphertext,external_hook_id,verified_at,last_received_at,created_at,updated_at FROM webhook_endpoints WHERE public_id=$1`, publicID)
	w, err := scanWebhook(row)
	if err != nil {
		return WebhookRow{}, SourceRow{}, err
	}
	src, err := s.GetSource(ctx, w.SourceID)
	return w, src, err
}

func scanWebhook(row pgx.Row) (WebhookRow, error) {
	var w WebhookRow
	err := row.Scan(&w.SourceID, &w.PublicID, &w.VerificationType, &w.SecretCiphertext, &w.ExternalHookID, &w.VerifiedAt, &w.LastReceivedAt, &w.CreatedAt, &w.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return WebhookRow{}, fmt.Errorf("%w: webhook endpoint", ErrNotFound)
	}
	return w, err
}

// UpdateWebhookSecret rotates the encrypted signing secret.
func (s *Store) UpdateWebhookSecret(ctx context.Context, sourceID uuid.UUID, ciphertext string) (WebhookRow, error) {
	return scanWebhook(s.pool.QueryRow(ctx, `UPDATE webhook_endpoints SET secret_ciphertext=$2, updated_at=now() WHERE source_id=$1 RETURNING source_id,public_id,verification_type,secret_ciphertext,external_hook_id,verified_at,last_received_at,created_at,updated_at`, sourceID, ciphertext))
}

// MarkWebhookReceived records a received request and optionally verifies (ping).
func (s *Store) MarkWebhookReceived(ctx context.Context, sourceID uuid.UUID, verified bool) error {
	if verified {
		_, err := s.pool.Exec(ctx, `UPDATE webhook_endpoints SET last_received_at=now(), verified_at=COALESCE(verified_at, now()), updated_at=now() WHERE source_id=$1`, sourceID)
		return err
	}
	_, err := s.pool.Exec(ctx, `UPDATE webhook_endpoints SET last_received_at=now(), updated_at=now() WHERE source_id=$1`, sourceID)
	return err
}

// SetWebhookExternalHookID stores GitHub's hook id.
func (s *Store) SetWebhookExternalHookID(ctx context.Context, sourceID uuid.UUID, hookID string) error {
	_, err := s.pool.Exec(ctx, `UPDATE webhook_endpoints SET external_hook_id=$2, updated_at=now() WHERE source_id=$1`, sourceID, hookID)
	return err
}

// WatcherRow is a stored release watcher.
type WatcherRow struct {
	SourceID        uuid.UUID
	IntervalSeconds int
	Config              WatcherConfig
	KnownIDs            []int64
	KnownPrereleaseIDs  []int64
	ETag            *string
	LastCheckedAt   *time.Time
	NextCheckAt     *time.Time
	LastError       *string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// WatcherConfig is the stored watcher rule.
type WatcherConfig struct {
	Repository         string `json:"repository"`
	IncludePrereleases bool   `json:"include_prereleases"`
}

// CreateWatcher inserts the watcher of a watcher source.
func (s *Store) CreateWatcher(ctx context.Context, sourceID uuid.UUID, interval int, cfg WatcherConfig, knownIDs, knownPrereleaseIDs []int64, nextCheck time.Time) (WatcherRow, error) {
	if knownIDs == nil {
		knownIDs = []int64{}
	}
	if knownPrereleaseIDs == nil {
		knownPrereleaseIDs = []int64{}
	}
	cfgBytes, _ := json.Marshal(cfg)
	knownBytes, _ := json.Marshal(knownIDs)
	preBytes, _ := json.Marshal(knownPrereleaseIDs)
	w := WatcherRow{SourceID: sourceID, IntervalSeconds: interval, Config: cfg, KnownIDs: knownIDs, KnownPrereleaseIDs: knownPrereleaseIDs, NextCheckAt: &nextCheck}
	err := s.pool.QueryRow(ctx, `INSERT INTO watchers(source_id,interval_seconds,config,known_ids,known_prerelease_ids,next_check_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING created_at, updated_at`,
		sourceID, interval, cfgBytes, knownBytes, preBytes, nextCheck).Scan(&w.CreatedAt, &w.UpdatedAt)
	return w, err
}

func scanWatcher(row pgx.Row) (WatcherRow, error) {
	var w WatcherRow
	var cfg, known, knownPre []byte
	err := row.Scan(&w.SourceID, &w.IntervalSeconds, &cfg, &known, &knownPre, &w.ETag, &w.LastCheckedAt, &w.NextCheckAt, &w.LastError, &w.CreatedAt, &w.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return WatcherRow{}, fmt.Errorf("%w: watcher", ErrNotFound)
	}
	if err != nil {
		return WatcherRow{}, err
	}
	_ = json.Unmarshal(cfg, &w.Config)
	_ = json.Unmarshal(known, &w.KnownIDs)
	_ = json.Unmarshal(knownPre, &w.KnownPrereleaseIDs)
	if w.KnownIDs == nil {
		w.KnownIDs = []int64{}
	}
	if w.KnownPrereleaseIDs == nil {
		w.KnownPrereleaseIDs = []int64{}
	}
	return w, nil
}

const watcherColumns = `source_id,interval_seconds,config,known_ids,known_prerelease_ids,etag,last_checked_at,next_check_at,last_error,created_at,updated_at`

// GetWatcher reads the watcher of source.
func (s *Store) GetWatcher(ctx context.Context, sourceID uuid.UUID) (WatcherRow, error) {
	return scanWatcher(s.pool.QueryRow(ctx, `SELECT `+watcherColumns+` FROM watchers WHERE source_id=$1`, sourceID))
}

// PatchWatcher updates interval/include_prereleases.
func (s *Store) PatchWatcher(ctx context.Context, sourceID uuid.UUID, interval *int, include *bool) (WatcherRow, error) {
	cur, err := s.GetWatcher(ctx, sourceID)
	if err != nil {
		return WatcherRow{}, err
	}
	if interval != nil {
		cur.IntervalSeconds = *interval
	}
	if include != nil {
		cur.Config.IncludePrereleases = *include
	}
	cfgBytes, _ := json.Marshal(cur.Config)
	err = s.pool.QueryRow(ctx, `UPDATE watchers SET interval_seconds=$2, config=$3, updated_at=now() WHERE source_id=$1 RETURNING `+watcherColumns, sourceID, cur.IntervalSeconds, cfgBytes).Scan(&cur.SourceID, &cur.IntervalSeconds, &cfgBytes, &cur.KnownIDs, &cur.KnownPrereleaseIDs, &cur.ETag, &cur.LastCheckedAt, &cur.NextCheckAt, &cur.LastError, &cur.CreatedAt, &cur.UpdatedAt)
	if err != nil {
		return WatcherRow{}, err
	}
	_ = json.Unmarshal(cfgBytes, &cur.Config)
	return cur, nil
}

// UpdateWatcherCheck stores the outcome of one poll.
func (s *Store) UpdateWatcherCheck(ctx context.Context, sourceID uuid.UUID, knownIDs, knownPrereleaseIDs []int64, etag *string, checkedAt, nextCheck time.Time, lastError *string) error {
	if knownIDs == nil {
		knownIDs = []int64{}
	}
	if knownPrereleaseIDs == nil {
		knownPrereleaseIDs = []int64{}
	}
	knownBytes, _ := json.Marshal(knownIDs)
	preBytes, _ := json.Marshal(knownPrereleaseIDs)
	_, err := s.pool.Exec(ctx, `UPDATE watchers SET known_ids=$2, known_prerelease_ids=$3, etag=$4, last_checked_at=$5, next_check_at=$6, last_error=$7, updated_at=now() WHERE source_id=$1`,
		sourceID, knownBytes, preBytes, etag, checkedAt, nextCheck, lastError)
	return err
}

// ListDueWatchers returns active watcher sources due at now.
func (s *Store) ListDueWatchers(ctx context.Context, now time.Time, limit int) ([]WatcherRow, error) {
	rows, err := s.pool.Query(ctx, `SELECT w.source_id,w.interval_seconds,w.config,w.known_ids,w.known_prerelease_ids,w.etag,w.last_checked_at,w.next_check_at,w.last_error,w.created_at,w.updated_at
		FROM watchers w JOIN sources s ON s.id=w.source_id
		WHERE s.status='active' AND (w.next_check_at IS NULL OR w.next_check_at <= $1) ORDER BY w.next_check_at NULLS FIRST LIMIT $2`, now, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []WatcherRow
	for rows.Next() {
		var w WatcherRow
		var cfg, known, knownPre []byte
		if err := rows.Scan(&w.SourceID, &w.IntervalSeconds, &cfg, &known, &knownPre, &w.ETag, &w.LastCheckedAt, &w.NextCheckAt, &w.LastError, &w.CreatedAt, &w.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(cfg, &w.Config)
		_ = json.Unmarshal(known, &w.KnownIDs)
		_ = json.Unmarshal(knownPre, &w.KnownPrereleaseIDs)
		out = append(out, w)
	}
	return out, rows.Err()
}
