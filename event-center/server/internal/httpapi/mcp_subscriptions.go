package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/czllo/event-center/server/internal/filter"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

// mcpSubscriptionTools is the M3 subscription catalogue: read, manage (create/update/pause/resume),
// preview and unsubscribe. All adapters reuse the shared Server/store subscription logic directly.
func (s *Server) mcpSubscriptionTools() []mcpTool {
	return []mcpTool{
		{
			name: "list_subscriptions",
			description: "List subscriptions newest first (read-only). Returns {items, next_cursor?}; each item is a " +
				"subscription resource with id, consumer_id, source_id, title, enabled, filter, scope_mode, instructions, " +
				"instructions_revision, instructions_updated_at, instructions_updated_by, created_at and updated_at. " +
				"Optional filters: consumer_id and source_id. limit is 1-100 (default 50); pass next_cursor as " +
				"cursor for the next page. Requires subscriptions:read; never returns secrets.",
			routes: []string{"GET /api/v1/subscriptions"},
			input: mcpObject(map[string]any{
				"limit":       mcpResourceLimitProperty(),
				"cursor":      mcpResourceCursorProperty(),
				"consumer_id": mcpResourceIDProperty("Optional consumer id filter; must be a UUID."),
				"source_id":   mcpResourceIDProperty("Optional source id filter; must be a UUID."),
			}),
			call: s.mcpCallListSubscriptions,
		},
		{
			name: "get_subscription",
			description: "Read one subscription by subscription_id (read-only): id, consumer_id, source_id, title, enabled, " +
				"filter (types/conditions/rules/exclude_actors), scope_mode (legacy_v1, legacy_v2 or current), " +
				"instructions, instructions_revision, instructions_updated_at, instructions_updated_by, created_at " +
				"and updated_at. Requires subscriptions:read; never returns secrets, raw events or delivery payloads. " +
				"A legacy scope marker stays visible and is not changed by reads.",
			routes: []string{"GET /api/v1/subscriptions/:id"},
			input: mcpObject(map[string]any{
				"subscription_id": mcpResourceIDProperty("Subscription id."),
			}, "subscription_id"),
			call: s.mcpCallGetSubscription,
		},
		{
			name: "manage_subscription",
			description: "Create, update, pause or resume one subscription (write). Requires subscriptions:read and " +
				"subscriptions:write. Returns {subscription, changed, pending_repair?}; changed is true only when this " +
				"call wrote a change. Subscription responses include title (trimmed, 1-120 Unicode code points, no control " +
				"characters) and instructions (plain text, at most 16000 Unicode " +
				"code points, NUL rejected), instructions_revision, instructions_updated_at and instructions_updated_by. " +
				"action=create requires consumer_id, source_id and title (trimmed, 1-120 Unicode code points, no control " +
				"characters) and accepts an optional filter object (default {} " +
				"matches all events) and optional instructions (saved with revision 1 and source mcp when non-empty); " +
				"an enabled equivalent subscription is reused with changed=false (a different requested title is ignored " +
				"and the stored title is returned), while an existing disabled " +
				"subscription, a different filter, a legacy scope or, when instructions is explicitly supplied, " +
				"different stored instructions is returned unchanged with changed=false and pending_repair {reason: " +
				"subscription_disabled|subscription_filter_mismatch|subscription_scope_mismatch|" +
				"subscription_instructions_mismatch, subscription_id}; omitted instructions are not compared or " +
				"overwritten; existing subscriptions are never overwritten and expected_revision is rejected. " +
				"action=update requires subscription_id and at least one of title, a filter patch, or an instruction " +
				"update; title may be sent alone or with filter/instructions, and omitting title preserves the stored title. " +
				"An instruction update must send instructions together with expected_revision (non-negative integer): " +
				"empty string clears, null is rejected, the revision is checked before equality, a stale " +
				"expected_revision returns conflict with instructions_conflict and writes nothing (title and filter included), " +
				"equal text does not increase the revision, and instructions_updated_by becomes mcp; filter-only " +
				"updates leave instructions and revision unchanged. filter is a patch with rules (1-64 single-type " +
				"rules) or conditions ([] clears) and/or exclude_actors, or exclude_actors alone; omitted fields, the " +
				"stored filter form and scope_mode are preserved, semantic no-ops return changed=false without writing, " +
				"and patches with types, empty rules, rules mixed with types/conditions, conditions on a rules " +
				"subscription, or an unreadable stored filter are rejected. Instructions are persistent subscription " +
				"rules, never event content. action=pause and action=resume require only subscription_id (title, " +
				"instructions and expected_revision are rejected) and " +
				"idempotently set enabled for that subscription; they do not cancel queued deliveries, pause the shared " +
				"source or affect other subscriptions, instructions or revision. Filters use the shared validation and " +
				"matcher; GitHub webhook subscriptions also enforce wildcard syntax.",
			routes: []string{
				"GET /api/v1/subscriptions",
				"GET /api/v1/subscriptions/:id",
				"POST /api/v1/subscriptions",
				"PATCH /api/v1/subscriptions/:id",
			},
			input: mcpObject(map[string]any{
				"action": map[string]any{
					"type":        "string",
					"enum":        []string{"create", "update", "pause", "resume"},
					"description": "Operation to perform.",
				},
				"consumer_id": mcpResourceIDProperty("Consumer id; required for create and rejected for other actions."),
				"source_id":   mcpResourceIDProperty("Source id; required for create and rejected for other actions."),
				"subscription_id": mcpResourceIDProperty("Subscription id; required for update, pause and resume, " +
					"rejected for create."),
				"title": map[string]any{
					"type":        "string",
					"minLength":   1,
					"maxLength":   120,
					"pattern":     `^[^\x00-\x1f\x7f]*$`,
					"description": "Subscription title. Required for action create; optional for action update (send alone or with filter/instructions; omitted keeps the stored title); rejected for pause and resume. Trimmed on write; 1-120 Unicode code points; control characters and NUL are rejected.",
				},
				"filter": mcpSubscriptionFilterSchema("Filter for create (default {} matches all events) or the explicit " +
					"update patch (rules, conditions and/or exclude_actors, or exclude_actors alone)."),
				"instructions": map[string]any{
					"type":      "string",
					"maxLength": 16000,
					"description": "Persistent plain-text instructions for this subscription (Markdown allowed; at most " +
						"16000 Unicode code points; NUL is rejected). On create: optional and saved immediately. On update: " +
						"send together with expected_revision; empty string clears; null is rejected; a stale revision " +
						"returns conflict containing instructions_conflict.",
				},
				"expected_revision": map[string]any{
					"type":    "integer",
					"minimum": 0,
					"description": "Current instructions_revision for an instruction update; required together with " +
						"instructions for action update and rejected for other actions. Must be a non-negative integer.",
				},
			}, "action"),
			call: s.mcpCallManageSubscription,
		},
		{
			name: "preview_subscription",
			description: "Preview a subscription filter without writing or creating deliveries (read-only). Requires " +
				"subscriptions:read; providing event_id also requires events:read. Provide exactly one of subscription_id " +
				"(uses the saved source, filter and scope_mode, or a candidate filter override) or source_id together " +
				"with filter (temporary filter in current scope). filter is either legacy {types?, conditions?, " +
				"exclude_actors?} or event-rules {rules, exclude_actors?}; rules are OR alternatives each with one type, " +
				"conditions are ANDed within a rule, values are ORed by exact JSON type, and exclude_actors stays global. " +
				"Without event_id the latest 50 stored events of the source are sampled newest first; event_id evaluates " +
				"only that event. The source must be a GitHub webhook source. Returns {sample_size, matched_count, items} " +
				"where each item is {event_id, type, matched, reasons}; reasons lists ordered exclusions (legacy_scope, " +
				"type, actor, condition) and is empty when matched. A preview is bounded and is not proof of historical " +
				"delivery results.",
			routes: []string{"POST /api/v1/subscriptions/preview"},
			input: mcpObject(map[string]any{
				"source_id":       mcpResourceIDProperty("Event source id; mutually exclusive with subscription_id."),
				"subscription_id": mcpResourceIDProperty("Saved subscription id; mutually exclusive with source_id."),
				"filter":          mcpSubscriptionFilterSchema("Optional candidate filter with subscription_id; required with source_id. Evaluated only and never stored."),
				"event_id":        mcpResourceIDProperty("Optional stored event id on the same source to evaluate alone; requires events:read."),
			}),
			call: s.mcpCallPreviewSubscription,
		},
		{
			name: "unsubscribe",
			description: "Delete one subscription by subscription_id (write, irreversible). Requires subscriptions:write. " +
				"Removes only that subscription and cascades its stored delivery rows; the shared source, sibling " +
				"subscriptions and queued deliveries of other subscriptions are untouched. Returns {subscription_id, " +
				"deleted: true}; an unknown id returns not_found. Recreate a subscription to restore matching.",
			routes: []string{"DELETE /api/v1/subscriptions/:id"},
			input: mcpObject(map[string]any{
				"subscription_id": mcpResourceIDProperty("Subscription id to delete."),
			}, "subscription_id"),
			call: s.mcpCallUnsubscribe,
		},
	}
}

func mcpSubscriptionFilterSchema(description string) map[string]any {
	conditions := map[string]any{
		"type":        "array",
		"maxItems":    16,
		"description": "Optional summary conditions that must all match; [] imposes no restriction.",
		"items":       mcpSubscriptionConditionSchema(),
	}
	ruleConditions := map[string]any{
		"type":        "array",
		"maxItems":    16,
		"description": "Optional conditions for this rule that must all match; omitted or [] imposes no restriction.",
		"items":       mcpSubscriptionConditionSchema(),
	}
	return map[string]any{
		"type": "object",
		"description": description + " Exactly one form: legacy top-level {types?, conditions?, exclude_actors?} or " +
			"event rules {rules, exclude_actors?}; never mix rules with types or conditions even when empty. " +
			"Unknown fields and explicit nulls are rejected.",
		"properties": map[string]any{
			"types": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "string",
				},
				"description": "Optional event type allowlist; empty or omitted matches all events within the effective scope. Mutually exclusive with rules. GitHub webhook subscriptions in current scope accept exact types, *, and terminal action wildcards such as github.pull_request.*.",
			},
			"exclude_actors": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "string",
				},
				"description": "Global excluded actor list shared by every rule and type.",
			},
			"conditions": conditions,
			"rules": map[string]any{
				"type":        "array",
				"minItems":    1,
				"maxItems":    64,
				"description": "Event rules evaluated as OR alternatives; every rule names one event type and optional ANDed conditions. Mutually exclusive with top-level types and conditions, even when empty.",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"type": map[string]any{
							"type":        "string",
							"minLength":   1,
							"description": "One non-empty event type such as github.issue.opened, *, or github.pull_request.*.",
						},
						"conditions": ruleConditions,
					},
					"required":             []string{"type"},
					"additionalProperties": false,
				},
			},
		},
		"additionalProperties": false,
	}
}

func mcpSubscriptionConditionSchema() map[string]any {
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"field": map[string]any{
				"type":        "string",
				"minLength":   1,
				"maxLength":   64,
				"pattern":     `^[A-Za-z0-9_]{1,64}$`,
				"description": "Literal top-level saved event summary attribute: 1-64 ASCII letters, digits or underscores.",
			},
			"operator": map[string]any{
				"type":        "string",
				"enum":        []string{"in"},
				"description": `The only operator is "in": matches when the attribute equals any listed value by exact case and JSON type.`,
			},
			"values": map[string]any{
				"type":        "array",
				"minItems":    1,
				"maxItems":    32,
				"description": "1-32 values: strings of 1-256 characters, booleans, or safe integers; JSON types stay distinct.",
				"items": map[string]any{
					"oneOf": []any{
						map[string]any{"type": "string", "minLength": 1, "maxLength": 256},
						map[string]any{"type": "boolean"},
						map[string]any{"type": "integer", "minimum": -9007199254740991, "maximum": 9007199254740991},
					},
				},
			},
		},
		"required":             []string{"field", "operator", "values"},
		"additionalProperties": false,
	}
}

func mcpSubscriptionStoreError(err error) error {
	if err == nil {
		return nil
	}
	var reqErr *subscriptionRequestError
	if errors.As(err, &reqErr) {
		return mcpError("invalid_request", reqErr.detail)
	}
	if errors.Is(err, store.ErrInvalid) {
		return mcpResourceStoreError(err)
	}
	if errors.Is(err, store.ErrNotFound) {
		raw := err.Error()
		detail := strings.TrimSpace(strings.TrimPrefix(raw, "not found:"))
		if detail == "not found" {
			detail = ""
		}
		if detail == "" {
			return mcpError("not_found", "not found")
		}
		return mcpError("not_found", strings.TrimSpace(strings.TrimPrefix(detail, "not found"))+" not found")
	}
	if errors.Is(err, store.ErrInstructionsConflict) {
		return mcpError("conflict", "instructions_conflict: instructions were changed by another request; read the subscription and retry")
	}
	if errors.Is(err, store.ErrConflict) {
		message := strings.TrimSpace(strings.TrimPrefix(err.Error(), "conflict:"))
		if message == "" {
			message = "conflict"
		}
		return mcpError("conflict", message)
	}
	return err
}

func (s *Server) mcpCallListSubscriptions(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		Limit      *int    `json:"limit"`
		Cursor     *string `json:"cursor"`
		ConsumerID *string `json:"consumer_id"`
		SourceID   *string `json:"source_id"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	limit, err := mcpResourceLimit(args.Limit)
	if err != nil {
		return nil, err
	}
	cursor, err := mcpResourceCursor(args.Cursor)
	if err != nil {
		return nil, err
	}
	var consumerID, sourceID *openapi_types.UUID
	if args.ConsumerID != nil {
		id, err := mcpResourceParseID(*args.ConsumerID, "consumer_id")
		if err != nil {
			return nil, err
		}
		value := openapi_types.UUID(id)
		consumerID = &value
	}
	if args.SourceID != nil {
		id, err := mcpResourceParseID(*args.SourceID, "source_id")
		if err != nil {
			return nil, err
		}
		value := openapi_types.UUID(id)
		sourceID = &value
	}
	resp, err := s.ListSubscriptions(ctx, gen.ListSubscriptionsRequestObject{Params: gen.ListSubscriptionsParams{
		Limit: &limit, Cursor: cursor, ConsumerId: consumerID, SourceId: sourceID,
	}})
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	switch r := resp.(type) {
	case gen.ListSubscriptions200JSONResponse:
		return gen.SubscriptionList(r), nil
	default:
		return nil, errors.New("unexpected list_subscriptions response")
	}
}

func (s *Server) mcpCallGetSubscription(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		SubscriptionID string `json:"subscription_id"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	id, err := mcpResourceParseID(args.SubscriptionID, "subscription_id")
	if err != nil {
		return nil, err
	}
	resp, err := s.GetSubscription(ctx, gen.GetSubscriptionRequestObject{Id: gen.PathId(id)})
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	switch r := resp.(type) {
	case gen.GetSubscription200JSONResponse:
		return gen.Subscription(r), nil
	case gen.GetSubscription404ApplicationProblemPlusJSONResponse:
		return nil, mcpError("not_found", "subscription not found")
	default:
		return nil, errors.New("unexpected get_subscription response")
	}
}

type mcpSubscriptionManageResult struct {
	Subscription  gen.Subscription              `json:"subscription"`
	Changed       bool                          `json:"changed"`
	PendingRepair *mcpSubscriptionPendingRepair `json:"pending_repair,omitempty"`
}

type mcpSubscriptionPendingRepair struct {
	Reason         string `json:"reason"`
	SubscriptionID string `json:"subscription_id"`
}

type mcpSubscriptionManageArgs struct {
	Action           string          `json:"action"`
	ConsumerID       *string         `json:"consumer_id"`
	SourceID         *string         `json:"source_id"`
	SubscriptionID   *string         `json:"subscription_id"`
	Filter           json.RawMessage `json:"filter"`
	Title            json.RawMessage `json:"title"`
	Instructions     json.RawMessage `json:"instructions"`
	ExpectedRevision json.RawMessage `json:"expected_revision"`
}

func mcpSubscriptionParseOptionalString(raw json.RawMessage, field string) (*string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	if bytes.Equal(trimmed, []byte("null")) {
		return nil, mcpError("invalid_request", field+" must not be null")
	}
	if trimmed[0] != '"' {
		return nil, mcpError("invalid_request", field+" must be a string")
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return nil, mcpError("invalid_request", field+" must be a string")
	}
	return &value, nil
}

func mcpSubscriptionParseOptionalRevision(raw json.RawMessage, field string) (*int64, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	if bytes.Equal(trimmed, []byte("null")) {
		return nil, mcpError("invalid_request", field+" must not be null")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var number json.Number
	if err := dec.Decode(&number); err != nil {
		return nil, mcpError("invalid_request", field+" must be a non-negative integer")
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return nil, mcpError("invalid_request", field+" must be a non-negative integer")
	}
	value, err := strconv.ParseInt(number.String(), 10, 64)
	if err != nil || value < 0 {
		return nil, mcpError("invalid_request", field+" must be a non-negative integer")
	}
	return &value, nil
}

func (s *Server) mcpCallManageSubscription(ctx context.Context, raw json.RawMessage) (any, error) {
	var args mcpSubscriptionManageArgs
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	title, err := mcpSubscriptionParseOptionalString(args.Title, "title")
	if err != nil {
		return nil, err
	}
	instructions, err := mcpSubscriptionParseOptionalString(args.Instructions, "instructions")
	if err != nil {
		return nil, err
	}
	expectedRevision, err := mcpSubscriptionParseOptionalRevision(args.ExpectedRevision, "expected_revision")
	if err != nil {
		return nil, err
	}
	switch strings.TrimSpace(args.Action) {
	case "create":
		if expectedRevision != nil {
			return nil, mcpError("invalid_request", "expected_revision is not allowed with action create")
		}
		if title == nil {
			return nil, mcpError("invalid_request", "title is required for action create")
		}
		normalizedTitle, err := store.NormalizeTitle(*title)
		if err != nil {
			return nil, mcpSubscriptionStoreError(err)
		}
		return s.mcpManageSubscriptionCreate(ctx, args.ConsumerID, args.SourceID, args.SubscriptionID, args.Filter, normalizedTitle, instructions)
	case "update":
		if (instructions == nil) != (expectedRevision == nil) {
			return nil, mcpError("invalid_request", "instructions and expected_revision must be provided together for action update")
		}
		return s.mcpManageSubscriptionUpdate(ctx, args.SubscriptionID, args.ConsumerID, args.SourceID, args.Filter, title, instructions, expectedRevision)
	case "pause":
		if title != nil || instructions != nil || expectedRevision != nil {
			return nil, mcpError("invalid_request", "title, instructions and expected_revision are not allowed with action pause")
		}
		return s.mcpManageSubscriptionSetEnabled(ctx, args, false)
	case "resume":
		if title != nil || instructions != nil || expectedRevision != nil {
			return nil, mcpError("invalid_request", "title, instructions and expected_revision are not allowed with action resume")
		}
		return s.mcpManageSubscriptionSetEnabled(ctx, args, true)
	default:
		return nil, mcpError("invalid_request", "action must be create, update, pause or resume")
	}
}

func (s *Server) mcpManageSubscriptionCreate(ctx context.Context, consumerRaw, sourceRaw, subscriptionRaw *string, rawFilter json.RawMessage, title string, instructions *string) (any, error) {
	if subscriptionRaw != nil {
		return nil, mcpError("invalid_request", "subscription_id is not allowed with action create")
	}
	if consumerRaw == nil || strings.TrimSpace(*consumerRaw) == "" {
		return nil, mcpError("invalid_request", "consumer_id is required for action create")
	}
	if sourceRaw == nil || strings.TrimSpace(*sourceRaw) == "" {
		return nil, mcpError("invalid_request", "source_id is required for action create")
	}
	consumerID, err := mcpResourceParseID(*consumerRaw, "consumer_id")
	if err != nil {
		return nil, err
	}
	sourceID, err := mcpResourceParseID(*sourceRaw, "source_id")
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(rawFilter)) == 0 {
		rawFilter = json.RawMessage(`{}`)
	} else {
		rawFilter = append(json.RawMessage(nil), rawFilter...)
	}
	if instructions != nil {
		if err := store.ValidateInstructions(*instructions); err != nil {
			return nil, mcpSubscriptionStoreError(err)
		}
	}
	src, err := s.store.GetSource(ctx, sourceID)
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	if err := validateSubscriptionFilterForSource(src, rawFilter); err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	requestedCanon, err := canonicalSubscriptionFilter(rawFilter)
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	existing, _, err := s.store.ListSubscriptions(ctx, 1, "", &consumerID, &sourceID)
	if err != nil {
		return nil, err
	}
	if len(existing) > 0 {
		cur := existing[0]
		var pending *mcpSubscriptionPendingRepair
		switch {
		case !cur.Enabled:
			pending = &mcpSubscriptionPendingRepair{Reason: "subscription_disabled", SubscriptionID: cur.ID.String()}
		default:
			existingCanon, canonErr := canonicalSubscriptionFilter(cur.Filter)
			if canonErr != nil || existingCanon != requestedCanon {
				pending = &mcpSubscriptionPendingRepair{Reason: "subscription_filter_mismatch", SubscriptionID: cur.ID.String()}
			} else if cur.ScopeMode != "" && cur.ScopeMode != "current" {
				pending = &mcpSubscriptionPendingRepair{Reason: "subscription_scope_mismatch", SubscriptionID: cur.ID.String()}
			} else if instructions != nil && cur.Instructions != *instructions {
				pending = &mcpSubscriptionPendingRepair{Reason: "subscription_instructions_mismatch", SubscriptionID: cur.ID.String()}
			}
		}
		return mcpSubscriptionManageResult{Subscription: subscriptionAPI(cur), Changed: false, PendingRepair: pending}, nil
	}
	instructionsText := ""
	if instructions != nil {
		instructionsText = *instructions
	}
	row, err := s.store.CreateSubscriptionWithTitle(ctx, consumerID, sourceID, title, true, rawFilter, instructionsText, "mcp")
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	return mcpSubscriptionManageResult{Subscription: subscriptionAPI(row), Changed: true}, nil
}

func (s *Server) mcpManageSubscriptionUpdate(ctx context.Context, subscriptionRaw, consumerRaw, sourceRaw *string, rawFilter json.RawMessage, title, instructions *string, expectedRevision *int64) (any, error) {
	if consumerRaw != nil || sourceRaw != nil {
		return nil, mcpError("invalid_request", "consumer_id and source_id are not allowed with action update")
	}
	if subscriptionRaw == nil || strings.TrimSpace(*subscriptionRaw) == "" {
		return nil, mcpError("invalid_request", "subscription_id is required for action update")
	}
	hasTitle := title != nil
	hasFilter := len(bytes.TrimSpace(rawFilter)) > 0
	if !hasTitle && !hasFilter && instructions == nil {
		return nil, mcpError("invalid_request", "title, filter or instructions with expected_revision is required for action update")
	}
	if instructions != nil && expectedRevision == nil {
		return nil, mcpError("invalid_request", "instructions and expected_revision must be provided together for action update")
	}
	if expectedRevision != nil && instructions == nil {
		return nil, mcpError("invalid_request", "instructions and expected_revision must be provided together for action update")
	}
	if title != nil {
		normalizedTitle, err := store.NormalizeTitle(*title)
		if err != nil {
			return nil, mcpSubscriptionStoreError(err)
		}
		title = &normalizedTitle
	}
	if instructions != nil {
		if err := store.ValidateInstructions(*instructions); err != nil {
			return nil, mcpSubscriptionStoreError(err)
		}
	}
	subID, err := mcpResourceParseID(*subscriptionRaw, "subscription_id")
	if err != nil {
		return nil, err
	}
	cur, err := s.store.GetSubscription(ctx, subID)
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	var src store.SourceRow
	var patch json.RawMessage
	if hasFilter {
		src, err = s.store.GetSource(ctx, cur.SourceID)
		if err != nil {
			return nil, mcpSubscriptionStoreError(err)
		}
		patch = append(json.RawMessage(nil), rawFilter...)
	}
	row, changed, err := s.store.UpdateSubscription(ctx, subID, func(locked store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := locked
		didChange := false
		if instructions != nil {
			instructionsChanged, err := store.ApplyInstructions(&next, *instructions, *expectedRevision, "mcp")
			if err != nil {
				return locked, false, err
			}
			didChange = instructionsChanged
		}
		if title != nil {
			titleChanged, err := store.ApplyTitle(&next, *title)
			if err != nil {
				return locked, false, err
			}
			if titleChanged {
				didChange = true
			}
		}
		if hasFilter {
			merged, filterChanged, err := mergeSubscriptionFilterPatch(locked.Filter, patch)
			if err != nil {
				return locked, false, err
			}
			if filterChanged {
				if isGitHubWebhookSource(src) {
					if err := filter.ValidateGitHubFilter(filter.Parse(merged)); err != nil {
						return locked, false, invalidSubscriptionRequest(err.Error())
					}
				}
				next.Filter = merged
				didChange = true
			}
		}
		if !didChange {
			return locked, false, nil
		}
		return next, true, nil
	})
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	return mcpSubscriptionManageResult{Subscription: subscriptionAPI(row), Changed: changed}, nil
}

func (s *Server) mcpManageSubscriptionSetEnabled(ctx context.Context, args mcpSubscriptionManageArgs, enabled bool) (any, error) {
	action := "pause"
	if enabled {
		action = "resume"
	}
	if args.ConsumerID != nil || args.SourceID != nil || len(bytes.TrimSpace(args.Title)) > 0 || len(bytes.TrimSpace(args.Filter)) > 0 ||
		len(bytes.TrimSpace(args.Instructions)) > 0 || len(bytes.TrimSpace(args.ExpectedRevision)) > 0 {
		return nil, mcpError("invalid_request", "consumer_id, source_id, title, filter, instructions and expected_revision are not allowed with action "+action)
	}
	if args.SubscriptionID == nil || strings.TrimSpace(*args.SubscriptionID) == "" {
		return nil, mcpError("invalid_request", "subscription_id is required for action "+action)
	}
	id, err := mcpResourceParseID(*args.SubscriptionID, "subscription_id")
	if err != nil {
		return nil, err
	}
	row, changed, err := s.store.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		if cur.Enabled == enabled {
			return cur, false, nil
		}
		next := cur
		next.Enabled = enabled
		return next, true, nil
	})
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	return mcpSubscriptionManageResult{Subscription: subscriptionAPI(row), Changed: changed}, nil
}

type mcpSubscriptionDeleted struct {
	SubscriptionID string `json:"subscription_id"`
	Deleted        bool   `json:"deleted"`
}

func (s *Server) mcpCallUnsubscribe(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		SubscriptionID string `json:"subscription_id"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	id, err := mcpResourceParseID(args.SubscriptionID, "subscription_id")
	if err != nil {
		return nil, err
	}
	resp, err := s.DeleteSubscription(ctx, gen.DeleteSubscriptionRequestObject{Id: gen.PathId(id)})
	if err != nil {
		return nil, mcpSubscriptionStoreError(err)
	}
	switch resp.(type) {
	case gen.DeleteSubscription204Response:
		return mcpSubscriptionDeleted{SubscriptionID: id.String(), Deleted: true}, nil
	case gen.DeleteSubscription404ApplicationProblemPlusJSONResponse:
		return nil, mcpError("not_found", "subscription not found")
	default:
		return nil, errors.New("unexpected unsubscribe response")
	}
}

func (s *Server) mcpCallPreviewSubscription(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		SourceID       string          `json:"source_id"`
		SubscriptionID string          `json:"subscription_id"`
		Filter         json.RawMessage `json:"filter"`
		EventID        string          `json:"event_id"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	hasSource := strings.TrimSpace(args.SourceID) != ""
	hasSubscription := strings.TrimSpace(args.SubscriptionID) != ""
	if hasSource == hasSubscription {
		return nil, mcpError("invalid_request", "provide exactly one of source_id or subscription_id")
	}
	if hasSource && len(bytes.TrimSpace(args.Filter)) == 0 {
		return nil, mcpError("invalid_request", "filter is required with source_id")
	}
	var eventID *uuid.UUID
	if strings.TrimSpace(args.EventID) != "" {
		principal, ok := principalFromCtx(ctx)
		if !ok {
			return nil, mcpError("unauthorized", "authentication required")
		}
		if !principal.Has("events:read") {
			return nil, mcpError("forbidden", "missing scope: events:read")
		}
		parsed, err := mcpResourceParseID(args.EventID, "event_id")
		if err != nil {
			return nil, err
		}
		eventID = &parsed
	}
	var in previewSubscriptionInput
	if hasSource {
		sourceID, err := mcpResourceParseID(args.SourceID, "source_id")
		if err != nil {
			return nil, err
		}
		in.SourceID = sourceID
		in.Filter = append(json.RawMessage(nil), args.Filter...)
	} else {
		subID, err := mcpResourceParseID(args.SubscriptionID, "subscription_id")
		if err != nil {
			return nil, err
		}
		sub, err := s.store.GetSubscription(ctx, subID)
		if err != nil {
			return nil, mcpSubscriptionStoreError(err)
		}
		in.SourceID = sub.SourceID
		in.SubscriptionID = &subID
		if len(bytes.TrimSpace(args.Filter)) > 0 {
			in.Filter = append(json.RawMessage(nil), args.Filter...)
		} else {
			in.Filter = append(json.RawMessage(nil), sub.Filter...)
		}
	}
	in.EventID = eventID
	res, err := s.previewSubscription(ctx, in)
	if err != nil {
		var reqErr *previewRequestError
		if errors.As(err, &reqErr) {
			switch reqErr.Status {
			case http.StatusBadRequest:
				return nil, mcpError("invalid_request", reqErr.Detail)
			case http.StatusForbidden:
				return nil, mcpError("forbidden", reqErr.Detail)
			case http.StatusNotFound:
				return nil, mcpError("not_found", reqErr.Detail)
			}
		}
		return nil, err
	}
	items := make([]gen.SubscriptionPreviewItem, 0, len(res.Items))
	for _, it := range res.Items {
		reasons := append([]string{}, it.Reasons...)
		items = append(items, gen.SubscriptionPreviewItem{
			EventId: uid(it.EventID),
			Type:    it.Type,
			Matched: it.Matched,
			Reasons: reasons,
		})
	}
	return gen.SubscriptionPreview{
		Items:        items,
		MatchedCount: res.MatchedCount,
		SampleSize:   res.SampleSize,
	}, nil
}

// ---- subscription filter canonicalization and patch merge ----

func mcpSubscriptionDecodeFilterObject(raw json.RawMessage) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, invalidSubscriptionRequest("filter must be a JSON object")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, invalidSubscriptionRequest("filter must be a JSON object")
	}
	return obj, nil
}

func mcpSubscriptionDecodeStringList(raw json.RawMessage, field string) ([]string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, invalidSubscriptionRequest(field + " must be an array of strings")
	}
	var items []json.RawMessage
	if err := json.Unmarshal(trimmed, &items); err != nil {
		return nil, invalidSubscriptionRequest(field + " must be an array of strings")
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		value := bytes.TrimSpace(item)
		if len(value) == 0 || value[0] != '"' {
			return nil, invalidSubscriptionRequest(field + " must be an array of strings")
		}
		var text string
		if err := json.Unmarshal(value, &text); err != nil {
			return nil, invalidSubscriptionRequest(field + " must be an array of strings")
		}
		out = append(out, text)
	}
	return out, nil
}

func mcpSubscriptionCanonicalSet(items []string) string {
	seen := make(map[string]bool, len(items))
	unique := make([]string, 0, len(items))
	for _, item := range items {
		if !seen[item] {
			seen[item] = true
			unique = append(unique, item)
		}
	}
	sort.Strings(unique)
	encoded, _ := json.Marshal(unique)
	return string(encoded)
}

func mcpSubscriptionCanonicalValue(value any) (string, error) {
	switch typed := value.(type) {
	case string:
		encoded, _ := json.Marshal(typed)
		return "s:" + string(encoded), nil
	case bool:
		if typed {
			return "b:1", nil
		}
		return "b:0", nil
	case json.Number:
		rat, ok := new(big.Rat).SetString(string(typed))
		if !ok || !rat.IsInt() {
			return "", invalidSubscriptionRequest("condition value must be a string, boolean or safe integer")
		}
		return "n:" + rat.Num().String(), nil
	default:
		return "", invalidSubscriptionRequest("condition value must be a string, boolean or safe integer")
	}
}

type mcpSubscriptionConditionValue struct {
	Field    string `json:"field"`
	Operator string `json:"operator"`
	Values   []any  `json:"values"`
}

func mcpSubscriptionCanonicalConditions(raw json.RawMessage) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return "", invalidSubscriptionRequest("conditions must be an array")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var conditions []mcpSubscriptionConditionValue
	if err := dec.Decode(&conditions); err != nil {
		return "", invalidSubscriptionRequest("conditions must be an array")
	}
	entries := make(map[string]bool, len(conditions))
	for _, condition := range conditions {
		values := make(map[string]bool, len(condition.Values))
		for _, value := range condition.Values {
			canonical, err := mcpSubscriptionCanonicalValue(value)
			if err != nil {
				return "", err
			}
			values[canonical] = true
		}
		sortedValues := make([]string, 0, len(values))
		for value := range values {
			sortedValues = append(sortedValues, value)
		}
		sort.Strings(sortedValues)
		encoded, _ := json.Marshal([]any{condition.Field, condition.Operator, sortedValues})
		entries[string(encoded)] = true
	}
	keys := make([]string, 0, len(entries))
	for key := range entries {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	encoded, _ := json.Marshal(keys)
	return string(encoded), nil
}

func mcpSubscriptionCanonicalRules(raw json.RawMessage) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return "", invalidSubscriptionRequest("rules must be an array")
	}
	var rawRules []json.RawMessage
	if err := json.Unmarshal(trimmed, &rawRules); err != nil {
		return "", invalidSubscriptionRequest("rules must be an array")
	}
	entries := make(map[string]bool, len(rawRules))
	for _, rawRule := range rawRules {
		rule := bytes.TrimSpace(rawRule)
		if len(rule) == 0 || rule[0] != '{' {
			return "", invalidSubscriptionRequest("rule must be an object")
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(rule, &fields); err != nil {
			return "", invalidSubscriptionRequest("rule must be an object")
		}
		typeRaw, ok := fields["type"]
		if !ok {
			return "", invalidSubscriptionRequest("rule type is required")
		}
		typeTrimmed := bytes.TrimSpace(typeRaw)
		if len(typeTrimmed) == 0 || typeTrimmed[0] != '"' {
			return "", invalidSubscriptionRequest("rule type must be a non-empty string")
		}
		var ruleType string
		if err := json.Unmarshal(typeTrimmed, &ruleType); err != nil || ruleType == "" {
			return "", invalidSubscriptionRequest("rule type must be a non-empty string")
		}
		conditionsCanon := "[]"
		if conditionsRaw, ok := fields["conditions"]; ok {
			canonical, err := mcpSubscriptionCanonicalConditions(conditionsRaw)
			if err != nil {
				return "", err
			}
			conditionsCanon = canonical
		}
		encoded, _ := json.Marshal([]any{ruleType, conditionsCanon})
		entries[string(encoded)] = true
	}
	keys := make([]string, 0, len(entries))
	for key := range entries {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	encoded, _ := json.Marshal(keys)
	return string(encoded), nil
}

// canonicalSubscriptionFilter returns a canonical string for semantic equality of valid filters:
// array order and duplicates do not matter, missing empty collections equal [], JSON value types stay distinct,
// and the two filter forms (legacy types/conditions versus rules) never compare equal.
func canonicalSubscriptionFilter(raw json.RawMessage) (string, error) {
	obj, err := mcpSubscriptionDecodeFilterObject(raw)
	if err != nil {
		return "", err
	}
	for key := range obj {
		switch key {
		case "types", "exclude_actors", "conditions", "rules":
		default:
			return "", invalidSubscriptionRequest(fmt.Sprintf("filter has unexpected property %q", key))
		}
	}
	if err := filter.ValidateRaw(raw); err != nil {
		return "", invalidSubscriptionRequest(err.Error())
	}
	actorsCanon := "[]"
	if actorsRaw, ok := obj["exclude_actors"]; ok {
		actors, err := mcpSubscriptionDecodeStringList(actorsRaw, "exclude_actors")
		if err != nil {
			return "", err
		}
		actorsCanon = mcpSubscriptionCanonicalSet(actors)
	}
	if rulesRaw, ok := obj["rules"]; ok {
		rulesCanon, err := mcpSubscriptionCanonicalRules(rulesRaw)
		if err != nil {
			return "", err
		}
		return "rules:" + rulesCanon + "|actors:" + actorsCanon, nil
	}
	typesCanon := "[]"
	if typesRaw, ok := obj["types"]; ok {
		types, err := mcpSubscriptionDecodeStringList(typesRaw, "types")
		if err != nil {
			return "", err
		}
		typesCanon = mcpSubscriptionCanonicalSet(types)
	}
	conditionsCanon := "[]"
	if conditionsRaw, ok := obj["conditions"]; ok {
		canonical, err := mcpSubscriptionCanonicalConditions(conditionsRaw)
		if err != nil {
			return "", err
		}
		conditionsCanon = canonical
	}
	return "legacy:types:" + typesCanon + "|conditions:" + conditionsCanon + "|actors:" + actorsCanon, nil
}

func mcpSubscriptionArrayEmpty(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return false
	}
	var items []json.RawMessage
	if err := json.Unmarshal(trimmed, &items); err != nil {
		return false
	}
	return len(items) == 0
}

// mergeSubscriptionFilterPatch applies an explicit patch to the stored filter. Unspecified fields and the stored
// scope stay untouched. A rules patch replaces the legacy type/condition form, conditions patches require a legacy
// filter, and types cannot be patched. The stored filter must be valid and mergeable; otherwise the update is
// rejected instead of silently widening or dropping restrictions.
func mergeSubscriptionFilterPatch(existing, patch json.RawMessage) (json.RawMessage, bool, error) {
	existingObj, err := mcpSubscriptionDecodeFilterObject(existing)
	if err != nil {
		return nil, false, invalidSubscriptionRequest("stored subscription filter is missing or invalid: " + err.Error())
	}
	existingCanon, err := canonicalSubscriptionFilter(existing)
	if err != nil {
		detail := "stored subscription filter is invalid"
		var reqErr *subscriptionRequestError
		if errors.As(err, &reqErr) && reqErr.detail != "" {
			detail = "stored subscription filter is invalid: " + reqErr.detail
		}
		return nil, false, invalidSubscriptionRequest(detail)
	}
	patchObj, err := mcpSubscriptionDecodeFilterObject(patch)
	if err != nil {
		return nil, false, invalidSubscriptionRequest("update filter must be an object")
	}
	if len(patchObj) == 0 {
		return nil, false, invalidSubscriptionRequest("update filter must contain rules, conditions or exclude_actors")
	}
	hasRules, hasConditions, hasActors := false, false, false
	for key := range patchObj {
		switch key {
		case "rules":
			hasRules = true
		case "conditions":
			hasConditions = true
		case "exclude_actors":
			hasActors = true
		case "types":
			return nil, false, invalidSubscriptionRequest("update filter cannot patch types; use rules or conditions")
		default:
			return nil, false, invalidSubscriptionRequest(fmt.Sprintf("update filter has unexpected property %q", key))
		}
	}
	if hasRules && hasConditions {
		return nil, false, invalidSubscriptionRequest("update filter cannot mix rules and conditions")
	}
	if hasRules || hasConditions {
		if err := filter.ValidateRaw(patch); err != nil {
			return nil, false, invalidSubscriptionRequest(err.Error())
		}
	}
	if hasConditions {
		if _, usesRules := existingObj["rules"]; usesRules {
			return nil, false, invalidSubscriptionRequest("subscription uses event rules; update its rules or exclude_actors instead of conditions")
		}
	}
	if hasActors {
		if _, err := mcpSubscriptionDecodeStringList(patchObj["exclude_actors"], "exclude_actors"); err != nil {
			return nil, false, err
		}
	}
	merged := make(map[string]json.RawMessage, len(existingObj)+1)
	for key, value := range existingObj {
		merged[key] = value
	}
	if hasRules {
		delete(merged, "types")
		delete(merged, "conditions")
		merged["rules"] = append(json.RawMessage(nil), bytes.TrimSpace(patchObj["rules"])...)
	}
	if hasConditions {
		if mcpSubscriptionArrayEmpty(patchObj["conditions"]) {
			delete(merged, "conditions")
		} else {
			merged["conditions"] = append(json.RawMessage(nil), bytes.TrimSpace(patchObj["conditions"])...)
		}
	}
	if hasActors {
		if mcpSubscriptionArrayEmpty(patchObj["exclude_actors"]) {
			delete(merged, "exclude_actors")
		} else {
			merged["exclude_actors"] = append(json.RawMessage(nil), bytes.TrimSpace(patchObj["exclude_actors"])...)
		}
	}
	mergedRaw, err := json.Marshal(merged)
	if err != nil {
		return nil, false, err
	}
	mergedCanon, err := canonicalSubscriptionFilter(mergedRaw)
	if err != nil {
		return nil, false, err
	}
	return mergedRaw, mergedCanon != existingCanon, nil
}
