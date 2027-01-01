// M5 boundary for legacy native switches: tools are no longer registered by the Event Center plugin, so a legacy
// switches thing neither grants nor withholds anything and a call to an old tool name leaves zero external effects.
// Stored switch choices stay readable and adjustable for upgrades (see switch-upgrade.test.ts).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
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
];
const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as any).port}`)));

async function body(req: any) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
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

async function withSession(ecUrl: string, fn: (h: any, t: any) => Promise<void>) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.EVENT_CENTER_URL = ecUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_manage_test";
  for (const key of ENV_KEYS) {
    if (key !== "EVENT_CENTER_URL" && key !== "EVENT_CENTER_ADMIN_KEY") delete process.env[key];
  }
  const folder = mkdtempSync(path.join(tmpdir(), "ec-permissions-"));
  let t: any, h: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    h = await testHarness(t, {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: device as never, folder: ids.folder(realpathSync(folder)) },
    }, context);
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

const LEGACY_VERBS = [
  "list_sources", "watch_github_repository", "watch_github_releases", "create_webhook", "list_subscriptions",
  "manage_subscription", "unsubscribe", "pause", "resume", "history", "get_subscription", "preview_subscription",
  "check_github_hook", "add_github_hook_events", "get_event", "list_deliveries", "replay_event",
];

test("legacy native switches neither register management tools nor let old tool calls reach Event Center or GitHub", { timeout: 45000 }, async () => {
  const ec = await startRecordingServer();
  try {
    for (const disabled of [[] as string[], ["subscribe", "history", "replay_event"]]) {
      await withSession(ec.url, async (h, t) => {
        const store = await thingsStore(t.host, context);
        const boss = await owner(t, context);
        // The legacy switches thing stays stored for upgrade compatibility, but the slimmed worker holds no tool
        // switches part and registers nothing from it.
        await store.make(
          { kind: EventCenterToolsKind.name, name: "Event Center", workspace: h.workspace, input: { disabled }, by: { kind: "person", person: boss.person } },
          context,
        );
        const names = LEGACY_VERBS.map((verb) => `event__center__tools__${verb}`);
        const code = `
          const out = {};
          for (const name of ${JSON.stringify(names)}) {
            let tool;
            try { tool = tools[name]; } catch (error) { tool = undefined; }
            if (typeof tool !== "function") { out[name] = "missing"; continue; }
            try { await tool({}); out[name] = "called"; } catch (error) { out[name] = "refused"; }
          }
          return out;
        `;
        const result = await runScript(h, code);
        for (const name of names) {
          assert.notEqual(result[name], "called", `${name} must not be callable under legacy switches ${JSON.stringify(disabled)}`);
          assert.notEqual(result[name], "refused", `${name} must not be registered by the plugin at all`);
          assert.equal(result[name], "missing", `${name} is not offered`);
        }
        assert.equal(ec.state.requests.length, 0, "no old tool call reaches Event Center");
        assert.equal(ec.state.consumers.length, 0, "no consumer is provisioned by old tool names");
        const codemode = h.sections().get("codemode") ?? "";
        assert.equal(codemode.includes("event__center__tools"), false, "no Event Center namespace is listed in code mode");
      });
    }
  } finally {
    ec.server.closeAllConnections();
    ec.server.close();
  }
});
