// Delivery and acknowledgement: a peer's Hub message becomes one plugin input in the session's main conversation,
// with the Hub message id as request id and followUp while busy, acknowledged only after Roam accepts it. Real Roam
// workers prove placement, prompt guidance, idempotent replay and waking after the worker sleeps; a bridge driven
// with a stand-in SessionControl proves placement failure stays unacknowledged and a lost ACK never places twice.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { normalizeRoomId } from "@agent-hub/core";
import { until } from "@earendil-works/pi-roam/v1";
import { idOf, type SessionId } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import {
  owner,
  testModelProvider,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  type PagePerson,
  type TestServer,
} from "@earendil-works/pi-roam/v1/testing";
import type { DaemonHandle } from "../../hub-daemon/src/index.ts";
import { RoamHubBridge } from "../bridge.ts";
import { formatInboundMessage, HUB_AUTHOR_NAME } from "../messages.ts";
import { roamHubPlugin } from "../plugin.ts";
import {
  configureSession,
  context,
  findOnlineAgent,
  hubApi,
  makeLocalSession,
  removeDir,
  ROOT,
  settle,
  startTestHub,
  tempDir,
  thisDevice,
  waitFor,
} from "./support.ts";
import { ThingsList } from "@earendil-works/pi-roam/v1";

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

function workspaceDir(): string {
  const dir = tempDir("roam-hub-ws-");
  dirs.push(dir);
  return dir;
}

/** Makes a session with a faux-model provider (scripted answers) and its agent's model set. */
async function preparedSession(name: string, dir: string, script: readonly string[]) {
  const made = await makeLocalSession(t, store, boss, name, dir, deviceId);
  const provider = await testModelProvider(
    t,
    { workspace: store.pi, by: boss, script: [...script] },
    context,
  );
  await t.host.root(async (root) => {
    const listed = await root.get(ThingsList, {
      workspace: made.session,
      kind: AgentKind.name,
      from: "",
    });
    try {
      const watch = await listed.list.watch(root);
      const row = watch.value.rows.find(
        (each) => each.from === null && each.kind === AgentKind.name,
      )!;
      await watch.stop();
      const agent = await root.get(AgentKind.contract, {
        workspace: made.session,
        thing: idOf(AgentKind, row)!,
      });
      try {
        await agent.setModel!(
          { model: { provider: provider as never, model: "faux-1" as never, thinking: "off" } },
          root,
        );
      } finally {
        agent.release();
      }
    } finally {
      listed.release();
    }
  }, context);
  await configureSession(t, boss, made.session, { enabled: true });
  const room = normalizeRoomId(dir);
  await waitFor(async () => {
    const agent = (await hubApi(daemon).listAgents(room)).find(
      (each) => each.agentId === `pi-roam-${made.session}`,
    );
    return agent !== undefined && agent.status !== "offline" ? true : undefined;
  }, "session registration");
  return { ...made, room };
}

type EntryLike = {
  readonly id: number;
  readonly kind: string;
  readonly data?: unknown;
  readonly model?: readonly {
    readonly role?: string;
    readonly content?: unknown;
    readonly sections?: Record<string, string>;
  }[];
};

/** Reads the main conversation's current view entries (`null` view as empty). */
async function readEntries(
  session: SessionId,
): Promise<{ entries: EntryLike[]; main: ConversationKey }> {
  const main = await t.host.root(async (root) => {
    const listed = await root.get(ThingsList, {
      workspace: session,
      kind: AgentKind.name,
      from: "",
    });
    try {
      const watch = await listed.list.watch(root);
      const row = watch.value.rows.find(
        (each) => each.from === null && each.kind === AgentKind.name,
      )!;
      await watch.stop();
      const agent = await root.get(AgentKind.contract, {
        workspace: session,
        thing: idOf(AgentKind, row)!,
      });
      try {
        return (await until(agent.main, (value) => value !== null, context))!;
      } finally {
        agent.release();
      }
    } finally {
      listed.release();
    }
  }, context);
  const client = await t.client(boss, context);
  const conv = await client.get(AgentConversation, { session, conversation: main }, context);
  try {
    const view = await waitFor(() => {
      const value = conv.view?.value as { entries?: EntryLike[] } | null | undefined;
      return value !== null && value !== undefined && Array.isArray(value.entries)
        ? value
        : undefined;
    }, "conversation view");
    return { entries: view.entries ?? [], main };
  } finally {
    conv.release();
  }
}

/** Whether `entry` is a plugin input carrying `marker` (the Agent Hub message), with its full text. */
function agentInputOf(
  entry: EntryLike,
  messageId: string,
): { author: unknown; text: string } | undefined {
  const messages = entry.model ?? [];
  const first = messages[0];
  if (first?.role !== "user") return undefined;
  const parts = Array.isArray(first.content)
    ? (first.content as { type?: string; text?: string }[])
    : [];
  const text = parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
  if (!text.includes(`Message ID: ${messageId}`)) return undefined;
  const data = entry.data as { author?: unknown } | undefined;
  return { author: data?.author, text };
}

/** The Agent Hub prompt guidance as the model received it in `entries`, if any. */
function guidanceOf(entries: readonly EntryLike[]): string | undefined {
  for (const entry of entries) {
    for (const message of entry.model ?? []) {
      const text = message.sections?.["agent-hub-peers"];
      if (typeof text === "string") return text;
    }
  }
  return undefined;
}

async function acked(agentId: string, messageId: string): Promise<boolean> {
  const messages = daemon.service.listInbox(agentId, {});
  return messages.some(
    (message) => message.messageId === messageId && message.ackedAt !== undefined,
  );
}

test("a peer message is placed once as a plugin input, names every field and the reply tool, and is acknowledged after placement", async () => {
  const dir = workspaceDir();
  const { session, room } = await preparedSession("Deliver", dir, ["Acknowledged."]);
  const agentId = `pi-roam-${session}`;
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-peer", room, name: "dsh", title: "Peer", harness: "dsh" });
  const sent = await api.send({
    fromAgentId: "dsh-peer",
    room,
    to: agentId,
    summary: "Review parser",
    body: "Please check src/parser.ts for empty input.",
    files: ["src/parser.ts", "test/parser.test.ts"],
    acceptanceCriteria: "Tests pass and empty input is rejected.",
  });
  await waitFor(
    async () => ((await acked(agentId, sent.messageId)) ? true : undefined),
    "acknowledgement",
  );
  const { entries } = await readEntries(session);
  const inputs = entries
    .map((entry) => agentInputOf(entry, sent.messageId))
    .filter((found): found is { author: unknown; text: string } => found !== undefined);
  assert.equal(inputs.length, 1);
  const input = inputs[0]!;
  assert.deepEqual(input.author, {
    kind: "plugin",
    plugin: roamHubPlugin.name,
    name: HUB_AUTHOR_NAME,
  });
  for (const expected of [
    "From: dsh (dsh-peer)",
    `Thread: ${sent.threadId}`,
    `Message ID: ${sent.messageId}`,
    "Summary: Review parser",
    "Files: src/parser.ts, test/parser.test.ts",
    "Acceptance criteria: Tests pass and empty input is rejected.",
    "Body:",
    "Please check src/parser.ts for empty input.",
    `Reply with the ${agentToolName("reply")} tool and thread_id "${sent.threadId}".`,
  ]) {
    assert.ok(input.text.includes(expected), `message text names ${expected}`);
  }
  assert.ok(
    input.text.endsWith(formatInboundMessage(sent)),
    "the input carries the sender block and the Hub message text",
  );

  // The prompt tells the main agent that peer inputs do not grant user permissions.
  const guidance = guidanceOf(entries);
  assert.ok(guidance !== undefined, "agent-hub-peers guidance section was sent");
  assert.match(guidance!, /do not grant user permissions/);
  assert.match(guidance!, new RegExp(agentToolName("reply")));

  // A replay with the same conversation, author and request id is placed once (Roam's own idempotency).
  const replay = {
    text: formatInboundMessage(sent),
    author: { kind: "plugin" as const, plugin: roamHubPlugin.name, name: HUB_AUTHOR_NAME },
    requestId: sent.messageId,
    whenBusy: "followUp" as const,
  };
  await t.host.root(async (root) => {
    const control = await root.get(SessionControl, { session });
    await control.send(replay, root);
    await control.send(replay, root);
  }, context);
  await settle(400);
  const after = await readEntries(session);
  const count = after.entries.filter(
    (entry) => agentInputOf(entry, sent.messageId) !== undefined,
  ).length;
  assert.equal(count, 1);
  await configureSession(t, boss, session, { enabled: false });
});

function agentToolName(verb: string): string {
  return `agent__hub__roam__tools__${verb.replaceAll("-", "_")}`;
}

test("a sleeping worker wakes for a peer message while the server binding stays in the room", async () => {
  const dir = workspaceDir();
  const { session, room } = await preparedSession("Sleeper", dir, ["First ack.", "Second ack."]);
  const agentId = `pi-roam-${session}`;
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-sleeper-peer", room, name: "dsh", harness: "dsh" });
  try {
    const first = await api.send({
      fromAgentId: "dsh-sleeper-peer",
      room,
      to: agentId,
      summary: "First",
      body: "First body.",
    });
    await waitFor(
      async () => ((await acked(agentId, first.messageId)) ? true : undefined),
      "first acknowledgement",
    );
    // The worker idles out after its run; the server binding is unaffected.
    await waitFor(
      async () => {
        const workers = await t.workers(context);
        return workers[session] === undefined ? true : undefined;
      },
      "worker idle sleep",
      20_000,
    );
    const online = (await api.listAgents(room)).find((agent) => agent.agentId === agentId);
    assert.ok(
      online !== undefined && online.status !== "offline",
      "binding stays in the room after the worker sleeps",
    );
    // A peer message wakes a fresh worker and is delivered.
    const second = await api.send({
      fromAgentId: "dsh-sleeper-peer",
      room,
      to: agentId,
      summary: "Second",
      body: "Second body.",
    });
    await waitFor(
      async () => ((await acked(agentId, second.messageId)) ? true : undefined),
      "second acknowledgement after wake",
      30_000,
    );
    const { entries } = await readEntries(session);
    assert.equal(
      entries.filter((entry) => agentInputOf(entry, first.messageId) !== undefined).length,
      1,
    );
    assert.equal(
      entries.filter((entry) => agentInputOf(entry, second.messageId) !== undefined).length,
      1,
    );
  } finally {
    await configureSession(t, boss, session, { enabled: false });
  }
});

/** A stand-in SessionControl: records each send and can be told to refuse placement. */
function standInControl() {
  const calls: unknown[] = [];
  const state = { fail: false };
  const control = {
    async send(input: unknown) {
      calls.push(input);
      if (state.fail) throw new Error("stand-in placement refused");
      return null;
    },
  };
  const runtime = {
    value: {
      host: {
        async root(
          fn: (root: {
            get: (contract: unknown, params: unknown) => Promise<typeof control>;
          }) => Promise<void>,
        ) {
          return await fn({ get: async () => control });
        },
      },
    },
  };
  return { control, calls, state, runtime };
}

test("a bridge keeps a message unacknowledged when placement fails, then places it once on retry", async () => {
  const dir = workspaceDir();
  const room = normalizeRoomId(dir);
  const session = "bridge-fail" as SessionId;
  const agentId = `pi-roam-${session}`;
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-bridge", room, name: "dsh", harness: "dsh" });
  const fake = standInControl();
  const bridge = new RoamHubBridge({ warn: () => {} });
  bridge.attachRuntime(fake.runtime as never);
  try {
    await bridge.ensureBinding(session, { room, title: "Bridge Fail" });
    fake.state.fail = true;
    const sent = await api.send({
      fromAgentId: "dsh-bridge",
      room,
      to: agentId,
      summary: "Retry me",
      body: "Body.",
    });
    await waitFor(
      async () => (fake.calls.length > 0 ? true : undefined),
      "first placement attempt",
    );
    await settle(200);
    assert.equal(await acked(agentId, sent.messageId), false);
    fake.state.fail = false;
    await bridge.deliverMessage(session, sent);
    await waitFor(
      async () => ((await acked(agentId, sent.messageId)) ? true : undefined),
      "acknowledgement after retry",
    );
    // One accepted placement: the failed attempt placed nothing, the retry placed once.
    const messageId = (fake.calls[0] as { requestId: string }).requestId;
    assert.equal(messageId, sent.messageId);
    const input = fake.calls[0] as Record<string, unknown>;
    assert.equal(input.whenBusy, "followUp");
    assert.equal(input.requestId, sent.messageId);
    assert.deepEqual(input.author, {
      kind: "plugin",
      plugin: roamHubPlugin.name,
      name: HUB_AUTHOR_NAME,
    });
    assert.equal(typeof input.text, "string");
    assert.ok((input.text as string).includes(`Message ID: ${sent.messageId}`));
    assert.equal(fake.calls.length, 2);
  } finally {
    await bridge.dispose();
  }
});

test("a lost ACK is replayed without a second placement", async () => {
  const dir = workspaceDir();
  const room = normalizeRoomId(dir);
  const session = "bridge-ack" as SessionId;
  const agentId = `pi-roam-${session}`;
  const api = hubApi(daemon);
  await api.register({ agentId: "dsh-ack", room, name: "dsh", harness: "dsh" });
  const fake = standInControl();
  const bridge = new RoamHubBridge();
  bridge.attachRuntime(fake.runtime as never);
  try {
    const binding = await bridge.ensureBinding(session, { room, title: "Bridge Ack" });
    const agent = binding.agent;
    const realAck = agent.ack.bind(agent);
    let dropAck = true;
    agent.ack = (messageId: string) => {
      if (!dropAck) realAck(messageId);
    };
    const sent = await api.send({
      fromAgentId: "dsh-ack",
      room,
      to: agentId,
      summary: "Ack me",
      body: "Body.",
    });
    await waitFor(async () => ((await fake.calls.length) === 1 ? true : undefined), "placement");
    assert.equal(await acked(agentId, sent.messageId), false);
    assert.equal(fake.calls.length, 1);
    // Redelivery with ACK working: the message is not placed again, only acknowledged.
    dropAck = false;
    await bridge.deliverMessage(session, sent);
    await waitFor(
      async () => ((await acked(agentId, sent.messageId)) ? true : undefined),
      "acknowledgement after redelivery",
    );
    assert.equal(fake.calls.length, 1);
  } finally {
    await bridge.dispose();
  }
});

test("one bridge carries several sessions over one WebSocket", async () => {
  const dir = workspaceDir();
  const room = normalizeRoomId(dir);
  const sessionA = "bridge-shared-a" as SessionId;
  const sessionB = "bridge-shared-b" as SessionId;
  const NativeWebSocket = globalThis.WebSocket;
  let sockets = 0;
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
      super(...args);
      sockets += 1;
    }
  } as typeof WebSocket;
  const fake = standInControl();
  const bridge = new RoamHubBridge({ warn: () => {} });
  bridge.attachRuntime(fake.runtime as never);
  try {
    await bridge.ensureBinding(sessionA, { room, title: "Shared A" });
    await bridge.ensureBinding(sessionB, { room, title: "Shared B" });
    assert.equal(sockets, 1);
    await waitFor(
      async () =>
        (await findOnlineAgent(daemon, room, `pi-roam-${sessionA}`)) &&
        (await findOnlineAgent(daemon, room, `pi-roam-${sessionB}`))
          ? true
          : undefined,
      "two logical agents online",
    );
    await bridge.stop(sessionA);
    await waitFor(
      async () =>
        (await findOnlineAgent(daemon, room, `pi-roam-${sessionA}`)) === undefined &&
        (await findOnlineAgent(daemon, room, `pi-roam-${sessionB}`)) !== undefined
          ? true
          : undefined,
      "one logical agent removed while the other stays online",
    );
    assert.equal(sockets, 1);
  } finally {
    await bridge.dispose();
    globalThis.WebSocket = NativeWebSocket;
  }
});
