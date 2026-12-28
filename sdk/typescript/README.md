# Event Center TypeScript SDK

- `EventCenterClient`: bearer-authenticated fetch client for the Event Center V0.1 API.
- `EventConsumer`: HTTPS long-poll claim loop with lease/ACK/NACK, abort support and reconnect backoff. It ACKs only after `onEvent` resolves.
- `createPiRoamAdapter`: turns events into plugin-author inputs with `requestId = event.id` and `whenBusy: "followUp"`; the host supplies `PiRoamSessionControl.sendInput` (wired to Pi Roam's `SessionControl.send`). Offline recovery is at-least-once: unacknowledged events stay on the server and are reclaimed after lease expiry.
- `createAgentTools`: semantic tools for sources, subscriptions, pauses/resumes and history; GitHub webhook registration failures keep a `pending_repair` entry instead of creating a duplicate source.

Run tests with `bun test` in this folder.

## DSH adapter

The DSH host integration is not implemented in this build. The repository's `agent-hub/README.md` describes `agent.followup(...)` push delivery, but the current DSH plugin API and lifecycle have not been verified in this environment. The Pi Roam adapter and `EventConsumer` contract is transport-agnostic, so a DSH adapter can supply an equivalent `onEvent` callback.
