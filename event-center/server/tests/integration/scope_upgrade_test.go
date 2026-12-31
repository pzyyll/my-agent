package integration

import (
	"net/http"
	"testing"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/google/uuid"
)

func TestScopeOnlyKeyUpgrade(t *testing.T) {
	db, pool := ghTempDB(t)
	ghMigrateTo(t, pool, 7)
	queue := ghSeedConsumer(t, pool, "existing")
	issue := func(binding *uuid.UUID, scopes ...string) string {
		key, prefix, hash, err := auth.GenerateKey()
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(t.Context(), `INSERT INTO api_keys(id,name,prefix,key_hash,scopes,consumer_id) VALUES($1,'legacy',$2,$3,$4,$5)`, uuid.New(), prefix, hash, scopes, binding)
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	bound := issue(&queue, "deliveries:consume")
	unused := issue(nil, "deliveries:consume")
	mixed := issue(nil, "deliveries:consume", "consumers:read")
	manager := issue(nil, "consumers:read")
	_, srv, admin := ghStartTempApp(t, db)
	claim := map[string]any{"consumer_id": queue, "wait_seconds": 0}
	for _, tc := range []struct {
		name, key string
		want      int
	}{
		{"formerly bound", bound, 401}, {"formerly ineffective", unused, 401}, {"mixed", mixed, 403}, {"management", manager, 403}, {"new", admin, 200},
	} {
		resp, _ := ghCall(t, srv.URL, http.MethodPost, "/api/v1/deliveries/claim", tc.key, claim, nil)
		if resp.StatusCode != tc.want {
			t.Errorf("%s claim: got %d want %d", tc.name, resp.StatusCode, tc.want)
		}
	}
	for _, key := range []string{mixed, manager} {
		resp, _ := ghCall(t, srv.URL, http.MethodGet, "/api/v1/consumers/"+queue.String(), key, nil, nil)
		if resp.StatusCode != 200 {
			t.Errorf("management access lost: %d", resp.StatusCode)
		}
	}
}

// A caller expecting a queue restriction must not accidentally issue a global key.
func TestRejectConsumerBindingOnKeyCreation(t *testing.T) {
	resp, _ := call(t, http.MethodPost, "/api/v1/keys", adminToken, map[string]any{
		"name": "restricted", "scopes": []string{"deliveries:consume"}, "consumer_id": uuid.NewString(),
	}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("create key with consumer_id returned %d, want 400", resp.StatusCode)
	}
}

func TestConsumeScopeRequiredForLeases(t *testing.T) {
	_, reader := issueAPIKey(t, "reader", "events:read")
	id := createConsumerResource(t, "reader-queue")
	delivery := "/api/v1/deliveries/" + uuid.NewString()
	for _, op := range []string{"/ack", "/nack"} {
		resp, _ := call(t, http.MethodPost, delivery+op, reader, map[string]any{"consumer_id": id, "lease_token": "invalid"}, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s without consume scope: got %d want 403", op, resp.StatusCode)
		}
	}
}
