// Broker write gates and native switch behavior for the session management tools. These tests call the real
// worker tools through a test harness against a local fake Event Center HTTP server that records every request, so a
// denied call must leave zero external effects (no consumer provisioning, no subscription lookup, no hook or replay).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { agentTool, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, ids, owner, TEST_MODEL_PROVIDER, testHarness, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { EventCenterToolsKind } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = [
  "EVENT_CENTER_URL",
  "EVENT_CENTER_ADMIN_KEY",
  "EVENT_CENTER_GITHUB_API_URL",
  "EVENT_CENTER_GITHUB_TOKEN",
  "EVENT_CENTER_CONSUMER_KEY",
  "EVENT_CENTER_CONSUMER_ID",
  "EVENT_CENTER_SESSION",
  "EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS",
  "EVENT_CENTER_ALLOW_EVENT_REPLAY",
];
const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as any).port}`)));

async function body(req: any) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

async function startRecordingServer() {
  const state = { requests: [] as { method: string; path: string }[], consumers: [] as any[] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    const parsed = await body(req);
    state.requests.push({ method: req.method ?? "GET", path: url.pathname + url.search });
    if (req.method === "GET" && url.pathname === "/api/v1/consumers") return send(200, { items: state.consumers });
    if (req.method === "POST" && url.pathname === "/api/v1/consumers") {
      const consumer = { id: "consumer-test-1", name: parsed.name, status: "active" };
      state.consumers.push(consumer);
      return send(201, consumer);
    }
    return send(404, { title: "Not Found", detail: "not found in permission test" });
  });
  const url = await listen(server);
  return { server, url, state };
}

async function withSession(ecUrl: string, env: Record<string, string | undefined>, fn: (h: any, t: any) => Promise<void>) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.EVENT_CENTER_URL = ecUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_manage_test";
  for (const key of ENV_KEYS) {
    if (key === "EVENT_CENTER_URL" || key === "EVENT_CENTER_ADMIN_KEY") continue;
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const folder = mkdtempSync(path.join(tmpdir(), "ec-permissions-"));
  let t: any, h: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    h = await testHarness(t, { plugins: [ROOT, builtInPlugin("mentions")], location: { machine: device as never, folder: ids.folder(realpathSync(folder)) } }, context);
    await fn(h, t);
  } finally {
    await h?.close(context).catch(() => {});
    await t?.close(context).catch(() => {});
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    rmSync(folder, { recursive: true, force: true });
  }
}

async function runScript(h: any, code: string) {
  h.respond([fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
  const settled = await h.ask("Run this script.", context);
  assert.equal(settled.status, "done");
  const text = h.results().at(-1)!.text;
  return JSON.parse(text.split("Output:\n")[1].trim());
}

const tool = (verb: string) => agentTool(EventCenterToolsKind.name, verb);

async function holdSwitches(h: any, t: any, disabled: string[]) {
  const store = await thingsStore(t.host, context);
  const ownerPerson = await owner(t, context);
  const thing = await store.make(
    { kind: EventCenterToolsKind.name, name: "Event Center", workspace: h.workspace, input: { disabled }, by: { kind: "person", person: ownerPerson.person } },
    context,
  );
  await h.held(thing as never, (held: any) => held.thing === thing, context);
}

test("gated writes are denied by the broker before provisioning unless the server opt-in is exactly 1", { timeout: 45000 }, async () => {
  const ec = await startRecordingServer();
  try {
    await withSession(ec.url, {}, async (h) => {
      const addTool = tool("add_github_hook_events");
      const replayTool = tool("replay_event");
      const script = (addEnvNote = "") => `
        const out = {};
        try { await tools.${addTool}({ source_id: "src-1", events: ["issues"], confirm: true }); out.add = "unexpected"; }
        catch (error) { out.add = String(error); }
        try { await tools.${replayTool}({ event_id: "evt-1", subscription_id: "sub-1", idempotency_key: "key-1", confirm: true }); out.replay = "unexpected"; }
        catch (error) { out.replay = String(error); }
        return out;
        // ${addEnvNote}
      `;
      // Unset opt-ins deny both gated writes before sessionTools can provision a consumer or call Event Center.
      const unset = await runScript(h, script("unset"));
      assert.match(unset.add, /EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS/);
      assert.match(unset.replay, /EVENT_CENTER_ALLOW_EVENT_REPLAY/);
      assert.equal(ec.state.requests.length, 0);
      assert.equal(ec.state.consumers.length, 0);

      // Any value other than the literal "1" still denies.
      process.env.EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS = "true";
      process.env.EVENT_CENTER_ALLOW_EVENT_REPLAY = "0";
      const nonLiteral = await runScript(h, script("non-literal"));
      assert.match(nonLiteral.add, /EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS/);
      assert.match(nonLiteral.replay, /EVENT_CENTER_ALLOW_EVENT_REPLAY/);
      assert.equal(ec.state.requests.length, 0);

      // With the opt-in exactly "1" the gate no longer blocks: the calls reach Event Center (provisioning and lookup).
      process.env.EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS = "1";
      process.env.EVENT_CENTER_ALLOW_EVENT_REPLAY = "1";
      const allowed = await runScript(h, script("allowed"));
      assert.doesNotMatch(allowed.replay, /EVENT_CENTER_ALLOW_EVENT_REPLAY/);
      assert.doesNotMatch(allowed.add, /EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS/);
      assert.notEqual(allowed.replay, "unexpected");
      assert.notEqual(allowed.add, "unexpected");
      assert.ok(ec.state.requests.some((request) => request.path.startsWith("/api/v1/consumers")), "allowed call provisioned the session consumer");
      assert.ok(ec.state.requests.some((request) => request.path === "/api/v1/subscriptions/sub-1"), "allowed replay reached the ownership lookup");
    });
  } finally {
    ec.server.closeAllConnections();
    ec.server.close();
  }
});

test("native switches withhold new tools, reuse read switches and keep subscribe for manage_subscription", { timeout: 45000 }, async () => {
  const ec = await startRecordingServer();
  try {
    // Server opt-ins are enabled so only the native switches stand between the script and Event Center.
    await withSession(
      ec.url,
      { EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS: "1", EVENT_CENTER_ALLOW_EVENT_REPLAY: "1" },
      async (h, t) => {
        await holdSwitches(h, t, ["subscribe", "list_subscriptions", "history", "check_github_hook", "add_github_hook_events", "list_deliveries", "replay_event"]);
        const calls: [string, Record<string, unknown>][] = [
          ["manage_subscription", { action: "resume", subscription_id: "sub-1" }],
          ["list_subscriptions", {}],
          ["get_subscription", { subscription_id: "sub-1" }],
          ["preview_subscription", { subscription_id: "sub-1" }],
          ["history", {}],
          ["get_event", { event_id: "evt-1" }],
          ["check_github_hook", { source_id: "src-1" }],
          ["add_github_hook_events", { source_id: "src-1", events: ["issues"], confirm: true }],
          ["list_deliveries", { subscription_id: "sub-1" }],
          ["replay_event", { event_id: "evt-1", subscription_id: "sub-1", idempotency_key: "key-1", confirm: true }],
        ];
        const lines = calls.map(([verb, args], index) =>
          `try { await tools.${tool(verb)}(${JSON.stringify(args)}); out[${JSON.stringify(verb)}] = "unexpected"; } catch (error) { out[${JSON.stringify(verb)}] = String(error); }`,
        );
        const result = await runScript(h, `const out = {}; ${lines.join(" ")} return out;`);
        for (const [verb] of calls) {
          assert.notEqual(result[verb], "unexpected", `${verb} must be withheld when its switch is off`);
        }
        assert.equal(ec.state.requests.length, 0, "withheld tools must not reach Event Center");
        assert.equal(ec.state.consumers.length, 0);
      },
    );
  } finally {
    ec.server.closeAllConnections();
    ec.server.close();
  }
});

test("preview_subscription is withheld when either history or list_subscriptions is off", { timeout: 45000 }, async () => {
  const ec = await startRecordingServer();
  try {
    for (const disabled of ["list_subscriptions", "history"]) {
      await withSession(
        ec.url,
        { EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS: "1", EVENT_CENTER_ALLOW_EVENT_REPLAY: "1" },
        async (h, t) => {
          await holdSwitches(h, t, [disabled]);
          const result = await runScript(h, `
            const out = {};
            try { await tools.${tool("preview_subscription")}({ subscription_id: "sub-1" }); out.preview = "unexpected"; }
            catch (error) { out.preview = String(error); }
            return out;
          `);
          assert.notEqual(result.preview, "unexpected", `preview_subscription must be withheld when ${disabled} is off`);
        },
      );
    }
    assert.equal(ec.state.requests.length, 0, "a withheld preview must not reach Event Center");
  } finally {
    ec.server.closeAllConnections();
    ec.server.close();
  }
});
