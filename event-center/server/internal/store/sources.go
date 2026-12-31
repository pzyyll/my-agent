package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/store/generated"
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

func sourceFromGenerated(s generated.Source) SourceRow {
	out := SourceRow{
		ID:         s.ID,
		Name:       s.Name,
		Kind:       s.Kind,
		Provider:   s.Provider,
		ExternalID: s.ExternalID,
		Status:     s.Status,
		CreatedAt:  s.CreatedAt,
		UpdatedAt:  s.UpdatedAt,
	}
	if len(s.Metadata) > 0 {
		_ = json.Unmarshal(s.Metadata, &out.Metadata)
	}
	if out.Metadata == nil {
		out.Metadata = map[string]any{}
	}
	return out
}

func sourceNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: source", ErrNotFound)
	}
	return err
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
	created, err := s.queries.CreateSource(ctx, generated.CreateSourceParams{
		ID:         row.ID,
		Name:       row.Name,
		Kind:       row.Kind,
		Provider:   row.Provider,
		ExternalID: row.ExternalID,
		Metadata:   meta,
	})
	if pgconnErr(err) == "23505" {
		return SourceRow{}, fmt.Errorf("%w: a %s source for %s already exists", ErrConflict, p.Provider, p.ExternalID)
	}
	if err == nil {
		row.CreatedAt = created.CreatedAt
		row.UpdatedAt = created.UpdatedAt
	}
	return row, err
}

// GetSource reads a source by id.
func (s *Store) GetSource(ctx context.Context, id uuid.UUID) (SourceRow, error) {
	row, err := s.queries.GetSource(ctx, id)
	if err != nil {
		return SourceRow{}, sourceNotFound(err)
	}
	return sourceFromGenerated(row), nil
}

// ListSources lists sources with optional kind/status filters and keyset cursor.
func (s *Store) ListSources(ctx context.Context, limit int, cursor, kind, status string) ([]SourceRow, *string, error) {
	var kindPtr *string
	if kind != "" {
		kindPtr = &kind
	}
	var statusPtr *string
	if status != "" {
		statusPtr = &status
	}
	var cursorAt *time.Time
	var cursorID *uuid.UUID
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		cursorAt = &t
		cursorID = &id
	}
	rows, err := s.queries.ListSources(ctx, generated.ListSourcesParams{
		Kind:     kindPtr,
		Status:   statusPtr,
		CursorAt: cursorAt,
		CursorID: cursorID,
		Limit:    int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var out []SourceRow
	for _, row := range rows {
		out = append(out, sourceFromGenerated(row))
	}
	items, next := encodeNextCursor(out, limit, func(r SourceRow) (time.Time, uuid.UUID) { return r.CreatedAt, r.ID })
	return items, next, nil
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
	updatedAt, err := s.queries.UpdateSource(ctx, generated.UpdateSourceParams{
		ID:       id,
		Name:     cur.Name,
		Status:   cur.Status,
		Metadata: meta,
	})
	if err != nil {
		return SourceRow{}, err
	}
	cur.UpdatedAt = updatedAt
	if cur.Status == "paused" {
		_ = s.queries.PauseWatcherCheck(ctx, id)
	}
	if cur.Status == "active" && cur.Kind == "watcher" {
		_ = s.queries.WakeWatcherCheck(ctx, id)
	}
	return cur, nil
}

// DeleteSource removes a source. Webhook endpoints, watchers, events,
// subscriptions and their deliveries cascade.
func (s *Store) DeleteSource(ctx context.Context, id uuid.UUID) error {
	rows, err := s.queries.DeleteSource(ctx, id)
	if err != nil {
		return err
	}
	if rows == 0 {
		return fmt.Errorf("%w: source", ErrNotFound)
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

func webhookFromGenerated(w generated.WebhookEndpoint) WebhookRow {
	return WebhookRow{
		SourceID:         w.SourceID,
		PublicID:         w.PublicID,
		VerificationType: w.VerificationType,
		SecretCiphertext: w.SecretCiphertext,
		ExternalHookID:   w.ExternalHookID,
		VerifiedAt:       w.VerifiedAt,
		LastReceivedAt:   w.LastReceivedAt,
		CreatedAt:        w.CreatedAt,
		UpdatedAt:        w.UpdatedAt,
	}
}

func webhookNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: webhook endpoint", ErrNotFound)
	}
	return err
}

// CreateWebhookEndpoint inserts the endpoint for a webhook source.
func (s *Store) CreateWebhookEndpoint(ctx context.Context, sourceID uuid.UUID, publicID, verificationType, ciphertext string) (WebhookRow, error) {
	row := WebhookRow{SourceID: sourceID, PublicID: publicID, VerificationType: verificationType, SecretCiphertext: ciphertext}
	created, err := s.queries.CreateWebhookEndpoint(ctx, generated.CreateWebhookEndpointParams{
		SourceID:         sourceID,
		PublicID:         publicID,
		VerificationType: verificationType,
		SecretCiphertext: ciphertext,
	})
	if err == nil {
		row.CreatedAt = created.CreatedAt
		row.UpdatedAt = created.UpdatedAt
	}
	return row, err
}

// GetWebhookBySource reads the webhook of source.
func (s *Store) GetWebhookBySource(ctx context.Context, sourceID uuid.UUID) (WebhookRow, error) {
	w, err := s.queries.GetWebhookBySource(ctx, sourceID)
	if err != nil {
		return WebhookRow{}, webhookNotFound(err)
	}
	return webhookFromGenerated(w), nil
}

// GetWebhookByPublicID reads a webhook endpoint and its source provider.
func (s *Store) GetWebhookByPublicID(ctx context.Context, publicID string) (WebhookRow, SourceRow, error) {
	w, err := s.queries.GetWebhookByPublicID(ctx, publicID)
	if err != nil {
		return WebhookRow{}, SourceRow{}, webhookNotFound(err)
	}
	wh := webhookFromGenerated(w)
	src, err := s.GetSource(ctx, wh.SourceID)
	return wh, src, err
}

// UpdateWebhookSecret rotates the encrypted signing secret.
func (s *Store) UpdateWebhookSecret(ctx context.Context, sourceID uuid.UUID, ciphertext string) (WebhookRow, error) {
	w, err := s.queries.UpdateWebhookSecret(ctx, generated.UpdateWebhookSecretParams{
		SourceID:         sourceID,
		SecretCiphertext: ciphertext,
	})
	if err != nil {
		return WebhookRow{}, webhookNotFound(err)
	}
	return webhookFromGenerated(w), nil
}

// MarkWebhookReceived records a received request and optionally verifies (ping).
func (s *Store) MarkWebhookReceived(ctx context.Context, sourceID uuid.UUID, verified bool) error {
	if verified {
		return s.queries.MarkWebhookReceivedVerified(ctx, sourceID)
	}
	return s.queries.MarkWebhookReceived(ctx, sourceID)
}

// SetWebhookExternalHookID stores GitHub's hook id.
func (s *Store) SetWebhookExternalHookID(ctx context.Context, sourceID uuid.UUID, hookID string) error {
	return s.queries.SetWebhookExternalHookID(ctx, generated.SetWebhookExternalHookIDParams{
		SourceID:       sourceID,
		ExternalHookID: &hookID,
	})
}

// WatcherRow is a stored release watcher.
type WatcherRow struct {
	SourceID           uuid.UUID
	IntervalSeconds    int
	Config             WatcherConfig
	KnownIDs           []int64
	KnownPrereleaseIDs []int64
	ETag               *string
	LastCheckedAt      *time.Time
	NextCheckAt        *time.Time
	LastError          *string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// WatcherConfig is the stored watcher rule.
type WatcherConfig struct {
	Repository         string `json:"repository"`
	IncludePrereleases bool   `json:"include_prereleases"`
}

func watcherFromGenerated(row generated.GetWatcherRow) WatcherRow {
	w := WatcherRow{
		SourceID:        row.SourceID,
		IntervalSeconds: int(row.IntervalSeconds),
		ETag:            row.Etag,
		LastCheckedAt:   row.LastCheckedAt,
		NextCheckAt:     row.NextCheckAt,
		LastError:       row.LastError,
		CreatedAt:       row.CreatedAt,
		UpdatedAt:       row.UpdatedAt,
	}
	_ = json.Unmarshal(row.Config, &w.Config)
	_ = json.Unmarshal(row.KnownIds, &w.KnownIDs)
	_ = json.Unmarshal(row.KnownPrereleaseIds, &w.KnownPrereleaseIDs)
	if w.KnownIDs == nil {
		w.KnownIDs = []int64{}
	}
	if w.KnownPrereleaseIDs == nil {
		w.KnownPrereleaseIDs = []int64{}
	}
	return w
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
	created, err := s.queries.CreateWatcher(ctx, generated.CreateWatcherParams{
		SourceID:           sourceID,
		IntervalSeconds:    int32(interval),
		Config:             cfgBytes,
		KnownIds:           knownBytes,
		KnownPrereleaseIds: preBytes,
		NextCheckAt:        &nextCheck,
	})
	if err == nil {
		w.CreatedAt = created.CreatedAt
		w.UpdatedAt = created.UpdatedAt
	}
	return w, err
}

// GetWatcher reads the watcher of source.
func (s *Store) GetWatcher(ctx context.Context, sourceID uuid.UUID) (WatcherRow, error) {
	row, err := s.queries.GetWatcher(ctx, sourceID)
	if errors.Is(err, pgx.ErrNoRows) {
		return WatcherRow{}, fmt.Errorf("%w: watcher", ErrNotFound)
	}
	if err != nil {
		return WatcherRow{}, err
	}
	return watcherFromGenerated(row), nil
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
	updated, err := s.queries.UpdateWatcherSettings(ctx, generated.UpdateWatcherSettingsParams{
		SourceID:        sourceID,
		IntervalSeconds: int32(cur.IntervalSeconds),
		Config:          cfgBytes,
	})
	if err != nil {
		return WatcherRow{}, err
	}
	cur.SourceID = updated.SourceID
	cur.IntervalSeconds = int(updated.IntervalSeconds)
	cur.ETag = updated.Etag
	cur.LastCheckedAt = updated.LastCheckedAt
	cur.NextCheckAt = updated.NextCheckAt
	cur.LastError = updated.LastError
	cur.CreatedAt = updated.CreatedAt
	cur.UpdatedAt = updated.UpdatedAt
	_ = json.Unmarshal(updated.Config, &cur.Config)
	_ = json.Unmarshal(updated.KnownIds, &cur.KnownIDs)
	_ = json.Unmarshal(updated.KnownPrereleaseIds, &cur.KnownPrereleaseIDs)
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
	return s.queries.UpdateWatcherCheck(ctx, generated.UpdateWatcherCheckParams{
		SourceID:           sourceID,
		KnownIds:           knownBytes,
		KnownPrereleaseIds: preBytes,
		Etag:               etag,
		LastCheckedAt:      &checkedAt,
		NextCheckAt:        &nextCheck,
		LastError:          lastError,
	})
}

// ListDueWatchers returns active watcher sources due at now.
func (s *Store) ListDueWatchers(ctx context.Context, now time.Time, limit int) ([]WatcherRow, error) {
	rows, err := s.queries.ListDueWatchers(ctx, generated.ListDueWatchersParams{
		Now:   &now,
		Limit: int64(limit),
	})
	if err != nil {
		return nil, err
	}
	var out []WatcherRow
	for _, row := range rows {
		w := WatcherRow{
			SourceID:        row.SourceID,
			IntervalSeconds: int(row.IntervalSeconds),
			ETag:            row.Etag,
			LastCheckedAt:   row.LastCheckedAt,
			NextCheckAt:     row.NextCheckAt,
			LastError:       row.LastError,
			CreatedAt:       row.CreatedAt,
			UpdatedAt:       row.UpdatedAt,
		}
		_ = json.Unmarshal(row.Config, &w.Config)
		_ = json.Unmarshal(row.KnownIds, &w.KnownIDs)
		_ = json.Unmarshal(row.KnownPrereleaseIds, &w.KnownPrereleaseIDs)
		out = append(out, w)
	}
	return out, nil
}
