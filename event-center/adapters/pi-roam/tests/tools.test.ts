// Real Pi Roam worker harness: the plugin exposes only the platform event_connection tool (plus its host tool-switch
// tools), never the retired business tools. The tool operates only on the calling session, never returns credentials
// and makes no Event Center request until called. Old management environment variables have no effect.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, type SessionId } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, ids, owner, TEST_MODEL_PROVIDER, testHarness, testServer, thingsStore, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { EventCenterRoutines } from "../routines.ts";
import { createReceiverFixture, type ReceiverFixture } from "./support/receiver-fixture.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION", "EVENT_CENTER_TRANSPORT"];

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 20000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
function filesOf(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => { const file = path.join(dir, name); return statSync(file).isDirectory() ? filesOf(file) : [file]; });
}

async function runScript(h: any, code: string): Promise<any> {
  h.respond([fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
  const settled = await h.ask("Run this script.", context);
  assert.equal(settled.status, "done");
  const text = h.results().at(-1)!.text as string;
  const marker = text.split("Output:\n");
  return JSON.parse((marker[1] ?? text).trim());
}

test("the worker exposes only the platform event_connection tool, pairs and disconnects only its own session and never returns credentials", { timeout: 90000 }, async () => {
  const fixture: ReceiverFixture = await createReceiverFixture();
  const fixtureUrl = await fixture.listen();
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.EVENT_CENTER_URL = fixtureUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_operator_only_admin";
  process.env.EVENT_CENTER_CONSUMER_ID = "11111111-1111-1111-1111-111111111111";
  process.env.EVENT_CENTER_SESSION = "legacy-session";
  process.env.EVENT_CENTER_CONSUMER_KEY = "ec_legacy_consumer_key";
  process.env.EVENT_CENTER_TRANSPORT = "long-poll";
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-tools-")));
  let t: TestServer | undefined;
  let h: any;
  let routines: any;
  let routinesOther: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    const store = await thingsStore(t.host, context);
    const boss = await owner(t, context);
    const otherFolder = path.join(folder, "other"); mkdirSync(otherFolder, { recursive: true });
    const otherSession = (await store.makeWorkspace({
      kind: SessionWorkspace.name, workspace: store.pi, name: "Other session",
      input: { shared: true, location: { kind: "folder", location: { machine: device as never, folder: ids.folder(otherFolder) } } },
      by: { kind: "person", person: boss.person },
    }, context)) as unknown as SessionId;
    const client = await t.client(boss, context);
    routinesOther = await client.get(EventCenterRoutines, { session: otherSession }, context);
    assert.equal((await routinesOther.list({}, context)).connection.state, "unpaired");

    h = await testHarness(t, {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: device as never, folder: ids.folder(realpathSync(folder)) },
    }, context);
    routines = await client.get(EventCenterRoutines, { session: h.session }, context);
    assert.equal((await routines.list({}, context)).connection.state, "unpaired");
    assert.equal(fixture.openStreams("11111111-1111-1111-1111-111111111111"), 0, "old env consumer starts no stream");
    assert.equal(fixture.state.requests.length, 0, "opening the session and listing tools makes no Event Center request");

    const toolName = "event__center__tools__event_connection";
    const missing = await runScript(h, `
      const names = [
        "event__center__tools__list_sources", "event__center__tools__manage_subscription",
        "event__center__tools__watch_github_repository", "event__center__tools__watch_github_releases",
        "event__center__tools__check_github_hook", "event__center__tools__add_github_hook_events",
        "event__center__tools__replay_event", "event__center__tools__subscribe", "event__center__tools__history",
      ];
      const out = {};
      for (const name of names) {
        try { out[name] = typeof tools[name]; } catch { out[name] = "unavailable"; }
      }
      return out;
    `);
    for (const [name, kind] of Object.entries(missing)) {
      assert.notEqual(kind, "function", `${name} must not be registered`);
    }
    const codemode = h.sections().get("codemode") ?? "";
    assert.equal(codemode.includes("event__center__tools"), true, "the platform tool namespace is listed");

    // status before pairing: local state only, no request, no secret.
    const status = await runScript(h, `return await tools.${toolName}({ action: "status" });`);
    assert.deepEqual(status, { state: "unpaired" });
    assert.equal(fixture.state.requests.length, 0, "status makes no Event Center request");

    // connect with a one-time link from the fixture: pairs the calling session only; no token/link in the result.
    const issued = fixture.issueConnection({ name: "Tool consumer" });
    const connected = await runScript(h, `return await tools.${toolName}({ action: "connect", connection_url: ${JSON.stringify(issued.link)} });`);
    assert.equal(connected.state, "active");
    assert.equal(connected.consumerId, issued.consumerId);
    assert.equal(connected.connectionId, issued.connectionId);
    assert.equal(connected.name, "Tool consumer");
    assert.equal(JSON.stringify(connected).includes(issued.token), false, "the tool result never contains the receiver token");
    assert.equal(JSON.stringify(connected).includes(issued.link), false, "the tool result never repeats the connection link");
    assert.equal(JSON.stringify(connected).includes(issued.connection.code!), false, "the tool result never contains the pairing code");
    assert.deepEqual((await routinesOther.list({}, context)).connection.state, "unpaired", "the other session stays unpaired");
    await waitFor(() => (fixture.openStreams(issued.consumerId) > 0 ? true : undefined), "receiver stream after tool connect", 20000);
    assert.ok(fixture.state.requests.every((r) => r.path.startsWith("/api/v1/receiver")), "only receiver endpoints are used");
    assert.equal(fixture.state.requests.some((r) => r.auth === "Bearer ec_operator_only_admin" || r.auth === "Bearer ec_legacy_consumer_key"), false, "the management credentials never leave the operator");
    for (const file of filesOf(t.dataDir)) {
      const data = readFileSync(file);
      assert.equal(data.includes(Buffer.from(issued.token)), false, "the receiver token is never stored in plaintext");
      assert.equal(data.includes(Buffer.from(issued.connection.code!)), false, "the pairing code is never stored in plaintext");
    }
    assert.equal((await routines.list({}, context)).connection.state, "active");

    // A call trying to name another session (or any unknown field) is rejected before reaching the broker.
    const refused = await runScript(h, `
      try { await tools.${toolName}({ action: "status", session: "other" }); return { result: "accepted" }; }
      catch { return { result: "refused" }; }
    `);
    assert.equal(refused.result, "refused", "an unknown session parameter is rejected");

    // disconnect removes only the local binding; the other session is untouched and no management API is called.
    const requestsBeforeDisconnect = fixture.state.requests.length;
    const disconnected = await runScript(h, `return await tools.${toolName}({ action: "disconnect" });`);
    assert.deepEqual(disconnected, { state: "unpaired" });
    await waitFor(() => (fixture.openStreams(issued.consumerId) === 0 ? true : undefined), "receiver stream closed after tool disconnect", 20000);
    assert.ok(fixture.state.requests.slice(requestsBeforeDisconnect).every((r) => r.path.startsWith("/api/v1/receiver")), "disconnect uses no management API");
    assert.equal((await routinesOther.list({}, context)).connection.state, "unpaired");
    assert.equal(JSON.stringify(await routines.list({}, context)).includes(issued.token), false);
  } finally {
    routines?.release?.();
    routinesOther?.release?.();
    await h?.close(context).catch(() => {});
    await t?.close(context).catch(() => {});
    await fixture.close();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(folder, { recursive: true, force: true });
  }
});
