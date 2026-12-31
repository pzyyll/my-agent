// Natural-language repository monitoring end to end on Pi Roam's host: no owner approval, consumer id, or consumer key
// is supplied. The plugin provisions the session's consumer in Event Center, reuses the single global API key for
// management and delivery, registers the GitHub hook with the built-in GitHub token, creates the subscription, and
// returns no credential to the model.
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
async function body(req: any) { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c); return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; }
const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as any).port}`)));

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 10000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("a session watches a repository with one instruction, automatic identity and no grants", { timeout: 45000 }, async () => {
  const ec = {
    consumers: [] as any[], sources: [] as any[], subscriptions: [] as any[], seq: 0,
    adminAuth: [] as string[], keyRequests: 0, streams: [] as { auth?: string; consumerId: string | null }[],
  };
  const gh = { hooks: [] as any[], posts: 0, auth: [] as string[] };
  const ecServer = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    ec.adminAuth.push(String(req.headers.authorization));
    if (req.method === "GET" && u.pathname === "/api/v1/deliveries/stream") {
      ec.streams.push({ auth: req.headers.authorization, consumerId: u.searchParams.get("consumer_id") });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    const b = await body(req);
    if (u.pathname === "/api/v1/keys" || /^\/api\/v1\/consumers\/[^/]+\/keys$/.test(u.pathname)) {
      ec.keyRequests++;
      return send(404, { detail: "per-consumer keys are not used" });
    }
    if (req.method === "GET" && u.pathname === "/api/v1/consumers") return send(200, { items: ec.consumers });
    if (req.method === "POST" && u.pathname === "/api/v1/consumers") { if (ec.consumers.some((c) => c.name === b.name)) return send(409, {}); const c = { id: crypto.randomUUID(), name: b.name, status: "active" }; ec.consumers.push(c); return send(201, c); }
    if (req.method === "POST" && u.pathname === "/api/v1/sources") { const id = `src-${++ec.seq}`; const source = { id, name: b.name, kind: b.kind, provider: b.provider, external_id: b.external_id, status: "active", metadata: {} }; const webhook = { source_id: id, url: `https://events.test/hooks/wh_${id}`, verification_type: "hmac_sha256" }; ec.sources.push({ source, webhook }); return send(201, { source, webhook, webhook_secret: "once_secret" }); }
    if (req.method === "GET" && u.pathname === "/api/v1/sources") return send(200, { items: ec.sources });
    const patch = /^\/api\/v1\/sources\/([^/]+)$/.exec(u.pathname);
    if (req.method === "PATCH" && patch) { const s = ec.sources.find((x) => x.source.id === patch[1]); s.source = { ...s.source, ...(b.metadata ? { metadata: b.metadata } : {}) }; return send(200, { source: s.source }); }
    if (req.method === "GET" && u.pathname === "/api/v1/subscriptions") { const c = u.searchParams.get("consumer_id"), s = u.searchParams.get("source_id"); return send(200, { items: ec.subscriptions.filter((x) => (!c || x.consumer_id === c) && (!s || x.source_id === s)) }); }
    if (req.method === "POST" && u.pathname === "/api/v1/subscriptions") { if (ec.subscriptions.some((x) => x.consumer_id === b.consumer_id && x.source_id === b.source_id)) return send(409, {}); const row = { id: `sub-${++ec.seq}`, ...b, enabled: true }; ec.subscriptions.push(row); return send(201, row); }
    return send(404, { path: u.pathname });
  });
  const ghServer = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1"), b = await body(req); gh.auth.push(String(req.headers.authorization));
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && u.pathname.endsWith("/hooks")) return send(200, gh.hooks);
    if (req.method === "POST" && u.pathname.endsWith("/hooks")) { gh.posts++; const h = { id: 9001, active: b.active, events: b.events, config: b.config }; gh.hooks.push(h); return send(201, h); }
    return send(404, {});
  });
  const ecUrl = await listen(ecServer), ghUrl = await listen(ghServer);
  const saved = { ...process.env }; const folder = mkdtempSync(path.join(tmpdir(), "ec-auto-"));
  let t: any, h: any;
  try {
    process.env.EVENT_CENTER_URL = ecUrl; process.env.EVENT_CENTER_ADMIN_KEY = "ec_manage_test";
    process.env.EVENT_CENTER_GITHUB_API_URL = ghUrl; process.env.EVENT_CENTER_GITHUB_TOKEN = "gh_token_test";
    delete process.env.EVENT_CENTER_CONSUMER_KEY; delete process.env.EVENT_CENTER_CONSUMER_ID; delete process.env.EVENT_CENTER_SESSION;
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    const real = realpathSync(folder);
    h = await testHarness(t, { plugins: [ROOT, builtInPlugin("mentions")], location: { machine: device as never, folder: ids.folder(real) } }, context);
    const tool = agentTool(EventCenterToolsKind.name, "watch_github_repository");
    const code = `try { return await tools.${tool}({ repository: "acme/auto" }); } catch (error) { return { error: String(error) }; }`;
    h.respond([fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
    const settled = await h.ask("Monitor acme/auto and notify this session.", context); assert.equal(settled.status, "done");
    const result = JSON.parse(h.results().at(-1)!.text.split("Output:\n")[1].trim());
    assert.ok(!result.error, result.error);
    assert.equal(result.created, true); assert.equal(result.registration.id, 9001);
    assert.equal(result.pending_repair, undefined);
    assert.equal(ec.consumers.length, 1); assert.equal(ec.consumers[0].name, `pi-roam-${h.session}`);
    assert.equal(result.subscription.consumer_id, ec.consumers[0].id);
    assert.deepEqual(result.subscription.filter.types, ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"]);
    assert.equal(gh.posts, 1); assert.ok(gh.auth.every((a) => a === "Bearer gh_token_test"));
    assert.deepEqual(ec.sources[0].source.metadata, { github_hook_id: 9001 });
    assert.ok(ec.adminAuth.length > 0);
    assert.ok(ec.adminAuth.every((a) => a === "Bearer ec_manage_test"), "every Event Center request reuses the single global key");
    const stream = await waitFor(() => ec.streams[0], "session consumer availability stream");
    assert.equal(stream.auth, "Bearer ec_manage_test");
    assert.equal(stream.consumerId, ec.consumers[0].id);
    assert.equal(ec.keyRequests, 0);
    assert.ok(!JSON.stringify(result).includes("secret"));
  } finally {
    await h?.close(context).catch(() => {}); await t?.close(context).catch(() => {});
    ecServer.closeAllConnections(); ghServer.closeAllConnections(); ecServer.close(); ghServer.close();
    for (const k of ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    rmSync(folder, { recursive: true, force: true });
  }
});


const ENV_KEYS = ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION"];

async function withSession(ecUrl: string, fn: (h: any, t: any) => Promise<void>) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.EVENT_CENTER_URL = ecUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_manage_test";
  for (const k of ["EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION"]) delete process.env[k];
  const folder = mkdtempSync(path.join(tmpdir(), "ec-conditions-"));
  let t: any, h: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    h = await testHarness(t, { plugins: [ROOT, builtInPlugin("mentions")], location: { machine: device as never, folder: ids.folder(realpathSync(folder)) } }, context);
    await fn(h, t);
  } finally {
    await h?.close(context).catch(() => {}); await t?.close(context).catch(() => {});
    for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    rmSync(folder, { recursive: true, force: true });
  }
}

async function startConditionServer() {
  const state = {
    consumers: [] as any[], subscriptions: [] as any[], sources: [] as any[], events: [] as any[],
    requests: [] as { method: string; path: string; query: string; auth: string | undefined; body: any }[], seq: 0,
    health: { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" } as any,
    previewRespond: undefined as undefined | ((body: any) => { status?: number; body: unknown }),
  };
  const page = <T>(items: T[], url: URL): { items: T[]; next_cursor?: string } => {
    const rawLimit = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 50;
    const rawCursor = url.searchParams.get("cursor");
    const start = rawCursor ? Number(rawCursor) : 0;
    const slice = items.slice(start, start + limit);
    return start + limit < items.length ? { items: slice, next_cursor: String(start + limit) } : { items: slice };
  };
  const now = "2026-12-31T08:00:00Z";
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && u.pathname === "/api/v1/deliveries/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    const b = await body(req);
    state.requests.push({ method: req.method ?? "GET", path: u.pathname, query: u.search, auth: req.headers.authorization, body: b });
    if (req.method === "GET" && u.pathname === "/healthz") return send(200, state.health);
    if (req.method === "POST" && u.pathname === "/api/v1/sources") {
      if (state.sources.some((x) => x.source.kind === b.kind && x.source.provider === b.provider && x.source.external_id === b.external_id)) return send(409, { title: "Conflict" });
      const source = { id: `src-${++state.seq}`, name: b.name, kind: b.kind, provider: b.provider, external_id: b.external_id, status: "active", metadata: {}, created_at: now, updated_at: now };
      const row = { source, webhook: { source_id: source.id, url: `https://events.test/hooks/${source.id}`, verification_type: "hmac_sha256" }, webhook_secret: "once_secret" };
      state.sources.push(row);
      return send(201, row);
    }
    if (req.method === "GET" && u.pathname === "/api/v1/sources") return send(200, page(state.sources.map(({ source, webhook }) => ({ source, webhook })), u));
    if (req.method === "GET" && u.pathname === "/api/v1/events") {
      const source = u.searchParams.get("source_id"), type = u.searchParams.get("type");
      return send(200, page(state.events.filter((e) => (!source || e.source_id === source) && (!type || e.type === type)), u));
    }
    const sourceMatch = /^\/api\/v1\/sources\/([^/]+)$/.exec(u.pathname);
    if (sourceMatch) {
      const row = state.sources.find((x) => x.source.id === sourceMatch[1]);
      if (!row) return send(404, { title: "Not Found" });
      if (req.method === "GET") return send(200, row);
      if (req.method === "PATCH") {
        if (b.metadata) row.source.metadata = b.metadata;
        if (b.status) row.source.status = b.status;
        return send(200, { source: row.source });
      }
    }
    if (req.method === "POST" && u.pathname === "/api/v1/subscriptions/preview") {
      if (state.previewRespond) {
        const reply = state.previewRespond(b);
        return send(reply.status ?? 200, reply.body);
      }
      return send(200, { sample_size: 0, matched_count: 0, items: [] });
    }
    if (req.method === "GET" && u.pathname === "/api/v1/consumers") return send(200, { items: state.consumers });
    if (req.method === "POST" && u.pathname === "/api/v1/consumers") {
      if (state.consumers.some((c) => c.name === b.name)) return send(409, { title: "Conflict" });
      const c = { id: `consumer-${state.consumers.length + 1}`, name: b.name, status: "active" };
      state.consumers.push(c);
      return send(201, c);
    }
    if (req.method === "GET" && u.pathname === "/api/v1/subscriptions") {
      const c = u.searchParams.get("consumer_id"), s = u.searchParams.get("source_id");
      return send(200, page(state.subscriptions.filter((x) => (!c || x.consumer_id === c) && (!s || x.source_id === s)), u));
    }
    if (req.method === "POST" && u.pathname === "/api/v1/subscriptions") {
      if (state.subscriptions.some((x) => x.consumer_id === b.consumer_id && x.source_id === b.source_id)) return send(409, { title: "Conflict" });
      const row = { id: `sub-${++state.seq}`, consumer_id: b.consumer_id, source_id: b.source_id, enabled: true, filter: b.filter ?? {}, scope_mode: b.source_id === "src-legacy" ? "legacy_v2" : "current", created_at: now, updated_at: now };
      state.subscriptions.push(row);
      return send(201, row);
    }
    const match = /^\/api\/v1\/subscriptions\/([^/]+)$/.exec(u.pathname);
    if (match) {
      const row = state.subscriptions.find((x) => x.id === match[1]);
      if (!row) return send(404, { title: "Not Found", detail: "subscription not found" });
      if (req.method === "GET") return send(200, row);
      if (req.method === "PATCH") {
        if (b.filter !== undefined) row.filter = b.filter;
        if (b.enabled !== undefined) row.enabled = b.enabled;
        if (b.upgrade_scope === true) row.scope_mode = "current";
        return send(200, row);
      }
      if (req.method === "DELETE") {
        state.subscriptions.splice(state.subscriptions.indexOf(row), 1);
        res.writeHead(204);
        res.end();
        return;
      }
    }
    return send(404, { path: u.pathname });
  });
  const url = await listen(server);
  return { server, url, state };
}

async function runScript(h: any, code: string) {
  h.respond([fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
  const settled = await h.ask("Run this script.", context);
  assert.equal(settled.status, "done");
  const text = h.results().at(-1)!.text;
  return JSON.parse(text.split("Output:\n")[1].trim());
}

test("manage_subscription create ensures a subscription, reuses an equivalent one and preserves disabled or differing state with pending_repair", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const code = `
        try {
          const out = {};
          out.first = await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.issue.opened"] } });
          out.same = await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.issue.opened"] } });
          out.different = await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.pull_request.*"] } });
          out.paused = await tools.${manage}({ action: "pause", subscription_id: out.first.subscription.id });
          out.disabledCreate = await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.issue.opened"] } });
          out.resumed = await tools.${manage}({ action: "resume", subscription_id: out.first.subscription.id });
          return out;
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      assert.equal(result.first.action, "create");
      assert.equal(result.first.changed, true);
      assert.equal(result.first.pending_repair, undefined);
      assert.deepEqual(result.first.subscription.filter, { types: ["github.issue.opened"] });
      assert.equal(result.first.subscription.scope_mode, "current");
      assert.equal(result.first.subscription.enabled, true);

      assert.equal(result.same.action, "create");
      assert.equal(result.same.changed, false);
      assert.equal(result.same.pending_repair, undefined);
      assert.equal(result.same.subscription.id, result.first.subscription.id);

      assert.equal(result.different.changed, false);
      assert.equal(result.different.subscription.id, result.first.subscription.id);
      assert.match(result.different.pending_repair.reason, /subscription_filter_mismatch/);
      assert.equal(result.different.pending_repair.sourceId, "src-1");
      assert.equal(result.different.pending_repair.subscriptionId, result.first.subscription.id);
      assert.deepEqual(result.different.subscription.filter, { types: ["github.issue.opened"] });

      assert.equal(result.paused.action, "pause");
      assert.equal(result.paused.changed, true);
      assert.equal(result.paused.subscription.enabled, false);
      assert.equal(result.disabledCreate.changed, false);
      assert.match(result.disabledCreate.pending_repair.reason, /subscription_disabled/);
      assert.equal(result.disabledCreate.subscription.enabled, false);
      assert.deepEqual(result.disabledCreate.subscription.filter, { types: ["github.issue.opened"] });
      assert.equal(result.resumed.action, "resume");
      assert.equal(result.resumed.changed, true);
      assert.equal(result.resumed.subscription.enabled, true);

      const posts = ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions");
      assert.equal(posts.length, 1, "ensure creates the subscription once and never overwrites it");
      const patches = ec.state.requests.filter((r) => r.method === "PATCH");
      assert.deepEqual(patches.map((r) => Object.keys(r.body)), [["enabled"], ["enabled"]]);
      assert.deepEqual(patches.map((r) => r.body.enabled), [false, true]);
      assert.equal(ec.state.requests.filter((r) => r.method === "PATCH" && r.body.filter !== undefined).length, 0);
      assert.equal(ec.state.subscriptions.length, 1);
      assert.deepEqual(ec.state.subscriptions[0].filter, { types: ["github.issue.opened"] });
      assert.equal(ec.state.subscriptions[0].enabled, true);
      assert.equal(ec.state.subscriptions[0].scope_mode, "current");
      assert.ok(!JSON.stringify(result).includes("secret"));
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription update patches conditions and exclusions, preserves omitted fields and scope, clears with [] and skips writes for identical state", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  const types = ["github.workflow_run.completed", "github.pull_request.*"];
  const failureConditions = [{ field: "conclusion", operator: "in", values: ["failure"] }, { field: "attempt", operator: "in", values: [1, "1", true, "true"] }];
  const successConditions = [{ field: "conclusion", operator: "in", values: ["success"] }];
  const multiConditions = [{ field: "attempt", operator: "in", values: [1, "1"] }, { field: "conclusion", operator: "in", values: ["failure", "success"] }];
  const reorderedMultiConditions = [{ field: "conclusion", operator: "in", values: ["success", "failure"] }, { field: "attempt", operator: "in", values: ["1", 1] }];
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const code = `
        try {
          const created = await tools.${manage}({ action: "create", source_id: "src-legacy", filter: { types: ${JSON.stringify(types)}, exclude_actors: ["dependabot[bot]"], conditions: ${JSON.stringify(failureConditions)} } });
          const id = created.subscription.id;
          const out = { created };
          out.identical = await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: ${JSON.stringify(failureConditions)}, exclude_actors: ["dependabot[bot]"] } });
          out.replaced = await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: ${JSON.stringify(successConditions)} } });
          out.cleared = await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: [] } });
          out.clearedAgain = await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: [] } });
          out.replacedExclusions = await tools.${manage}({ action: "update", subscription_id: id, filter: { exclude_actors: ["blocked", "other"] } });
          out.clearedExclusions = await tools.${manage}({ action: "update", subscription_id: id, filter: { exclude_actors: [] } });
          out.clearedExclusionsAgain = await tools.${manage}({ action: "update", subscription_id: id, filter: { exclude_actors: [] } });
          out.setMulti = await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: ${JSON.stringify(multiConditions)} } });
          out.sameMulti = await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: ${JSON.stringify(reorderedMultiConditions)} } });
          return out;
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      assert.equal(result.created.changed, true);
      assert.deepEqual(result.created.subscription.filter, { types, exclude_actors: ["dependabot[bot]"], conditions: failureConditions });
      assert.equal(result.created.subscription.scope_mode, "legacy_v2");

      for (const [key, changed] of [["identical", false], ["replaced", true], ["cleared", true], ["clearedAgain", false], ["replacedExclusions", true], ["clearedExclusions", true], ["clearedExclusionsAgain", false], ["setMulti", true], ["sameMulti", false]] as const) {
        assert.equal(result[key].action, "update", key);
        assert.equal(result[key].changed, changed, key + " changed");
      }
      assert.deepEqual(result.identical.subscription.filter, { types, exclude_actors: ["dependabot[bot]"], conditions: failureConditions });
      assert.deepEqual(result.replaced.subscription.filter, { types, exclude_actors: ["dependabot[bot]"], conditions: successConditions });
      assert.deepEqual(result.cleared.subscription.filter, { types, exclude_actors: ["dependabot[bot]"] });
      assert.equal("conditions" in result.cleared.subscription.filter, false);
      assert.deepEqual(result.replacedExclusions.subscription.filter, { types, exclude_actors: ["blocked", "other"] });
      assert.deepEqual(result.clearedExclusions.subscription.filter, { types });
      assert.equal("exclude_actors" in result.clearedExclusions.subscription.filter, false);
      assert.deepEqual(result.setMulti.subscription.filter, { types, conditions: multiConditions });
      assert.deepEqual(result.sameMulti.subscription.filter, { types, conditions: multiConditions });
      for (const key of ["created", "identical", "replaced", "cleared", "clearedAgain", "replacedExclusions", "clearedExclusions", "clearedExclusionsAgain", "setMulti", "sameMulti"]) {
        assert.equal(result[key].subscription.scope_mode, "legacy_v2", key + " scope preserved");
        assert.equal(result[key].subscription.enabled, true, key + " enabled preserved");
      }

      const patches = ec.state.requests.filter((r) => r.method === "PATCH");
      assert.equal(patches.length, 5, "only real changes send one PATCH each");
      assert.deepEqual(patches.map((r) => Object.keys(r.body)), [["filter"], ["filter"], ["filter"], ["filter"], ["filter"]]);
      assert.deepEqual(patches[0]!.body.filter, { types, exclude_actors: ["dependabot[bot]"], conditions: successConditions });
      assert.deepEqual(patches[1]!.body.filter, { types, exclude_actors: ["dependabot[bot]"] });
      assert.deepEqual(patches[2]!.body.filter, { types, exclude_actors: ["blocked", "other"] });
      assert.deepEqual(patches[3]!.body.filter, { types });
      assert.deepEqual(patches[4]!.body.filter, { types, conditions: multiConditions });
      assert.ok(ec.state.requests.every((r) => r.auth === "Bearer ec_manage_test"));
      assert.equal(ec.state.subscriptions.length, 1);
      assert.deepEqual(ec.state.subscriptions[0].filter, { types, conditions: multiConditions });
      assert.equal(ec.state.subscriptions[0].scope_mode, "legacy_v2");
      assert.equal(ec.state.subscriptions[0].enabled, true);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription update rules replaces legacy types and conditions in place while preserving exclusions, scope and enabled, and refuses conditions on rule filters", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  const types = ["github.workflow_run.completed", "github.pull_request.*"];
  const firstRules = [
    { type: "github.issue.opened" },
    { type: "github.pull_request.*" },
    { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", 1, "1", true] }] },
    { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] },
  ];
  const secondRules = [{ type: "github.pull_request.*", conditions: [{ field: "draft", operator: "in", values: [false] }] }];
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const code = `
        try {
          const created = await tools.${manage}({ action: "create", source_id: "src-legacy", filter: { types: ${JSON.stringify(types)}, exclude_actors: ["dependabot[bot]"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] } });
          const id = created.subscription.id;
          const out = { created };
          out.first = await tools.${manage}({ action: "update", subscription_id: id, filter: { rules: ${JSON.stringify(firstRules)} } });
          out.same = await tools.${manage}({ action: "update", subscription_id: id, filter: { rules: ${JSON.stringify(firstRules)} } });
          out.replaced = await tools.${manage}({ action: "update", subscription_id: id, filter: { rules: ${JSON.stringify(secondRules)} } });
          try { await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] } }); out.conditions = "unexpected"; } catch (error) { out.conditions = String(error); }
          try { await tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: [] } }); out.clearConditions = "unexpected"; } catch (error) { out.clearConditions = String(error); }
          out.exclusions = await tools.${manage}({ action: "update", subscription_id: id, filter: { exclude_actors: ["blocked"] } });
          out.clearedExclusions = await tools.${manage}({ action: "update", subscription_id: id, filter: { exclude_actors: [] } });
          return out;
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      assert.equal(result.created.subscription.scope_mode, "legacy_v2");
      assert.equal(result.first.changed, true);
      assert.deepEqual(result.first.subscription.filter, { exclude_actors: ["dependabot[bot]"], rules: firstRules });
      assert.equal("types" in result.first.subscription.filter, false);
      assert.equal("conditions" in result.first.subscription.filter, false);
      assert.equal(result.first.subscription.scope_mode, "legacy_v2");
      assert.equal(result.first.subscription.enabled, true);
      assert.equal(result.same.changed, false);
      assert.equal(result.replaced.changed, true);
      assert.deepEqual(result.replaced.subscription.filter, { exclude_actors: ["dependabot[bot]"], rules: secondRules });
      assert.notEqual(result.conditions, "unexpected");
      assert.notEqual(result.clearConditions, "unexpected");
      assert.equal(result.exclusions.changed, true);
      assert.deepEqual(result.exclusions.subscription.filter, { exclude_actors: ["blocked"], rules: secondRules });
      assert.equal(result.clearedExclusions.changed, true);
      assert.deepEqual(result.clearedExclusions.subscription.filter, { rules: secondRules });
      assert.equal("exclude_actors" in result.clearedExclusions.subscription.filter, false);
      for (const key of ["first", "same", "replaced", "exclusions", "clearedExclusions"]) {
        assert.equal(result[key].subscription.scope_mode, "legacy_v2", key + " scope preserved");
        assert.equal(result[key].subscription.enabled, true, key + " enabled preserved");
      }
      const patches = ec.state.requests.filter((r) => r.method === "PATCH");
      assert.equal(patches.length, 4);
      assert.deepEqual(patches.map((r) => Object.keys(r.body)), [["filter"], ["filter"], ["filter"], ["filter"]]);
      assert.deepEqual(patches[0]!.body.filter, { exclude_actors: ["dependabot[bot]"], rules: firstRules });
      assert.deepEqual(patches[1]!.body.filter, { exclude_actors: ["dependabot[bot]"], rules: secondRules });
      assert.deepEqual(patches[2]!.body.filter, { exclude_actors: ["blocked"], rules: secondRules });
      assert.deepEqual(patches[3]!.body.filter, { rules: secondRules });
      assert.equal(ec.state.subscriptions.length, 1);
      assert.deepEqual(ec.state.subscriptions[0].filter, { rules: secondRules });
      assert.equal(ec.state.subscriptions[0].scope_mode, "legacy_v2");
      assert.equal(ec.state.subscriptions[0].enabled, true);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription rejects types, mixed forms, nulls, empty rules, unknown fields and wrong action fields without writing", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const created = await runScript(h, `try { return await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.issue.opened"] } }); } catch (error) { return { error: String(error) }; }`);
      assert.ok(!created.error, created.error);
      const id = created.subscription.id;
      const before = ec.state.subscriptions[0];
      const snapshot = JSON.stringify(before);
      ec.state.requests = [];
      const bad = [
        { action: "update", subscription_id: id },
        { action: "update", subscription_id: id, filter: {} },
        { action: "update", subscription_id: id, filter: { types: ["github.issue.opened"] } },
        { action: "update", subscription_id: id, filter: { types: [] } },
        { action: "update", subscription_id: id, filter: { rules: [] } },
        { action: "update", subscription_id: id, filter: { rules: [{ type: "github.issue.opened" }], conditions: [] } },
        { action: "update", subscription_id: id, filter: { rules: [{ types: ["github.issue.opened"] }] } },
        { action: "update", subscription_id: id, filter: { rules: null } },
        { action: "update", subscription_id: id, filter: { conditions: null } },
        { action: "update", subscription_id: id, filter: { exclude_actors: null } },
        { action: "update", subscription_id: id, filter: null },
        { action: "update", subscription_id: id, filter: [] },
        { action: "update", subscription_id: id, filter: { conditions: [], unknown: 1 } },
        { action: "update", subscription_id: id, filter: { rules: [{ type: "github.issue.opened", extra: true }] } },
        { action: "update", subscription_id: id, filter: { conditions: [], source_id: "src-1" } },
        { action: "update", subscription_id: id, filter: { conditions: [] }, source_id: "src-1" },
        { action: "update", subscription_id: id, filter: { exclude_actors: ["x"] }, enabled: false },
        { action: "create" },
        { action: "create", source_id: "" },
        { action: "create", source_id: "src-1", subscription_id: id },
        { action: "create", source_id: null },
        { action: "create", source_id: "src-1", filter: null },
        { action: "create", source_id: "src-1", filter: [] },
        { action: "create", source_id: "src-1", filter: { types: ["x"], conditions: null } },
        { action: "create", source_id: "src-1", filter: { rules: [] } },
        { action: "pause" },
        { action: "pause", subscription_id: null },
        { action: "pause", subscription_id: id, source_id: "src-1" },
        { action: "pause", subscription_id: id, filter: { conditions: [] } },
        { action: "pause", subscription_id: id, enabled: false },
        { action: "resume", subscription_id: id, filter: { exclude_actors: [] } },
        { action: "resume", subscription_id: id, source_id: "src-1" },
        { action: "delete", subscription_id: id },
        { action: null, subscription_id: id },
        { source_id: "src-1" },
        { action: "update", subscription_id: id, filter: { conditions: [] }, extra: "not dropped" },
      ];
      const code = `
        const out = [];
        for (const args of ${JSON.stringify(bad)}) {
          try { await tools.${manage}(args); out.push("unexpected"); } catch (error) { out.push(String(error)); }
        }
        return out;
      `;
      const result = await runScript(h, code);
      assert.ok(Array.isArray(result), JSON.stringify(result));
      assert.equal(result.length, bad.length);
      for (let index = 0; index < result.length; index++) assert.notEqual(result[index], "unexpected", "accepted invalid args " + JSON.stringify(bad[index]));
      assert.equal(ec.state.requests.length, 0, "invalid arguments never reach provisioning, reads or writes");
      assert.equal(JSON.stringify(ec.state.subscriptions[0]), snapshot);
      assert.equal(ec.state.subscriptions.length, 1);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription pause and resume patch enabled only, preserve filter and scope, and get_subscription returns the owned subscription", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  const types = ["github.workflow_run.completed"];
  const successConditions = [{ field: "conclusion", operator: "in", values: ["success"] }];
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const get = agentTool(EventCenterToolsKind.name, "get_subscription");
      const created = await runScript(h, `try { return await tools.${manage}({ action: "create", source_id: "src-legacy", filter: { types: ${JSON.stringify(types)}, exclude_actors: ["bot"] } }); } catch (error) { return { error: String(error) }; }`);
      assert.ok(!created.error, created.error);
      const id = created.subscription.id;
      ec.state.requests = [];
      const code = `
        try {
          const out = {};
          out.paused = await tools.${manage}({ action: "pause", subscription_id: "${id}" });
          out.pausedAgain = await tools.${manage}({ action: "pause", subscription_id: "${id}" });
          out.got = await tools.${get}({ subscription_id: "${id}" });
          out.updated = await tools.${manage}({ action: "update", subscription_id: "${id}", filter: { conditions: ${JSON.stringify(successConditions)} } });
          out.resumed = await tools.${manage}({ action: "resume", subscription_id: "${id}" });
          out.resumedAgain = await tools.${manage}({ action: "resume", subscription_id: "${id}" });
          out.gotAfter = await tools.${get}({ subscription_id: "${id}" });
          return out;
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      assert.equal(result.paused.action, "pause");
      assert.equal(result.paused.changed, true);
      assert.equal(result.paused.subscription.enabled, false);
      assert.deepEqual(result.paused.subscription.filter, { types, exclude_actors: ["bot"] });
      assert.equal(result.paused.subscription.scope_mode, "legacy_v2");
      assert.equal(result.pausedAgain.action, "pause");
      assert.equal(result.pausedAgain.changed, false);
      assert.equal(result.pausedAgain.subscription.enabled, false);
      assert.equal(result.got.id, id);
      assert.equal(result.got.enabled, false);
      assert.deepEqual(result.got.filter, { types, exclude_actors: ["bot"] });
      assert.equal(result.got.scope_mode, "legacy_v2");
      assert.equal(result.updated.action, "update");
      assert.equal(result.updated.changed, true);
      assert.equal(result.updated.subscription.enabled, false, "filter update preserves the disabled state");
      assert.deepEqual(result.updated.subscription.filter, { types, exclude_actors: ["bot"], conditions: successConditions });
      assert.equal(result.updated.subscription.scope_mode, "legacy_v2");
      assert.equal(result.resumed.action, "resume");
      assert.equal(result.resumed.changed, true);
      assert.equal(result.resumed.subscription.enabled, true);
      assert.deepEqual(result.resumed.subscription.filter, { types, exclude_actors: ["bot"], conditions: successConditions });
      assert.equal(result.resumedAgain.action, "resume");
      assert.equal(result.resumedAgain.changed, false);
      assert.equal(result.gotAfter.enabled, true);
      assert.deepEqual(result.gotAfter.filter, { types, exclude_actors: ["bot"], conditions: successConditions });
      assert.equal(result.gotAfter.scope_mode, "legacy_v2");

      const patches = ec.state.requests.filter((r) => r.method === "PATCH");
      assert.equal(patches.length, 3, "pause, filter update and resume make one PATCH each; repeated states do not write");
      assert.deepEqual(patches.map((r) => Object.keys(r.body)), [["enabled"], ["filter"], ["enabled"]]);
      assert.equal(patches[0]!.body.enabled, false);
      assert.deepEqual(patches[1]!.body.filter, { types, exclude_actors: ["bot"], conditions: successConditions });
      assert.equal(patches[2]!.body.enabled, true);
      assert.ok(patches.every((r) => r.body.upgrade_scope === undefined && r.body.status === undefined));
      assert.equal(ec.state.subscriptions.length, 1);
      assert.equal(ec.state.subscriptions[0].enabled, true);
      assert.equal(ec.state.subscriptions[0].scope_mode, "legacy_v2");
      assert.deepEqual(ec.state.subscriptions[0].filter, { types, exclude_actors: ["bot"], conditions: successConditions });
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription, get_subscription and preview_subscription fail foreign and missing subscription ids identically without writing", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  ec.state.consumers.push({ id: "consumer-other", name: "pi-roam-other-session", status: "active" });
  ec.state.subscriptions.push({
    id: "sub-other", consumer_id: "consumer-other", source_id: "src-1", enabled: true,
    filter: { types: ["github.issue.opened"], exclude_actors: ["bot"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] },
    scope_mode: "current",
  });
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const get = agentTool(EventCenterToolsKind.name, "get_subscription");
      const preview = agentTool(EventCenterToolsKind.name, "preview_subscription");
      const code = `
        const out = {};
        const attempt = async (key, fn) => { try { await fn(); out[key] = "unexpected"; } catch (error) { out[key] = String(error); } };
        for (const [label, id] of [["foreign", "sub-other"], ["missing", "sub-missing"]]) {
          await attempt("update-" + label, () => tools.${manage}({ action: "update", subscription_id: id, filter: { conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] } }));
          await attempt("pause-" + label, () => tools.${manage}({ action: "pause", subscription_id: id }));
          await attempt("resume-" + label, () => tools.${manage}({ action: "resume", subscription_id: id }));
          await attempt("get-" + label, () => tools.${get}({ subscription_id: id }));
          await attempt("preview-" + label, () => tools.${preview}({ subscription_id: id }));
        }
        return out;
      `;
      const result = await runScript(h, code);
      for (const op of ["update", "pause", "resume", "get", "preview"]) {
        assert.notEqual(result[op + "-foreign"], "unexpected", op + " foreign must fail");
        assert.notEqual(result[op + "-missing"], "unexpected", op + " missing must fail");
        assert.equal(result[op + "-foreign"], result[op + "-missing"], op + " foreign and missing errors must be identical");
      }
      assert.equal(ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions/preview").length, 0);
      assert.equal(ec.state.requests.filter((r) => r.path.startsWith("/api/v1/subscriptions") && ["PATCH", "POST", "DELETE"].includes(r.method)).length, 0);
      assert.equal(ec.state.subscriptions.length, 1);
      assert.equal(ec.state.subscriptions[0].id, "sub-other");
      assert.equal(ec.state.subscriptions[0].enabled, true);
      assert.deepEqual(ec.state.subscriptions[0].filter, {
        types: ["github.issue.opened"], exclude_actors: ["bot"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
      });
      assert.equal(ec.state.subscriptions[0].scope_mode, "current");
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("preview_subscription uses native preview responses for source and owned subscription forms without filter writes or deliveries", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  const savedFilter = {
    types: ["github.issue.opened"],
    exclude_actors: ["bot"],
    conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
  };
  const candidateConditions = [{ field: "conclusion", operator: "in", values: ["success"] }];
  const rules = [{ type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] }];
  const previewResponse = {
    sample_size: 2,
    matched_count: 1,
    items: [
      { event_id: "evt-1", type: "github.issue.opened", matched: true, reasons: [] },
      { event_id: "evt-2", type: "github.pull_request.opened", matched: false, reasons: ["type"] },
    ],
  };
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const preview = agentTool(EventCenterToolsKind.name, "preview_subscription");
      const created = await runScript(h, `try { return await tools.${manage}({ action: "create", source_id: "src-legacy", filter: ${JSON.stringify(savedFilter)} }); } catch (error) { return { error: String(error) }; }`);
      assert.ok(!created.error, created.error);
      const id = created.subscription.id;
      assert.equal(created.subscription.scope_mode, "legacy_v2");
      const before = JSON.stringify(ec.state.subscriptions[0]);
      ec.state.requests = [];
      ec.state.previewRespond = () => ({ body: previewResponse });
      const code = `
        try {
          return {
            source: await tools.${preview}({ source_id: "src-1", filter: { types: ["github.issue.opened"] }, event_id: "evt-1" }),
            subscription: await tools.${preview}({ subscription_id: "${id}" }),
            override: await tools.${preview}({ subscription_id: "${id}", filter: { types: ["github.issue.opened"], conditions: ${JSON.stringify(candidateConditions)} }, event_id: "evt-2" }),
            rules: await tools.${preview}({ source_id: "src-1", filter: { rules: ${JSON.stringify(rules)} } }),
          };
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      for (const key of ["source", "subscription", "override", "rules"]) assert.deepEqual(result[key], previewResponse, key + " returns the native preview response and reasons");

      const previews = ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions/preview");
      assert.equal(previews.length, 4);
      assert.deepEqual(previews.map((r) => r.body), [
        { source_id: "src-1", filter: { types: ["github.issue.opened"] }, event_id: "evt-1" },
        { source_id: "src-legacy", subscription_id: id, filter: savedFilter },
        { source_id: "src-legacy", subscription_id: id, filter: { types: ["github.issue.opened"], conditions: candidateConditions }, event_id: "evt-2" },
        { source_id: "src-1", filter: { rules } },
      ]);
      assert.ok(previews.every((r) => (r.body as any).upgrade_scope === undefined), "preview never upgrades or alters legacy scope");
      assert.ok(previews.every((r) => r.auth === "Bearer ec_manage_test"));
      assert.equal(ec.state.requests.filter((r) => r.path === "/healthz").length, 1, "rules preview negotiates health support before previewing");
      assert.ok(ec.state.requests.every((r) => r.path === "/healthz" ? r.auth === undefined : r.auth === "Bearer ec_manage_test"));
      assert.equal(ec.state.requests.filter((r) => r.method === "PATCH" || r.method === "DELETE").length, 0);
      assert.equal(ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions").length, 0);
      assert.equal(ec.state.requests.filter((r) => r.path.startsWith("/api/v1/deliveries")).length, 0);
      assert.equal(JSON.stringify(ec.state.subscriptions[0]), before);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("preview_subscription rejects invalid inputs, surfaces native errors and fails closed when rules support is missing without writing", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h) => {
      const preview = agentTool(EventCenterToolsKind.name, "preview_subscription");
      ec.state.requests = [];
      const bad = [
        { source_id: "src-1" },
        { source_id: "src-1", filter: null },
        { source_id: "src-1", filter: [] },
        { source_id: "src-1", filter: "github.issue.opened" },
        { source_id: "src-1", filter: { types: ["x"], conditions: null } },
        { source_id: "src-1", filter: { exclude_actors: null } },
        { source_id: "src-1", filter: { rules: [] } },
        { subscription_id: "sub-1", filter: null },
        { source_id: "src-1", subscription_id: "sub-1", filter: {} },
        { filter: {} },
        { source_id: "src-1", filter: {}, extra: true },
        { source_id: "src-1", filter: { types: ["x"] }, event_id: null },
        { source_id: "src-1", filter: { types: ["x"] }, event_id: "" },
        { subscription_id: "" },
        { subscription_id: "sub-1", filter: [] },
        {},
      ];
      const badCode = `const out = []; for (const args of ${JSON.stringify(bad)}) { try { await tools.${preview}(args); out.push("unexpected"); } catch (error) { out.push(String(error)); } } return out;`;
      const badResult = await runScript(h, badCode);
      assert.equal(badResult.length, bad.length);
      for (let index = 0; index < badResult.length; index++) assert.notEqual(badResult[index], "unexpected", "accepted invalid args " + JSON.stringify(bad[index]));
      assert.equal(ec.state.requests.length, 0, "invalid preview arguments never reach the broker");

      ec.state.previewRespond = (body) => body.event_id === "evt-missing"
        ? { status: 404, body: { title: "Not Found", status: 404, detail: "event not found" } }
        : { body: { sample_size: 0, matched_count: 0, items: [] } };
      const missing = await runScript(h, `try { await tools.${preview}({ source_id: "src-1", filter: { types: ["github.issue.opened"] }, event_id: "evt-missing" }); return { ok: true }; } catch (error) { return { error: String(error) }; }`);
      assert.ok(missing.error, "native preview error surfaces");
      assert.match(missing.error, /event not found/);
      assert.equal(ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions/preview").length, 1);

      ec.state.requests = [];
      const healthy = ec.state.health;
      ec.state.health = { status: "ok", version: "old" };
      const refused = await runScript(h, `try { await tools.${preview}({ source_id: "src-1", filter: { rules: [{ type: "github.workflow_run.completed" }] } }); return { ok: true }; } catch (error) { return { error: String(error) }; }`);
      assert.ok(refused.error, "rules preview is refused when the server lacks single-type rules support");
      assert.equal(ec.state.requests.length, 1);
      assert.equal(ec.state.requests[0]!.method, "GET");
      assert.equal(ec.state.requests[0]!.path, "/healthz");
      assert.equal(ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions/preview").length, 0);
      ec.state.health = healthy;

      assert.equal(ec.state.requests.filter((r) => r.method === "PATCH" || r.method === "DELETE").length, 0);
      assert.equal(ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions").length, 0);
      assert.equal(ec.state.requests.filter((r) => r.path.startsWith("/api/v1/deliveries")).length, 0);
      assert.equal(ec.state.subscriptions.length, 0);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription is withheld when the subscribe switch is off", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h, t) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const first = await runScript(h, `
        try { const created = await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.workflow_run.completed"] } }); return { created }; }
        catch (error) { return { error: String(error) }; }
      `);
      assert.ok(!first.error, first.error);
      const subId = first.created.subscription.id;
      const store = await thingsStore(t.host, context);
      const boss = await owner(t, context);
      const thing = await store.make({ kind: EventCenterToolsKind.name, name: "Event Center", workspace: h.workspace, input: { disabled: ["subscribe"] }, by: { kind: "person", person: boss.person } }, context);
      await h.held(thing as never, (held: any) => held.thing === thing, context);
      const off = await runScript(h, `
        const out = {};
        try { await tools.${manage}({ action: "update", subscription_id: "${subId}", filter: { conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] } }); out.update = "unexpected"; } catch (error) { out.update = String(error); }
        try { await tools.${manage}({ action: "pause", subscription_id: "${subId}" }); out.pause = "unexpected"; } catch (error) { out.pause = String(error); }
        try { await tools.${manage}({ action: "create", source_id: "src-off", filter: { types: ["github.issue.opened"] } }); out.create = "unexpected"; } catch (error) { out.create = String(error); }
        return out;
      `);
      assert.notEqual(off.update, "unexpected");
      assert.notEqual(off.pause, "unexpected");
      assert.notEqual(off.create, "unexpected");
      assert.equal(ec.state.requests.filter((r) => r.method === "PATCH").length, 0);
      assert.equal(ec.state.subscriptions.length, 1);
      assert.deepEqual(ec.state.subscriptions[0].filter, { types: ["github.workflow_run.completed"] });
      assert.equal(ec.state.subscriptions[0].enabled, true);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("watch_github_repository passes an explicit single-type rules filter to the session subscription and never rewrites a different one", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h) => {
      const watchTool = agentTool(EventCenterToolsKind.name, "watch_github_repository");
      const rules = [
        { type: "github.issue.opened" },
        { type: "github.pull_request.*" },
        { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
      ];
      const filter = { rules, exclude_actors: ["blocked"] };
      const code = `
        try {
          const first = await tools.${watchTool}({ repository: "acme/rules", register: false, filter: ${JSON.stringify(filter)} });
          const reused = await tools.${watchTool}({ repository: "acme/rules", register: false, filter: ${JSON.stringify(filter)} });
          const different = await tools.${watchTool}({ repository: "acme/rules", register: false, filter: { rules: [{ type: "github.issue.opened" }, { type: "github.issue.opened", conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] }], exclude_actors: ["blocked"] } });
          const byDefault = await tools.${watchTool}({ repository: "acme/rules", register: false });
          return { first, reused, different, byDefault };
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      assert.ok(result.first.subscription.id);
      assert.deepEqual(result.first.subscription.filter, filter);
      assert.equal(result.first.pending_repair, undefined);
      assert.equal(result.reused.subscription.id, result.first.subscription.id);
      assert.equal(result.reused.pending_repair, undefined);
      assert.ok(result.different.pending_repair.reason.includes("subscription_filter_mismatch"));
      assert.ok(result.byDefault.pending_repair.reason.includes("subscription_filter_mismatch"));
      assert.equal(ec.state.subscriptions.length, 1);
      assert.deepEqual(ec.state.subscriptions[0].filter, filter);
      assert.equal(ec.state.requests.filter((r) => r.method === "PATCH").length, 0);
      assert.equal(ec.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/subscriptions").length, 1);
      assert.ok(ec.state.requests.some((r) => r.method === "GET" && r.path === "/healthz"));
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("manage_subscription rules update refuses to write when the server lacks single_type_v1 format or subscription_rules support", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  const original = { types: ["github.issue.opened"], exclude_actors: ["bot"] };
  ec.state.subscriptions.push({ id: "sub-existing", consumer_id: "consumer-1", source_id: "src-1", enabled: true, filter: original, scope_mode: "current" });
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const rules = [{ type: "github.pull_request.*", conditions: [{ field: "draft", operator: "in", values: [true] }] }];
      const code = `try { await tools.${manage}({ action: "update", subscription_id: "sub-existing", filter: { rules: ${JSON.stringify(rules)} } }); return { ok: true }; } catch (error) { return { error: String(error) }; }`;
      for (const health of [
        { status: "ok", version: "retired", subscription_rules: true },
        { status: "ok", version: "test", subscription_rules: false, subscription_rule_format: "single_type_v1" },
        { status: "ok", version: "old" },
      ]) {
        ec.state.health = health;
        const before = ec.state.requests.length;
        const result = await runScript(h, code);
        assert.ok(result.error, "write refused for health " + JSON.stringify(health));
        const since = ec.state.requests.slice(before);
        assert.equal(since.filter((r) => r.method === "PATCH" || (r.method === "POST" && r.path.startsWith("/api/v1/subscriptions"))).length, 0, "refused write never patches or creates a subscription");
        assert.equal(since.at(-1)?.path, "/healthz");
        assert.deepEqual(ec.state.subscriptions[0].filter, original);
      }
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("watch_github_repository and manage_subscription create reject non-object explicit filters without writing", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h) => {
      const watchTool = agentTool(EventCenterToolsKind.name, "watch_github_repository");
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const code = `
        const out = {};
        try { await tools.${watchTool}({ repository: "acme/bad", register: false, filter: [] }); out.watchArray = "unexpected"; } catch (error) { out.watchArray = String(error); }
        try { await tools.${watchTool}({ repository: "acme/bad", register: false, filter: "github.issue.opened" }); out.watchString = "unexpected"; } catch (error) { out.watchString = String(error); }
        try { await tools.${manage}({ action: "create", source_id: "src-1", filter: [] }); out.createArray = "unexpected"; } catch (error) { out.createArray = String(error); }
        try { await tools.${manage}({ action: "create", source_id: "src-1", filter: null }); out.createNull = "unexpected"; } catch (error) { out.createNull = String(error); }
        return out;
      `;
      const result = await runScript(h, code);
      for (const key of ["watchArray", "watchString", "createArray", "createNull"]) assert.notEqual(result[key], "unexpected");
      assert.equal(ec.state.sources.length, 0);
      assert.equal(ec.state.subscriptions.length, 0);
      assert.equal(ec.state.consumers.length, 0);
      assert.equal(ec.state.requests.length, 0);
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("unsubscribe deletes only the calling session's subscription and refuses foreign or missing ids before DELETE", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  ec.state.consumers.push({ id: "consumer-other", name: "pi-roam-other-session", status: "active" });
  ec.state.subscriptions.push({
    id: "sub-other", consumer_id: "consumer-other", source_id: "src-1", enabled: true,
    filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] }, scope_mode: "current",
    created_at: "2026-12-31T08:00:00Z", updated_at: "2026-12-31T08:00:00Z",
  });
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const unsubscribeTool = agentTool(EventCenterToolsKind.name, "unsubscribe");
      const code = `
        const out = {};
        try { await tools.${unsubscribeTool}({ subscription_id: "sub-other" }); out.foreign = "unexpected"; } catch (error) { out.foreign = String(error); }
        try { await tools.${unsubscribeTool}({ subscription_id: "sub-missing" }); out.missing = "unexpected"; } catch (error) { out.missing = String(error); }
        const own = await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.issue.opened"] } });
        out.ownId = own.subscription.id;
        out.own = await tools.${unsubscribeTool}({ subscription_id: own.subscription.id });
        return out;
      `;
      const result = await runScript(h, code);
      assert.notEqual(result.foreign, "unexpected");
      assert.notEqual(result.missing, "unexpected");
      assert.deepEqual(result.own, { unsubscribed: result.ownId });
      const deletes = ec.state.requests.filter((r) => r.method === "DELETE");
      assert.equal(deletes.length, 1);
      assert.equal(deletes[0]!.path, `/api/v1/subscriptions/${result.ownId}`);
      assert.equal(deletes[0]!.auth, "Bearer ec_manage_test");
      assert.deepEqual(ec.state.subscriptions.map((row) => row.id), ["sub-other"]);
      assert.deepEqual(ec.state.subscriptions[0].filter, { types: ["github.issue.opened"], exclude_actors: ["bot"] });
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("list_sources, list_subscriptions and history return opt-in pages and follow next_cursor through query", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  const now = "2026-12-31T08:00:00Z";
  for (const id of ["a", "b", "c"]) {
    ec.state.sources.push({
      source: { id: `src-${id}`, name: `Source ${id}`, kind: "webhook", provider: "generic", status: "active", metadata: {}, created_at: now, updated_at: now },
      webhook: { source_id: `src-${id}`, url: `https://events.test/hooks/${id}`, verification_type: "hmac_sha256" },
    });
    ec.state.subscriptions.push({
      id: `sub-${id}`, consumer_id: "consumer-other", source_id: `src-${id}`, enabled: true,
      filter: { types: ["github.issue.opened"] }, scope_mode: "current", created_at: now, updated_at: now,
    });
    ec.state.events.push({
      id: `evt-${id}`, source_id: `src-${id}`, external_id: `ext-${id}`, type: "github.issue.opened", subject: id,
      payload: { number: 1 }, occurred_at: now, received_at: now, duplicate_count: 0,
      cloudevent: { specversion: "1.0", id: `ce-${id}`, source: "https://events.test", type: "github.issue.opened", time: now, datacontenttype: "application/json", data: { number: 1 } },
    });
  }
  try {
    await withSession(ec.url, async (h) => {
      const listSources = agentTool(EventCenterToolsKind.name, "list_sources");
      const listSubscriptions = agentTool(EventCenterToolsKind.name, "list_subscriptions");
      const history = agentTool(EventCenterToolsKind.name, "history");
      const code = `
        const follow = async (call) => {
          const first = await call({ page: true, query: "limit=2" });
          const second = await call({ page: true, query: "limit=2&cursor=" + encodeURIComponent(first.next_cursor) });
          const omitted = await call({ query: "limit=2" });
          const explicitFalse = await call({ page: false, query: "limit=2" });
          const all = await call({});
          return { first, second, omitted, explicitFalse, all };
        };
        try {
          return {
            sources: await follow((args) => tools.${listSources}(args)),
            subscriptions: await follow((args) => tools.${listSubscriptions}(args)),
            history: await follow((args) => tools.${history}(args)),
          };
        } catch (error) { return { error: String(error) }; }
      `;
      const result = await runScript(h, code);
      assert.ok(!result.error, result.error);
      const check = (group: any, ids: (items: any[]) => string[], expected: string[]) => {
        assert.ok(group.first && !Array.isArray(group.first), "page: true returns a page object");
        assert.deepEqual(ids(group.first.items), expected.slice(0, 2));
        assert.equal(group.first.next_cursor, "2");
        assert.ok(group.second && !Array.isArray(group.second), "the second page is a page object");
        assert.deepEqual(ids(group.second.items), expected.slice(2));
        assert.equal("next_cursor" in group.second, false);
        for (const plain of [group.omitted, group.explicitFalse]) {
          assert.ok(Array.isArray(plain), "omitted and false page modes return arrays");
          assert.deepEqual(ids(plain), expected.slice(0, 2));
        }
        assert.ok(Array.isArray(group.all));
        assert.deepEqual(ids(group.all), expected);
      };
      check(result.sources, (items) => items.map((item) => item.source.id), ["src-a", "src-b", "src-c"]);
      check(result.subscriptions, (items) => items.map((item) => item.id), ["sub-a", "sub-b", "sub-c"]);
      check(result.history, (items) => items.map((item) => item.id), ["evt-a", "evt-b", "evt-c"]);
      assert.ok(ec.state.requests.every((request) => request.auth === "Bearer ec_manage_test"));
      for (const endpoint of ["/api/v1/sources", "/api/v1/subscriptions", "/api/v1/events"]) {
        assert.ok(ec.state.requests.some((request) => request.path === endpoint && request.query.includes("cursor=2")), endpoint + " follows the cursor through query");
      }
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});

test("a missing stored filter never becomes an all-events update or preview", { timeout: 45000 }, async () => {
  const ec = await startConditionServer();
  try {
    await withSession(ec.url, async (h) => {
      const manage = agentTool(EventCenterToolsKind.name, "manage_subscription");
      const preview = agentTool(EventCenterToolsKind.name, "preview_subscription");
      const created = await runScript(h, `return await tools.${manage}({ action: "create", source_id: "src-1", filter: { types: ["github.issue.opened"] } })`);
      const id = created.subscription.id;
      delete ec.state.subscriptions[0].filter;
      ec.state.requests = [];
      const refused = await runScript(h, `
        const failed = [];
        try { await tools.${manage}({ action: "update", subscription_id: "${id}", filter: { exclude_actors: ["bot"] } }); } catch { failed.push("update"); }
        try { await tools.${preview}({ subscription_id: "${id}" }); } catch { failed.push("preview"); }
        return failed;
      `);
      assert.deepEqual(refused, ["update", "preview"]);
      assert.ok(ec.state.requests.every((r) => r.method === "GET"));
    });
  } finally { ec.server.closeAllConnections(); ec.server.close(); }
});
