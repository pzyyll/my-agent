// Real end-to-end integration: the actual Go Event Center server (built binary + real PostgreSQL container, genuine
// migrations, River dispatch, claim/ACK persistence) -> real Pi Roam test host running the native Event Center plugin.
// The REST operator creates the inbound webhook source and keeps its one-time signing secret in this test. A separate
// Streamable HTTP MCP client manages subscriptions for the Consumer that the real plugin binds to its session. Signed
// GitHub webhooks become events, are delivered through Go's claim API to the session's main conversation, and are
// acknowledged in Go. No old plugin management tools and no external GitHub or network service are touched.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, type SessionId } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentConversation, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { builtInPlugin, ids, owner, TEST_MODEL_PROVIDER, testHarness, testServer, thingsStore, type PagePerson, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { EventCenterSettings } from "../contract.ts";
import { EventCenterRoutines } from "../routines.ts";
import { EventCenterProvider } from "@event-center/pi-roam/contract.server";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SERVER_DIR = fileURLToPath(new URL("../../../server/", import.meta.url));
const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-11-25", "2025-03-26", "2024-11-05"] as const;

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

type McpToolError = { code: string; message: string };
type McpCallOutcome = { ok: true; value: any } | { ok: false; error: McpToolError };

function parseMcpRpc(body: string, contentType: string, wantId: number): any {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  if (contentType.toLowerCase().includes("text/event-stream")) {
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.replace(/^data:\s?/, "")).join("\n").trim();
      if (!data) continue;
      let parsed: any;
      try { parsed = JSON.parse(data); } catch { continue; }
      if (Array.isArray(parsed)) {
        const found = parsed.find((message: any) => message?.id === wantId);
        if (found) return found;
      } else if (parsed?.id === wantId) {
        return parsed;
      }
    }
    throw new Error(`MCP SSE response missing JSON-RPC message id ${wantId}: ${trimmed}`);
  }
  const parsed = JSON.parse(trimmed);
  if (Array.isArray(parsed)) {
    const found = parsed.find((message: any) => message?.id === wantId);
    if (!found) throw new Error(`MCP batch response missing JSON-RPC message id ${wantId}: ${trimmed}`);
    return found;
  }
  if (parsed?.id !== wantId) throw new Error(`MCP response id ${parsed?.id} does not match request ${wantId}: ${trimmed}`);
  return parsed;
}

/** Independent Streamable HTTP MCP client. It only speaks /mcp over HTTP; it never uses server internals or the plugin. */
class McpClient {
  readonly endpoint: string;
  calls = 0;
  closed = false;
  private nextId = 0;
  private protocolVersion = "";
  private sessionId = "";
  private readonly token: string;
  constructor(baseUrl: string, token: string) {
    this.endpoint = baseUrl.replace(/\/+$/, "") + "/mcp";
    this.token = token;
  }
  async initialize(): Promise<void> {
    let lastError = "";
    for (const version of MCP_PROTOCOL_VERSIONS) {
      this.protocolVersion = "";
      const response = await this.post("initialize", {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "event-center-go-pi-e2e", version: "1.0.0" },
      }, false);
      if (response.status === 404 || response.status === 405) {
        throw new Error(`MCP endpoint unavailable: HTTP ${response.status}: ${response.body}`);
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(`MCP authentication failed: HTTP ${response.status}: ${response.body}`);
      }
      if (response.status < 200 || response.status >= 300) { lastError = `HTTP ${response.status}: ${response.body}`; continue; }
      if (!response.rpc) { lastError = "empty response"; continue; }
      if (response.rpc.error) { lastError = `JSON-RPC ${response.rpc.error.code}: ${response.rpc.error.message}`; continue; }
      const negotiated = response.rpc.result?.protocolVersion;
      this.protocolVersion = typeof negotiated === "string" && negotiated ? negotiated : version;
      const initialized = await this.post("notifications/initialized", undefined, true);
      if (initialized.status < 200 || initialized.status >= 300) {
        throw new Error(`MCP initialized notification failed: HTTP ${initialized.status}: ${initialized.body}`);
      }
      return;
    }
    throw new Error("MCP initialize failed: " + lastError);
  }
  private async post(method: string, params: any, notification: boolean): Promise<{ status: number; body: string; rpc?: any }> {
    if (this.closed) throw new Error("MCP client is closed");
    if (!notification) this.calls++;
    const id = notification ? undefined : ++this.nextId;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    if (id !== undefined) payload.id = id;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.token}`,
    };
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const res = await fetch(this.endpoint, { method: "POST", headers, body: JSON.stringify(payload) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const body = await res.text();
    if (notification || res.status < 200 || res.status >= 300) return { status: res.status, body };
    return { status: res.status, body, rpc: parseMcpRpc(body, res.headers.get("content-type") ?? "", id!) };
  }
  async listTools(): Promise<string[]> {
    const response = await this.post("tools/list", {}, false);
    if (response.status < 200 || response.status >= 300) throw new Error(`MCP tools/list HTTP ${response.status}: ${response.body}`);
    if (response.rpc?.error) throw new Error(`MCP tools/list error ${response.rpc.error.code}: ${response.rpc.error.message}`);
    return (response.rpc?.result?.tools ?? []).map((tool: any) => String(tool.name));
  }
  async call(name: string, args: Record<string, unknown> = {}): Promise<McpCallOutcome> {
    const response = await this.post("tools/call", { name, arguments: args }, false);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: { code: "unauthorized", message: `HTTP ${response.status}: ${response.body}` } };
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`MCP tools/call ${name}: HTTP ${response.status}: ${response.body}`);
    if (!response.rpc) throw new Error(`MCP tools/call ${name}: empty response`);
    if (response.rpc.error) return { ok: false, error: { code: "rpc_error", message: `${response.rpc.error.code}: ${response.rpc.error.message}` } };
    const result = response.rpc.result ?? {};
    let value: any = result.structuredContent;
    if (value === undefined) {
      const text = Array.isArray(result.content) ? result.content.map((part: any) => part?.text ?? "").join("") : "";
      try { value = text ? JSON.parse(text) : {}; } catch { value = text; }
    }
    if (result.isError === true) {
      const error = value && typeof value === "object" ? value : {};
      return {
        ok: false,
        error: {
          code: typeof error.code === "string" && error.code ? error.code : "error",
          message: typeof error.message === "string" && error.message ? error.message : String(value),
        },
      };
    }
    return { ok: true, value };
  }
  close(): void {
    this.closed = true;
  }
}

async function toolOK(mcp: McpClient, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const outcome = await mcp.call(name, args);
  if (!outcome.ok) throw new Error(`MCP ${name} failed (${outcome.error.code}): ${outcome.error.message}`);
  return outcome.value;
}

async function toolError(mcp: McpClient, name: string, args: Record<string, unknown> = {}): Promise<McpToolError> {
  const outcome = await mcp.call(name, args);
  assert.equal(outcome.ok, false, `MCP ${name} unexpectedly succeeded: ${JSON.stringify(outcome.ok ? outcome.value : outcome.error)}`);
  if (outcome.ok) throw new Error("unreachable");
  assert.ok(outcome.error.code.length > 0, "MCP tool error carries a code");
  assert.ok(outcome.error.message.length > 0, "MCP tool error carries a message");
  return outcome.error;
}

test("real Go Event Center MCP + Pi test host: operator source, MCP subscription on plugin consumer, wake-up, offline backlog and recovery", async () => {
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

  // Transparent loopback HTTP proxy to count SSE opens, heartbeats, claims, and simulate disconnects and ACK faults.
  const proxyStats = {
    streamOpens: 0,
    streamRejected: 0,
    claims: 0,
    claimRejected: 0,
    acks: 0,
    ackRejected: 0,
    heartbeats: 0,
    lastClaimAt: 0,
    failNextAckOnce: false,
    pluginPaused: false,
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
    if (proxyStats.pluginPaused && (isStream || isClaim || isAck)) {
      if (isStream) proxyStats.streamRejected++;
      if (isClaim) proxyStats.claimRejected++;
      if (isAck) proxyStats.ackRejected++;
      req.resume();
      res.writeHead(503, { "Content-Type": "application/problem+json", ...(isStream ? { "Retry-After": "1" } : {}) });
      res.end(JSON.stringify({ status: 503, title: "Service Unavailable", detail: "plugin disconnected by test proxy" }));
      return;
    }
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

  // Outbound GitHub canary: any GitHub API call (old plugin diagnostics or registration) would hit this local server.
  const githubCanary = { requests: 0 as number, paths: [] as string[] };
  const githubCanaryServer: Server = createServer((req, res) => {
    githubCanary.requests++;
    githubCanary.paths.push(req.url ?? "");
    req.resume();
    res.writeHead(410, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "outbound GitHub requests are not expected" }));
  });
  await new Promise<void>((resolve) => githubCanaryServer.listen(0, "127.0.0.1", resolve));
  const canaryAddress = githubCanaryServer.address();
  const githubCanaryUrl = typeof canaryAddress === "object" && canaryAddress ? `http://127.0.0.1:${canaryAddress.port}` : "";

  const psql = (sql: string) =>
    execFileSync("docker", ["exec", container, "psql", "-U", "eventcenter", "-d", "eventcenter", "-tAc", sql], {
      encoding: "utf8",
      timeout: 15000,
    }).trim();

  const savedEnv = { ...process.env };
  let goProcess: ChildProcess | undefined;
  let goLogs = "";
  let t: TestServer | undefined;
  let h: Awaited<ReturnType<typeof testHarness>> | undefined;
  let dockerStarted = false;
  let conv: { release(): void } | undefined;
  let routines: any;
  const adminKeyHolder = { key: "" };
  const openMcpClients: McpClient[] = [];
  const openMcp = async () => {
    const client = new McpClient(goUrl, adminKeyHolder.key);
    openMcpClients.push(client);
    await client.initialize();
    return client;
  };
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
      // One administrator key serves REST operator, MCP calls, and plugin delivery traffic in this isolated run.
      EVENT_CENTER_RATE_LIMIT_API_BURST: "400",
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
    adminKeyHolder.key = adminKey;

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

    // 1) REST operator: create the inbound GitHub source once and keep the one-time signing secret locally.
    const createdSource = await api("POST", "/api/v1/sources", {
      name: "GitHub acme/real",
      kind: "webhook",
      provider: "github",
      external_id: "acme/real",
      config: { repository: "acme/real", verification_type: "hmac_sha256" },
      metadata: { configured_by: "e2e-operator" },
    });
    const source = createdSource.source;
    const webhook = createdSource.webhook;
    const signingSecret = createdSource.webhook_secret as string;
    assert.equal(source.provider, "github");
    assert.equal(source.external_id, "acme/real");
    assert.equal(source.status, "active");
    assert.equal(webhook.verification_type, "hmac_sha256");
    assert.ok(webhook.url.startsWith(baseUrl + "/hooks/"), webhook.url);
    assert.ok(signingSecret && signingSecret.length > 10, "REST create returns the one-time signing secret");
    const restSource = await api("GET", `/api/v1/sources/${source.id}`);
    assert.equal(restSource.webhook.url, webhook.url);
    assert.equal("webhook_secret" in restSource, false, "webhook_secret is shown only on creation");

    // The outbound GitHub URL points at the local canary: any GitHub API request fails the test.
    process.env.EVENT_CENTER_GITHUB_API_URL = githubCanaryUrl;
    process.env.EVENT_CENTER_GITHUB_TOKEN = "gh-canary-token";
    delete process.env.EVENT_CENTER_CONSUMER_KEY;
    delete process.env.EVENT_CENTER_CONSUMER_ID;
    delete process.env.EVENT_CENTER_SESSION;

    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const store = await thingsStore(t.host, context);
    const boss: PagePerson = await owner(t, context);
    const client = await t.client(boss, context);
    // Configure the real plugin connection through its owner settings (isolated Pi test server + isolated Vault).
    const settings = await client.get(EventCenterSettings, {}, context);
    try {
      const saved = await settings.save({ baseUrl }, context);
      assert.equal(saved.configured, true);
      const withToken = await settings.setSecret({ slot: "token", value: adminKey }, context);
      assert.equal(withToken.token, true);
    } finally { settings.release(); }

    const deviceId = await t.host.root(async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    h = await testHarness(t, {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: deviceId as never, folder: ids.folder(workspaceDir) },
    }, context);
    // A harmless session turn starts the real worker and main conversation; the plugin exposes no old management tools.
    h.respond([fauxAssistantMessage([fauxText("Ready for Event Center deliveries.")])]);
    const settled = await h.ask("Confirm this session is ready to receive Event Center deliveries.", context);
    assert.equal(settled.status, "done");

    const consumersOf = async () => ((await api("GET", "/api/v1/consumers?limit=100")).items ?? []) as any[];
    // Opening the session Routines remote is the real session-settings path; it binds the session's Event Center consumer.
    routines = await client.get(EventCenterRoutines, { session: h.session }, context);
    const initialRoutines = await routines.list({}, context);
    assert.equal(initialRoutines.configured, true);
    const sessionConsumer = await waitFor(async () => {
      const rows = await consumersOf();
      return rows.find((row: any) => row.name === `pi-roam-${h!.session}`);
    }, "plugin-bound session consumer pi-roam-<session>", 30000);
    assert.equal(sessionConsumer.status, "active");
    assert.equal(initialRoutines.consumerId, sessionConsumer.id, "session settings expose the copyable Consumer ID for MCP");
    assert.deepEqual((await api("GET", `/api/v1/subscriptions?consumer_id=${sessionConsumer.id}`)).items ?? [], [], "bound session starts without subscriptions");

    // 2) Independent MCP HTTP client: inspect the existing source and consumer, then manage the subscription.
    const mcp1 = await openMcp();
    const toolNames = await mcp1.listTools();
    for (const required of ["list_sources", "get_source", "list_consumers", "get_consumer", "list_subscriptions", "get_subscription", "manage_subscription", "preview_subscription", "get_event", "list_events", "list_deliveries", "replay_event"]) {
      assert.ok(toolNames.includes(required), `MCP catalog exposes ${required}: ${toolNames.join(", ")}`);
    }
    for (const retired of ["watch_github_repository", "watch_github_releases", "check_github_hook", "add_github_hook_events", "pause", "resume", "history", "subscribe"]) {
      assert.ok(!toolNames.includes(retired), `MCP catalog does not expose retired plugin tool ${retired}`);
    }

    const mcpSources = await toolOK(mcp1, "list_sources", { kind: "webhook", status: "active" });
    assert.ok(mcpSources.items.some((item: any) => item.source.id === source.id), "list_sources finds the REST-created source");
    assert.equal(JSON.stringify(mcpSources).includes(signingSecret), false, "list_sources never reveals the webhook secret");

    const mcpSource = await toolOK(mcp1, "get_source", { source_id: source.id });
    assert.equal(mcpSource.source.id, source.id);
    assert.equal(mcpSource.source.kind, "webhook");
    assert.equal(mcpSource.webhook.url, webhook.url, "get_source returns the usable webhook URL");
    assert.equal(mcpSource.webhook.verification_type, "hmac_sha256");
    assert.equal("webhook_secret" in mcpSource, false, "get_source never returns webhook_secret");
    assert.equal(JSON.stringify(mcpSource).includes(signingSecret), false, "get_source never leaks the signing secret");

    const mcpConsumers = await toolOK(mcp1, "list_consumers", { limit: 100 });
    assert.ok(mcpConsumers.items.some((item: any) => item.id === sessionConsumer.id && item.name === `pi-roam-${h!.session}`), "list_consumers finds the plugin-bound consumer");
    assert.equal(JSON.stringify(mcpConsumers).includes(adminKey), false, "list_consumers never returns credentials");
    const mcpConsumer = await toolOK(mcp1, "get_consumer", { consumer_id: sessionConsumer.id });
    assert.equal(mcpConsumer.id, sessionConsumer.id);
    assert.equal(mcpConsumer.name, `pi-roam-${h!.session}`);
    assert.equal(mcpConsumer.status, "active");

    // manage_subscription create: consumer_id + source_id + filter; result is {subscription, changed, pending_repair?}.
    const defaultTypes = ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"];
    const created = await toolOK(mcp1, "manage_subscription", {
      action: "create",
      consumer_id: sessionConsumer.id,
      source_id: source.id,
      filter: { types: defaultTypes },
    });
    assert.equal(created.changed, true);
    assert.ok(!created.pending_repair, "fresh subscription create has no pending_repair");
    const watchSub = created.subscription;
    assert.ok(watchSub?.id);
    assert.equal(watchSub.consumer_id, sessionConsumer.id);
    assert.equal(watchSub.source_id, source.id);
    assert.equal(watchSub.enabled, true);
    assert.equal(watchSub.scope_mode, "current");
    assert.deepEqual(watchSub.filter, { types: defaultTypes });
    const persistedCreated = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.equal(persistedCreated.consumer_id, sessionConsumer.id);
    assert.deepEqual(persistedCreated.filter, { types: defaultTypes });

    const ensuredSame = await toolOK(mcp1, "manage_subscription", {
      action: "create",
      consumer_id: sessionConsumer.id,
      source_id: source.id,
      filter: { types: defaultTypes },
    });
    assert.equal(ensuredSame.changed, false);
    assert.ok(!ensuredSame.pending_repair);
    assert.equal(ensuredSame.subscription.id, watchSub.id);

    const ensuredDifferent = await toolOK(mcp1, "manage_subscription", {
      action: "create",
      consumer_id: sessionConsumer.id,
      source_id: source.id,
      filter: { types: ["github.release.published"] },
    });
    assert.equal(ensuredDifferent.changed, false);
    assert.match(ensuredDifferent.pending_repair?.reason ?? "", /subscription_filter_mismatch/);
    assert.equal(ensuredDifferent.subscription.id, watchSub.id);
    assert.deepEqual(ensuredDifferent.subscription.filter, { types: defaultTypes });
    assert.deepEqual((await api("GET", `/api/v1/subscriptions/${watchSub.id}`)).filter, { types: defaultTypes });

    const ownGet = await toolOK(mcp1, "get_subscription", { subscription_id: watchSub.id });
    assert.equal(ownGet.id, watchSub.id, "get_subscription returns the subscription object directly");
    assert.equal(ownGet.consumer_id, sessionConsumer.id);
    assert.deepEqual(ownGet.filter, { types: defaultTypes });
    const listedSubs = await toolOK(mcp1, "list_subscriptions", { consumer_id: sessionConsumer.id, source_id: source.id });
    assert.equal(listedSubs.items.length, 1);
    assert.equal(listedSubs.items[0].id, watchSub.id);

    const paused = await toolOK(mcp1, "manage_subscription", { action: "pause", subscription_id: watchSub.id });
    assert.equal(paused.changed, true);
    assert.equal(paused.subscription.enabled, false);
    assert.deepEqual(paused.subscription.filter, { types: defaultTypes });
    const pausedAgain = await toolOK(mcp1, "manage_subscription", { action: "pause", subscription_id: watchSub.id });
    assert.equal(pausedAgain.changed, false);
    assert.equal(pausedAgain.subscription.enabled, false);
    const resumed = await toolOK(mcp1, "manage_subscription", { action: "resume", subscription_id: watchSub.id });
    assert.equal(resumed.changed, true);
    assert.equal(resumed.subscription.enabled, true);
    const resumedAgain = await toolOK(mcp1, "manage_subscription", { action: "resume", subscription_id: watchSub.id });
    assert.equal(resumedAgain.changed, false);
    assert.equal(resumedAgain.subscription.enabled, true);
    assert.equal((await api("GET", `/api/v1/subscriptions/${watchSub.id}`)).enabled, true);

    // Conditions update and explicit [] clear round trip with persistence in Go.
    const failureCondition = [{ field: "conclusion", operator: "in", values: ["failure"] }];
    const setConditions = await toolOK(mcp1, "manage_subscription", {
      action: "update",
      subscription_id: watchSub.id,
      filter: { conditions: failureCondition },
    });
    assert.equal(setConditions.changed, true);
    assert.deepEqual(setConditions.subscription.filter.conditions, failureCondition);
    assert.deepEqual(setConditions.subscription.filter.types, defaultTypes);
    assert.equal(setConditions.subscription.scope_mode, "current");
    assert.equal(setConditions.subscription.enabled, true);
    const setPersisted = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.deepEqual(setPersisted.filter.conditions, failureCondition);
    assert.deepEqual(setPersisted.filter.types, defaultTypes);
    const cleared = await toolOK(mcp1, "manage_subscription", {
      action: "update",
      subscription_id: watchSub.id,
      filter: { conditions: [] },
    });
    assert.equal(cleared.changed, true);
    assert.equal("conditions" in cleared.subscription.filter, false);
    assert.deepEqual(cleared.subscription.filter, { types: defaultTypes });
    const clearedPersisted = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.equal("conditions" in clearedPersisted.filter, false);
    assert.deepEqual(clearedPersisted.filter, { types: defaultTypes });
    assert.equal(clearedPersisted.scope_mode, "current");
    assert.equal(clearedPersisted.enabled, true);

    // Event-rules filter: create reports mismatch without overwriting; update replaces types/conditions in place while
    // preserving exclusion, scope and enabled; retired and mixed shapes are rejected without writes.
    const eventRules = [
      { type: "github.issue.opened" },
      { type: "github.pull_request.*" },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in" as const, values: ["failure", "startup_failure", "timed_out"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in" as const, values: ["success"] }] },
    ];
    const explicitRulesFilter = { rules: eventRules, exclude_actors: ["blocked"] };
    const mismatchRules = await toolOK(mcp1, "manage_subscription", {
      action: "create",
      consumer_id: sessionConsumer.id,
      source_id: source.id,
      filter: { rules: eventRules },
    });
    assert.equal(mismatchRules.changed, false);
    assert.match(mismatchRules.pending_repair?.reason ?? "", /subscription_filter_mismatch/);
    assert.equal(mismatchRules.subscription.id, watchSub.id);
    assert.deepEqual(mismatchRules.subscription.filter, { types: defaultTypes });
    const afterMismatch = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.deepEqual(afterMismatch.filter, { types: defaultTypes });
    assert.equal("rules" in afterMismatch.filter, false);

    await api("PATCH", `/api/v1/subscriptions/${watchSub.id}`, { filter: { types: defaultTypes, exclude_actors: ["blocked"] } });
    const setRules = await toolOK(mcp1, "manage_subscription", {
      action: "update",
      subscription_id: watchSub.id,
      filter: { rules: eventRules },
    });
    assert.equal(setRules.changed, true);
    assert.deepEqual(setRules.subscription.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal("types" in setRules.subscription.filter, false);
    assert.equal("conditions" in setRules.subscription.filter, false);
    assert.equal(setRules.subscription.scope_mode, "current");
    assert.equal(setRules.subscription.enabled, true);
    const rulesPersisted = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.deepEqual(rulesPersisted.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal(rulesPersisted.scope_mode, "current");
    assert.equal(rulesPersisted.enabled, true);

    const retiredShape = await toolError(mcp1, "manage_subscription", {
      action: "update",
      subscription_id: watchSub.id,
      filter: { rules: [{ types: ["github.issue.opened"] }] },
    });
    assert.ok(retiredShape.message.length > 0);
    const afterRetiredShape = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.deepEqual(afterRetiredShape.filter, { exclude_actors: ["blocked"], rules: eventRules });

    const conditionsOnRulesRejected = await toolError(mcp1, "manage_subscription", {
      action: "update",
      subscription_id: watchSub.id,
      filter: { conditions: [] },
    });
    assert.ok(conditionsOnRulesRejected.message.length > 0);
    const unchangedRules = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.deepEqual(unchangedRules.filter, { exclude_actors: ["blocked"], rules: eventRules });

    const reusedExplicit = await toolOK(mcp1, "manage_subscription", {
      action: "create",
      consumer_id: sessionConsumer.id,
      source_id: source.id,
      filter: explicitRulesFilter,
    });
    assert.equal(reusedExplicit.changed, false);
    assert.ok(!reusedExplicit.pending_repair);
    assert.equal(reusedExplicit.subscription.id, watchSub.id);
    assert.deepEqual(reusedExplicit.subscription.filter, { exclude_actors: ["blocked"], rules: eventRules });

    // A second plugin delivery queue (Kanban provider) uses its own consumer on the same shared source.
    const board = await t.host.root(async (root) => {
      const provider = await root.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        const { consumerId } = await provider.ensureConsumer({}, root);
        assert.notEqual(consumerId, sessionConsumer.id);
        const input = { sourceId: source.id, filter: { types: ["github.issue.opened"] } };
        const sub = await provider.subscribe(input, root);
        assert.deepEqual(await provider.subscribe(input, root), sub);
        await assert.rejects(provider.subscribe({ ...input, filter: { ...input.filter, exclude_actors: ["alice"] } }, root));
        assert.notEqual(sub.subscriptionId, watchSub.id);
        return { subscriptionId: sub.subscriptionId, consumerId };
      } finally { provider.release(); }
    }, context);
    const boardSubscription = board.subscriptionId;
    const boardConsumerId = board.consumerId;

    // 3) Verify 60s healthy idle SSE stream: zero claims, zero periodic reconnects, zero recurring delivery scans, real heartbeats.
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
      `EXPLAIN (FORMAT TEXT) SELECT EXISTS (SELECT 1 FROM deliveries d1 WHERE d1.consumer_id = '${sessionConsumer.id}' AND ((d1.status IN ('pending', 'retry') AND d1.next_attempt_at <= now()) OR (d1.status = 'leased' AND d1.lease_expires_at <= now()))), (SELECT min(d2.next_attempt_at) FROM deliveries d2 WHERE d2.consumer_id = '${sessionConsumer.id}' AND d2.status IN ('pending', 'retry') AND d2.next_attempt_at > now()), (SELECT min(d3.lease_expires_at) FROM deliveries d3 WHERE d3.consumer_id = '${sessionConsumer.id}' AND d3.status = 'leased' AND d3.lease_expires_at > now()), now()`,
    );
    console.log(`[explain-schedule]\n${explainPlan}`);

    // Provider event-rules subscription round trip runs after the idle window so its setup cannot shift idle stats.
    const mailRulesId = await t.host.root(async (root) => {
      const mail = await root.get(EventCenterProvider, { plugin: "example.mail" });
      try {
        const input = { sourceId: source.id, filter: explicitRulesFilter };
        const sub = await mail.subscribe(input, root);
        assert.deepEqual(await mail.subscribe(input, root), sub);
        await assert.rejects(mail.subscribe({ sourceId: source.id, filter: { rules: eventRules, exclude_actors: ["other"] } }, root), /subscription_filter_mismatch/);
        const retiredRule = { types: ["github.issue.opened"] } as unknown as { type: string };
        await assert.rejects(mail.subscribe({ sourceId: source.id, filter: { rules: [retiredRule], exclude_actors: ["blocked"] } }, root));
        return sub.subscriptionId;
      } finally { mail.release(); }
    }, context);
    const mailPersisted = await api("GET", `/api/v1/subscriptions/${mailRulesId}`);
    assert.deepEqual(mailPersisted.filter, explicitRulesFilter);
    await api("DELETE", `/api/v1/subscriptions/${mailRulesId}`);

    // Session-panel isolation: another consumer's subscription fails read, toggle and remove exactly like a missing id.
    const otherConsumer = await api("POST", "/api/v1/consumers", { name: "pi-roam-other-session" });
    const otherFilter = { types: ["github.issue.opened"], exclude_actors: ["other"] };
    const otherSub = await api("POST", "/api/v1/subscriptions", { consumer_id: otherConsumer.id, source_id: source.id, filter: otherFilter });
    const listedOwn = await routines.list({}, context);
    assert.deepEqual(listedOwn.items.map((item: any) => item.subscriptionId), [watchSub.id], "session panel lists only its own subscription");
    const missingSubId = randomUUID();
    const isolationErrors: Record<string, string> = {};
    for (const [label, id] of [["foreign", otherSub.id], ["missing", missingSubId]] as const) {
      const attempts: [string, () => Promise<unknown>][] = [
        ["detail", () => routines.detail({ subscriptionId: id }, context)],
        ["setEnabled", () => routines.setEnabled({ subscriptionId: id, enabled: false }, context)],
        ["remove", () => routines.remove({ subscriptionId: id }, context)],
      ];
      for (const [op, run] of attempts) {
        try { await run(); isolationErrors[`${op}-${label}`] = "unexpected"; }
        catch (error) { isolationErrors[`${op}-${label}`] = String((error as Error)?.message ?? error); }
      }
    }
    for (const op of ["detail", "setEnabled", "remove"]) {
      assert.notEqual(isolationErrors[`${op}-foreign`], "unexpected", `${op} foreign must fail`);
      assert.notEqual(isolationErrors[`${op}-missing`], "unexpected", `${op} missing must fail`);
      assert.equal(isolationErrors[`${op}-foreign`], isolationErrors[`${op}-missing`], `${op} foreign and missing errors must be identical`);
    }
    const otherAfter = await api("GET", `/api/v1/subscriptions/${otherSub.id}`);
    assert.equal(otherAfter.enabled, true);
    assert.deepEqual(otherAfter.filter, otherFilter);
    await api("DELETE", `/api/v1/subscriptions/${otherSub.id}`);

    // Open the session's main conversation BEFORE sending webhooks so the proxy proves commit happens strictly before ACK.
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
    const conversation = await client.get(AgentConversation, { session: h.session as SessionId, conversation: main }, context);
    conv = conversation;
    const eventTranscriptEntries = (targetEventId: string): string[] => {
      const view = conversation.view?.value as { entries?: Array<{ data?: any; model?: Array<{ role?: string; content?: unknown }> }> } | null | undefined;
      const matched: string[] = [];
      for (const entry of view?.entries ?? []) {
        const first = entry.model?.[0];
        if (first?.role !== "user") continue;
        const text = (Array.isArray(first.content) ? first.content as Array<{ text?: string }> : []).map((p) => p.text ?? "").join("\n");
        if (text.includes(`Event ID: ${targetEventId}`) && entry.data?.author?.plugin === "event.center" && entry.data?.author?.name === "Event Center") matched.push(text);
      }
      return matched;
    };
    const commitBeforeAck = new Map<string, boolean>();
    proxyStats.beforeAck = async (deliveryId) => {
      const d = await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}`);
      const row = d.items?.find((x: any) => x.id === deliveryId);
      const evId = row?.event_id as string | undefined;
      if (evId) {
        // Check synchronously at the instant POST /ack arrives at the proxy, BEFORE forwarding to Go.
        const committed = eventTranscriptEntries(evId).length > 0;
        commitBeforeAck.set(evId, committed);
        console.log(`[order] event=${evId} committed_in_session_before_ack=${committed}`);
        assert.equal(committed, true, `expected event ${evId} to be committed in Pi session BEFORE POST /ack was forwarded`);
      }
    };

    const sendSignedWebhook = async (eventName: string, payloadValue: unknown) => {
      const payload = JSON.stringify(payloadValue);
      const signature = "sha256=" + createHmac("sha256", signingSecret).update(payload).digest("hex");
      const hookPostUrl = webhook.url.replace(baseUrl, goUrl);
      const webhookSentAt = Date.now();
      const res = await fetch(hookPostUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-GitHub-Event": eventName, "X-GitHub-Delivery": randomUUID(), "X-Hub-Signature-256": signature },
        body: payload,
      });
      const accepted = await res.json();
      return { status: res.status, accepted, webhookSentAt };
    };

    const consumersBaseline = await consumersOf();

    // 4) Close MCP completely, then deliver webhook #1: the plugin wakes the session and ACKs without any MCP client.
    const mcp1CallsAtClose = mcp1.calls;
    mcp1.close();
    assert.equal(mcp1.closed, true);
    await assert.rejects(mcp1.call("list_sources", {}), /closed/i);
    assert.equal(mcp1.calls, mcp1CallsAtClose, "closed MCP client sends no requests");

    h.respond([fauxAssistantMessage([fauxText("Noted the first issue.")])]);
    const first = await sendSignedWebhook("issues", {
      action: "opened",
      issue: { number: 42, title: "Real Go to Pi issue", html_url: "https://github.com/acme/real/issues/42", user: { login: "alice" }, labels: [] },
      repository: { full_name: "acme/real" },
    });
    assert.equal(first.status, 202, JSON.stringify(first.accepted));
    assert.equal(first.accepted.status, "accepted");
    const eventId = first.accepted.event_id as string;
    assert.ok(eventId);

    const acked = await waitFor(async () => {
      const list = await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}&status=acknowledged`);
      const row = list.items?.find((d: any) => d.event_id === eventId);
      return row ? row : undefined;
    }, "delivery acknowledged by Go server after MCP closed", 30000);
    assert.equal(acked.status, "acknowledged");
    assert.ok(acked.acked_at);
    assert.equal(commitBeforeAck.get(eventId), true, "webhook #1 must commit in Pi session strictly before ACK");
    assert.equal(mcp1.calls, mcp1CallsAtClose, "delivery and ACK required no MCP traffic");
    console.log(`[latency] webhook_to_last_claim_ms=${Math.max(0, proxyStats.lastClaimAt - first.webhookSentAt)} claims_for_first=${proxyStats.claims - claimsIdleEnd}`);

    // 5) Reconnect a fresh independent MCP client: the same resources exist, with no new Consumer or subscription.
    const mcp2 = await openMcp();
    const consumersAfterReconnect = await consumersOf();
    assert.deepEqual(consumersAfterReconnect.map((c: any) => c.id).sort(), consumersBaseline.map((c: any) => c.id).sort(), "MCP reconnect creates no Consumer");
    assert.equal(consumersAfterReconnect.filter((c: any) => c.name === `pi-roam-${h!.session}`).length, 1, "exactly one session consumer");
    const subsAfterReconnect = await api("GET", `/api/v1/subscriptions?consumer_id=${sessionConsumer.id}`);
    assert.deepEqual(subsAfterReconnect.items.map((s: any) => s.id), [watchSub.id], "MCP reconnect creates no subscription");
    const detailEvent1 = await toolOK(mcp2, "get_event", { event_id: eventId });
    assert.equal(detailEvent1.id, eventId);
    assert.equal(detailEvent1.type, "github.issue.opened");
    const sessionDeliveries1 = await toolOK(mcp2, "list_deliveries", { subscription_id: watchSub.id, event_id: eventId });
    assert.deepEqual(sessionDeliveries1.items.map((row: any) => row.id), [acked.id]);
    assert.equal(sessionDeliveries1.items[0].status, "acknowledged");
    assert.equal(sessionDeliveries1.items[0].consumer_id, sessionConsumer.id);

    // Real preview round trip against Go: an owned rules subscription and a candidate source filter use native
    // preview semantics without changing the filter or adding deliveries.
    const deliveriesBeforePreview = (await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}`)).items?.length ?? 0;
    const previewOwned = await toolOK(mcp2, "preview_subscription", { subscription_id: watchSub.id, event_id: eventId });
    assert.equal(previewOwned.sample_size, 1);
    assert.equal(previewOwned.matched_count, 1);
    assert.equal(previewOwned.items.length, 1);
    assert.equal(previewOwned.items[0].event_id, eventId);
    assert.equal(previewOwned.items[0].type, "github.issue.opened");
    assert.equal(previewOwned.items[0].matched, true);
    assert.deepEqual(previewOwned.items[0].reasons, []);
    const previewCandidate = await toolOK(mcp2, "preview_subscription", { source_id: source.id, filter: { types: ["github.pull_request.*"] }, event_id: eventId });
    assert.equal(previewCandidate.sample_size, 1);
    assert.equal(previewCandidate.matched_count, 0);
    assert.equal(previewCandidate.items.length, 1);
    assert.equal(previewCandidate.items[0].event_id, eventId);
    assert.equal(previewCandidate.items[0].matched, false);
    assert.ok(previewCandidate.items[0].reasons.includes("type"), JSON.stringify(previewCandidate));
    const deliveriesAfterPreview = (await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}`)).items?.length ?? 0;
    assert.equal(deliveriesAfterPreview, deliveriesBeforePreview, "preview never adds deliveries");
    const afterPreview = await api("GET", `/api/v1/subscriptions/${watchSub.id}`);
    assert.deepEqual(afterPreview.filter, { exclude_actors: ["blocked"], rules: eventRules });
    assert.equal(afterPreview.enabled, true);
    assert.equal(afterPreview.scope_mode, "current");

    // Session ACK does not settle the board delivery. A NACK transfers it to a fresh lease.
    await t.host.root(async (root) => {
      const boardProvider = await root.get(EventCenterProvider, { plugin: "myroam.kanban" });
      const other = await root.get(EventCenterProvider, { plugin: "example.mail" });
      try {
        const claim = () => waitFor(async () => (await boardProvider.claim({ limit: 1, waitSeconds: 1 }, root)).items[0], "provider claim");
        const firstClaim = await claim();
        assert.equal(firstClaim.event.id, eventId);
        assert.equal(firstClaim.event.type, "github.issue.opened");
        const lease = { deliveryId: firstClaim.deliveryId, leaseToken: firstClaim.leaseToken };
        await assert.rejects(other.ack(lease, root));
        assert.equal((await boardProvider.nack({ ...lease, error: "retry" }, root)).status, "retry");
        const retry = await claim();
        assert.equal(retry.deliveryId, firstClaim.deliveryId);
        assert.notEqual(retry.leaseToken, firstClaim.leaseToken);
        await assert.rejects(boardProvider.ack(lease, root));
        assert.equal((await boardProvider.ack({ deliveryId: retry.deliveryId, leaseToken: retry.leaseToken }, root)).status, "acknowledged");
      } finally { boardProvider.release(); other.release(); }
    }, context);
    const confirmedBoard = await api("GET", `/api/v1/deliveries?subscription_id=${boardSubscription}&status=acknowledged`);
    assert.ok(confirmedBoard.items?.some((d: any) => d.event_id === eventId));
    const boardDeliveries1 = await toolOK(mcp2, "list_deliveries", { subscription_id: boardSubscription, event_id: eventId });
    assert.equal(boardDeliveries1.items.length, 1);
    assert.equal(boardDeliveries1.items[0].status, "acknowledged");
    assert.equal(boardDeliveries1.items[0].consumer_id, boardConsumerId);
    assert.notEqual(boardDeliveries1.items[0].consumer_id, sessionConsumer.id, "two consumers each own their delivery of the same event");
    const totalDeliveriesForEvent1 = sessionDeliveries1.items.length + boardDeliveries1.items.length;
    assert.equal(totalDeliveriesForEvent1, 2, "reconnect observes both deliveries for the same event");

    // 6) Disconnect the plugin (proxy drops its stream and rejects delivery traffic) while MCP management keeps working.
    const streamsBeforeOffline = proxyStats.streamOpens;
    const acksBeforeOffline = proxyStats.acks;
    proxyStats.pluginPaused = true;
    proxyStats.dropStreams();
    await waitFor(() => (proxyStats.streamRejected > 0 ? true : undefined), "plugin SSE reconnect rejected while disconnected", 15000);
    proxyStats.dropStreams();

    h.respond([fauxAssistantMessage([fauxText("Noted the recovered issue.")])]);
    const second = await sendSignedWebhook("issues", {
      action: "opened",
      issue: { number: 43, title: "Recovered after disconnect issue", html_url: "https://github.com/acme/real/issues/43", user: { login: "bob" }, labels: [] },
      repository: { full_name: "acme/real" },
    });
    assert.equal(second.status, 202, JSON.stringify(second.accepted));
    const eventId2 = second.accepted.event_id as string;
    assert.ok(eventId2);
    const pendingBacklog = await waitFor(async () => {
      const list = await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}&event_id=${eventId2}`);
      return list.items?.length ? list.items[0] : undefined;
    }, "delivery created while plugin is disconnected");
    await sleep(500);
    const stillPending = (await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}&event_id=${eventId2}`)).items[0];
    assert.notEqual(stillPending.status, "acknowledged", "plugin cannot ACK while disconnected");
    assert.equal(eventTranscriptEntries(eventId2).length, 0, "disconnected plugin injects nothing into the session");
    assert.equal(pendingBacklog.id, stillPending.id);

    // MCP management remains fully available with the plugin disconnected: reads, preview and idempotent create.
    const offlineEvent = await toolOK(mcp2, "get_event", { event_id: eventId2 });
    assert.equal(offlineEvent.id, eventId2);
    assert.equal(offlineEvent.type, "github.issue.opened");
    const offlineEvents = await toolOK(mcp2, "list_events", { source_id: source.id, type: "github.issue.opened" });
    assert.ok(offlineEvents.items.some((e: any) => e.id === eventId), "list_events includes event #1");
    assert.ok(offlineEvents.items.some((e: any) => e.id === eventId2), "list_events includes the queued event #2");
    const offlineDeliveries = await toolOK(mcp2, "list_deliveries", { subscription_id: watchSub.id, event_id: eventId2 });
    assert.equal(offlineDeliveries.items.length, 1);
    assert.notEqual(offlineDeliveries.items[0].status, "acknowledged");
    const offlinePreview = await toolOK(mcp2, "preview_subscription", { subscription_id: watchSub.id, event_id: eventId2 });
    assert.equal(offlinePreview.matched_count, 1);
    const offlineConsumer = await toolOK(mcp2, "get_consumer", { consumer_id: sessionConsumer.id });
    assert.equal(offlineConsumer.status, "active");
    const offlineEnsured = await toolOK(mcp2, "manage_subscription", {
      action: "create",
      consumer_id: sessionConsumer.id,
      source_id: source.id,
      filter: explicitRulesFilter,
    });
    assert.equal(offlineEnsured.changed, false);
    assert.ok(!offlineEnsured.pending_repair);
    assert.equal(offlineEnsured.subscription.id, watchSub.id);
    assert.equal((await consumersOf()).length, consumersBaseline.length, "offline management creates no Consumer");

    // 7) Restore the plugin: SSE reconnects, claims the backlog, commits before ACK, retries one injected ACK 503.
    proxyStats.failNextAckOnce = true;
    const ackRejectedBefore = proxyStats.ackRejected;
    proxyStats.pluginPaused = false;
    const acked2 = await waitFor(async () => {
      const list = await api("GET", `/api/v1/deliveries?subscription_id=${watchSub.id}&status=acknowledged`);
      const row = list.items?.find((d: any) => d.event_id === eventId2);
      return row ? row : undefined;
    }, "delivery #2 acknowledged after plugin reconnect and ACK retry", 30000);
    assert.equal(acked2.status, "acknowledged");
    assert.ok(acked2.acked_at);
    assert.equal(commitBeforeAck.get(eventId2), true, "webhook #2 must commit in Pi session strictly before ACK");
    assert.ok(proxyStats.streamOpens > streamsBeforeOffline, "expected SSE reconnect after the plugin is restored");
    assert.ok(proxyStats.acks - acksBeforeOffline >= 2, "expected retried ACK after injected 503");
    assert.equal(proxyStats.ackRejected, ackRejectedBefore, "no ACK reached the paused proxy; recovery ACK was retried after restore");

    const inputText2 = eventTranscriptEntries(eventId2);
    assert.equal(inputText2.length, 1, "recovered event delivered exactly once");
    assert.match(inputText2[0]!, /untrusted data/);
    assert.match(inputText2[0]!, /github\.issue\.opened/);
    assert.match(inputText2[0]!, /Recovered after disconnect issue/);
    const inputText1 = eventTranscriptEntries(eventId);
    assert.equal(inputText1.length, 1, "first event delivered exactly once");
    assert.match(inputText1[0]!, /untrusted data/);
    assert.match(inputText1[0]!, /github\.issue\.opened/);
    assert.match(inputText1[0]!, /Real Go to Pi issue/);

    // Targeted replay through MCP is idempotent, does not duplicate the notification, and requires no new resources.
    const target = { subscription_id: watchSub.id, event_id: eventId2 };
    const detailEvent2 = await toolOK(mcp2, "get_event", { event_id: eventId2 });
    assert.equal(detailEvent2.type, "github.issue.opened");
    const deliveries2 = await toolOK(mcp2, "list_deliveries", target);
    assert.deepEqual(deliveries2.items.map((row: { id: string }) => row.id), [acked2.id]);
    assert.equal(deliveries2.items[0].status, "acknowledged");
    assert.ok(!("lease_token" in deliveries2.items[0]), "list_deliveries never returns lease tokens");
    assert.ok(deliveries2.items[0].last_error == null, "safe delivery summary has no raw error");
    const replayArgs = { ...target, idempotency_key: randomUUID() };
    const replayed = await toolOK(mcp2, "replay_event", replayArgs);
    assert.equal(replayed.id, acked2.id);
    assert.equal(replayed.status, "pending");
    assert.deepEqual(await toolOK(mcp2, "replay_event", replayArgs), replayed);
    await waitFor(async () => {
      const rows = await api("GET", `/api/v1/deliveries?subscription_id=${target.subscription_id}&event_id=${eventId2}`);
      return rows.items.find((row: any) => row.status === "acknowledged" && row.acked_at !== acked2.acked_at);
    }, "replayed delivery acknowledged again", 30000);
    await sleep(300);
    assert.equal(eventTranscriptEntries(eventId2).length, 1, "replayed delivery does not notify the session twice");

    // Inspect the real subscription through the plugin's session panel after recovery.
    const { items: routineItems } = await routines.list({}, context);
    assert.deepEqual(routineItems.map((item: any) => item.subscriptionId), [watchSub.id]);
    const routineKey = { subscriptionId: watchSub.id };
    const checked = await routines.check(routineKey, context);
    assert.equal(checked.status, "unknown", "plugin no longer checks GitHub upstream and does not claim verified/missing");
    assert.deepEqual(checked.events, []);
    assert.equal(githubCanary.requests, 0, "no outbound GitHub request was made: " + githubCanary.paths.join(", "));
    const detail = await routines.detail(routineKey, context);
    assert.equal(detail.routine.repository, "acme/real");
    assert.equal(detail.routine.consumerId, sessionConsumer.id);
    assert.ok(detail.deliveries.some((row: any) => row.id === acked2.id && row.type === "github.issue.opened" && row.deliveredAt));
    await routines.setEnabled({ ...routineKey, enabled: false }, context);
    assert.equal((await routines.detail(routineKey, context)).routine.enabled, false);
    await routines.remove(routineKey, context);
    assert.deepEqual((await routines.list({}, context)).items, []);

    // Final resource and isolation accounting: no extra Consumer, one subscription per owner, shared source untouched.
    const finalConsumers = await consumersOf();
    assert.deepEqual(finalConsumers.map((c: any) => c.id).sort(), consumersBaseline.map((c: any) => c.id).sort(), "no extra Consumer was created");
    assert.equal(finalConsumers.filter((c: any) => c.name === `pi-roam-${h!.session}`).length, 1, "plugin-bound Consumer is reused");
    const finalSubs = await api("GET", `/api/v1/subscriptions?consumer_id=${sessionConsumer.id}`);
    assert.deepEqual(finalSubs.items, [], "removing the routine deletes only the session subscription");
    assert.equal((await api("GET", `/api/v1/subscriptions/${boardSubscription}`)).enabled, true);
    assert.equal((await api("GET", `/api/v1/subscriptions?consumer_id=${boardConsumerId}`)).items.some((s: any) => s.id === boardSubscription), true);
    assert.equal((await api("GET", `/api/v1/sources/${source.id}`)).source.status, "active");
    assert.equal(githubCanary.requests, 0, "no outbound GitHub request was made: " + githubCanary.paths.join(", "));
  } finally {
    proxyStats.beforeAck = undefined;
    for (const mcp of openMcpClients) mcp.close();
    routines?.release?.();
    conv?.release();
    await h?.close(context).catch(() => {});
    await t?.close(context).catch(() => {});
    if (goProcess) await waitExit(goProcess);
    if (dockerStarted) {
      try { execFileSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 30000 }); } catch {}
    }
    await new Promise<void>((resolve) => githubCanaryServer.close(() => resolve()));
    for (const sock of [...proxyStats.sockets]) sock.destroy();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    for (const key of ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_WAIT_SECONDS", "EVENT_CENTER_POLL_INTERVAL_MS", "EVENT_CENTER_LIMIT", "EVENT_CENTER_SESSION"]) {
      if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});
