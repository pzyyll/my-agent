# Backup and restore

All durable state lives in PostgreSQL (the `pgdata` volume). The master key and `deploy/.env` are separate secrets and must be backed up separately; without `EVENT_CENTER_MASTER_KEY` stored webhook secrets cannot be decrypted.

## Backup

```bash
docker compose -f deploy/compose.yaml exec -T postgres \
  pg_dump -U eventcenter -d eventcenter -Fc > eventcenter-$(date +%Y%m%d%H%M%S).dump
```

Keep backups encrypted and restrict access (they contain stored events and key hashes).

## Restore and verify

1. Stop the application container: `docker compose -f deploy/compose.yaml stop event-center`.
2. Restore into a fresh database or the existing one:
   ```bash
   docker compose -f deploy/compose.yaml exec -T postgres dropdb -U eventcenter --if-exists eventcenter
   docker compose -f deploy/compose.yaml exec -T postgres createdb -U eventcenter eventcenter
   docker compose -f deploy/compose.yaml exec -T postgres pg_restore -U eventcenter -d eventcenter --no-owner < eventcenter.dump
   ```
3. Start again: `docker compose -f deploy/compose.yaml start event-center` and wait for `/readyz` to return 200.
4. Verify an existing source, its events and acknowledged delivery state through the API (for example `GET /api/v1/events` and `GET /api/v1/deliveries`). Delivery leases that were active at backup time recover through lease expiry.
