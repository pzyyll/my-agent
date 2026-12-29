package httpapi

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/store"
)

func TestStreamHubStaleRefreshIsolation(t *testing.T) {
	runCase := func(t *testing.T, returnErr bool) {
		t.Helper()
		cid := uuid.New()
		hub := NewStreamHub(nil, zap.NewNop())
		defer hub.Close()
		hub.SetAvailable(true)

		firstStarted := make(chan struct{})
		releaseFirst := make(chan struct{})
		var calls atomic.Int32

		hub.scheduleFn = func(ctx context.Context, consumerID uuid.UUID) (store.ConsumerSchedule, error) {
			if calls.Add(1) == 1 {
				close(firstStarted)
				<-releaseFirst
				if returnErr {
					return store.ConsumerSchedule{}, errors.New("stale db error")
				}
				soon := time.Now().UTC().Add(30 * time.Millisecond)
				return store.ConsumerSchedule{HasDue: true, NextWakeAt: &soon, DBNow: time.Now().UTC()}, nil
			}
			return store.ConsumerSchedule{HasDue: false, DBNow: time.Now().UTC()}, nil
		}

		sub1, err := hub.Subscribe(cid)
		if err != nil {
			t.Fatal(err)
		}
		<-firstStarted

		// Disconnect sub1 and open sub2 (brand new consumerStreamState for the same consumerID).
		sub1.Unsubscribe()
		sub2, err := hub.Subscribe(cid)
		if err != nil {
			t.Fatal(err)
		}
		defer sub2.Unsubscribe()

		close(releaseFirst)
		select {
		case <-sub2.Hints():
			t.Fatal("stale refresh leaked hint into new subscriber state")
		case <-sub2.Closed():
			t.Fatal("stale refresh closed new subscriber state")
		case <-time.After(120 * time.Millisecond):
		}
	}
	t.Run("stale success", func(t *testing.T) { runCase(t, false) })
	t.Run("stale error", func(t *testing.T) { runCase(t, true) })
}

func TestStreamHubCoalescesContentionRetries(t *testing.T) {
	cid := uuid.New()
	hub := NewStreamHub(nil, zap.NewNop())
	defer hub.Close()
	hub.SetAvailable(true)
	hub.scheduleFn = func(context.Context, uuid.UUID) (store.ConsumerSchedule, error) {
		return store.ConsumerSchedule{HasDue: false, DBNow: time.Now().UTC()}, nil
	}
	sub, err := hub.Subscribe(cid)
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Unsubscribe()
	time.Sleep(30 * time.Millisecond)

	// 10 concurrent empty claims before the first contention timer fires must coalesce into 1 retry round, NOT close the stream.
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			hub.ScheduleContentionRetry(cid)
		}()
	}
	wg.Wait()

	select {
	case <-sub.Closed():
		t.Fatal("concurrent empty claims prematurely exhausted contention retries and closed stream")
	case <-time.After(15 * time.Millisecond):
	}
	if hub.Metrics().ActiveStreams != 1 {
		t.Fatalf("active streams = %d, want 1", hub.Metrics().ActiveStreams)
	}
}

func TestStreamHubClearContentionRestoresFutureDeadline(t *testing.T) {
	cid := uuid.New()
	hub := NewStreamHub(nil, zap.NewNop())
	defer hub.Close()
	hub.SetAvailable(true)

	var phase atomic.Int32
	hub.scheduleFn = func(context.Context, uuid.UUID) (store.ConsumerSchedule, error) {
		now := time.Now().UTC()
		if phase.Load() == 0 {
			future := now.Add(220 * time.Millisecond)
			return store.ConsumerSchedule{HasDue: false, NextWakeAt: &future, DBNow: now}, nil
		}
		return store.ConsumerSchedule{HasDue: true, DBNow: now}, nil
	}

	sub, err := hub.Subscribe(cid)
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Unsubscribe()
	time.Sleep(30 * time.Millisecond)

	// Delayed contention notification overrides the future deadline timer, then ClearContention clears it while idle.
	hub.ScheduleContentionRetry(cid)
	hub.ClearContention(cid)

	// Once the future retry becomes due, the restored deadline timer must still fire without any new write.
	time.Sleep(60 * time.Millisecond)
	phase.Store(1)
	select {
	case <-sub.Hints():
	case <-time.After(1 * time.Second):
		t.Fatal("ClearContention lost future retry deadline timer")
	}
}

func TestStreamWriteDeadlineClearedAcrossHTTP2Heartbeats(t *testing.T) {
	cid := uuid.New()
	hub := NewStreamHub(nil, zap.NewNop())
	defer hub.Close()
	hub.heartbeatInterval = 180 * time.Millisecond
	hub.writeTimeout = 80 * time.Millisecond
	hub.SetAvailable(true)
	hub.scheduleFn = func(context.Context, uuid.UUID) (store.ConsumerSchedule, error) {
		return store.ConsumerSchedule{HasDue: false, DBNow: time.Now().UTC()}, nil
	}
	hub.allowKeyFn = func(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
		return true, nil
	}

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sub, err := hub.Subscribe(cid)
		if err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		resp := sseStreamResponse{
			ctx:        r.Context(),
			keyID:      uuid.New(),
			consumerID: cid,
			sub:        sub,
		}
		_ = resp.VisitStreamDeliveriesResponse(w)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	tr := &http.Transport{
		ForceAttemptHTTP2: true,
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // httptest loopback cert
	}
	defer tr.CloseIdleConnections()
	resp, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.ProtoMajor != 2 {
		t.Fatalf("expected HTTP/2 connection, got HTTP/%d.%d", resp.ProtoMajor, resp.ProtoMinor)
	}

	br := bufio.NewReader(resp.Body)
	pings := 0
	for pings < 4 {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("stream broke after %d pings (writeTimeout < heartbeatInterval bug?): %v", pings, err)
		}
		if strings.TrimSpace(line) == ": ping" {
			pings++
		}
	}
}
