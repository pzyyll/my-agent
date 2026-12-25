import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
// The main agent's Agent Hub tools through the real worker harness: native switches, main-scope installation, the
// broker deriving session and room from the authenticated worker caller, Hub errors and thread ids kept, wait/push
// deduplication, and blackboard and claim operations. Red cases (a disabled session, a person calling the broker, a
// forged room) are refused.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { normalizeRoomId } from "@agent-hub/core";
import {
  isChordError,
  ThingsList,
  type Ctx,
  type PiRoamPrincipal,
  type SessionId,
} from "@earendil-works/pi-roam/v1";
import { HubToolsKind } from "../contract.ts";
import {
  testServer,
  testHarness,
  builtInPlugin,
  thingsStore,
  owner,
  TEST_MODEL_PROVIDER,
  type PagePerson,
  type TestServer,
  type TestHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import type { DaemonHandle } from "../../hub-daemon/src/index.ts";
import { RoamHubBridge } from "../bridge.ts";
import { waitInbox } from "../broker.ts";
import { HubBroker } from "../contract.ts";
import {
  configureSession,
  context,
  hubApi,
  removeDir,
  ROOT,
  settle,
  startTestHub,
  tempDir,
  thisDevice,
  waitFor,
} from "./support.ts";

let t: TestServer;
let daemon: DaemonHandle;
let hubHome: string;
let boss: PagePerson;
let store: Awaited<ReturnType<typeof thingsStore>>;
let deviceId: string;
const dirs: string[] = [];

before(async () => {
  hubHome = tempDir("roam-hub-home-");
  daemon = await startTestHub(hubHome);
  t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
  boss = await owner(t, context);
  store = await thingsStore(t.host, context);
  deviceId = await thisDevice(t);
});

after(async () => {
  await t?.close(context);
  await daemon?.close();
  removeDir(hubHome);
  for (const dir of dirs) removeDir(dir);
});

const NS = "agent__hub__roam__tools";

function workspaceDir(): string {
  const dir = tempDir("roam-hub-ws-");
  dirs.push(dir);
  return dir;
}

async function onlineInRoom(room: string, agentId: string): Promise<boolean> {
  const agent = (await hubApi(daemon).listAgents(room)).find((each) => each.agentId === agentId);
  return agent !== undefined && agent.status !== "offline";
}

/** A test harness session in a local folder, optionally enabled, waiting for its Hub registration. */
async function setup(options: { readonly enabled?: boolean } = {}) {
  const dir = workspaceDir();
  const h = await testHarness(
    t,
    {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: deviceId as never, folder: dir as never },
    },
    context,
  );
  const room = normalizeRoomId(dir);
  const agentId = `pi-roam-${h.session}`;
  const enabled = options.enabled ?? true;
  await configureSession(t, boss, h.session, { enabled, keepListening: enabled });
  if (enabled)
    await waitFor(
      async () => ((await onlineInRoom(room, agentId)) ? true : undefined),
      "tool test session registration",
    );
  return { h, room, agentId, dir };
}

/** Runs one code-mode script in the harness's main conversation and returns the JSON value it `return`s. */
async function runScript(
  h: TestHarness,
  code: string,
): Promise<{ readonly value?: unknown; readonly text: string; readonly isError: boolean }> {
  const wrapped = `try { ${code} } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`;
  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode", { code: wrapped })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Done.")]),
  ]);
  const settled = await h.ask("Run the Agent Hub script.", context);
  assert.equal(settled.status, "done");
  const result = h.results().at(-1);
  assert.ok(result !== undefined, "a tool result came back");
  const at = result.text.indexOf("Output:\n");
  if (at < 0) return { text: result.text, isError: result.isError };
  const json = result.text.slice(at + "Output:\n".length).trim();
  try {
    return { value: JSON.parse(json), text: result.text, isError: result.isError };
  } catch {
    return { text: result.text, isError: result.isError };
  }
}

function errorOf(run: { readonly value?: unknown; readonly text: string }): string {
  const value = run.value as { error?: unknown } | undefined;
  assert.ok(
    value !== undefined && typeof value.error === "string",
    `script returned an error object: ${run.text}`,
  );
  return value.error as string;
}

/** The seeded Agent Hub tools thing in Pi. */
async function seedThing(): Promise<string> {
  return await t.host.root(async (root) => {
    const listed = await root.get(ThingsList, {
      workspace: store.pi,
      kind: HubToolsKind.name,
      from: "",
    });
    try {
      const watch = await listed.list.watch(root);
      const rows = watch.value.rows;
      await watch.stop();
      const row = rows.find((each) => each.kind === HubToolsKind.name && !each.hidden);
      assert.ok(row !== undefined, "the Agent Hub tools thing is seeded in Pi");
      return row.thing as string;
    } finally {
      listed.release();
    }
  }, context);
}

test("list_agents shows the caller's room, and a native switch removes one tool from the next request", async () => {
  const { h, room, agentId } = await setup();
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-peer", room, name: "dsh", title: "Peer One", harness: "dsh" });
  await api.register({ agentId: "pi-cli-123", room, name: "pi-cli", harness: "pi" });
  try {
    const listed = await runScript(h, `return await tools.${NS}__list_agents({});`);
    const value = listed.value as {
      self: { agentId: string; room: string };
      agents: { agentId: string }[];
    };
    assert.equal(value.self.agentId, agentId);
    assert.equal(value.self.room, room);
    const ids = value.agents.map((agent) => agent.agentId);
    assert.ok(ids.includes(agentId));
    assert.ok(ids.includes("dsh-peer"));
    assert.ok(ids.includes("pi-cli-123"));

    // Owner switches the send tool off with the kind's Edit tick: the next request lacks it.
    const seed = await seedThing();
    const ownerClient = await t.client(boss, context);
    const toolsThing = await ownerClient.get(
      HubToolsKind.contract,
      { workspace: store.pi, thing: seed as never },
      context,
    );
    try {
      await toolsThing.switchTool!({ tool: "send", on: false }, context);
    } finally {
      toolsThing.release();
    }
    try {
      const switched = await runScript(
        h,
        `let send = "present"; try { send = typeof tools.${NS}__send; } catch { send = "missing"; } return { send, list: typeof tools.${NS}__list_agents };`,
      );
      assert.deepEqual(switched.value, { send: "missing", list: "function" });
    } finally {
      const again = await t.client(boss, context);
      const ref = await again.get(
        HubToolsKind.contract,
        { workspace: store.pi, thing: seed as never },
        context,
      );
      try {
        await ref.switchTool!({ tool: "send", on: true }, context);
      } finally {
        ref.release();
      }
    }
    const restored = await runScript(h, `return { send: typeof tools.${NS}__send };`);
    assert.deepEqual(restored.value, { send: "function" });
  } finally {
    await h.close(context);
  }
});

test("send uses the caller's own room and identity, and Hub errors keep their code", async () => {
  const { h, room, agentId } = await setup();
  const api = hubApi(daemon);
  await api.register({
    agentId: "dsh-send-peer",
    room,
    name: "dsh",
    title: "Sender Target",
    harness: "dsh",
  });
  await api.register({ agentId: "dsh-offline", room, name: "dsh-off", harness: "dsh" });
  daemon.service.unregisterAgent("dsh-offline");
  try {
    const sent = await runScript(
      h,
      `return await tools.${NS}__send({ to: "dsh-send-peer", summary: "Task one", body: "Do the thing.", files: ["src/a.ts"], acceptance_criteria: "Tests pass.", kind: "task" });`,
    );
    const result = sent.value as {
      messageId: string;
      threadId: string;
      toAgentId: string;
      toName: string;
      hopCount: number;
    };
    assert.equal(result.toAgentId, "dsh-send-peer");
    assert.equal(result.hopCount, 0);
    assert.ok(result.messageId.length > 0 && result.threadId.length > 0);
    const inbox = daemon.service.listInbox("dsh-send-peer", {});
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0]!.fromAgentId, agentId);
    assert.equal(inbox[0]!.room, room);
    assert.equal(inbox[0]!.threadId, result.threadId);
    assert.deepEqual(inbox[0]!.files, ["src/a.ts"]);
    assert.equal(inbox[0]!.acceptanceCriteria, "Tests pass.");

    const offline = await runScript(
      h,
      `try { await tools.${NS}__send({ to: "dsh-offline", summary: "x", body: "y" }); return { ok: true }; } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`,
    );
    assert.match(errorOf(offline), /TARGET_OFFLINE/);

    // A forged room or sender in the arguments cannot move the message out of the caller's room or identity.
    const forged = await runScript(
      h,
      `try { return await tools.${NS}__send({ to: "dsh-send-peer", summary: "Forged", body: "Try.", room: "C:/elsewhere", fromAgentId: "someone-else" }); } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`,
    );
    void forged;
    for (const message of daemon.service.listInbox("dsh-send-peer", {})) {
      assert.equal(message.fromAgentId, agentId);
      assert.equal(message.room, room);
    }

    // A person cannot hold the worker-only broker.
    const client = await t.client(boss, context);
    await assert.rejects(
      () => client.get(HubBroker, {}, context),
      (error: unknown) =>
        isChordError(error, "forbidden") || (error as { code?: string }).code === "forbidden",
    );
  } finally {
    await configureSession(t, boss, h.session, { enabled: false });
    await h.close(context);
  }
});

test("a disabled session's Agent Hub tools are refused", async () => {
  const { h } = await setup({ enabled: false });
  try {
    const run = await runScript(
      h,
      `try { await tools.${NS}__list_agents({}); return { ok: true }; } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`,
    );
    assert.match(errorOf(run), /Agent Hub is not enabled for this session/);
  } finally {
    await h.close(context);
  }
});

test("reply answers the thread's other party in the same thread and keeps Hub errors", async () => {
  const { h, agentId, room } = await setup();
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-reply-peer", room, name: "dsh", harness: "dsh" });
  try {
    const run = await runScript(
      h,
      `const sent = await tools.${NS}__send({ to: "dsh-reply-peer", summary: "Question", body: "Q?" }); ` +
        `const replied = await tools.${NS}__reply({ thread_id: sent.threadId, summary: "Follow-up", body: "More." }); ` +
        `return { sent, replied };`,
    );
    const value = run.value as {
      sent: { threadId: string; toAgentId: string; hopCount: number };
      replied: { threadId: string; toAgentId: string; hopCount: number };
    };
    assert.equal(value.replied.threadId, value.sent.threadId);
    assert.equal(value.replied.toAgentId, "dsh-reply-peer");
    assert.equal(value.replied.hopCount, 1);
    const inbox = daemon.service.listInbox("dsh-reply-peer", {});
    assert.equal(inbox.length, 2);
    assert.equal(inbox[1]!.threadId, value.sent.threadId);
    assert.equal(inbox[1]!.body, "More.");
    assert.equal(inbox[1]!.kind, "reply");
    assert.equal(inbox[1]!.fromAgentId, agentId);

    const missing = await runScript(
      h,
      `try { await tools.${NS}__reply({ thread_id: "thr-missing", summary: "x", body: "y" }); return { ok: true }; } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`,
    );
    assert.match(errorOf(missing), /THREAD_NOT_FOUND/);
  } finally {
    await configureSession(t, boss, h.session, { enabled: false });
    await h.close(context);
  }
});

test("rename updates the Hub profile and stands until the workspace title changes", async () => {
  const { h, room, agentId } = await setup();
  try {
    const run = await runScript(
      h,
      `return await tools.${NS}__rename({ name: "reviewer", title: "Renamer" });`,
    );
    const value = run.value as { agent: { name: string; title?: string; agentId: string } };
    assert.equal(value.agent.agentId, agentId);
    assert.equal(value.agent.name, "reviewer");
    assert.equal(value.agent.title, "Renamer");
    const listed = (await hubApi(daemon).listAgents(room)).find(
      (agent) => agent.agentId === agentId,
    );
    assert.equal(listed?.name, "reviewer");
    assert.equal(listed?.title, "Renamer");
    // Reconcile polling does not push the unchanged workspace title back over the Hub rename.
    await settle(700);
    assert.equal(
      (await hubApi(daemon).listAgents(room)).find((agent) => agent.agentId === agentId)?.title,
      "Renamer",
    );
    const empty = await runScript(
      h,
      `try { await tools.${NS}__rename({}); return { ok: true }; } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`,
    );
    assert.match(errorOf(empty), /provide at least one of name or title/);
  } finally {
    await configureSession(t, boss, h.session, { enabled: false });
    await h.close(context);
  }
});

test("wait returns no messages when the inbox is empty", async () => {
  const { h } = await setup();
  try {
    const run = await runScript(h, `return await tools.${NS}__wait({ wait_ms: 0 });`);
    assert.deepEqual(run.value, { messages: [] });
  } finally {
    await configureSession(t, boss, h.session, { enabled: false });
    await h.close(context);
  }
});

test("a wait and a WebSocket push racing for one message deliver it once", async () => {
  const dir = workspaceDir();
  const room = normalizeRoomId(dir);
  const session = "race-session" as SessionId;
  const agentId = `pi-roam-${session}`;
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-race", room, name: "dsh", harness: "dsh" });
  const calls: unknown[] = [];
  const control = {
    async send(input: unknown) {
      calls.push(input);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return null;
    },
  };
  const runtime = {
    value: {
      host: {
        async root(fn: (root: { get: () => Promise<typeof control> }) => Promise<void>) {
          await fn({ get: async () => control });
        },
      },
    },
  };
  const bridge = new RoamHubBridge({ warn: () => {} });
  bridge.attachRuntime(runtime as never);
  try {
    await bridge.ensureBinding(session, { room, title: "Race" });
    const sent = await api.send({
      fromAgentId: "dsh-race",
      room,
      to: agentId,
      summary: "Race",
      body: "Body.",
    });
    // Both paths claim the same unacknowledged message: WebSocket push and the tool's long poll.
    const waited = await waitInbox(
      { bridge, session },
      { wait_ms: 1000 },
      context as unknown as Ctx<PiRoamPrincipal>,
    );
    await waitFor(async () => {
      const messages = daemon.service.listInbox(agentId, {});
      return messages.every((message) => message.ackedAt !== undefined) ? true : undefined;
    }, "acknowledgement of the raced message");
    assert.equal(calls.length, 1);
    assert.equal((calls[0] as { requestId: string }).requestId, sent.messageId);
    assert.ok(waited.messages.some((message) => message.messageId === sent.messageId));
    assert.equal(calls.length, 1);
  } finally {
    await bridge.dispose();
  }
});

test("blackboard patches and reads the room's shared board", async () => {
  const { h } = await setup();
  try {
    const run = await runScript(
      h,
      `const patched = await tools.${NS}__blackboard({ action: "patch", goal: "Ship it", decisions: ["Use SQLite"], active_files: ["src/a.ts"], verification: "tests pass", notes: "note one" }); ` +
        `const got = await tools.${NS}__blackboard({ action: "get" }); ` +
        `return { patched, got };`,
    );
    const value = run.value as {
      patched: {
        blackboard: {
          goal?: string;
          decisions: string[];
          activeFiles: string[];
          verification?: string;
          notes: string;
        };
      };
      got: {
        blackboard: {
          goal?: string;
          decisions: string[];
          activeFiles: string[];
          verification?: string;
          notes: string;
          updatedBy?: string;
        };
      };
    };
    assert.equal(value.got.blackboard.goal, "Ship it");
    assert.deepEqual(value.got.blackboard.decisions, ["Use SQLite"]);
    assert.ok(value.got.blackboard.activeFiles.some((file) => file.endsWith("src/a.ts")));
    assert.equal(value.got.blackboard.verification, "tests pass");
    assert.equal(value.got.blackboard.notes, "note one");
    assert.equal(value.got.blackboard.updatedBy, "pi-roam");
  } finally {
    await configureSession(t, boss, h.session, { enabled: false });
    await h.close(context);
  }
});

test("claim lists, claims, reports a conflict and releases files", async () => {
  const { h, room } = await setup();
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-claimer", room, name: "dsh", harness: "dsh" });
  // The peer claims one file through the daemon's HTTP API.
  const res = await fetch(`${daemon.baseUrl}/v1/rooms/claims`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      room,
      agentId: "dsh-claimer",
      files: ["src/b.ts"],
      reason: "peer editing",
    }),
  });
  assert.equal(res.status, 200);
  try {
    const run = await runScript(
      h,
      `const claimed = await tools.${NS}__claim({ action: "claim", files: ["src/a.ts"], reason: "my edit" }); ` +
        `let conflict = ""; try { await tools.${NS}__claim({ action: "claim", files: ["src/b.ts"] }); } catch (error) { conflict = String(error && error.message ? error.message : error); } ` +
        `const listed = await tools.${NS}__claim({ action: "list" }); ` +
        `const released = await tools.${NS}__claim({ action: "release", files: ["src/a.ts"] }); ` +
        `return { claimed, conflict, listed, released };`,
    );
    const value = run.value as {
      claimed: { claims: { agentId: string; filePath: string }[] };
      conflict: string;
      listed: { claims: { agentId: string; filePath: string }[] };
      released: { claims: { agentId: string; filePath: string }[] };
    };
    assert.ok(
      value.claimed.claims.some(
        (claim) => claim.agentId !== "dsh-claimer" && claim.filePath.endsWith("src/a.ts"),
      ),
    );
    assert.match(value.conflict, /FILE_CONFLICT/);
    assert.ok(
      value.listed.claims.some(
        (claim) => claim.agentId === "dsh-claimer" && claim.filePath.endsWith("src/b.ts"),
      ),
    );
    assert.ok(!value.released.claims.some((claim) => claim.filePath.endsWith("src/a.ts")));
    const noFiles = await runScript(
      h,
      `try { await tools.${NS}__claim({ action: "claim" }); return { ok: true }; } catch (error) { return { error: String(error && error.message ? error.message : error) }; }`,
    );
    assert.match(errorOf(noFiles), /files must be provided/);
  } finally {
    await configureSession(t, boss, h.session, { enabled: false });
    await h.close(context);
  }
});

test("a running worker registers without an open page or saved settings", async () => {
  const folder = workspaceDir();
  const h = await testHarness(
    t,
    {
      plugins: [ROOT, builtInPlugin("mentions")],
      location: { machine: deviceId as never, folder: folder as never },
    },
    context,
  );
  try {
    await store.setFacts(
      {
        row: h.session as never,
        kind: SessionWorkspace.name,
        summary: { run: "busy", busy: 1, answeredAt: 0, main: "1" },
      },
      context,
    );
    await waitFor(
      async () =>
        (await onlineInRoom(normalizeRoomId(folder), `pi-roam-${h.session}`)) || undefined,
      "running worker registration",
    );
  } finally {
    await h.close(context);
  }
});
