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
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  const masterKey = Buffer.alloc(32, 9).toString("base64");
  const databaseUrl = `postgres://eventcenter:eventcenter@127.0.0.1:${dbPort}/eventcenter?sslmode=disable`;

  const gh = { hooks: [] as any[], hookPosts: 0, auth: [] as string[] };
  const ghServer: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await jsonBody(req);
    const send = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    gh.auth.push(req.headers.authorization ?? "");
    if (req.method === "GET" && u.pathname === "/repos/acme/real/hooks") return send(200, gh.hooks.map((h) => ({ id: h.id, active: true, events: h.events, config: { url: h.config.url } })));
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
      "-p", `127.0.0.1:${dbPort}:5432`, "postgres:18-alpine"], { stdio: "pipe", timeout: 120000 });
    dockerStarted = true;
    await waitFor(async () => ((await portOpen(dbPort)) ? true : undefined), "PostgreSQL port", 45000);

    const binName = process.platform === "win32" ? "event-center.exe" : "event-center";
    const binary = path.join(tempRoot, binName);
    execFileSync("go", ["build", "-o", binary, "./cmd/event-center"], { cwd: SERVER_DIR, stdio: "pipe", timeout: 120000 });

    const goEnv: Record<string, string | undefined> = {
      ...process.env,
      EVENT_CENTER_ENV: "test",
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
      const res = await fetch(baseUrl + apiPath, {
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
      try { const r = await fetch(baseUrl + "/readyz"); if (r.status === 200) return true; } catch {}
      return undefined;
    }, "Go server /readyz", 45000);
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
    assert.ok(persistedSubs.items[0].filter.types.includes("github.pull_request.opened"));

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

    // 2) Signed GitHub webhook into the real Go server -> River dispatch -> delivery -> Pi plugin -> ACK in Go.
    const payload = JSON.stringify({
      action: "opened",
      issue: { number: 42, title: "Real Go to Pi issue", html_url: "https://github.com/acme/real/issues/42", user: { login: "alice" }, labels: [] },
      repository: { full_name: "acme/real" },
    });
    const signature = "sha256=" + createHmac("sha256", hook.config.secret).update(payload).digest("hex");
    const hookRes = await fetch(hook.config.url, {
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
    assert.equal(confirmed.items[0]?.event_id, eventId);

    // The event was placed in the real Pi session's main conversation with plugin author + untrusted framing.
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
    try {
      const inputText = await waitFor(async () => {
        const view = conv.view?.value as { entries?: Array<{ data?: any; model?: Array<{ role?: string; content?: unknown }> }> } | null | undefined;
        for (const entry of view?.entries ?? []) {
          const first = entry.model?.[0];
          if (first?.role !== "user") continue;
          const text = (Array.isArray(first.content) ? first.content as Array<{ text?: string }> : []).map((p) => p.text ?? "").join("\n");
          if (text.includes(`Event ID: ${eventId}`) && entry.data?.author?.plugin === "event.center" && entry.data?.author?.name === "Event Center") return text;
        }
        return undefined;
      }, "Pi transcript input from real Go event", 20000);
      assert.match(inputText, /untrusted data/);
      assert.match(inputText, /github\.issue\.opened/);
      assert.match(inputText, /Real Go to Pi issue/);
    } finally { conv.release(); }
  } finally {
    await h?.close(context).catch(() => {});
    await t?.close(context).catch(() => {});
    if (goProcess) await waitExit(goProcess);
    if (dockerStarted) {
      try { execFileSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 30000 }); } catch {}
    }
    await new Promise<void>((resolve) => ghServer.close(() => resolve()));
    for (const key of ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_WAIT_SECONDS", "EVENT_CENTER_POLL_INTERVAL_MS", "EVENT_CENTER_LIMIT", "EVENT_CENTER_SESSION"]) {
      if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});
