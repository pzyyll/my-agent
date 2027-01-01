// M5 boundary on Pi Roam's real host: the Event Center plugin registers no generic management tools, serves no
// worker broker, and performs no GitHub requests. Management tools come from the external Event Center /mcp server
// (verified end to end by the Go MCP and harness tests). Isolated local HTTP fixtures only.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, ids, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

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

async function readBody(req: any) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

async function recordingEventCenter() {
  const state = {
    requests: [] as { method: string; path: string; query: string }[],
    consumers: [] as any[],
    subscriptions: [] as any[],
    sources: [] as any[],
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    const body = await readBody(req);
    state.requests.push({ method: req.method ?? "GET", path: url.pathname, query: url.search });
    if (req.method === "GET" && url.pathname === "/api/v1/consumers") return send(200, { items: state.consumers });
    if (req.method === "POST" && url.pathname === "/api/v1/consumers") {
      if (state.consumers.some((c) => c.name === body.name)) return send(409, { title: "Conflict" });
      const consumer = { id: `consumer-${state.consumers.length + 1}`, name: body.name, status: "active" };
      state.consumers.push(consumer);
      return send(201, consumer);
    }
    if (req.method === "GET" && url.pathname === "/api/v1/subscriptions") return send(200, { items: state.subscriptions });
    if (req.method === "GET" && url.pathname === "/api/v1/sources") return send(200, { items: state.sources });
    return send(404, { title: "Not Found" });
  });
  const url = await listen(server);
  return { server, url, state };
}

async function recordingGitHub() {
  const state = { requests: [] as { method: string; path: string }[] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    for await (const _chunk of req) { /* drain */ }
    state.requests.push({ method: req.method ?? "GET", path: url.pathname });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("[]");
  });
  const url = await listen(server);
  return { server, url, state };
}

test("the new host registers no Event Center generic tools and performs no Event Center or GitHub requests", { timeout: 60000 }, async () => {
  const ec = await recordingEventCenter();
  const gh = await recordingGitHub();
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.EVENT_CENTER_URL = ec.url;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_manage_test";
  process.env.EVENT_CENTER_GITHUB_API_URL = gh.url;
  process.env.EVENT_CENTER_GITHUB_TOKEN = "gh_token_test";
  for (const key of ENV_KEYS) {
    if (!["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN"].includes(key)) delete process.env[key];
  }
  const folder = mkdtempSync(path.join(tmpdir(), "ec-m5-tools-"));
  let t: any, h: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    h = await testHarness(t, {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: device as never, folder: ids.folder(realpathSync(folder)) },
    }, context);
    const code = `
      const found = {};
      for (const name of [
        "event__center__tools__list_sources",
        "event__center__tools__manage_subscription",
        "event__center__tools__watch_github_repository",
        "event__center__tools__watch_github_releases",
        "event__center__tools__check_github_hook",
        "event__center__tools__add_github_hook_events",
        "event__center__tools__replay_event",
      ]) {
        try { found[name] = typeof tools[name]; } catch (error) { found[name] = "unavailable"; }
      }
      return found;
    `;
    h.respond([
      fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const settled = await h.ask("Run this script.", context);
    assert.equal(settled.status, "done");
    const result = JSON.parse(h.results().at(-1)!.text.split("Output:\n")[1].trim());
    for (const [name, kind] of Object.entries(result)) {
      assert.notEqual(kind, "function", `${name} must not be registered by the Event Center plugin`);
    }
    const codemode = h.sections().get("codemode") ?? "";
    assert.equal(codemode.includes("event__center__tools"), false, "the code-mode section lists no Event Center plugin namespace");
    assert.equal(ec.state.consumers.length, 0, "listing tools provisions no Event Center consumer");
    assert.equal(ec.state.requests.length, 0, "no Event Center request happens without an explicit session settings or MCP call");
    assert.equal(gh.state.requests.length, 0, "no GitHub request happens");
  } finally {
    await h?.close(context).catch(() => {});
    await t?.close(context).catch(() => {});
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(folder, { recursive: true, force: true });
    ec.server.closeAllConnections(); gh.server.closeAllConnections();
    ec.server.close(); gh.server.close();
  }
});
