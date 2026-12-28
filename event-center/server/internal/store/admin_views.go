package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// APIKeySummaryRow holds non-sensitive metadata for listing API keys (never key_hash or plaintext key).
type APIKeySummaryRow struct {
	ID         uuid.UUID
	Name       string
	Prefix     string
	Scopes     []string
	ConsumerID *uuid.UUID
	RevokedAt  *time.Time
	CreatedAt  time.Time
	LastUsedAt *time.Time
}

// ListAPIKeys returns API key metadata newest first using cursor pagination.
func (s *Store) ListAPIKeys(ctx context.Context, limit int, cursor string) ([]APIKeySummaryRow, *string, error) {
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
	rows, err := s.queries.ListAPIKeys(ctx, generated.ListAPIKeysParams{
		CursorAt: cursorAt,
		CursorID: cursorID,
		Limit:    int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	out := make([]APIKeySummaryRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, APIKeySummaryRow{
			ID: r.ID, Name: r.Name, Prefix: r.Prefix, Scopes: r.Scopes,
			ConsumerID: r.ConsumerID, RevokedAt: r.RevokedAt, CreatedAt: r.CreatedAt, LastUsedAt: r.LastUsedAt,
		})
	}
	items, next := encodeNextCursor(out, limit, func(k APIKeySummaryRow) (time.Time, uuid.UUID) { return k.CreatedAt, k.ID })
	return items, next, nil
}

// AuditLogRow is a redacted audit record returned to Web Admin.
type AuditLogRow struct {
	ID          int64
	At          time.Time
	ActorKeyID  *uuid.UUID
	ActorUserID *uuid.UUID
	ActorName   string
	Action      string
	Resource    string
	ResourceID  string
	RequestID   string
	Status      int
	Metadata    map[string]any
}

// ListAuditLogs returns audit log entries newest first using id cursor pagination.
func (s *Store) ListAuditLogs(ctx context.Context, limit int, cursor, resource string, statusMin *int) ([]AuditLogRow, *string, error) {
	var resPtr *string
	if resource != "" {
		resPtr = &resource
	}
	var statusVal pgtype.Int4
	if statusMin != nil {
		statusVal = pgtype.Int4{Int32: int32(*statusMin), Valid: true}
	}
	var curVal pgtype.Int8
	if cursor != "" {
		v, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: bad cursor", ErrInvalid)
		}
		curVal = pgtype.Int8{Int64: v, Valid: true}
	}
	rows, err := s.queries.ListAuditLogs(ctx, generated.ListAuditLogsParams{
		Resource:  resPtr,
		StatusMin: statusVal,
		CursorID:  curVal,
		Limit:     int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var next *string
	if len(rows) > limit {
		rows = rows[:limit]
		c := strconv.FormatInt(rows[len(rows)-1].ID, 10)
		next = &c
	}
	out := make([]AuditLogRow, 0, len(rows))
	for _, r := range rows {
		meta := map[string]any{}
		if len(r.Metadata) > 0 {
			_ = json.Unmarshal(r.Metadata, &meta)
		}
		out = append(out, AuditLogRow{
			ID: r.ID, At: r.At, ActorKeyID: r.ActorKeyID, ActorUserID: r.ActorUserID,
			ActorName: r.ActorName, Action: r.Action, Resource: r.ResourceType,
			ResourceID: r.ResourceID, RequestID: r.RequestID, Status: int(r.Status), Metadata: meta,
		})
	}
	return out, next, nil
}

// OverviewStats aggregates dashboard counts across core tables.
type OverviewStats struct {
	SourcesTotal         int64
	SourcesActive        int64
	SourcesPaused        int64
	SourcesArchived      int64
	ConsumersTotal       int64
	ConsumersActive      int64
	SubscriptionsTotal   int64
	SubscriptionsEnabled int64
	DeliveriesPending    int64
	DeliveriesLeased     int64
	DeliveriesRetry      int64
	DeliveriesAcked      int64
	DeliveriesDeadLetter int64
	Events24h            int64
	FailingWatchers      int64
}

// GetOverview returns aggregated dashboard counts.
func (s *Store) GetOverview(ctx context.Context) (OverviewStats, error) {
	src, err := s.queries.CountSourcesByStatus(ctx)
	if err != nil {
		return OverviewStats{}, err
	}
	con, err := s.queries.CountConsumersSummary(ctx)
	if err != nil {
		return OverviewStats{}, err
	}
	sub, err := s.queries.CountSubscriptionsSummary(ctx)
	if err != nil {
		return OverviewStats{}, err
	}
	dlv, err := s.queries.CountDeliveriesByStatus(ctx)
	if err != nil {
		return OverviewStats{}, err
	}
	ev24, err := s.queries.CountEvents24h(ctx)
	if err != nil {
		return OverviewStats{}, err
	}
	failW, err := s.queries.CountFailingWatchers(ctx)
	if err != nil {
		return OverviewStats{}, err
	}
	return OverviewStats{
		SourcesTotal: src.Total, SourcesActive: src.Active, SourcesPaused: src.Paused, SourcesArchived: src.Archived,
		ConsumersTotal: con.Total, ConsumersActive: con.Active,
		SubscriptionsTotal: sub.Total, SubscriptionsEnabled: sub.Enabled,
		DeliveriesPending: dlv.Pending, DeliveriesLeased: dlv.Leased, DeliveriesRetry: dlv.Retry,
		DeliveriesAcked: dlv.Acknowledged, DeliveriesDeadLetter: dlv.DeadLetter,
		Events24h: ev24, FailingWatchers: failW,
	}, nil
}
