package integration

import (
	"context"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func mcpResCallOK(t *testing.T, token, name string, args any) map[string]any {
	t.Helper()
	result, isError := callMCP(t, token, name, args)
	if isError {
		t.Fatalf("MCP %s returned error: %v", name, result)
	}
	if result == nil {
		t.Fatalf("MCP %s returned nil structured content", name)
	}
	return result
}

func mcpResString(t *testing.T, m map[string]any, key string) string {
	t.Helper()
	value, ok := m[key].(string)
	if !ok || value == "" {
		t.Fatalf("expected non-empty string %q in %v", key, m)
	}
	return value
}

func mcpResMap(t *testing.T, m map[string]any, key string) map[string]any {
	t.Helper()
	value, ok := m[key].(map[string]any)
	if !ok {
		t.Fatalf("expected object %q in %v", key, m)
	}
	return value
}

func mcpResItems(t *testing.T, m map[string]any) []map[string]any {
	t.Helper()
	raw, ok := m["items"].([]any)
	if !ok {
		t.Fatalf("items must be an array: %v", m)
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		obj, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("item is not an object: %v", item)
		}
		out = append(out, obj)
	}
	return out
}

func mcpResListAll(t *testing.T, token, tool string, args map[string]any) []map[string]any {
	t.Helper()
	var items []map[string]any
	cursor := ""
	for page := 0; page < 100; page++ {
		pageArgs := map[string]any{"limit": 100}
		for k, v := range args {
			pageArgs[k] = v
		}
		if cursor != "" {
			pageArgs["cursor"] = cursor
		}
		result := mcpResCallOK(t, token, tool, pageArgs)
		items = append(items, mcpResItems(t, result)...)
		next, _ := result["next_cursor"].(string)
		if next == "" {
			return items
		}
		cursor = next
	}
	t.Fatalf("MCP %s pagination exceeded 100 pages", tool)
	return nil
}

func mcpResHasKey(value any, key string) bool {
	switch v := value.(type) {
	case map[string]any:
		for k, child := range v {
			if k == key || mcpResHasKey(child, key) {
				return true
			}
		}
	case []any:
		for _, child := range v {
			if mcpResHasKey(child, key) {
				return true
			}
		}
	}
	return false
}

func mcpResContainsString(value any, needle string) bool {
	if needle == "" {
		return false
	}
	switch v := value.(type) {
	case string:
		return strings.Contains(v, needle)
	case map[string]any:
		for k, child := range v {
			if strings.Contains(k, needle) || mcpResContainsString(child, needle) {
				return true
			}
		}
	case []any:
		for _, child := range v {
			if mcpResContainsString(child, needle) {
				return true
			}
		}
	}
	return false
}

func mcpResFindByID(items []map[string]any, id string) (map[string]any, int) {
	var found map[string]any
	count := 0
	for _, item := range items {
		if item["id"] == id || (item["source"] != nil && mcpResNestedString(item, "source", "id") == id) {
			found = item
			count++
		}
	}
	return found, count
}

func mcpResNestedString(item map[string]any, objectKey, field string) string {
	nested, _ := item[objectKey].(map[string]any)
	value, _ := nested[field].(string)
	return value
}

func mcpResAssertError(t *testing.T, result map[string]any, isError bool, wantCode string) {
	t.Helper()
	if !isError {
		t.Fatalf("expected tool error %q, got success: %v", wantCode, result)
	}
	if wantCode != "" {
		code, _ := result["code"].(string)
		if code != wantCode {
			t.Fatalf("tool error code = %q, want %q: %v", code, wantCode, result)
		}
	}
}

func TestMCPSources(t *testing.T) {
	suffix := uuid.NewString()[:8]
	_, readKey := issueAPIKey(t, "mcp-sources-read-"+suffix, "sources:read")

	// Generic webhook without verification_type defaults to HMAC-SHA256 and never returns the one-time secret.
	hmacName := "mcp-generic-hmac-" + suffix
	hmacCreated := mcpResCallOK(t, adminToken, "create_webhook", map[string]any{
		"name": hmacName, "provider": "generic",
	})
	if _, ok := hmacCreated["webhook_secret"]; ok {
		t.Fatalf("create_webhook leaked webhook_secret: %v", hmacCreated)
	}
	if mcpResHasKey(hmacCreated, "webhook_secret") {
		t.Fatalf("create_webhook output contains webhook_secret: %v", hmacCreated)
	}
	if len(hmacCreated) != 2 {
		t.Fatalf("create_webhook keys = %v, want exactly source and webhook", hmacCreated)
	}
	hmacSource := mcpResMap(t, hmacCreated, "source")
	hmacWebhook := mcpResMap(t, hmacCreated, "webhook")
	hmacSourceID := mcpResString(t, hmacSource, "id")
	if hmacSource["name"] != hmacName || hmacSource["kind"] != "webhook" || hmacSource["provider"] != "generic" || hmacSource["status"] != "active" {
		t.Fatalf("unexpected generic hmac source: %v", hmacSource)
	}
	if hmacWebhook["verification_type"] != "hmac_sha256" {
		t.Fatalf("default verification_type = %v, want hmac_sha256", hmacWebhook["verification_type"])
	}
	if hmacWebhook["source_id"] != hmacSourceID {
		t.Fatalf("webhook source_id = %v, want %s", hmacWebhook["source_id"], hmacSourceID)
	}
	hmacURL := mcpResString(t, hmacWebhook, "url")
	if !strings.HasPrefix(hmacURL, "https://events.test/hooks/") {
		t.Fatalf("unexpected webhook URL %q", hmacURL)
	}

	// Generic Bearer is an existing verification mode and must remain selectable.
	bearerExtID := "generic-ext-" + suffix
	bearerCreated := mcpResCallOK(t, adminToken, "create_webhook", map[string]any{
		"name": "mcp-generic-bearer-" + suffix, "provider": "generic", "external_id": bearerExtID, "verification_type": "bearer",
	})
	bearerSource := mcpResMap(t, bearerCreated, "source")
	bearerWebhook := mcpResMap(t, bearerCreated, "webhook")
	bearerSourceID := mcpResString(t, bearerSource, "id")
	if bearerWebhook["verification_type"] != "bearer" {
		t.Fatalf("generic bearer verification_type = %v, want bearer", bearerWebhook["verification_type"])
	}
	bearerURL := mcpResString(t, bearerWebhook, "url")
	// Duplicate generic identity is identifiable as a conflict.
	dupGeneric, isErr := callMCP(t, adminToken, "create_webhook", map[string]any{
		"name": "mcp-generic-dup-" + suffix, "provider": "generic", "external_id": bearerExtID,
	})
	mcpResAssertError(t, dupGeneric, isErr, "conflict")

	// Both created webhook URLs are usable for signed inbound deliveries.
	resp, data := call(t, http.MethodPost, "/api/v1/sources/"+hmacSourceID+"/webhook/rotate-secret", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rotate generic hmac secret: HTTP %d: %s", resp.StatusCode, data)
	}
	hmacSecret := mcpResString(t, decode(t, data), "secret")
	hmacBody := []byte(fmt.Sprintf(`{"id":"mcp-src-hmac-%s","type":"mcp.source.test","message":"ok"}`, suffix))
	resp, data = call(t, http.MethodPost, strings.TrimPrefix(hmacURL, "https://events.test"), "", hmacBody, map[string]string{
		"X-Event-Center-Signature": signSecret(hmacSecret, hmacBody),
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("generic hmac delivery via MCP URL: HTTP %d: %s", resp.StatusCode, data)
	}

	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+bearerSourceID+"/webhook/rotate-secret", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rotate generic bearer secret: HTTP %d: %s", resp.StatusCode, data)
	}
	bearerSecret := mcpResString(t, decode(t, data), "secret")
	bearerBody := []byte(fmt.Sprintf(`{"id":"mcp-src-bearer-%s","type":"mcp.source.test","message":"ok"}`, suffix))
	resp, data = call(t, http.MethodPost, strings.TrimPrefix(bearerURL, "https://events.test"), "", bearerBody, map[string]string{
		"Authorization": "Bearer " + bearerSecret,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("generic bearer delivery via MCP URL: HTTP %d: %s", resp.StatusCode, data)
	}

	// Detail returns the config summary and usable URL through a read-only key, without any secret material.
	hmacDetail := mcpResCallOK(t, readKey, "get_source", map[string]any{"source_id": hmacSourceID})
	if mcpResNestedString(hmacDetail, "source", "id") != hmacSourceID {
		t.Fatalf("get_source source.id mismatch: %v", hmacDetail)
	}
	if mcpResMap(t, hmacDetail, "webhook")["url"] != hmacURL {
		t.Fatalf("get_source webhook URL mismatch: %v", hmacDetail)
	}
	if mcpResContainsString(hmacDetail, hmacSecret) || mcpResContainsString(hmacDetail, bearerSecret) {
		t.Fatalf("get_source leaked a webhook secret: %v", hmacDetail)
	}
	if mcpResHasKey(hmacDetail, "webhook_secret") {
		t.Fatalf("get_source contains webhook_secret: %v", hmacDetail)
	}
	if _, ok := hmacDetail["watcher"]; ok {
		t.Fatalf("inbound webhook source unexpectedly has watcher config: %v", hmacDetail)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/sources/"+hmacSourceID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST get_source: HTTP %d: %s", resp.StatusCode, data)
	}
	restDetail := decode(t, data)
	if restDetail["source"].(map[string]any)["id"] != mcpResNestedString(hmacDetail, "source", "id") {
		t.Fatalf("REST and MCP source details differ: REST=%v MCP=%v", restDetail, hmacDetail)
	}

	// Read-only keys cannot create or pause sources.
	roCreate, roIsErr := callMCP(t, readKey, "create_webhook", map[string]any{"name": "mcp-forbidden-" + suffix, "provider": "generic"})
	mcpResAssertError(t, roCreate, roIsErr, "")
	roPause, roIsErr := callMCP(t, readKey, "pause_source", map[string]any{"source_id": hmacSourceID})
	mcpResAssertError(t, roPause, roIsErr, "")

	// GitHub needs owner/repo and always forces HMAC-SHA256.
	for _, args := range []map[string]any{
		{"name": "mcp-gh-missing-" + suffix, "provider": "github"},
		{"name": "mcp-gh-bad-" + suffix, "provider": "github", "external_id": "not-a-repo"},
	} {
		result, isErr := callMCP(t, adminToken, "create_webhook", args)
		mcpResAssertError(t, result, isErr, "invalid_request")
	}
	ghExternalID := "acme/mcp-" + suffix
	ghCreated := mcpResCallOK(t, adminToken, "create_webhook", map[string]any{
		"name": "mcp-gh-" + suffix, "provider": "github", "external_id": ghExternalID, "verification_type": "bearer",
	})
	ghSource := mcpResMap(t, ghCreated, "source")
	ghWebhook := mcpResMap(t, ghCreated, "webhook")
	ghSourceID := mcpResString(t, ghSource, "id")
	if ghSource["provider"] != "github" || ghSource["external_id"] != ghExternalID || ghSource["kind"] != "webhook" {
		t.Fatalf("unexpected github source: %v", ghSource)
	}
	if ghWebhook["verification_type"] != "hmac_sha256" {
		t.Fatalf("github verification_type = %v, want forced hmac_sha256", ghWebhook["verification_type"])
	}
	if !strings.HasPrefix(mcpResString(t, ghWebhook, "url"), "https://events.test/hooks/") {
		t.Fatalf("unexpected github webhook URL: %v", ghWebhook)
	}
	if mcpResHasKey(ghCreated, "webhook_secret") {
		t.Fatalf("github create_webhook leaked webhook_secret: %v", ghCreated)
	}
	if _, ok := ghCreated["watcher"]; ok {
		t.Fatalf("github inbound source created watcher config: %v", ghCreated)
	}
	ghDetail := mcpResCallOK(t, readKey, "get_source", map[string]any{"source_id": ghSourceID})
	if _, ok := ghDetail["watcher"]; ok {
		t.Fatalf("github get_source unexpectedly has watcher config: %v", ghDetail)
	}
	ghDup, isErr := callMCP(t, adminToken, "create_webhook", map[string]any{
		"name": "mcp-gh-dup-" + suffix, "provider": "github", "external_id": ghExternalID,
	})
	mcpResAssertError(t, ghDup, isErr, "conflict")

	// Paginated list includes the created sources exactly once, never leaks secrets, and honours filters.
	allWebhooks := mcpResListAll(t, readKey, "list_sources", map[string]any{"kind": "webhook"})
	for _, id := range []string{hmacSourceID, bearerSourceID, ghSourceID} {
		if _, count := mcpResFindByID(allWebhooks, id); count != 1 {
			t.Fatalf("list_sources found source %s %d times, want 1", id, count)
		}
	}
	ghMatches := 0
	for _, item := range allWebhooks {
		if mcpResHasKey(item, "webhook_secret") {
			t.Fatalf("list_sources item contains webhook_secret: %v", item)
		}
		if mcpResNestedString(item, "source", "external_id") == ghExternalID {
			ghMatches++
		}
	}
	if ghMatches != 1 {
		t.Fatalf("github external_id %q appeared %d times in list_sources, want 1", ghExternalID, ghMatches)
	}

	firstPage := mcpResCallOK(t, readKey, "list_sources", map[string]any{"kind": "webhook", "limit": 1})
	firstItems := mcpResItems(t, firstPage)
	if len(firstItems) != 1 {
		t.Fatalf("limit=1 page returned %d items", len(firstItems))
	}
	nextCursor, _ := firstPage["next_cursor"].(string)
	if nextCursor == "" {
		t.Fatalf("limit=1 page missing next_cursor when multiple sources exist")
	}
	secondPage := mcpResCallOK(t, readKey, "list_sources", map[string]any{"kind": "webhook", "limit": 1, "cursor": nextCursor})
	secondItems := mcpResItems(t, secondPage)
	if len(secondItems) != 1 {
		t.Fatalf("second limit=1 page returned %d items", len(secondItems))
	}
	if firstItems[0]["source"].(map[string]any)["id"] == secondItems[0]["source"].(map[string]any)["id"] {
		t.Fatalf("pagination repeated source id across pages")
	}

	// Pausing a shared source changes only the source status and leaves subscription switches untouched.
	consumerID := createConsumerResource(t, "mcp-src-consumer-"+suffix)
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": hmacSourceID, "title": "MCP pause source subscription",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription for pause test: HTTP %d: %s", resp.StatusCode, data)
	}
	subscriptionID := mcpResString(t, decode(t, data), "id")

	paused := mcpResCallOK(t, adminToken, "pause_source", map[string]any{"source_id": hmacSourceID})
	if paused["source"].(map[string]any)["status"] != "paused" {
		t.Fatalf("pause_source status = %v, want paused", paused["source"].(map[string]any)["status"])
	}
	if mcpResHasKey(paused, "webhook_secret") {
		t.Fatalf("pause_source leaked webhook_secret: %v", paused)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions/"+subscriptionID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get subscription after pause: HTTP %d: %s", resp.StatusCode, data)
	}
	if enabled, _ := decode(t, data)["enabled"].(bool); !enabled {
		t.Fatalf("pause_source changed subscription enabled flag")
	}
	pausedList := mcpResListAll(t, readKey, "list_sources", map[string]any{"status": "paused"})
	if _, count := mcpResFindByID(pausedList, hmacSourceID); count != 1 {
		t.Fatalf("paused source not in status=paused list")
	}
	activeList := mcpResListAll(t, readKey, "list_sources", map[string]any{"status": "active"})
	if _, count := mcpResFindByID(activeList, hmacSourceID); count != 0 {
		t.Fatalf("paused source appeared in status=active list")
	}
	pausedAgain := mcpResCallOK(t, adminToken, "pause_source", map[string]any{"source_id": hmacSourceID})
	if pausedAgain["source"].(map[string]any)["status"] != "paused" {
		t.Fatalf("repeated pause_source did not stay paused: %v", pausedAgain)
	}
	resumed := mcpResCallOK(t, adminToken, "resume_source", map[string]any{"source_id": hmacSourceID})
	if resumed["source"].(map[string]any)["status"] != "active" {
		t.Fatalf("resume_source status = %v, want active", resumed["source"].(map[string]any)["status"])
	}
	hmacActive := mcpResCallOK(t, readKey, "get_source", map[string]any{"source_id": hmacSourceID})
	if hmacActive["source"].(map[string]any)["status"] != "active" {
		t.Fatalf("get_source after resume status = %v, want active", hmacActive["source"].(map[string]any)["status"])
	}

	// Missing resources and invalid arguments are reported as errors, not successes.
	missing, isErr := callMCP(t, readKey, "get_source", map[string]any{"source_id": uuid.NewString()})
	mcpResAssertError(t, missing, isErr, "not_found")
	unknown, isErr := callMCP(t, readKey, "list_sources", map[string]any{"unknown_field": true})
	mcpResAssertError(t, unknown, isErr, "")
	badLimit, isErr := callMCP(t, readKey, "list_sources", map[string]any{"limit": 0})
	mcpResAssertError(t, badLimit, isErr, "")
	badCursor, isErr := callMCP(t, readKey, "list_sources", map[string]any{"cursor": "not-a-cursor"})
	mcpResAssertError(t, badCursor, isErr, "invalid_request")
	missingPause, isErr := callMCP(t, adminToken, "pause_source", map[string]any{"source_id": uuid.NewString()})
	mcpResAssertError(t, missingPause, isErr, "not_found")
	missingResume, isErr := callMCP(t, adminToken, "resume_source", map[string]any{"source_id": uuid.NewString()})
	mcpResAssertError(t, missingResume, isErr, "not_found")
}

func TestMCPConsumers(t *testing.T) {
	suffix := uuid.NewString()[:8]
	_, readKey := issueAPIKey(t, "mcp-consumers-read-"+suffix, "consumers:read")
	_, writeKey := issueAPIKey(t, "mcp-consumers-write-"+suffix, "consumers:write")

	keysBefore := mcpResRESTKeyIDs(t)

	name := "mcp-consumer-" + suffix
	created := mcpResCallOK(t, adminToken, "create_consumer", map[string]any{"name": name})
	consumerID := mcpResString(t, created, "id")
	if created["name"] != name || created["status"] != "active" {
		t.Fatalf("unexpected created consumer: %v", created)
	}
	if mcpResHasKey(created, "key") || mcpResHasKey(created, "secret") || mcpResHasKey(created, "token") {
		t.Fatalf("create_consumer returned credential fields: %v", created)
	}

	// The new consumer is readable through REST and appears exactly once through MCP pagination.
	resp, data := call(t, http.MethodGet, "/api/v1/consumers/"+consumerID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST get consumer: HTTP %d: %s", resp.StatusCode, data)
	}
	restConsumer := decode(t, data)
	if restConsumer["id"] != consumerID || restConsumer["name"] != name || restConsumer["status"] != "active" {
		t.Fatalf("REST consumer mismatch: %v", restConsumer)
	}
	listed := mcpResListAll(t, readKey, "list_consumers", map[string]any{})
	found, count := mcpResFindByID(listed, consumerID)
	if count != 1 {
		t.Fatalf("list_consumers found created consumer %d times, want 1", count)
	}
	if found["name"] != name || found["status"] != "active" {
		t.Fatalf("listed consumer mismatch: %v", found)
	}
	detail := mcpResCallOK(t, readKey, "get_consumer", map[string]any{"consumer_id": consumerID})
	if detail["id"] != consumerID || detail["name"] != name || detail["status"] != "active" {
		t.Fatalf("get_consumer mismatch: %v", detail)
	}
	if mcpResHasKey(detail, "key") || mcpResHasKey(detail, "secret") || mcpResHasKey(detail, "token") {
		t.Fatalf("get_consumer returned credential fields: %v", detail)
	}

	// No API key or credential was issued by create_consumer.
	keysAfter := mcpResRESTKeyIDs(t)
	for id := range keysAfter {
		if !keysBefore[id] {
			t.Fatalf("create_consumer issued a new API key %s", id)
		}
	}

	// Duplicate names report a conflict and do not create a near-name consumer.
	dup, isErr := callMCP(t, adminToken, "create_consumer", map[string]any{"name": name})
	mcpResAssertError(t, dup, isErr, "conflict")
	dupTrimmed, isErr := callMCP(t, adminToken, "create_consumer", map[string]any{"name": "  " + name + "  "})
	mcpResAssertError(t, dupTrimmed, isErr, "conflict")
	all := mcpResListAll(t, readKey, "list_consumers", map[string]any{})
	nameMatches := 0
	for _, item := range all {
		if item["name"] == name {
			nameMatches++
		}
		if strings.HasPrefix(fmt.Sprint(item["name"]), name) && item["name"] != name {
			t.Fatalf("duplicate create produced near-name consumer: %v", item["name"])
		}
	}
	if nameMatches != 1 {
		t.Fatalf("consumer name %q appeared %d times after duplicate create, want 1", name, nameMatches)
	}

	// Pagination with limit=1 walks without duplicates and eventually reaches the created consumer.
	seen := map[string]bool{}
	foundInPages := false
	cursor := ""
	for page := 0; page < 100; page++ {
		args := map[string]any{"limit": 1}
		if cursor != "" {
			args["cursor"] = cursor
		}
		pageResult := mcpResCallOK(t, readKey, "list_consumers", args)
		pageItems := mcpResItems(t, pageResult)
		if len(pageItems) > 1 {
			t.Fatalf("limit=1 page returned %d consumers", len(pageItems))
		}
		for _, item := range pageItems {
			id := mcpResString(t, item, "id")
			if seen[id] {
				t.Fatalf("list_consumers repeated id %s across pages", id)
			}
			seen[id] = true
			if id == consumerID {
				foundInPages = true
			}
		}
		next, _ := pageResult["next_cursor"].(string)
		if next == "" {
			break
		}
		cursor = next
	}
	if !foundInPages {
		t.Fatalf("paginated list_consumers never returned consumer %s", consumerID)
	}

	// Scopes are enforced: read-only can read, write-only can create, and read-only cannot create.
	writeName := "mcp-consumer-write-" + suffix
	writeCreated := mcpResCallOK(t, writeKey, "create_consumer", map[string]any{"name": writeName})
	if mcpResString(t, writeCreated, "id") == "" {
		t.Fatalf("write-only create_consumer missing id: %v", writeCreated)
	}
	forbiddenResult, forbiddenErr := callMCP(t, readKey, "create_consumer", map[string]any{"name": "mcp-consumer-forbidden-" + suffix})
	mcpResAssertError(t, forbiddenResult, forbiddenErr, "")
	for _, item := range mcpResListAll(t, readKey, "list_consumers", map[string]any{}) {
		if item["name"] == "mcp-consumer-forbidden-"+suffix {
			t.Fatalf("forbidden create_consumer still created a consumer")
		}
	}

	// Invalid names and unknown consumers are reported as errors.
	blank, isErr := callMCP(t, adminToken, "create_consumer", map[string]any{"name": "   "})
	mcpResAssertError(t, blank, isErr, "invalid_request")
	unknownField, isErr := callMCP(t, adminToken, "create_consumer", map[string]any{"name": "x-" + suffix, "extra": true})
	mcpResAssertError(t, unknownField, isErr, "")
	missing, isErr := callMCP(t, readKey, "get_consumer", map[string]any{"consumer_id": uuid.NewString()})
	mcpResAssertError(t, missing, isErr, "not_found")
	badID, isErr := callMCP(t, readKey, "get_consumer", map[string]any{"consumer_id": "not-a-uuid"})
	mcpResAssertError(t, badID, isErr, "")
}

func mcpResRESTKeyIDs(t *testing.T) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	cursor := ""
	for page := 0; page < 100; page++ {
		path := "/api/v1/keys?limit=100"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		resp, data := call(t, http.MethodGet, path, adminToken, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("list API keys: HTTP %d: %s", resp.StatusCode, data)
		}
		body := decode(t, data)
		for _, raw := range body["items"].([]any) {
			item := raw.(map[string]any)
			out[item["id"].(string)] = true
		}
		next, _ := body["next_cursor"].(string)
		if next == "" {
			return out
		}
		cursor = next
	}
	t.Fatalf("list API keys pagination exceeded 100 pages")
	return out
}

func TestMCPEvents(t *testing.T) {
	suffix := uuid.NewString()[:8]
	_, readKey := issueAPIKey(t, "mcp-events-read-"+suffix, "events:read")
	_, sourcesKey := issueAPIKey(t, "mcp-events-no-read-"+suffix, "sources:read")

	// A generic inbound source with no subscriptions: events must remain queryable.
	sourceName := "mcp-events-generic-" + suffix
	created := createSource(t, map[string]any{
		"name": sourceName, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "hmac_sha256"},
	})
	sourceID := created["source"].(map[string]any)["id"].(string)
	secret := created["webhook_secret"].(string)
	hookPath := strings.TrimPrefix(created["webhook"].(map[string]any)["url"].(string), "https://events.test")

	postGeneric := func(externalID, eventType string, signed bool) (*http.Response, []byte) {
		body := []byte(fmt.Sprintf(`{"id":%q,"type":%q,"subject":"unit-%s","actor":"alice","message":"hello"}`, externalID, eventType, suffix))
		signature := signSecret(secret, body)
		if !signed {
			signature = "sha256=deadbeef"
		}
		return call(t, http.MethodPost, hookPath, "", body, map[string]string{"X-Event-Center-Signature": signature})
	}

	firstExternalID := "mcp-event-1-" + suffix
	resp, data := postGeneric(firstExternalID, "mcp.event.first", true)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("submit first signed event: HTTP %d: %s", resp.StatusCode, data)
	}
	firstEventID := mcpResString(t, decode(t, data), "event_id")
	secondExternalID := "mcp-event-2-" + suffix
	resp, data = postGeneric(secondExternalID, "mcp.event.second", true)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("submit second signed event: HTTP %d: %s", resp.StatusCode, data)
	}
	secondEventID := mcpResString(t, decode(t, data), "event_id")

	// Invalid signatures are rejected and never create an event.
	resp, data = postGeneric("mcp-event-invalid-"+suffix, "mcp.event.invalid", false)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid signature status = %d, want 401: %s", resp.StatusCode, data)
	}
	invalidType := mcpResCallOK(t, readKey, "list_events", map[string]any{"source_id": sourceID, "type": "mcp.event.invalid"})
	if items := mcpResItems(t, invalidType); len(items) != 0 {
		t.Fatalf("invalid signature created events: %v", items)
	}

	// REST and MCP list endpoints agree on items, ordering and cursors.
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+sourceID+"&limit=1", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST list events: HTTP %d: %s", resp.StatusCode, data)
	}
	restFirstPage := decode(t, data)
	mcpFirstPage := mcpResCallOK(t, readKey, "list_events", map[string]any{"source_id": sourceID, "limit": 1})
	if !reflect.DeepEqual(restFirstPage, mcpFirstPage) {
		t.Fatalf("REST and MCP first event pages differ:\nREST=%v\nMCP=%v", restFirstPage, mcpFirstPage)
	}
	restNext, _ := restFirstPage["next_cursor"].(string)
	if restNext == "" {
		t.Fatalf("expected next_cursor with two events and limit=1")
	}
	restItems := restFirstPage["items"].([]any)
	if len(restItems) != 1 || restItems[0].(map[string]any)["id"] != secondEventID {
		t.Fatalf("first event page = %v, want newest event %s", restItems, secondEventID)
	}
	mcpSecondPage := mcpResCallOK(t, readKey, "list_events", map[string]any{"source_id": sourceID, "limit": 1, "cursor": restNext})
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+sourceID+"&limit=1&cursor="+restNext, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST second events page: HTTP %d: %s", resp.StatusCode, data)
	}
	if restSecondPage := decode(t, data); !reflect.DeepEqual(restSecondPage, mcpSecondPage) {
		t.Fatalf("REST and MCP second event pages differ:\nREST=%v\nMCP=%v", restSecondPage, mcpSecondPage)
	}
	mcpSecondItems := mcpResItems(t, mcpSecondPage)
	if len(mcpSecondItems) != 1 || mcpSecondItems[0]["id"] != firstEventID {
		t.Fatalf("second event page = %v, want %s", mcpSecondItems, firstEventID)
	}

	// Event details from REST and MCP are identical safe summaries and include no raw request body or secret.
	filtered := mcpResCallOK(t, readKey, "list_events", map[string]any{"source_id": sourceID, "type": "mcp.event.first"})
	filteredItems := mcpResItems(t, filtered)
	if len(filteredItems) != 1 || filteredItems[0]["id"] != firstEventID {
		t.Fatalf("list_events type filter = %v, want only %s", filteredItems, firstEventID)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/events/"+firstEventID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST get event: HTTP %d: %s", resp.StatusCode, data)
	}
	restEvent := decode(t, data)
	mcpEvent := mcpResCallOK(t, readKey, "get_event", map[string]any{"event_id": firstEventID})
	if !reflect.DeepEqual(restEvent, mcpEvent) {
		t.Fatalf("REST and MCP event summaries differ:\nREST=%v\nMCP=%v", restEvent, mcpEvent)
	}
	if mcpEvent["source_id"] != sourceID || mcpEvent["external_id"] != firstExternalID || mcpEvent["type"] != "mcp.event.first" {
		t.Fatalf("unexpected event summary: %v", mcpEvent)
	}
	if mcpResHasKey(mcpEvent, "raw") || mcpResHasKey(mcpEvent, "raw_body") || mcpResHasKey(mcpEvent, "webhook_secret") {
		t.Fatalf("event summary exposed raw body or secret fields: %v", mcpEvent)
	}
	if mcpResContainsString(mcpEvent, secret) {
		t.Fatalf("event summary leaked webhook secret: %v", mcpEvent)
	}

	// Events require events:read; missing event ids are errors.
	denied, isErr := callMCP(t, sourcesKey, "list_events", map[string]any{"source_id": sourceID})
	mcpResAssertError(t, denied, isErr, "")
	deniedGet, isErr := callMCP(t, sourcesKey, "get_event", map[string]any{"event_id": firstEventID})
	mcpResAssertError(t, deniedGet, isErr, "")
	missing, isErr := callMCP(t, readKey, "get_event", map[string]any{"event_id": uuid.NewString()})
	mcpResAssertError(t, missing, isErr, "not_found")
	badFilter, isErr := callMCP(t, readKey, "list_events", map[string]any{"source_id": "not-a-uuid"})
	mcpResAssertError(t, badFilter, isErr, "")
	badType, isErr := callMCP(t, readKey, "list_events", map[string]any{"type": ""})
	mcpResAssertError(t, badType, isErr, "")

	// GitHub ping is a handshake, not a business event; an unknown but syntactically valid action is stored.
	ghExternalID := "acme/mcp-events-" + suffix
	ghCreated := createSource(t, map[string]any{
		"name": "mcp-events-github-" + suffix, "kind": "webhook", "provider": "github", "external_id": ghExternalID,
	})
	ghSourceID := ghCreated["source"].(map[string]any)["id"].(string)
	ghSecret := ghCreated["webhook_secret"].(string)
	ghHookPath := strings.TrimPrefix(ghCreated["webhook"].(map[string]any)["url"].(string), "https://events.test")
	ghPost := func(eventType, delivery string, body []byte) (*http.Response, []byte) {
		return call(t, http.MethodPost, ghHookPath, "", body, map[string]string{
			"X-GitHub-Event":      eventType,
			"X-GitHub-Delivery":   delivery,
			"X-Hub-Signature-256": signSecret(ghSecret, body),
			"Content-Type":        "application/json",
		})
	}
	pingBody := []byte(fmt.Sprintf(`{"zen":"keep it logically awesome","hook_id":42,"repository":{"full_name":%q,"html_url":"https://github.com/%s"}}`, ghExternalID, ghExternalID))
	resp, data = ghPost("ping", "mcp-ping-"+suffix, pingBody)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "ping" {
		t.Fatalf("github ping: HTTP %d: %s", resp.StatusCode, data)
	}
	pingList := mcpResCallOK(t, readKey, "list_events", map[string]any{"source_id": ghSourceID})
	if items := mcpResItems(t, pingList); len(items) != 0 {
		t.Fatalf("github ping was stored as an event: %v", items)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+ghSourceID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 0 {
		t.Fatalf("REST list events after ping: HTTP %d: %s", resp.StatusCode, data)
	}

	issueBody := []byte(fmt.Sprintf(`{"action":"mcp_custom_action","issue":{"number":7,"title":"Unknown action","html_url":"https://github.com/%s/issues/7","id":7001,"updated_at":"2027-01-01T00:00:00Z"},"repository":{"full_name":%q,"html_url":"https://github.com/%s"},"sender":{"login":"alice"}}`, ghExternalID, ghExternalID, ghExternalID))
	resp, data = ghPost("issues", "mcp-issues-"+suffix, issueBody)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("github unknown valid action: HTTP %d: %s", resp.StatusCode, data)
	}
	issueEventID := mcpResString(t, decode(t, data), "event_id")
	issueEvent := mcpResCallOK(t, readKey, "get_event", map[string]any{"event_id": issueEventID})
	if issueEvent["type"] != "github.issue.mcp_custom_action" || issueEvent["source_id"] != ghSourceID || issueEvent["external_id"] != "mcp-issues-"+suffix {
		t.Fatalf("unexpected GitHub unknown-action event: %v", issueEvent)
	}
	ghEvents := mcpResListAll(t, readKey, "list_events", map[string]any{"source_id": ghSourceID})
	if len(ghEvents) != 1 || ghEvents[0]["id"] != issueEventID {
		t.Fatalf("GitHub events after ping and unknown action = %v, want only %s", ghEvents, issueEventID)
	}
	// The unknown-action event summary also matches REST and stays free of raw body fields.
	resp, data = call(t, http.MethodGet, "/api/v1/events/"+issueEventID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST get GitHub event: HTTP %d: %s", resp.StatusCode, data)
	}
	if !reflect.DeepEqual(decode(t, data), issueEvent) {
		t.Fatalf("REST and MCP GitHub event summaries differ: REST=%s MCP=%v", data, issueEvent)
	}
	payload, ok := issueEvent["payload"].(map[string]any)
	if !ok {
		t.Fatalf("event summary missing normalized payload: %v", issueEvent)
	}
	if _, hasRaw := payload["raw"]; hasRaw {
		t.Fatalf("event payload exposes raw body: %v", payload)
	}
	if _, hasBody := payload["body"]; hasBody {
		t.Fatalf("event payload exposes raw issue body: %v", payload)
	}
	if payload["action"] != "mcp_custom_action" || payload["title"] != "Unknown action" || payload["actor"] != "alice" || payload["repository"] != ghExternalID {
		t.Fatalf("unexpected normalized GitHub event payload: %v", payload)
	}
}

func mcpResAssertKeys(t *testing.T, label string, object map[string]any, keys ...string) {
	t.Helper()
	allowed := make(map[string]bool, len(keys))
	for _, key := range keys {
		allowed[key] = true
		if _, ok := object[key]; !ok {
			t.Fatalf("%s missing required business key %q: %v", label, key, object)
		}
	}
	for key := range object {
		if !allowed[key] {
			t.Fatalf("%s exposes unexpected key %q: %v", label, key, object)
		}
	}
}

func TestMCPSourceRedaction(t *testing.T) {
	suffix := uuid.NewString()[:8]
	metadataSecret := "metadata-secret-" + suffix
	patchedSecret := "patched-secret-" + suffix
	watcherMetadataSecret := "watcher-metadata-secret-" + suffix
	watcherError := "raw-watcher-error-" + suffix
	_, readKey := issueAPIKey(t, "mcp-redact-read-"+suffix, "sources:read")

	// REST writes arbitrary source metadata; MCP list/get/pause/resume must keep it out of
	// their allowlisted source summaries while retaining required business fields.
	webhookName := "mcp-redact-webhook-" + suffix
	webhookExternalID := "mcp-redact-ext-" + suffix
	created := createSource(t, map[string]any{
		"name":        webhookName,
		"kind":        "webhook",
		"provider":    "generic",
		"external_id": webhookExternalID,
		"metadata": map[string]any{
			"token":  metadataSecret,
			"nested": map[string]any{"authorization": "Bearer " + metadataSecret},
		},
		"config": map[string]any{"verification_type": "hmac_sha256"},
	})
	webhookID := created["source"].(map[string]any)["id"].(string)
	resp, data := call(t, http.MethodPatch, "/api/v1/sources/"+webhookID, adminToken, map[string]any{
		"metadata": map[string]any{"deploy_token": patchedSecret},
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST patch source metadata: HTTP %d: %s", resp.StatusCode, data)
	}
	restDetail := decode(t, data)
	if !mcpResContainsString(restDetail, patchedSecret) {
		t.Fatalf("REST source metadata was not persisted: %v", restDetail)
	}

	assertWebhookDetail := func(label string, result map[string]any, wantStatus, wantID, wantName, wantExternalID string) {
		t.Helper()
		if mcpResHasKey(result, "metadata") {
			t.Fatalf("%s exposes metadata: %v", label, result)
		}
		if mcpResHasKey(result, "webhook_secret") {
			t.Fatalf("%s exposes webhook_secret: %v", label, result)
		}
		if mcpResContainsString(result, metadataSecret) || mcpResContainsString(result, patchedSecret) {
			t.Fatalf("%s leaked source metadata secret: %v", label, result)
		}
		source := mcpResMap(t, result, "source")
		mcpResAssertKeys(t, label+" source", source,
			"id", "name", "kind", "provider", "external_id", "status", "created_at", "updated_at")
		if source["id"] != wantID || source["name"] != wantName || source["kind"] != "webhook" ||
			source["provider"] != "generic" || source["external_id"] != wantExternalID || source["status"] != wantStatus {
			t.Fatalf("%s lost source business fields: %v", label, source)
		}
		webhook := mcpResMap(t, result, "webhook")
		mcpResAssertKeys(t, label+" webhook", webhook,
			"source_id", "url", "verification_type", "external_hook_id", "verified_at", "last_received_at")
		if webhook["source_id"] != wantID || webhook["verification_type"] != "hmac_sha256" ||
			!strings.HasPrefix(fmt.Sprint(webhook["url"]), "https://events.test/hooks/") {
			t.Fatalf("%s lost webhook business fields: %v", label, webhook)
		}
		if _, ok := result["watcher"]; ok {
			t.Fatalf("%s unexpectedly included watcher on a webhook source: %v", label, result)
		}
	}

	detail := mcpResCallOK(t, readKey, "get_source", map[string]any{"source_id": webhookID})
	assertWebhookDetail("get_source", detail, "active", webhookID, webhookName, webhookExternalID)
	paused := mcpResCallOK(t, adminToken, "pause_source", map[string]any{"source_id": webhookID})
	assertWebhookDetail("pause_source", paused, "paused", webhookID, webhookName, webhookExternalID)
	resumed := mcpResCallOK(t, adminToken, "resume_source", map[string]any{"source_id": webhookID})
	assertWebhookDetail("resume_source", resumed, "active", webhookID, webhookName, webhookExternalID)

	listed := mcpResListAll(t, readKey, "list_sources", map[string]any{"kind": "webhook"})
	listedWebhook, count := mcpResFindByID(listed, webhookID)
	if count != 1 {
		t.Fatalf("list_sources returned redacted source %d times, want 1", count)
	}
	assertWebhookDetail("list_sources", listedWebhook, "active", webhookID, webhookName, webhookExternalID)

	mcpCreated := mcpResCallOK(t, adminToken, "create_webhook", map[string]any{
		"name": "mcp-redact-created-" + suffix, "provider": "generic", "external_id": "mcp-redact-created-ext-" + suffix,
	})
	mcpCreatedID := mcpResString(t, mcpCreated["source"].(map[string]any), "id")
	assertWebhookDetail("create_webhook", mcpCreated, "active", mcpCreatedID,
		"mcp-redact-created-"+suffix, "mcp-redact-created-ext-"+suffix)

	// Existing watcher sources can carry raw upstream error text and metadata. MCP must omit
	// both while keeping watcher configuration and polling state fields.
	watcherRepo := "acme/mcp-watch-" + suffix
	watcherName := "mcp-redact-watcher-" + suffix
	watcherCreated := createSource(t, map[string]any{
		"name":        watcherName,
		"kind":        "watcher",
		"provider":    "github",
		"external_id": watcherRepo,
		"metadata":    map[string]any{"secret": watcherMetadataSecret},
		"config":      map[string]any{"repository": watcherRepo, "interval_seconds": 900, "include_prereleases": true},
	})
	watcherID := watcherCreated["source"].(map[string]any)["id"].(string)
	if _, err := testApp.Pool().Exec(context.Background(),
		`UPDATE watchers SET last_error = $1, next_check_at = now() + interval '1 hour' WHERE source_id = $2`,
		watcherError, uuid.MustParse(watcherID)); err != nil {
		t.Fatalf("seed watcher last_error: %v", err)
	}

	assertWatcherDetail := func(label string, result map[string]any, wantStatus string) {
		t.Helper()
		if mcpResHasKey(result, "metadata") || mcpResHasKey(result, "last_error") || mcpResHasKey(result, "webhook_secret") {
			t.Fatalf("%s exposes metadata, last_error or webhook_secret: %v", label, result)
		}
		if mcpResContainsString(result, watcherMetadataSecret) || mcpResContainsString(result, watcherError) ||
			mcpResContainsString(result, metadataSecret) || mcpResContainsString(result, patchedSecret) {
			t.Fatalf("%s leaked watcher metadata/error text: %v", label, result)
		}
		source := mcpResMap(t, result, "source")
		mcpResAssertKeys(t, label+" source", source,
			"id", "name", "kind", "provider", "external_id", "status", "created_at", "updated_at")
		if source["id"] != watcherID || source["name"] != watcherName || source["kind"] != "watcher" ||
			source["provider"] != "github" || source["external_id"] != watcherRepo || source["status"] != wantStatus {
			t.Fatalf("%s lost watcher source business fields: %v", label, source)
		}
		watcher := mcpResMap(t, result, "watcher")
		mcpResAssertKeys(t, label+" watcher", watcher,
			"source_id", "interval_seconds", "config", "last_checked_at", "next_check_at", "known_count")
		if watcher["source_id"] != watcherID || watcher["interval_seconds"] != float64(900) {
			t.Fatalf("%s lost watcher business fields: %v", label, watcher)
		}
		config := mcpResMap(t, watcher, "config")
		mcpResAssertKeys(t, label+" watcher config", config, "repository", "interval_seconds", "include_prereleases")
		if config["repository"] != watcherRepo || config["interval_seconds"] != float64(900) || config["include_prereleases"] != true {
			t.Fatalf("%s lost watcher config fields: %v", label, config)
		}
		if _, ok := result["webhook"]; ok {
			t.Fatalf("%s unexpectedly included webhook on a watcher source: %v", label, result)
		}
	}

	watcherDetail := mcpResCallOK(t, readKey, "get_source", map[string]any{"source_id": watcherID})
	assertWatcherDetail("watcher get_source", watcherDetail, "active")
	watcherList := mcpResListAll(t, readKey, "list_sources", map[string]any{"kind": "watcher"})
	listedWatcher, watcherCount := mcpResFindByID(watcherList, watcherID)
	if watcherCount != 1 {
		t.Fatalf("list_sources returned watcher %d times, want 1", watcherCount)
	}
	assertWatcherDetail("watcher list_sources", listedWatcher, "active")
	watcherPaused := mcpResCallOK(t, adminToken, "pause_source", map[string]any{"source_id": watcherID})
	assertWatcherDetail("watcher pause_source", watcherPaused, "paused")
	watcherResumed := mcpResCallOK(t, adminToken, "resume_source", map[string]any{"source_id": watcherID})
	assertWatcherDetail("watcher resume_source", watcherResumed, "active")
}
