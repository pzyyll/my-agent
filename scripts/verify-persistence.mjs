// End-to-end persistence check against a running compose stack: creates a source and a webhook event, then (after the
// caller restarts the containers) verifies the same event and source still exist through the API.
// Usage: node scripts/verify-persistence.mjs <phase> <baseUrl> <adminKeyFile> <stateFile>
import { readFileSync, writeFileSync } from "node:fs";
const [, , phase, baseUrl, keyFile, stateFile] = process.argv;
const adminKey = readFileSync(keyFile, "utf8").trim();
const headers = { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" };
async function json(method, path, body, extra = {}) {
  const res = await fetch(baseUrl + path, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
  return data;
}
if (phase === "create") {
  const created = await json("POST", "/api/v1/sources", { name: "persistence check", kind: "webhook", provider: "generic", config: { verification_type: "bearer" } });
  const publicPath = new URL(created.webhook.url).pathname;
  const res = await fetch(baseUrl + publicPath, { method: "POST", headers: { Authorization: `Bearer ${created.webhook_secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ id: "persist-evt-1", type: "persist.check" }) });
  if (res.status !== 202) throw new Error("webhook status " + res.status);
  const accepted = await res.json();
  writeFileSync(stateFile, JSON.stringify({ sourceId: created.source.id, eventId: accepted.event_id, publicPath }));
  console.log("created", created.source.id, accepted.event_id);
} else {
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const event = await json("GET", `/api/v1/events/${state.eventId}`);
  if (event.type !== "persist.check" || event.external_id !== "persist-evt-1") throw new Error("event mismatch after restart: " + JSON.stringify(event));
  const source = await json("GET", `/api/v1/sources/${state.sourceId}`);
  if (source.source.status !== "active") throw new Error("source missing after restart");
  console.log("persisted", event.id, source.source.id);
}
