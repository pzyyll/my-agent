# Event Center TypeScript SDK

- `EventCenterClient`: bearer-authenticated fetch client for the Event Center V0.1 API. Includes `watchAvailability(signal, options?)` for authenticated HTTPS SSE (`GET /api/v1/deliveries/stream`) with redirect refusal, split UTF-8/CRLF/multiline parsing, bounded frame size, and heartbeat timeout.
- `EventConsumer`: **defaults to `transport: "sse"`**, opening one availability stream per consumer and draining with explicit `wait_seconds: 0` claims only after a `delivery.available` hint (zero idle claims across heartbeats). Retries transient claim errors while keeping the wake dirty, reconnects on EOF/heartbeat loss/`429`/`5xx` respecting `Retry-After`, stops on `401`/`403` and unsupported endpoints (`404`/`405`/invalid media type) without silently falling back to long polling. Explicit `transport: "long-poll"` remains supported for legacy installations. It ACKs only after `onEvent` resolves.
- `createPiRoamAdapter`: turns events into plugin-author inputs with `requestId = event.id` and `whenBusy: "followUp"`; the host supplies `PiRoamSessionControl.sendInput` (wired to Pi Roam's `SessionControl.send`). Offline recovery is at-least-once: unacknowledged events stay on the server and are reclaimed after lease expiry.
- `createAgentTools`: semantic tools for sources, subscriptions, pauses/resumes and history; GitHub webhook registration failures keep a `pending_repair` entry instead of creating a duplicate source.

Run tests with `bun test` in this folder.

## DSH adapter

The DSH host integration is not implemented in this build. The repository's `agent-hub/README.md` describes `agent.followup(...)` push delivery, but the current DSH plugin API and lifecycle have not been verified in this environment. The Pi Roam adapter and `EventConsumer` contract is transport-agnostic, so a DSH adapter can supply an equivalent `onEvent` callback.
