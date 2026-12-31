// Real end-to-end integration: the actual Go Event Center server (built binary + real PostgreSQL container, genuine
// migrations, River dispatch, claim/ACK persistence) -> real Pi Roam test host running the native Event Center plugin.
// One agent instruction creates a GitHub webhook source, registers the hook on a LOCAL fake GitHub and creates a
// subscription in Go; a signed GitHub webhook then becomes an event, is delivered through Go's claim API to the
// session's main conversation, and is acknowledged in Go. No external GitHub or network service is touched.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { agentTool, BACKGROUND_CONTEXT as context, idOf, ThingsList, until, type SessionId } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentConversation, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { builtInPlugin, ids, owner, TEST_MODEL_PROVIDER, testHarness, testServer, thingsStore, type PagePerson, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { EventCenterToolsKind } from "../contract.ts";
import { EventCenterRoutines } from "../routines.ts";
import { EventCenterProvider } from "@event-center/pi-roam/contract.server";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SERVER_DIR = fileURLToPath(new URL("../../../server/", import.meta.url));

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const port = typeof address === "object" && address ? address.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 40000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const got = await probe();
      if (got !== undefined) return got;
    } catch (error) { lastError = error; }
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what + (lastError ? ": " + String(lastError) : ""));
    await new Promise((r) => setTimeout(r, 100));
  }
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

function waitExit(child: ChildProcess, timeoutMs = 10000): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, timeoutMs);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(300);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(false));
  });
}

async function jsonBody(req: any): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

test("real Go Event Center -> Pi test host: instruction creates subscription and signed webhook is delivered and ACKed", async () => {
  const tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "event-center-go-pi-")));
  const workspaceDir = path.join(tempRoot, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const container = "ec-pi-e2e-" + randomUUID().slice(0, 8);
  const dbPort = await freePort();
  const apiPort = await freePort();
  const proxyPort = await freePort();
  const goUrl = `http://127.0.0.1:${apiPort}`;
  const baseUrl = `http://127.0.0.1:${proxyPort}`;
  const masterKey = Buffer.alloc(32, 9).toString("base64");
  const databaseUrl = `postgres://eventcenter:eventcenter@127.0.0.1:${dbPort}/eventcenter?sslmode=disable`;

  // Transparent loopback HTTP proxy to count SSE opens, heartbeats, claims, and simulate forced disconnects.
  const proxyStats = {
    streamOpens: 0,
    claims: 0,
    acks: 0,
    heartbeats: 0,
    lastClaimAt: 0,
    failNextAckOnce: false,
    beforeAck: undefined as ((deliveryId: string) => Promise<void>) | undefined,
    sockets: new Set<import("node:net").Socket>(),
    sseResponses: new Set<import("node:http").ServerResponse>(),
    dropStreams() {
      for (const r of [...this.sseResponses]) {
        r.socket?.destroy();
        this.sseResponses.delete(r);
      }
    },
  };
  const { request: httpRequest } = await import("node:http");
  const proxyServer: Server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", baseUrl);
    const isStream = req.method === "GET" && u.pathname === "/api/v1/deliveries/stream";
    const isClaim = req.method === "POST" && u.pathname === "/api/v1/deliveries/claim";
    const isAck = req.method === "POST" && u.pathname.endsWith("/ack");
    if (isStream) {
      proxyStats.streamOpens++;
      proxyStats.sseResponses.add(res);
      res.on("close", () => proxyStats.sseResponses.delete(res));
    }
    if (isClaim) {
      proxyStats.claims++;
      proxyStats.lastClaimAt = Date.now();
    }
    if (isAck) {
      proxyStats.acks++;
      const deliveryId = decodeURIComponent(u.pathname.split("/")[4] ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", async () => {
        try {
          if (proxyStats.beforeAck) await proxyStats.beforeAck(deliveryId);
        } catch (err) {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(String(err));
          return;
        }
        if (proxyStats.failNextAckOnce) {
          proxyStats.failNextAckOnce = false;
          res.writeHead(503, { "Content-Type": "application/problem+json" });
          res.end(JSON.stringify({ status: 503, title: "Service Unavailable", detail: "injected ack interruption" }));
          return;
        }
        const upstream = httpRequest(
          { hostname: "127.0.0.1", port: apiPort, path: req.url, method: req.method, headers: req.headers },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        res.on("close", () => upstream.destroy());
        if (chunks.length > 0) upstream.write(Buffer.concat(chunks));
        upstream.end();
      });
      return;
    }
    const upstream = httpRequest(
      { hostname: "127.0.0.1", port: apiPort, path: req.url, method: req.method, headers: req.headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.on("data", (chunk: Buffer) => {
          if (isStream && chunk.toString("utf8").includes(": ping")) {
            proxyStats.heartbeats++;
          }
        });
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  proxyServer.on("connection", (sock) => {
    proxyStats.sockets.add(sock);
    sock.on("close", () => proxyStats.sockets.delete(sock));
  });
  await new Promise<void>((resolve) => proxyServer.listen(proxyPort, "127.0.0.1", resolve));

  const psql = (sql: string) =>
    execFileSync("docker", ["exec", container, "psql", "-U", "eventcenter", "-d", "eventcenter", "-tAc", sql], {
      encoding: "utf8",
      timeout: 15000,
    }).trim();

  const gh = { hooks: [] as any[], hookPosts: 0, auth: [] as string[], patches: [] as unknown[] };
  const ghServer: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await jsonBody(req);
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    gh.auth.push(req.headers.authorization ?? "");
    if (req.method === "GET" && u.pathname === "/repos/acme/real/hooks") return send(200, gh.hooks.map((h) => ({ id: h.id, active: true, events: h.events, config: { url: h.config.url } })));
    if (req.method === "PATCH" && u.pathname === "/repos/acme/real/hooks/9001") {
      gh.patches.push(body);
      const hook = gh.hooks[0];
      hook.events = [...new Set([...hook.events, ...body.add_events])];
      return send(200, { id: hook.id, active: true, events: hook.events, config: { url: hook.config.url } });
    }
    if (req.method === "POST" && u.pathname === "/repos/acme/real/hooks") {
      gh.hookPosts++;
      const hook = { id: 9000 + gh.hookPosts, events: body.events, config: body.config };
      gh.hooks.push(hook);
      return send(201, { id: hook.id });
    }
    return send(404, { title: "Not Found" });
  });
  await new Promise<void>((resolve) => ghServer.listen(0, "127.0.0.1", resolve));
  const ghAddr = ghServer.address();
  const ghUrl = typeof ghAddr === "object" && ghAddr ? `http://127.0.0.1:${ghAddr.port}` : "";

  const savedEnv = { ...process.env };
  let goProcess: ChildProcess | undefined;
  let goLogs = "";
  let t: TestServer | undefined;
  let h: Awaited<ReturnType<typeof testHarness>> | undefined;
  let dockerStarted = false;
  try {
    execFileSync("docker", ["run", "--rm", "-d", "--name", container,
      "-e", "POSTGRES_USER=eventcenter", "-e", "POSTGRES_PASSWORD=eventcenter", "-e", "POSTGRES_DB=eventcenter",
      "-p", `127.0.0.1:${dbPort}:5432`, "postgres:18-alpine", "-c", "log_statement=all", "-c", "log_line_prefix=%m [%p] "], { stdio: "pipe", timeout: 120000 });
    dockerStarted = true;
    await waitFor(async () => ((await portOpen(dbPort)) ? true : undefined), "PostgreSQL port", 45000);

    const binName = process.platform === "win32" ? "event-center.exe" : "event-center";
    const binary = path.join(tempRoot, binName);
    execFileSync("go", ["build", "-o", binary, "./cmd/event-center"], { cwd: SERVER_DIR, stdio: "pipe", timeout: 120000 });

    const goEnv: Record<string, string | undefined> = {
      ...process.env,
      EVENT_CENTER_ENV: "test",
      // The scenario shares one admin key across diagnostics, replay, polling and both consumers.
      EVENT_CENTER_RATE_LIMIT_API_BURST: "200",
      EVENT_CENTER_HTTP_ADDR: `127.0.0.1:${apiPort}`,
      EVENT_CENTER_DATABASE_URL: databaseUrl,
      EVENT_CENTER_MASTER_KEY: masterKey,
      EVENT_CENTER_PUBLIC_BASE_URL: baseUrl,
      EVENT_CENTER_LOG_LEVEL: "error",
      EVENT_CENTER_CLAIM_DEFAULT_WAIT_SECONDS: "1",
      EVENT_CENTER_WATCHER_POLL_INTERVAL_SECONDS: "3600",
      EVENT_CENTER_SHUTDOWN_TIMEOUT_SECONDS: "2",
    };
    const cliOut = execFileSync(binary, ["admin", "create-key", "--name", "e2e-admin"], { env: goEnv, encoding: "utf8", timeout: 60000 });
    const jsonLine = cliOut.split(/\r?\n/).find((line) => line.trim().startsWith("{"));
    assert.ok(jsonLine, "admin create-key printed JSON: " + cliOut);
    const adminKey = JSON.parse(jsonLine!).key as string;

    goProcess = spawn(binary, [], { env: goEnv, stdio: ["ignore", "pipe", "pipe"] });
    goProcess.stdout?.on("data", (chunk) => { goLogs += String(chunk); });
    goProcess.stderr?.on("data", (chunk) => { goLogs += String(chunk); });

    const api = async (method: string, apiPath: string, body?: unknown, key = adminKey) => {
      const res = await fetch(goUrl + apiPath, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let data: any = undefined;
      try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
      if (!res.ok) throw new Error(`${method} ${apiPath} -> ${res.status}: ${text}`);
      return data;
    };
    await waitFor(async () => {
      if (goProcess!.exitCode !== null) throw new Error("Go server exited early: " + goLogs);
      try { const r = await fetch(goUrl + "/readyz"); if (r.status === 200) return true; } catch {}
      return undefined;
    }, "Go server /readyz", 45000);
    process.env.EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS = "1";
    process.env.EVENT_CENTER_ALLOW_EVENT_REPLAY = "1";
    process.env.EVENT_CENTER_URL = baseUrl;
    process.env.EVENT_CENTER_ADMIN_KEY = adminKey;
    process.env.EVENT_CENTER_GITHUB_API_URL = ghUrl;
    process.env.EVENT_CENTER_GITHUB_TOKEN = "gh-e2e-token";
    process.env.EVENT_CENTER_WAIT_SECONDS = "0";
    process.env.EVENT_CENTER_POLL_INTERVAL_MS = "50";
    process.env.EVENT_CENTER_LIMIT = "10";
    delete process.env.EVENT_CENTER_SESSION;

    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const store = await thingsStore(t.host, context);
    const boss: PagePerson = await owner(t, context);
    const deviceId = await t.host.root(async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    h = await testHarness(t, {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: deviceId as never, folder: ids.folder(workspaceDir) },
    }, context);
    // 1) Instruction -> real tool -> real Go server creates source + subscription + local fake GitHub hook.
    const watchTool = agentTool(EventCenterToolsKind.name, "watch_github_repository");
    const code = `try { return await tools.${watchTool}({ repository: "acme/real", register: true }); } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`;
    h.respond([
      fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const settled = await h.ask("Watch GitHub repository acme/real for pull requests and issues and notify this session.", context);
    assert.equal(settled.status, "done");
    const toolResult = h.results().at(-1)!;
    const outputAt = toolResult.text.indexOf("Output:\n");
    assert.ok(outputAt >= 0, "codemode output present: " + toolResult.text);
    const watch = JSON.parse(toolResult.text.slice(outputAt + "Output:\n".length).trim());
    assert.ok(!watch.error, "watch tool succeeded: " + JSON.stringify(watch));
    assert.equal(watch.created, true);
    assert.equal(watch.registration.id, 9001);
    assert.ok(watch.subscription.id);
    assert.equal(gh.hookPosts, 1);
    assert.ok(gh.auth.every((a) => a === "Bearer gh-e2e-token"));
    const hook = gh.hooks[0];
    assert.ok(hook.config.secret && hook.config.secret.length > 10);
    assert.ok(hook.config.url.startsWith(baseUrl + "/hooks/"), hook.config.url);

    const persistedSource = await api("GET", `/api/v1/sources/${watch.source.id}`);
    assert.equal(persistedSource.webhook.url, hook.config.url);
    assert.equal(persistedSource.source.metadata.github_hook_id, 9001);
    const consumer = await api("GET", `/api/v1/consumers/${watch.subscription.consumer_id}`);
    assert.equal(consumer.name, `pi-roam-${h!.session}`);
    const persistedSubs = await api("GET", `/api/v1/subscriptions?consumer_id=${consumer.id}&source_id=${watch.source.id}`);
    assert.equal(persistedSubs.items.length, 1);
    assert.deepEqual(persistedSubs.items[0].filter.types, ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"]);

    // Real manage_subscription round trip: create reuses an equivalent subscription, never overwrites a differing
    // one, get reads the owned subscription, and pause/resume patch only enabled.
    const runCodemode = async (script: string) => {
      h!.respond([
        fauxAssistantMessage([fauxToolCall("codemode", { code: script })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Done.")]),
      ]);
      const result = await h!.ask("Manage the session subscription.", context);
      assert.equal(result.status, "done");
      const output = h!.results().at(-1)!;
      const at = output.text.indexOf("Output:\n");
      assert.ok(at >= 0, "codemode output present: " + output.text);
      return JSON.parse(output.text.slice(at + "Output:\n".length).trim());
    };
    const callTool = (verb: string, args: Record<string, unknown>) => runCodemode(
      `try { return await tools.${agentTool(EventCenterToolsKind.name, verb)}(${JSON.stringify(args)}); } catch (error) { return { error: String(error.message ?? error) }; }`,
    );
    const hookArgs = { source_id: watch.source.id, events: ["issues", "push"] };
    const diagnosis = await callTool("check_github_hook", hookArgs);
    assert.ok(!diagnosis.error, diagnosis.error);
    assert.deepEqual(diagnosis.missing, ["push"]);
    assert.equal(gh.patches.length, 0);
    const repair = await callTool("add_github_hook_events", { ...hookArgs, confirm: true });
    assert.ok(!repair.error, repair.error);
    assert.deepEqual(repair.added, ["push"]);
    assert.equal((await callTool("add_github_hook_events", { ...hookArgs, confirm: true })).changed, false);
    assert.deepEqual(gh.patches, [{ add_events: ["push"] }]);
    const manageTool = agentTool(EventCenterToolsKind.name, "manage_subscription");
    const getTool = agentTool(EventCenterToolsKind.name, "get_subscription");
    const previewTool = agentTool(EventCenterToolsKind.name, "preview_subscription");
    const defaultTypes = ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"];
    const ensuredSame = await callTool("manage_subscription", { action: "create", source_id: watch.source.id, filter: { types: defaultTypes } });
    assert.ok(!ensuredSame.error, "manage_subscription create reused the equivalent subscription: " + JSON.stringify(ensuredSame));
    assert.equal(ensuredSame.action, "create");
    assert.equal(ensuredSame.changed, false);
    assert.equal(ensuredSame.pending_repair, undefined);
    assert.equal(ensuredSame.subscription.id, watch.subscription.id);
    const ensuredDifferent = await callTool("manage_subscription", { action: "create", source_id: watch.source.id, filter: { types: ["github.release.published"] } });
    assert.ok(!ensuredDifferent.error, "manage_subscription create reported a differing subscription: " + JSON.stringify(ensuredDifferent));
    assert.equal(ensuredDifferent.changed, false);
    assert.match(ensuredDifferent.pending_repair?.reason ?? "", /subscription_filter_mismatch/);
    assert.equal(ensuredDifferent.subscription.id, watch.subscription.id);
    assert.deepEqual(ensuredDifferent.subscription.filter, { types: defaultTypes });
    assert.deepEqual((await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`)).filter, { types: defaultTypes });
    const ownGet = await callTool("get_subscription", { subscription_id: watch.subscription.id });
    assert.ok(!ownGet.error, "get_subscription succeeded: " + JSON.stringify(ownGet));
    assert.equal(ownGet.id, watch.subscription.id);
    assert.deepEqual(ownGet.filter, { types: defaultTypes });
    const paused = await callTool("manage_subscription", { action: "pause", subscription_id: watch.subscription.id });
    assert.ok(!paused.error, "manage_subscription pause succeeded: " + JSON.stringify(paused));
    assert.equal(paused.action, "pause");
    assert.equal(paused.changed, true);
    assert.equal(paused.subscription.enabled, false);
    assert.deepEqual(paused.subscription.filter, { types: defaultTypes });
    const pausedAgain = await callTool("manage_subscription", { action: "pause", subscription_id: watch.subscription.id });
    assert.ok(!pausedAgain.error, "repeated pause succeeded without writing: " + JSON.stringify(pausedAgain));
    assert.equal(pausedAgain.changed, false);
    assert.equal(pausedAgain.subscription.enabled, false);
    const resumed = await callTool("manage_subscription", { action: "resume", subscription_id: watch.subscription.id });
    assert.ok(!resumed.error, "manage_subscription resume succeeded: " + JSON.stringify(resumed));
    assert.equal(resumed.action, "resume");
    assert.equal(resumed.changed, true);
    assert.equal(resumed.subscription.enabled, true);
    const resumedAgain = await callTool("manage_subscription", { action: "resume", subscription_id: watch.subscription.id });
    assert.ok(!resumedAgain.error, "repeated resume succeeded without writing: " + JSON.stringify(resumedAgain));
    assert.equal(resumedAgain.changed, false);
    assert.equal(resumedAgain.subscription.enabled, true);
    assert.equal((await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`)).enabled, true);

    // Real conditions set + clear round trip: update conditions through the tool, confirm persistence in Go, then clear with explicit [].
    const failureCondition = [{ field: "conclusion", operator: "in", values: ["failure"] }];
    const setConditions = await callTool("manage_subscription", { action: "update", subscription_id: watch.subscription.id, filter: { conditions: failureCondition } });
    assert.ok(!setConditions.error, "manage_subscription update conditions succeeded: " + JSON.stringify(setConditions));
    assert.equal(setConditions.action, "update");
    assert.equal(setConditions.changed, true);
    assert.deepEqual(setConditions.subscription.filter.conditions, failureCondition);
    assert.deepEqual(setConditions.subscription.filter.types, defaultTypes);
    assert.equal(setConditions.subscription.scope_mode, "current");
    assert.equal(setConditions.subscription.enabled, true);
    const setPersisted = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.deepEqual(setPersisted.filter.conditions, failureCondition);
    assert.deepEqual(setPersisted.filter.types, defaultTypes);
    const cleared = await callTool("manage_subscription", { action: "update", subscription_id: watch.subscription.id, filter: { conditions: [] } });
    assert.ok(!cleared.error, "manage_subscription cleared conditions: " + JSON.stringify(cleared));
    assert.equal(cleared.changed, true);
    assert.equal("conditions" in cleared.subscription.filter, false);
    assert.deepEqual(cleared.subscription.filter, { types: defaultTypes });
    const clearedPersisted = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.equal("conditions" in clearedPersisted.filter, false);
    assert.deepEqual(clearedPersisted.filter, { types: defaultTypes });
    assert.equal(clearedPersisted.scope_mode, "current");
    assert.equal(clearedPersisted.enabled, true);

    // Real single-type event-rules round trip: watch with an explicit filter never rewrites a differing subscription,
    // and manage_subscription rules update replaces types/conditions in place while preserving exclusion, scope and enabled.
    const eventRules = [
      { type: "github.issue.opened" },
      { type: "github.pull_request.*" },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in" as const, values: ["failure", "startup_failure", "timed_out"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in" as const, values: ["success"] }] },
    ];
    const explicitRulesFilter = { rules: eventRules, exclude_actors: ["blocked"] };
    const mismatch = await callTool("watch_github_repository", { repository: "acme/real", register: true, filter: { rules: eventRules } });
    assert.ok(!mismatch.error, "watch_github_repository explicit filter lookup succeeded: " + JSON.stringify(mismatch));
    assert.equal(mismatch.subscription.id, watch.subscription.id);
    assert.match(mismatch.pending_repair?.reason ?? "", /subscription_filter_mismatch/);
    assert.equal(gh.hookPosts, 1, "existing GitHub hook is reused with default categories");
    const afterMismatch = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.deepEqual(afterMismatch.filter, { types: defaultTypes });
    assert.equal("rules" in afterMismatch.filter, false);

    await api("PATCH", `/api/v1/subscriptions/${watch.subscription.id}`, { filter: { types: defaultTypes, exclude_actors: ["blocked"] } });
    const setRules = await callTool("manage_subscription", { action: "update", subscription_id: watch.subscription.id, filter: { rules: eventRules } });
    assert.ok(!setRules.error, "manage_subscription rules update succeeded: " + JSON.stringify(setRules));
    assert.equal(setRules.action, "update");
    assert.equal(setRules.changed, true);
    assert.deepEqual(setRules.subscription.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal("types" in setRules.subscription.filter, false);
    assert.equal("conditions" in setRules.subscription.filter, false);
    assert.equal(setRules.subscription.scope_mode, "current");
    assert.equal(setRules.subscription.enabled, true);
    const rulesPersisted = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.deepEqual(rulesPersisted.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal(rulesPersisted.scope_mode, "current");
    assert.equal(rulesPersisted.enabled, true);

    const retiredShape = await callTool("manage_subscription", { action: "update", subscription_id: watch.subscription.id, filter: { rules: [{ types: ["github.issue.opened"] }] } });
    assert.ok(retiredShape.error, "manage_subscription rejects the retired multi-type rule shape");
    const afterRetiredShape = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.deepEqual(afterRetiredShape.filter, { exclude_actors: ["blocked"], rules: eventRules });

    const conditionsOnRulesRejected = await callTool("manage_subscription", { action: "update", subscription_id: watch.subscription.id, filter: { conditions: [] } });
    assert.ok(conditionsOnRulesRejected.error, "manage_subscription conditions update rejects subscriptions with event rules");
    const unchangedRules = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.deepEqual(unchangedRules.filter, { exclude_actors: ["blocked"], rules: eventRules });

    const reusedExplicit = await callTool("watch_github_repository", { repository: "acme/real", register: true, filter: explicitRulesFilter });
    assert.ok(!reusedExplicit.error, "watch_github_repository reuses a matching event-rules subscription: " + JSON.stringify(reusedExplicit));
    assert.equal(reusedExplicit.subscription.id, watch.subscription.id);
    assert.equal(reusedExplicit.pending_repair, undefined);
    assert.equal(reusedExplicit.registration.id, 9001);
    assert.deepEqual(reusedExplicit.subscription.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal(gh.hookPosts, 1);

    const boardSubscription = await t.host.root(async (root) => {
      const board = await root.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        const { consumerId } = await board.ensureConsumer({}, root);
        assert.notEqual(consumerId, consumer.id);
        const input = { sourceId: watch.source.id, filter: { types: ["github.issue.opened"] } };
        const sub = await board.subscribe(input, root);
        assert.deepEqual(await board.subscribe(input, root), sub);
        await assert.rejects(board.subscribe({ ...input, filter: { ...input.filter, exclude_actors: ["alice"] } }, root));
        assert.notEqual(sub.subscriptionId, watch.subscription.id);
        return sub.subscriptionId;
      } finally { board.release(); }
    }, context);

    // 2) Verify 60s healthy idle SSE stream: zero claims, zero periodic reconnects, zero recurring delivery scans, real heartbeats.
    const readScanCounts = () => {
      const row = psql("SELECT COALESCE(seq_scan,0) || ',' || COALESCE(idx_scan,0) || ',' || COALESCE(last_idx_scan::text,'') FROM pg_stat_user_tables WHERE relname = 'deliveries'");
      const [seq, idx, lastIdx] = row.split(",");
      return { seq: Number(seq) || 0, idx: Number(idx) || 0, total: (Number(seq) || 0) + (Number(idx) || 0), lastIdx: lastIdx ?? "" };
    };
    await waitFor(() => (proxyStats.streamOpens >= 1 ? true : undefined), "initial session SSE stream open", 15000);
    // Wait until PostgreSQL flushes the initial connect-time GetConsumerSchedule stats so they do not land inside the idle window.
    const scansIdleStart = await waitFor(() => {
      const s = readScanCounts();
      return s.idx > 0 ? s : undefined;
    }, "initial GetConsumerSchedule stats flush", 15000);
    await sleep(500);
    const claimsIdleStart = proxyStats.claims;
    const streamsIdleStart = proxyStats.streamOpens;
    const heartbeatsIdleStart = proxyStats.heartbeats;
    const idleStartMark = new Date().toISOString();
    console.log(`[idle-start] ts=${idleStartMark} claims=${claimsIdleStart} streams=${streamsIdleStart} heartbeats=${heartbeatsIdleStart} seq=${scansIdleStart.seq} idx=${scansIdleStart.idx}`);
    await sleep(61_000);
    const claimsIdleEnd = proxyStats.claims;
    const streamsIdleEnd = proxyStats.streamOpens;
    const heartbeatsIdleEnd = proxyStats.heartbeats;
    const scansIdleEnd = readScanCounts();
    console.log(`[idle-end] ts=${new Date().toISOString()} claims=${claimsIdleEnd} streams=${streamsIdleEnd} heartbeats=${heartbeatsIdleEnd} seq=${scansIdleEnd.seq} idx=${scansIdleEnd.idx}`);
    const { spawnSync } = await import("node:child_process");
    const idlePg = spawnSync("docker", ["logs", "--since", idleStartMark, container], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
    const idleDeliveryQueries = `${idlePg.stdout ?? ""}\n${idlePg.stderr ?? ""}`
      .split(/\r?\n/)
      .filter((l) => /deliveries|GetConsumerSchedule|DeleteAcknowledged/i.test(l) && !/pg_stat_user_tables|pg_stat_user_indexes/.test(l));
    assert.equal(idleDeliveryQueries.length, 0, "expected ZERO deliveries SQL statements during 60s idle window:\n" + idleDeliveryQueries.join("\n"));
    assert.equal(claimsIdleEnd - claimsIdleStart, 0, "expected ZERO claims during 60s idle window");
    assert.equal(streamsIdleEnd - streamsIdleStart, 0, "expected ZERO reconnects during 60s idle window");
    assert.equal(scansIdleEnd.total - scansIdleStart.total, 0, "expected ZERO delivery table/index scans during 60s idle window");
    assert.ok(heartbeatsIdleEnd - heartbeatsIdleStart >= 3, `expected >=3 heartbeats during 61s, got ${heartbeatsIdleEnd - heartbeatsIdleStart}`);

    const explainPlan = psql(
      `EXPLAIN (FORMAT TEXT) SELECT EXISTS (SELECT 1 FROM deliveries d1 WHERE d1.consumer_id = '${consumer.id}' AND ((d1.status IN ('pending', 'retry') AND d1.next_attempt_at <= now()) OR (d1.status = 'leased' AND d1.lease_expires_at <= now()))), (SELECT min(d2.next_attempt_at) FROM deliveries d2 WHERE d2.consumer_id = '${consumer.id}' AND d2.status IN ('pending', 'retry') AND d2.next_attempt_at > now()), (SELECT min(d3.lease_expires_at) FROM deliveries d3 WHERE d3.consumer_id = '${consumer.id}' AND d3.status = 'leased' AND d3.lease_expires_at > now()), now()`,
    );
    console.log(`[explain-schedule]\n${explainPlan}`);

    // Provider event-rules subscription round trip runs after the idle window so its setup cannot shift idle stats.
    const mailRulesId = await t.host.root(async (root) => {
      const mail = await root.get(EventCenterProvider, { plugin: "example.mail" });
      try {
        const input = { sourceId: watch.source.id, filter: explicitRulesFilter };
        const sub = await mail.subscribe(input, root);
        assert.deepEqual(await mail.subscribe(input, root), sub);
        await assert.rejects(mail.subscribe({ sourceId: watch.source.id, filter: { rules: eventRules, exclude_actors: ["other"] } }, root), /subscription_filter_mismatch/);
        const retiredRule = { types: ["github.issue.opened"] } as unknown as { type: string };
        await assert.rejects(mail.subscribe({ sourceId: watch.source.id, filter: { rules: [retiredRule], exclude_actors: ["blocked"] } }, root));
        return sub.subscriptionId;
      } finally { mail.release(); }
    }, context);
    const mailPersisted = await api("GET", `/api/v1/subscriptions/${mailRulesId}`);
    assert.deepEqual(mailPersisted.filter, explicitRulesFilter);
    await api("DELETE", `/api/v1/subscriptions/${mailRulesId}`);

    // Real cross-session isolation: another session's subscription fails read, preview, update, pause and resume
    // identically to a missing id, and its stored state is unchanged.
    const otherConsumer = await api("POST", "/api/v1/consumers", { name: "pi-roam-other-session" });
    const otherFilter = { types: ["github.issue.opened"], exclude_actors: ["other"] };
    const otherSub = await api("POST", "/api/v1/subscriptions", { consumer_id: otherConsumer.id, source_id: watch.source.id, filter: otherFilter });
    const missingSubId = randomUUID();
    const isolation = await runCodemode(`
      const out = {};
      const attempt = async (key, fn) => { try { await fn(); out[key] = "unexpected"; } catch (error) { out[key] = String(error && error.message ? error.message : error); } };
      for (const [label, id] of [["foreign", "${otherSub.id}"], ["missing", "${missingSubId}"]]) {
        await attempt("update-" + label, () => tools.${manageTool}({ action: "update", subscription_id: id, filter: { conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] } }));
        await attempt("pause-" + label, () => tools.${manageTool}({ action: "pause", subscription_id: id }));
        await attempt("resume-" + label, () => tools.${manageTool}({ action: "resume", subscription_id: id }));
        await attempt("get-" + label, () => tools.${getTool}({ subscription_id: id }));
        await attempt("preview-" + label, () => tools.${previewTool}({ subscription_id: id }));
      }
      return out;
    `);
    for (const op of ["update", "pause", "resume", "get", "preview"]) {
      assert.notEqual(isolation[op + "-foreign"], "unexpected", op + " foreign must fail");
      assert.notEqual(isolation[op + "-missing"], "unexpected", op + " missing must fail");
      assert.equal(isolation[op + "-foreign"], isolation[op + "-missing"], op + " foreign and missing errors must be identical");
    }
    const otherAfter = await api("GET", `/api/v1/subscriptions/${otherSub.id}`);
    assert.equal(otherAfter.enabled, true);
    assert.deepEqual(otherAfter.filter, otherFilter);
    await api("DELETE", `/api/v1/subscriptions/${otherSub.id}`);

    // Open the session's main conversation BEFORE sending webhooks so the proxy proves commit happens strictly before ACK!
    const main = await t.host.root(async (root) => {
      const listed = await root.get(ThingsList, { workspace: h!.session, kind: AgentKind.name, from: "" });
      try {
        const w = await listed.list.watch(root);
        const row = w.value.rows.find((r) => r.from === null && r.kind === AgentKind.name)!;
        await w.stop();
        const agent = await root.get(AgentKind.contract, { workspace: h!.session, thing: idOf(AgentKind, row)! });
        try { return (await until(agent.main, (v) => v !== null, context))!; } finally { agent.release(); }
      } finally { listed.release(); }
    }, context);
    const client = await t.client(boss, context);
    const conv = await client.get(AgentConversation, { session: h.session as SessionId, conversation: main }, context);
    const findTranscriptEntry = (targetEventId: string): string | undefined => {
      const view = conv.view?.value as { entries?: Array<{ data?: any; model?: Array<{ role?: string; content?: unknown }> }> } | null | undefined;
      for (const entry of view?.entries ?? []) {
        const first = entry.model?.[0];
        if (first?.role !== "user") continue;
        const text = (Array.isArray(first.content) ? first.content as Array<{ text?: string }> : []).map((p) => p.text ?? "").join("\n");
        if (text.includes(`Event ID: ${targetEventId}`) && entry.data?.author?.plugin === "event.center" && entry.data?.author?.name === "Event Center") return text;
      }
      return undefined;
    };
    const commitBeforeAck = new Map<string, boolean>();
    const deliveryToEvent = new Map<string, string>();
    proxyStats.beforeAck = async (deliveryId) => {
      const d = await api("GET", `/api/v1/deliveries?subscription_id=${watch.subscription.id}`);
      const row = d.items?.find((x: any) => x.id === deliveryId);
      const evId = row?.event_id as string | undefined;
      if (evId) {
        deliveryToEvent.set(deliveryId, evId);
        // Check synchronously at the instant POST /ack arrives at the proxy, BEFORE forwarding to Go!
        const committed = findTranscriptEntry(evId) !== undefined;
        commitBeforeAck.set(evId, committed);
        console.log(`[order] event=${evId} committed_in_session_before_ack=${committed}`);
        assert.equal(committed, true, `expected event ${evId} to be committed in Pi session BEFORE POST /ack was forwarded`);
      }
    };

    try {
    // 3) Signed local GitHub webhook #1 -> River dispatch -> SSE hint -> claim -> Pi commit -> ACK in Go.
    const hookPostUrl = hook.config.url.replace(baseUrl, goUrl);
    const payload = JSON.stringify({
      action: "opened",
      issue: { number: 42, title: "Real Go to Pi issue", html_url: "https://github.com/acme/real/issues/42", user: { login: "alice" }, labels: [] },
      repository: { full_name: "acme/real" },
    });
    const signature = "sha256=" + createHmac("sha256", hook.config.secret).update(payload).digest("hex");
    const webhookSentAt = Date.now();
    const hookRes = await fetch(hookPostUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GitHub-Event": "issues", "X-GitHub-Delivery": randomUUID(), "X-Hub-Signature-256": signature },
      body: payload,
    });
    const accepted = await hookRes.json();
    assert.equal(hookRes.status, 202, JSON.stringify(accepted));
    assert.equal(accepted.status, "accepted");
    const eventId = accepted.event_id as string;
    assert.ok(eventId);

    const acked = await waitFor(async () => {
      const list = await api("GET", `/api/v1/deliveries?subscription_id=${watch.subscription.id}&status=acknowledged`);
      const row = list.items?.find((d: any) => d.event_id === eventId);
      return row ? row : undefined;
    }, "delivery acknowledged by Go server", 30000);
    assert.equal(acked.status, "acknowledged");
    assert.ok(acked.acked_at);
    assert.equal(commitBeforeAck.get(eventId), true, "webhook #1 must commit in Pi session strictly before ACK");
    console.log(`[latency] webhook_to_last_claim_ms=${Math.max(0, proxyStats.lastClaimAt - webhookSentAt)} claims_for_first=${proxyStats.claims - claimsIdleEnd}`);

    // Real preview round trip against Go: an owned rules subscription and a candidate source filter use native
    // preview semantics without changing the filter or adding deliveries.
    const deliveriesBeforePreview = (await api("GET", `/api/v1/deliveries?subscription_id=${watch.subscription.id}`)).items?.length ?? 0;
    const previewOwned = await callTool("preview_subscription", { subscription_id: watch.subscription.id, event_id: eventId });
    assert.ok(!previewOwned.error, "preview_subscription owned subscription succeeded: " + JSON.stringify(previewOwned));
    assert.equal(previewOwned.sample_size, 1);
    assert.equal(previewOwned.matched_count, 1);
    assert.equal(previewOwned.items.length, 1);
    assert.equal(previewOwned.items[0].event_id, eventId);
    assert.equal(previewOwned.items[0].type, "github.issue.opened");
    assert.equal(previewOwned.items[0].matched, true);
    assert.deepEqual(previewOwned.items[0].reasons, []);
    const previewCandidate = await callTool("preview_subscription", { source_id: watch.source.id, filter: { types: ["github.pull_request.*"] }, event_id: eventId });
    assert.ok(!previewCandidate.error, "preview_subscription source candidate succeeded: " + JSON.stringify(previewCandidate));
    assert.equal(previewCandidate.sample_size, 1);
    assert.equal(previewCandidate.matched_count, 0);
    assert.equal(previewCandidate.items.length, 1);
    assert.equal(previewCandidate.items[0].event_id, eventId);
    assert.equal(previewCandidate.items[0].matched, false);
    assert.ok(previewCandidate.items[0].reasons.includes("type"), JSON.stringify(previewCandidate));
    const deliveriesAfterPreview = (await api("GET", `/api/v1/deliveries?subscription_id=${watch.subscription.id}`)).items?.length ?? 0;
    assert.equal(deliveriesAfterPreview, deliveriesBeforePreview, "preview never adds deliveries");
    const afterPreview = await api("GET", `/api/v1/subscriptions/${watch.subscription.id}`);
    assert.deepEqual(afterPreview.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal(afterPreview.enabled, true);
    assert.equal(afterPreview.scope_mode, "current");

    // Session ACK does not settle the board delivery. A NACK transfers it to a fresh lease.
    await t.host.root(async (root) => {
      const board = await root.get(EventCenterProvider, { plugin: "myroam.kanban" });
      const other = await root.get(EventCenterProvider, { plugin: "example.mail" });
      try {
        const claim = () => waitFor(async () => (await board.claim({ limit: 1, waitSeconds: 1 }, root)).items[0], "provider claim");
        const first = await claim();
        assert.equal(first.event.id, eventId);
        assert.equal(first.event.type, "github.issue.opened");
        const lease = { deliveryId: first.deliveryId, leaseToken: first.leaseToken };
        await assert.rejects(other.ack(lease, root));
        assert.equal((await board.nack({ ...lease, error: "retry" }, root)).status, "retry");
        const retry = await claim();
        assert.equal(retry.deliveryId, first.deliveryId);
        assert.notEqual(retry.leaseToken, first.leaseToken);
        await assert.rejects(board.ack(lease, root));
        assert.equal((await board.ack({ deliveryId: retry.deliveryId, leaseToken: retry.leaseToken }, root)).status, "acknowledged");
      } finally { board.release(); other.release(); }
    }, context);
    const confirmed = await api("GET", `/api/v1/deliveries?subscription_id=${boardSubscription}&status=acknowledged`);
    assert.ok(confirmed.items?.some((d: any) => d.event_id === eventId));

    // 4) Force stream disconnect + interrupt ACK once on delivery #2, confirm recovery with NO new webhook.
    const streamsBeforeDrop = proxyStats.streamOpens;
    const acksBeforeDrop = proxyStats.acks;
    proxyStats.failNextAckOnce = true;
    proxyStats.dropStreams();
    const payload2 = JSON.stringify({
      action: "opened",
      issue: { number: 43, title: "Recovered after disconnect issue", html_url: "https://github.com/acme/real/issues/43", user: { login: "bob" }, labels: [] },
      repository: { full_name: "acme/real" },
    });
    const sig2 = "sha256=" + createHmac("sha256", hook.config.secret).update(payload2).digest("hex");
    const hookRes2 = await fetch(hookPostUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GitHub-Event": "issues", "X-GitHub-Delivery": randomUUID(), "X-Hub-Signature-256": sig2 },
      body: payload2,
    });
    const accepted2 = await hookRes2.json();
    assert.equal(hookRes2.status, 202, JSON.stringify(accepted2));
    const eventId2 = accepted2.event_id as string;
    const acked2 = await waitFor(async () => {
      const list = await api("GET", `/api/v1/deliveries?subscription_id=${watch.subscription.id}&status=acknowledged`);
      const row = list.items?.find((d: any) => d.event_id === eventId2);
      return row ? row : undefined;
    }, "delivery #2 acknowledged after disconnect and ACK retry", 30000);
    assert.equal(acked2.status, "acknowledged");
    assert.equal(commitBeforeAck.get(eventId2), true, "webhook #2 must commit in Pi session strictly before ACK");
    assert.ok(proxyStats.streamOpens > streamsBeforeDrop, "expected SSE reconnect after forced drop");
    assert.ok(proxyStats.acks - acksBeforeDrop >= 2, "expected retried ACK after injected 503");

    const inputText = findTranscriptEntry(eventId);
    assert.ok(inputText, "expected eventId transcript input");
    assert.match(inputText!, /untrusted data/);
    assert.match(inputText!, /github\.issue\.opened/);
    assert.match(inputText!, /Real Go to Pi issue/);

    const target = { subscription_id: watch.subscription.id, event_id: eventId2 };
    const detailEvent = await callTool("get_event", { event_id: eventId2 });
    assert.equal(detailEvent.type, "github.issue.opened");
    const deliveries = await callTool("list_deliveries", target);
    assert.deepEqual(deliveries.items.map((row: { id: string }) => row.id), [acked2.id]);
    assert.equal(deliveries.items[0].status, "acknowledged");
    assert.ok(!("last_error" in deliveries.items[0]) && !("lease_token" in deliveries.items[0]));
    const replayArgs = { ...target, idempotency_key: randomUUID(), confirm: true };
    const replayed = await callTool("replay_event", replayArgs);
    assert.ok(!replayed.error, replayed.error);
    assert.equal(replayed.id, acked2.id);
    assert.equal(replayed.status, "pending");
    assert.deepEqual(await callTool("replay_event", replayArgs), replayed);
    await waitFor(async () => {
      const rows = await api("GET", `/api/v1/deliveries?subscription_id=${target.subscription_id}&event_id=${eventId2}`);
      return rows.items.find((row: any) => row.status === "acknowledged" && row.acked_at !== acked2.acked_at);
    }, "replayed delivery acknowledged again", 30000);

    // Inspect the real subscription after recovery. A second consumer still owns the shared source.
    const routines = await client.get(EventCenterRoutines, { session: h.session }, context);
    try {
      const { items } = await routines.list({}, context);
      assert.deepEqual(items.map(item => item.subscriptionId), [watch.subscription.id]);
      const key = { subscriptionId: watch.subscription.id };
      assert.equal((await routines.check(key, context)).status, "verified");
      const detail = await routines.detail(key, context);
      assert.equal(detail.routine.repository, "acme/real");
      assert.ok(detail.deliveries.some(row => row.id === acked2.id && row.type === "github.issue.opened" && row.deliveredAt));
      await routines.setEnabled({ ...key, enabled: false }, context);
      assert.equal((await routines.detail(key, context)).routine.enabled, false);
      await routines.remove(key, context);
      assert.deepEqual((await routines.list({}, context)).items, []);
      assert.equal((await api("GET", `/api/v1/subscriptions/${boardSubscription}`)).enabled, true);
      assert.equal((await api("GET", `/api/v1/sources/${watch.source.id}`)).source.status, "active");
      assert.equal(gh.hookPosts, 1);
    } finally { routines.release(); }
    } finally {
      proxyStats.beforeAck = undefined;
      conv.release();
    }
  } finally {
    await h?.close(context).catch(() => {});
    await t?.close(context).catch(() => {});
    if (goProcess) await waitExit(goProcess);
    if (dockerStarted) {
      try { execFileSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 30000 }); } catch {}
    }
    await new Promise<void>((resolve) => ghServer.close(() => resolve()));
    for (const sock of [...proxyStats.sockets]) sock.destroy();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    for (const key of ["EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS", "EVENT_CENTER_ALLOW_EVENT_REPLAY", "EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_WAIT_SECONDS", "EVENT_CENTER_POLL_INTERVAL_MS", "EVENT_CENTER_LIMIT", "EVENT_CENTER_SESSION"]) {
      if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});
