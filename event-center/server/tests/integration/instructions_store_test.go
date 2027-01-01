package integration

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/store"
)

func siJSONEqual(t *testing.T, raw []byte, want string) bool {
	t.Helper()
	var a, b any
	if err := json.Unmarshal(raw, &a); err != nil {
		t.Fatalf("unmarshal filter %s: %v", raw, err)
	}
	if err := json.Unmarshal([]byte(want), &b); err != nil {
		t.Fatalf("unmarshal want filter %s: %v", want, err)
	}
	return reflect.DeepEqual(a, b)
}

func siSubRowEqual(a, b store.SubscriptionRow) bool {
	return a.ID == b.ID && a.ConsumerID == b.ConsumerID && a.SourceID == b.SourceID && a.Enabled == b.Enabled &&
		string(a.Filter) == string(b.Filter) && a.ScopeMode == b.ScopeMode && a.Instructions == b.Instructions &&
		a.InstructionsRevision == b.InstructionsRevision && a.InstructionsUpdatedAt.Equal(b.InstructionsUpdatedAt) &&
		a.InstructionsUpdatedBy == b.InstructionsUpdatedBy && a.CreatedAt.Equal(b.CreatedAt) && a.UpdatedAt.Equal(b.UpdatedAt)
}

func TestInstructionsStoreValidationAndHelpers(t *testing.T) {
	okTexts := []string{
		"",
		"plain text\n\n# Markdown\n- item\n",
		strings.Repeat("a", 16000),
		strings.Repeat("界", 16000),
		strings.Repeat("😀", 16000),
	}
	for i, text := range okTexts {
		if err := store.ValidateInstructions(text); err != nil {
			t.Fatalf("ValidateInstructions(valid case %d) = %v, want nil", i, err)
		}
	}
	badTexts := []string{
		"a\x00b",
		strings.Repeat("a", 16001),
		strings.Repeat("界", 16001),
		strings.Repeat("😀", 16001),
	}
	for i, text := range badTexts {
		if err := store.ValidateInstructions(text); !errors.Is(err, store.ErrInvalid) {
			t.Fatalf("ValidateInstructions(invalid case %d) = %v, want ErrInvalid", i, err)
		}
	}

	baseTime := time.Date(2025, 1, 2, 3, 4, 5, 0, time.UTC)
	row := store.SubscriptionRow{Instructions: "same", InstructionsRevision: 2, InstructionsUpdatedAt: baseTime, InstructionsUpdatedBy: "management"}

	// A stale revision always conflicts, even when the submitted text equals the stored text.
	stale := row
	if changed, err := store.ApplyInstructions(&stale, "same", 1, "management"); changed || !errors.Is(err, store.ErrInstructionsConflict) {
		t.Fatalf("stale same-text ApplyInstructions = (%v, %v), want (false, ErrInstructionsConflict)", changed, err)
	}
	if !siSubRowEqual(stale, row) {
		t.Fatalf("conflict mutated row: got %+v, want %+v", stale, row)
	}

	// Input validation happens before any mutation.
	for _, tc := range []struct {
		name     string
		text     string
		expected int64
		by       string
	}{
		{"NUL", "a\x00", 2, "management"},
		{"too long", strings.Repeat("a", 16001), 2, "management"},
		{"negative revision", "new", -1, "management"},
		{"legacy source", "new", 2, "legacy"},
		{"empty source", "new", 2, ""},
		{"receiver create-like source rejected only on create", "new", 2, "unknown"},
	} {
		candidate := row
		if changed, err := store.ApplyInstructions(&candidate, tc.text, tc.expected, tc.by); changed || !errors.Is(err, store.ErrInvalid) {
			t.Fatalf("%s ApplyInstructions = (%v, %v), want (false, ErrInvalid)", tc.name, changed, err)
		}
		if !siSubRowEqual(candidate, row) {
			t.Fatalf("%s invalid ApplyInstructions mutated row", tc.name)
		}
	}

	// Same text at the current revision is a no-op that keeps the timestamp and revision.
	same := row
	if changed, err := store.ApplyInstructions(&same, "same", 2, "mcp"); changed || err != nil {
		t.Fatalf("same-value ApplyInstructions = (%v, %v), want (false, nil)", changed, err)
	}
	if !siSubRowEqual(same, row) {
		t.Fatalf("same-value ApplyInstructions mutated row: got %+v, want %+v", same, row)
	}

	// A real change increments the revision and records the new source.
	changedRow := row
	changed, err := store.ApplyInstructions(&changedRow, "new text", 2, "mcp")
	if err != nil || !changed {
		t.Fatalf("ApplyInstructions change = (%v, %v), want (true, nil)", changed, err)
	}
	if changedRow.Instructions != "new text" || changedRow.InstructionsRevision != 3 || changedRow.InstructionsUpdatedBy != "mcp" || !changedRow.InstructionsUpdatedAt.After(baseTime) {
		t.Fatalf("ApplyInstructions change row = %+v", changedRow)
	}

	// Creation sources are limited to management and mcp; invalid input never reaches the database.
	ctx := context.Background()
	s := store.New(testApp.Pool())
	for _, tc := range []struct {
		name     string
		text     string
		by       string
		wantSent error
	}{
		{"legacy create", "", "legacy", store.ErrInvalid},
		{"receiver create", "", "receiver", store.ErrInvalid},
		{"empty source create", "", "", store.ErrInvalid},
		{"invalid text create", "a\x00b", "management", store.ErrInvalid},
		{"too long create", strings.Repeat("a", 16001), "mcp", store.ErrInvalid},
	} {
		if _, err := s.CreateSubscriptionWithInstructions(ctx, uuid.New(), uuid.New(), true, json.RawMessage(`{}`), tc.text, tc.by); !errors.Is(err, tc.wantSent) {
			t.Fatalf("%s CreateSubscriptionWithInstructions error = %v, want %v", tc.name, err, tc.wantSent)
		}
	}
}

// TestInstructionsClaimJoinGuardsConsumerMismatch inserts an anomalous delivery row whose consumer_id differs from
// its subscription owner. The claim join must match both ids so another tenant's instructions snapshot is never claimed.
func TestInstructionsClaimJoinGuardsConsumerMismatch(t *testing.T) {
	ctx := context.Background()
	pool := testApp.Pool()
	s := store.New(pool)
	suffix := uuid.NewString()[:8]
	consumerA := ghSeedConsumer(t, pool, "si-mismatch-a-"+suffix)
	consumerB := ghSeedConsumer(t, pool, "si-mismatch-b-"+suffix)
	sourceID := ghSeedSource(t, pool, "si-mismatch-src-"+suffix, "webhook", "generic", "")
	subB, err := s.CreateSubscriptionWithInstructions(ctx, consumerB, sourceID, true, json.RawMessage(`{}`), "tenant-b-secret", "management")
	if err != nil {
		t.Fatalf("create tenant B subscription: %v", err)
	}
	eventID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO events(id, source_id, external_id, type, occurred_at) VALUES($1, $2, $3, 'deploy.finished', now())`,
		eventID, sourceID, "mismatch-"+suffix); err != nil {
		t.Fatalf("seed event: %v", err)
	}
	deliveryID := uuid.New()
	if _, err := pool.Exec(ctx, `
		INSERT INTO deliveries(id, subscription_id, consumer_id, event_id, status, max_attempts)
		VALUES($1, $2, $3, $4, 'pending', 3)`, deliveryID, subB.ID, consumerA, eventID); err != nil {
		t.Fatalf("seed mismatched delivery: %v", err)
	}
	for _, tc := range []struct {
		name       string
		consumerID uuid.UUID
	}{
		{"delivery consumer", consumerA},
		{"subscription owner", consumerB},
	} {
		claimed, err := s.ClaimDeliveries(ctx, tc.consumerID, 10, time.Minute)
		if err != nil {
			t.Fatalf("claim for %s: %v", tc.name, err)
		}
		if len(claimed) != 0 {
			t.Fatalf("claim for %s returned %d items, want 0: %+v", tc.name, len(claimed), claimed)
		}
	}
	var status string
	var attempts int
	if err := pool.QueryRow(ctx, `SELECT status, attempt_count FROM deliveries WHERE id = $1`, deliveryID).Scan(&status, &attempts); err != nil {
		t.Fatalf("read mismatched delivery: %v", err)
	}
	if status != "pending" || attempts != 0 {
		t.Fatalf("mismatched delivery was mutated: status=%s attempts=%d", status, attempts)
	}
}

func TestInstructionsStorePersistenceHistoryAndCAS(t *testing.T) {
	ctx := context.Background()
	pool := testApp.Pool()
	s := store.New(pool)
	suffix := uuid.NewString()[:8]
	consumerID := ghSeedConsumer(t, pool, "si-store-consumer-"+suffix)
	otherConsumerID := ghSeedConsumer(t, pool, "si-store-other-"+suffix)
	sourceID := ghSeedSource(t, pool, "si-store-source-"+suffix, "webhook", "generic", "")

	// Creation without instructions: revision 0, source mcp, initial time equals created_at, no history.
	empty, err := s.CreateSubscriptionWithInstructions(ctx, consumerID, sourceID, true, json.RawMessage(`{}`), "", "mcp")
	if err != nil {
		t.Fatalf("create empty subscription: %v", err)
	}
	if empty.Instructions != "" || empty.InstructionsRevision != 0 || empty.InstructionsUpdatedBy != "mcp" || !empty.InstructionsUpdatedAt.Equal(empty.CreatedAt) {
		t.Fatalf("created empty subscription = %+v", empty)
	}
	if hist := siHistoryRows(t, pool, empty.ID.String()); len(hist) != 0 {
		t.Fatalf("empty creation wrote history: %+v", hist)
	}

	// Creation with instructions: revision 1 and one history row in the same transaction.
	text1 := "first instructions\nsecond line"
	created, err := s.CreateSubscriptionWithInstructions(ctx, consumerID, sourceID, true, json.RawMessage(`{"types":["deploy.finished"]}`), text1, "management")
	if err != nil {
		t.Fatalf("create subscription with instructions: %v", err)
	}
	id := created.ID
	if created.Instructions != text1 || created.InstructionsRevision != 1 || created.InstructionsUpdatedBy != "management" || !created.InstructionsUpdatedAt.Equal(created.CreatedAt) {
		t.Fatalf("created subscription with instructions = %+v", created)
	}
	hist := siHistoryRows(t, pool, id.String())
	if len(hist) != 1 || hist[0].Revision != 1 || hist[0].Instructions != text1 || hist[0].UpdatedBy != "management" || !hist[0].UpdatedAt.Equal(created.InstructionsUpdatedAt) {
		t.Fatalf("creation history = %+v", hist)
	}

	// Update instructions and filter in one locked transaction.
	filter2 := json.RawMessage(`{"types":["deploy.failed"]}`)
	time.Sleep(5 * time.Millisecond)
	updated, changed, err := s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		changed, err := store.ApplyInstructions(&next, "second", 1, "mcp")
		if err != nil {
			return cur, false, err
		}
		next.Filter = filter2
		return next, changed, nil
	})
	if err != nil || !changed {
		t.Fatalf("UpdateSubscription instructions+filter = (%+v, %v, %v)", updated, changed, err)
	}
	if updated.Instructions != "second" || updated.InstructionsRevision != 2 || updated.InstructionsUpdatedBy != "mcp" || !siJSONEqual(t, updated.Filter, string(filter2)) {
		t.Fatalf("updated subscription = %+v", updated)
	}
	if !updated.InstructionsUpdatedAt.After(created.InstructionsUpdatedAt) {
		t.Fatalf("instructions_updated_at did not advance: %v -> %v", created.InstructionsUpdatedAt, updated.InstructionsUpdatedAt)
	}
	hist = siHistoryRows(t, pool, id.String())
	if len(hist) != 2 || hist[1].Revision != 2 || hist[1].Instructions != "second" || hist[1].UpdatedBy != "mcp" || !hist[1].UpdatedAt.Equal(updated.InstructionsUpdatedAt) {
		t.Fatalf("update history = %+v", hist)
	}

	// Same value with current revision: changed=false, no write, no history.
	same, changed, err := s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		changed, err := store.ApplyInstructions(&next, "second", 2, "management")
		if err != nil || !changed {
			return cur, false, err
		}
		return next, true, nil
	})
	if err != nil || changed {
		t.Fatalf("same-value UpdateSubscription = (%v, %v)", changed, err)
	}
	if same.Instructions != "second" || same.InstructionsRevision != 2 || same.InstructionsUpdatedBy != "mcp" || !same.InstructionsUpdatedAt.Equal(updated.InstructionsUpdatedAt) {
		t.Fatalf("same-value UpdateSubscription changed row: %+v", same)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 2 {
		t.Fatalf("same-value UpdateSubscription wrote history: %+v", hist)
	}

	// Stale revision combined with a filter change rolls back the whole transaction.
	_, _, err = s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		if _, err := store.ApplyInstructions(&next, "stale", 1, "management"); err != nil {
			return cur, false, err
		}
		next.Filter = json.RawMessage(`{"types":["should-not-stick"]}`)
		return next, true, nil
	})
	if !errors.Is(err, store.ErrInstructionsConflict) {
		t.Fatalf("stale UpdateSubscription error = %v, want ErrInstructionsConflict", err)
	}
	afterConflict, err := s.GetSubscription(ctx, id)
	if err != nil {
		t.Fatalf("get after conflict: %v", err)
	}
	if afterConflict.Instructions != "second" || afterConflict.InstructionsRevision != 2 || !siJSONEqual(t, afterConflict.Filter, string(filter2)) {
		t.Fatalf("stale UpdateSubscription partially wrote: %+v", afterConflict)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 2 {
		t.Fatalf("stale UpdateSubscription wrote history: %+v", hist)
	}

	// A mutate callback that changes instructions without ApplyInstructions is rejected and not persisted.
	_, _, err = s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		next.Instructions = "bypass"
		return next, true, nil
	})
	if !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("bypass UpdateSubscription error = %v, want ErrInvalid", err)
	}
	_, _, err = s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		next.Instructions = "skip"
		next.InstructionsRevision = cur.InstructionsRevision + 2
		return next, true, nil
	})
	if !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("revision jump UpdateSubscription error = %v, want ErrInvalid", err)
	}

	// Concurrent CAS: exactly one writer wins, the other observes ErrInstructionsConflict.
	start := make(chan struct{})
	type casResult struct {
		text    string
		changed bool
		err     error
	}
	results := make(chan casResult, 2)
	var wg sync.WaitGroup
	for _, text := range []string{"cas-a", "cas-b"} {
		wg.Add(1)
		go func(text string) {
			defer wg.Done()
			<-start
			row, changed, err := s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
				next := cur
				changed, err := store.ApplyInstructions(&next, text, 2, "management")
				if err != nil {
					return cur, false, err
				}
				return next, changed, nil
			})
			results <- casResult{text: row.Instructions, changed: changed, err: err}
		}(text)
	}
	close(start)
	wg.Wait()
	close(results)
	var winner string
	wins, conflicts := 0, 0
	for res := range results {
		switch {
		case res.err == nil && res.changed:
			wins++
			winner = res.text
		case errors.Is(res.err, store.ErrInstructionsConflict):
			conflicts++
		default:
			t.Fatalf("concurrent CAS result = %+v, want one success and one ErrInstructionsConflict", res)
		}
	}
	if wins != 1 || conflicts != 1 || winner == "" {
		t.Fatalf("concurrent CAS outcomes: wins=%d conflicts=%d winner=%q", wins, conflicts, winner)
	}
	afterCAS, err := s.GetSubscription(ctx, id)
	if err != nil {
		t.Fatalf("get after CAS: %v", err)
	}
	if afterCAS.Instructions != winner || afterCAS.InstructionsRevision != 3 || afterCAS.InstructionsUpdatedBy != "management" {
		t.Fatalf("after concurrent CAS = %+v, want winner %q revision 3", afterCAS, winner)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 3 || hist[2].Revision != 3 || hist[2].Instructions != winner {
		t.Fatalf("CAS history = %+v", hist)
	}

	// Clear: increments the revision, records the empty body in history.
	time.Sleep(5 * time.Millisecond)
	cleared, changed, err := s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		changed, err := store.ApplyInstructions(&next, "", 3, "management")
		if err != nil {
			return cur, false, err
		}
		return next, changed, nil
	})
	if err != nil || !changed {
		t.Fatalf("clear UpdateSubscription = (%v, %v)", changed, err)
	}
	if cleared.Instructions != "" || cleared.InstructionsRevision != 4 || cleared.InstructionsUpdatedBy != "management" {
		t.Fatalf("cleared subscription = %+v", cleared)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 4 || hist[3].Revision != 4 || hist[3].Instructions != "" || hist[3].UpdatedBy != "management" {
		t.Fatalf("clear history = %+v", hist)
	}

	// Ordinary filter/enabled updates leave instructions, revision, source and instruction timestamp unchanged.
	time.Sleep(5 * time.Millisecond)
	regular, _, err := s.UpdateSubscription(ctx, id, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := cur
		next.Enabled = false
		next.Filter = json.RawMessage(`{"types":["deploy.finished"]}`)
		return next, true, nil
	})
	if err != nil {
		t.Fatalf("regular UpdateSubscription: %v", err)
	}
	if regular.Instructions != "" || regular.InstructionsRevision != 4 || regular.InstructionsUpdatedBy != "management" || !regular.InstructionsUpdatedAt.Equal(cleared.InstructionsUpdatedAt) {
		t.Fatalf("regular update changed instructions state: %+v (was %+v)", regular, cleared)
	}
	disabled := false
	patched, err := s.PatchSubscription(ctx, id, &disabled, json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("PatchSubscription regression: %v", err)
	}
	if patched.InstructionsRevision != 4 || !patched.InstructionsUpdatedAt.Equal(cleared.InstructionsUpdatedAt) {
		t.Fatalf("PatchSubscription changed instructions state: %+v", patched)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 4 {
		t.Fatalf("regular updates wrote history: %+v", hist)
	}

	// Receiver instructions updates: ownership scoped, source receiver, same CAS/history semantics.
	rx, err := s.PatchReceiverSubscriptionInstructions(ctx, consumerID, id, "receiver text", 4)
	if err != nil {
		t.Fatalf("receiver instructions update: %v", err)
	}
	if rx.Instructions != "receiver text" || rx.InstructionsRevision != 5 || rx.InstructionsUpdatedBy != "receiver" {
		t.Fatalf("receiver updated subscription = %+v", rx)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 5 || hist[4].Revision != 5 || hist[4].Instructions != "receiver text" || hist[4].UpdatedBy != "receiver" {
		t.Fatalf("receiver history = %+v", hist)
	}
	if _, err := s.PatchReceiverSubscriptionInstructions(ctx, otherConsumerID, id, "steal", 5); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-consumer receiver update error = %v, want ErrNotFound", err)
	}
	if _, err := s.PatchReceiverSubscriptionInstructions(ctx, consumerID, id, "stale", 4); !errors.Is(err, store.ErrInstructionsConflict) {
		t.Fatalf("stale receiver update error = %v, want ErrInstructionsConflict", err)
	}
	if _, err := s.PatchReceiverSubscriptionInstructions(ctx, consumerID, id, "a\x00b", 5); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("invalid receiver update error = %v, want ErrInvalid", err)
	}
	sameRx, err := s.PatchReceiverSubscriptionInstructions(ctx, consumerID, id, "receiver text", 5)
	if err != nil {
		t.Fatalf("same-value receiver update: %v", err)
	}
	if sameRx.InstructionsRevision != 5 || !sameRx.InstructionsUpdatedAt.Equal(rx.InstructionsUpdatedAt) || sameRx.InstructionsUpdatedBy != "receiver" {
		t.Fatalf("same-value receiver update changed row: %+v", sameRx)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 5 {
		t.Fatalf("same-value receiver update wrote history: %+v", hist)
	}

	// Deleting the subscription cascades instruction history.
	if err := s.DeleteSubscription(ctx, id); err != nil {
		t.Fatalf("delete subscription: %v", err)
	}
	if _, err := s.GetSubscription(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("get deleted subscription error = %v, want ErrNotFound", err)
	}
	if hist = siHistoryRows(t, pool, id.String()); len(hist) != 0 {
		t.Fatalf("deleted subscription kept history: %+v", hist)
	}

	// The legacy CreateSubscription wrapper remains compatible and records source management.
	wrapped, err := s.CreateSubscription(ctx, consumerID, sourceID, true, json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("wrapper CreateSubscription: %v", err)
	}
	if wrapped.Instructions != "" || wrapped.InstructionsRevision != 0 || wrapped.InstructionsUpdatedBy != "management" || !wrapped.InstructionsUpdatedAt.Equal(wrapped.CreatedAt) {
		t.Fatalf("wrapper CreateSubscription row = %+v", wrapped)
	}
}
