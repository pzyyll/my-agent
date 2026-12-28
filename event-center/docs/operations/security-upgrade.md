# Security upgrade: legacy idempotency cache (migration 00003)

## What changed

Before migration 00002, `idempotency_keys` stored every response under a global key with no principal scope. A cached
source creation or credential rotation could therefore replay a one-time secret to another caller. Migration 00002
scoped new rows by `(principal_id, key)`, but mapped the historical rows to the nil UUID
`00000000-0000-0000-0000-000000000000`. Those rows are unreachable by normal lookups yet their plaintext
`response_body` could still contain one-time secrets.

Migration 00003 isolates them without deleting data or touching any other table:

1. Creates `idempotency_legacy_archive` with key, method, path, request hash, status, content type, SHA-256 digest and
   byte length of the old response, creation time, archive time and reason.
2. Copies every nil-principal row's metadata and response digest into the archive (`ON CONFLICT (key) DO NOTHING`).
3. Deletes only those nil-principal rows from the active cache. Response bodies are intentionally not copied because
   they are the sensitive payload; their digest preserves change/audit evidence.
4. Adds `idempotency_keys_principal_not_nil` so no new unscoped row can be inserted.

Rows already written by migration 00002 with a real API key principal, and every source, event, delivery, watcher,
consumer and audit row, are untouched.

## Old records

- Nil-principal historical rows are no longer served; a new request with the same `Idempotency-Key` by a real
  principal starts fresh.
- Their metadata is inspectable in `idempotency_legacy_archive`; the original response body is not recoverable from
  the database after the upgrade.
- If a legacy response is known to have carried a secret, rotate that secret (webhook secret or consumer key) as a
  precaution even though scoped API access no longer replays it.

## Rollback strategy

- Take a normal PostgreSQL backup before applying migration 00003.
- `goose down` to version 2 removes only the check constraint; principal-scoped rows and the archive table remain, and
  old unscoped rows are not reinserted. The service can keep running on the 00003 schema.
- Restoring the pre-upgrade backup is the only way to recover archived response bodies. Do not restore legacy replay
  behavior for secrets; after restoring, rotate affected credentials and re-apply 00003.
- Re-applying migration 00003 after a schema rollback is idempotent for archiving (`ON CONFLICT DO NOTHING`) and keeps
  principal-scoped rows.
