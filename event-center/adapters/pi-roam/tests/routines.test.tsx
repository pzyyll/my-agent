import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { fireEvent } from "@testing-library/dom";
import { waitFor } from "@testing-library/dom";
import { allow, BACKGROUND_CONTEXT as context, deny } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { SessionParts } from "@earendil-works/pi-roam/v1/web/transcript";
import {
  EventCenterRoutines,
  type Routine,
  type RoutineDelivery,
  type RoutineDetail,
  type RoutineDirectory,
  type RoutineConnection,
  type RoutineInstructions,
  type RoutineInstructionsUpdate,
  type RoutineSnapshot,
  type RoutineStream,
} from "../routines.ts";
import { RoutinesPanel } from "../routines-panel.tsx";
import webFacet from "../web.tsx";

const SESSION_A = ids.session("session-a");
const SESSION_B = ids.session("session-b");
const CONVERSATION = ids.conversation("1");
const ROUTE = { value: undefined, inner: [], go: () => {}, replace: () => {} };

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const routine = (over: Partial<Routine> = {}): Routine => ({
  subscriptionId: "sub-1",
  sourceId: "src-1",
  consumerId: "consumer-72",
  title: "pi-x-ide",
  repository: "balaenis/pi-x-ide",
  kind: "github",
  enabled: true,
  sourceStatus: "active",
  consumerStatus: "active",
  types: ["github.issue.opened", "github.pull_request.*"],
  conditions: [],
  rules: [],
  excludeActors: [],
  scopeMode: "current",
  lastReceivedAt: minutesAgo(3),
  lastDeliveredAt: minutesAgo(2),
  failed: false,
  hasInstructions: false,
  ...over,
});

const instructions = (over: Partial<RoutineInstructions> = {}): RoutineInstructions => ({
  text: "",
  revision: 0,
  updatedAt: "2026-12-31T08:00:00Z",
  updatedBy: "legacy",
  ...over,
});

const delivery = (over: Partial<RoutineDelivery> = {}): RoutineDelivery => ({
  id: "delivery-1",
  type: "github.issue.opened",
  status: "acknowledged",
  receivedAt: minutesAgo(3),
  deliveredAt: minutesAgo(2),
  attempts: 1,
  maxAttempts: 5,
  ...over,
});

const directoryData = (over: Partial<RoutineDirectory> = {}): RoutineDirectory => ({
  configured: true,
  items: [
    { session: SESSION_A, total: 1, enabled: 1, paused: 0 },
    { session: SESSION_B, total: 2, enabled: 1, paused: 1 },
  ],
  ...over,
});

const connection = (over: Partial<RoutineConnection> = {}): RoutineConnection => ({
  state: "active",
  consumerId: "consumer-72",
  connectionId: "conn-72",
  pairedAt: "2026-12-31T08:00:00Z",
  name: "pi-roam-session-a",
  status: "active",
  ...over,
});

const unpaired = (over: Partial<RoutineConnection> = {}): RoutineConnection =>
  connection({ state: "unpaired", consumerId: undefined, connectionId: undefined, pairedAt: undefined, name: undefined, status: undefined, ...over });

const snapshot = (over: Partial<RoutineSnapshot> = {}): RoutineSnapshot => ({
  configured: true,
  canEdit: true,
  stream: "connected",
  connection: connection(),
  consumerId: "consumer-72",
  items: [routine()],
  ...over,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Implementations = {
  list?: (session: string) => Promise<RoutineSnapshot> | RoutineSnapshot;
  directory?: (session: string) => Promise<RoutineDirectory> | RoutineDirectory;
  detail?: (session: string, subscriptionId: string) => Promise<RoutineDetail> | RoutineDetail;
  setEnabled?: (session: string, subscriptionId: string, enabled: boolean) => Promise<unknown> | unknown;
  setInstructions?: (
    session: string,
    subscriptionId: string,
    instructions: string,
    expectedRevision: number,
  ) => Promise<RoutineInstructionsUpdate> | RoutineInstructionsUpdate;
  remove?: (session: string, subscriptionId: string) => Promise<unknown> | unknown;
  connect?: (session: string, connectionUrl: string) => Promise<RoutineConnection> | RoutineConnection;
  disconnect?: (session: string) => Promise<RoutineConnection> | RoutineConnection;
  authorize?: boolean;
};

async function openPanel(options: {
  session?: typeof SESSION_A;
  snapshot?: RoutineSnapshot;
  directory?: RoutineDirectory;
  detail?: RoutineDetail;
  impl?: Implementations;
  language?: string;
  withFacet?: boolean;
} = {}) {
  const calls: { name: string; session: string; args?: unknown }[] = [];
  const sessions: string[] = [];
  const snap = options.snapshot ?? snapshot();
  const directory = options.directory ?? directoryData();
  const impl = options.impl ?? {};
  const writables: { set(value: RoutineStream): void }[] = [];
  const page = await pageStandIns(
    {
      tree: {
        workspace: ids.workspace("pi"), kind: "pi" as never, name: "Pi",
        children: [
          { workspace: SESSION_A, kind: "session" as never, name: "Session Alpha" },
          { workspace: SESSION_B, kind: "session" as never, name: "Session Beta" },
        ],
      },
      builtIns: options.withFacet ? ["things", "preferences", "transcript"] : ["things", "preferences"],
      ...(options.withFacet ? { facets: [{ name: "event.center", facet: webFacet }] } : {}),
      ...(options.language ? { language: options.language } : {}),
      serve: [
        {
          serve(host) {
            host.serve(
              EventCenterRoutines,
              (params, _principal, _admitted, self) => {
                sessions.push(params.session);
                const liveStream = self.writable<RoutineStream>(snap.stream);
                writables.push(liveStream);
                return {
                  stream: self.derive([liveStream], ([value]) => value),
                  list: async () => {
                    calls.push({ name: "list", session: params.session });
                    return impl.list ? await impl.list(params.session) : snap;
                  },
                  directory: async () => {
                    calls.push({ name: "directory", session: params.session });
                    return impl.directory ? await impl.directory(params.session) : directory;
                  },
                  detail: async ({ subscriptionId }: { subscriptionId: string }) => {
                    calls.push({ name: "detail", session: params.session, args: { subscriptionId } });
                    if (impl.detail) return await impl.detail(params.session, subscriptionId);
                    return {
                      routine: snap.items.find((item) => item.subscriptionId === subscriptionId) ?? routine({ subscriptionId }),
                      instructions: instructions(),
                      deliveries: [delivery()],
                    };
                  },
                  // The remote contract keeps check for older pages; the current panel never calls it.
                  check: async ({ subscriptionId }: { subscriptionId: string }) => {
                    calls.push({ name: "check", session: params.session, args: { subscriptionId } });
                    return { status: "unknown", events: [] };
                  },
                  setEnabled: async ({ subscriptionId, enabled }: { subscriptionId: string; enabled: boolean }) => {
                    calls.push({ name: "setEnabled", session: params.session, args: { subscriptionId, enabled } });
                    if (impl.setEnabled) await impl.setEnabled(params.session, subscriptionId, enabled);
                    return null;
                  },
                  setInstructions: async ({
                    subscriptionId,
                    instructions: text,
                    expectedRevision,
                  }: {
                    subscriptionId: string;
                    instructions: string;
                    expectedRevision: number;
                  }) => {
                    calls.push({
                      name: "setInstructions",
                      session: params.session,
                      args: { subscriptionId, instructions: text, expectedRevision },
                    });
                    if (impl.setInstructions) return await impl.setInstructions(params.session, subscriptionId, text, expectedRevision);
                    return {
                      status: "saved",
                      instructions: { text, revision: expectedRevision + 1, updatedAt: "2027-01-01T12:00:00Z", updatedBy: "receiver" },
                    };
                  },
                  remove: async ({ subscriptionId }: { subscriptionId: string }) => {
                    calls.push({ name: "remove", session: params.session, args: { subscriptionId } });
                    if (impl.remove) await impl.remove(params.session, subscriptionId);
                    return null;
                  },
                  connect: async ({ connectionUrl }: { connectionUrl: string }) => {
                    calls.push({ name: "connect", session: params.session, args: { connectionUrl } });
                    if (impl.connect) return await impl.connect(params.session, connectionUrl);
                    return connection({ state: "active", consumerId: "consumer-new", connectionId: "conn-new" });
                  },
                  disconnect: async () => {
                    calls.push({ name: "disconnect", session: params.session });
                    if (impl.disconnect) return await impl.disconnect(params.session);
                    return unpaired();
                  },
                };
              },
              {
                admit: (_params: any, _caller: any, self: any) =>
                  self.derive([], () => (impl.authorize === false ? deny("Not allowed") : allow({}))),
              },
            );
          },
        },
      ],
    },
    context,
  );
  const render = (session: typeof SESSION_A = options.session ?? SESSION_A) =>
    page.render(createElement(RoutinesPanel, { session, conversation: CONVERSATION, route: ROUTE }));
  render();
  const setStream = (next: RoutineStream) => {
    for (const writable of writables) {
      try {
        writable.set(next);
      } catch {
        // A retired StrictMode activation.
      }
    }
  };
  return { page, calls, sessions, setStream, writables, render };
}

const bodyText = () => document.body.textContent ?? "";

async function see(text: string) {
  await waitFor(() => assert.ok(bodyText().includes(text), `missing "${text}" in: ${bodyText()}`), {
    timeout: 5000,
  });
}

function notSee(text: string) {
  assert.equal(bodyText().includes(text), false, `unexpected "${text}" in: ${bodyText()}`);
}

function PartsProbe() {
  const parts = useRegistry(SessionParts);
  return createElement("div", {
    "data-parts": parts === undefined ? "loading" : parts.map((part) => part.slot + ":" + part.part).join(","),
  });
}

async function openDetail(page: Awaited<ReturnType<typeof openPanel>>["page"]) {
  await see("pi-x-ide");
  await page.user.click(page.screen.getByText("pi-x-ide"));
  await see("Subscription details");
}

function isDisabled(element: Element): boolean {
  return (
    (element as HTMLButtonElement).disabled === true ||
    element.getAttribute("aria-disabled") === "true" ||
    element.hasAttribute("data-disabled")
  );
}

test("the web facet contributes one Routines side part", async (t) => {
  const page = await pageStandIns(
    { facets: [{ name: "event.center", facet: webFacet }], builtIns: ["things", "preferences", "transcript"] },
    context,
  );
  t.after(() => page.close(context));
  page.render(createElement(PartsProbe));
  await waitFor(() => {
    const value = document.querySelector("[data-parts]")?.getAttribute("data-parts") ?? "";
    assert.ok(value.includes("event.center.routines"), value);
  });
  const parts = (document.querySelector("[data-parts]")?.getAttribute("data-parts") ?? "").split(",");
  assert.deepEqual(parts.filter((part) => part.startsWith("side:event.center.")), ["side:event.center.routines"]);
});

test("list loads the active session's subscriptions and refreshes on demand", async (t) => {
  let count = 0;
  const { page, calls, sessions } = await openPanel({
    impl: {
      list: () =>
        snapshot({
          items: count++ === 0 ? [routine()] : [routine({ title: "refreshed-name", subscriptionId: "sub-2", enabled: false })],
        }),
    },
  });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  assert.equal(sessions[0], "session-a");
  assert.deepEqual(calls.map((call) => call.name), ["list"]);
  await see("1 enabled · 0 paused");
  await page.user.click(page.screen.getByLabelText("Refresh"));
  await see("refreshed-name");
  assert.deepEqual(calls.map((call) => call.name), ["list", "list"]);
  await see("0 enabled · 1 paused");
  await see("Refreshed ·");
  notSee("pi-x-ide");
  assert.deepEqual(page.errors, []);
});

test("live stream state updates without a refresh or another stream", async (t) => {
  const { page, calls, setStream } = await openPanel();
  t.after(() => page.close(context));
  await see("pi-x-ide");
  assert.equal(calls.filter((call) => call.name === "list").length, 1);
  await see("Paired · Event stream connected");
  setStream("reconnecting");
  await see("Reconnecting");
  await see("The event stream is reconnecting automatically; subscriptions stay enabled.");
  assert.equal(calls.filter((call) => call.name === "list").length, 1);
  setStream("disconnected");
  await see("Disconnected");
  await see("The event stream has stopped. Pair this session again with a new connection link if it was revoked.");
  assert.equal(calls.filter((call) => call.name === "list").length, 1);
  assert.equal(calls.filter((call) => call.name === "detail").length, 0);
  assert.deepEqual(page.errors, []);
});

const headings = () => [...document.querySelectorAll("h2")].map((node) => node.textContent);

test("subscriptions come before the connection, and stream problems show above both", async (t) => {
  const { page, setStream } = await openPanel();
  t.after(() => page.close(context));
  await see("pi-x-ide");
  assert.deepEqual(headings(), ["This session", "Event Center connection"]);
  assert.equal(document.querySelectorAll('[data-tone="ok"]').length, 2, "one status for the row and one for the connection");
  setStream("disconnected");
  await see("Paired · Event stream disconnected");
  const alert = page.screen.getByRole("alert");
  const first = document.querySelector("h2")!;
  assert.ok(alert.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING, "the alert precedes the subscriptions");
  assert.deepEqual(page.errors, []);
});

test("an unpaired session shows the pairing form before its connection state", async (t) => {
  const { page } = await openPanel({
    snapshot: snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [] }),
  });
  t.after(() => page.close(context));
  await see("Not paired");
  assert.deepEqual(headings(), ["Pair this session with Event Center", "Event Center connection"]);
  assert.ok(page.screen.getByRole("button", { name: "All sessions" }));
  assert.deepEqual(page.errors, []);
});

test("the queued-delivery caveat appears once a subscription is off", async (t) => {
  const caveat = "Turning a subscription off stops new matches only; deliveries already queued can still be claimed.";
  const { page } = await openPanel();
  t.after(() => page.close(context));
  await see("Switches affect this session only.");
  notSee(caveat);
  await page.user.click(page.screen.getByRole("switch", { name: "Enable pi-x-ide" }));
  await see(caveat);
  await page.user.click(page.screen.getByRole("switch", { name: "Enable pi-x-ide" }));
  await see("1 enabled · 0 paused");
  notSee(caveat);
  assert.deepEqual(page.errors, []);
});

test("unpaired, empty, paused, failed and unknown states stay distinct", async (t) => {
  const first = await openPanel({
    snapshot: snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [] }),
  });
  try {
    await see("Pair this session with Event Center");
    await see("Not paired");
    assert.equal(callsOf(first).length, 1);
  } finally {
    await first.page.close(context);
  }
  const second = await openPanel({ snapshot: snapshot({ configured: true, items: [] }) });
  try {
    await see("No subscriptions in this session");
    await see("After this session subscribes to events, its sources, connection status, and recent deliveries show here.");
  } finally {
    await second.page.close(context);
  }
  const third = await openPanel({
    snapshot: snapshot({
      stream: "unknown",
      items: [
        routine({ subscriptionId: "sub-1", title: "paused-one", enabled: false }),
        routine({ subscriptionId: "sub-2", title: "failed-one", failed: true }),
      ],
    }),
  });
  try {
    await see("paused-one");
    await see("Paused");
    await see("failed-one");
    await see("Needs attention");
    await see("The event stream status is unknown");
    notSee("Listening");
    third.setStream("connected");
    await see("Delivery failed");
    notSee("The event stream status is unknown");
  } finally {
    await third.page.close(context);
  }
});

function callsOf(panel: Awaited<ReturnType<typeof openPanel>>) {
  return panel.calls.filter((call) => call.name === "list");
}

test("Chinese messages render for the session panel", async (t) => {
  const { page } = await openPanel({ language: "zh-CN", withFacet: true });
  t.after(() => page.close(context));
  await see("当前会话");
  await see("1 已启用 · 0 已暂停");
  await see("监听中");
  await see("已配对 · 事件流已连接");
  await see("开关只影响当前会话。");
  assert.ok(page.screen.getByRole("switch", { name: "启用 pi-x-ide" }));
  await page.user.click(page.screen.getByRole("button", { name: "所有会话" }));
  await see("Session Beta");
  await see("2 条订阅 · 1 已启用 · 1 已暂停");
  assert.deepEqual(page.errors, []);
});

test("an empty session opens the directory on demand and refreshes its subscription counts", async (t) => {
  let items = [{ session: SESSION_B, total: 2, enabled: 1, paused: 1 }];
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [] }),
    impl: { directory: () => ({ configured: true, items }) },
  });
  t.after(() => page.close(context));
  await see("No subscriptions in this session");
  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("1 session with subscriptions");
  await see("Session Beta");
  await see("2 subscriptions · 1 enabled · 1 paused");
  assert.equal(calls.filter((call) => call.name === "directory").length, 1);
  assert.equal(calls.filter((call) => call.name === "list").length, 1);

  items = [
    { session: SESSION_B, total: 1, enabled: 0, paused: 1 },
    { session: SESSION_A, total: 1, enabled: 1, paused: 0 },
  ];
  await page.user.click(page.screen.getByRole("button", { name: "Refresh" }));
  await see("2 sessions with subscriptions");
  await see("Session Alpha");
  await see("1 subscription · 1 enabled · 0 paused");
  assert.equal(calls.filter((call) => call.name === "directory").length, 2);
  assert.equal(calls.filter((call) => call.name === "list").length, 1);

  await page.user.click(page.screen.getByRole("button", { name: "Back" }));
  await see("No subscriptions in this session");
  notSee("Session Beta");
  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("Session Beta");
  assert.equal(calls.filter((call) => call.name === "directory").length, 3);
  assert.equal(calls.filter((call) => call.name === "list").length, 1);
  assert.deepEqual(page.errors, []);
});

test("the directory marks the current session and follows a native link to another session", async (t) => {
  const { page, calls } = await openPanel({
    impl: {
      directory: () => ({
        configured: true,
        items: [
          { session: SESSION_B, total: 2, enabled: 1, paused: 1 },
          { session: SESSION_A, total: 1, enabled: 0, paused: 1 },
        ],
      }),
    },
  });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("Session Alpha");
  await see("Session Beta");
  const current = page.screen.getByRole("button", { name: /Session Alpha/ });
  assert.ok(current.textContent?.includes("Current session"));
  assert.equal(current.textContent?.includes("Session Beta"), false);
  const target = page.screen.getByRole("link", { name: /Session Beta/ });
  assert.ok(target.getAttribute("href")?.includes(SESSION_B));
  assert.equal(page.screen.queryByRole("link", { name: /Session Alpha/ }), null);
  // Current-first ordering, while the target session is an ordinary link to its own workspace.
  const rows = [...document.querySelectorAll("a, button")].filter((node) => /Session (Alpha|Beta)/.test(node.textContent ?? ""));
  assert.ok(rows[0]?.textContent?.includes("Session Alpha"));
  assert.ok(rows[1]?.textContent?.includes("Session Beta"));

  await page.user.click(current);
  await see("pi-x-ide");
  notSee("Session Beta");
  assert.equal(calls.filter((call) => call.name === "list").length, 1);

  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("Session Beta");
  const before = page.log.moves.length;
  await page.user.click(page.screen.getByRole("link", { name: /Session Beta/ }));
  await waitFor(() => assert.ok(page.log.moves.length > before, "clicking the session link moves the page"));
  const move = page.log.moves.at(-1)!;
  assert.equal(move.kind, "push");
  assert.ok(move.to.includes(SESSION_B), move.to);
});

test("directory loading, failure retry and empty states stay explicit", async (t) => {
  let mode: "fail" | "empty" = "fail";
  const pending = deferred<RoutineDirectory>();
  let wait = false;
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [] }),
    impl: {
      directory: () => {
        if (wait) return pending.promise;
        if (mode === "fail") return Promise.reject(new Error("refused"));
        return { configured: true, items: [] };
      },
    },
  });
  t.after(() => page.close(context));
  await see("No subscriptions in this session");
  wait = true;
  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("Loading…");
  await page.user.click(page.screen.getByRole("button", { name: "Back" }));
  await see("No subscriptions in this session");
  pending.resolve({ configured: true, items: [{ session: SESSION_B, total: 2, enabled: 2, paused: 0 }] });
  await new Promise((resolve) => setTimeout(resolve, 30));
  notSee("Session Beta");
  assert.equal(calls.filter((call) => call.name === "list").length, 1);

  wait = false;
  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("Session subscriptions could not be loaded.");
  assert.ok(document.querySelector('[role="alert"]'));
  notSee("Session Beta");

  mode = "empty";
  await page.user.click(page.screen.getByRole("button", { name: "Try again" }));
  await see("No session subscriptions");
  await see("Subscriptions from sessions you can open will appear here.");
  assert.equal(calls.filter((call) => call.name === "directory").length, 3);
  await page.user.click(page.screen.getByRole("button", { name: "Back" }));
  await see("No subscriptions in this session");
  assert.equal(calls.filter((call) => call.name === "list").length, 1);
  assert.deepEqual(page.errors, []);
});

test("list, detail, confirmation and action labels all use the subscription title", async (t) => {
  const title = "Triage production issues";
  const { page } = await openPanel({ snapshot: snapshot({ items: [routine({ title, failed: true })] }) });
  t.after(() => page.close(context));
  await see(title);
  assert.ok(page.screen.getAllByText(title).length >= 2, "list row and needs-attention row show the title");
  assert.ok(page.screen.getByRole("switch", { name: `Enable ${title}` }));
  assert.equal(bodyText().includes("pi-x-ide"), false, "the old source-name field is not rendered");

  await page.user.click(page.screen.getAllByText(title)[0]!);
  await see("Subscription details");
  assert.ok(page.screen.getByRole("switch", { name: `Enable ${title}` }), "the enable action label uses the title");

  await page.user.click(page.screen.getByRole("button", { name: "Remove subscription" }));
  await see("Remove subscription?");
  await see(`This session will stop receiving new events for “${title}”.`);
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  await see("Subscription details");
  assert.deepEqual(page.errors, []);
});

test("a failed directory refresh keeps the last confirmed list", async (t) => {
  let fail = false;
  const { page, calls } = await openPanel({
    impl: {
      directory: () => {
        if (fail) return Promise.reject(new Error("refused"));
        return { configured: true, items: [{ session: SESSION_B, total: 2, enabled: 1, paused: 1 }] };
      },
    },
  });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  await page.user.click(page.screen.getByRole("button", { name: "All sessions" }));
  await see("Session Beta");
  fail = true;
  await page.user.click(page.screen.getByRole("button", { name: "Refresh" }));
  await see("Could not refresh subscriptions. The last confirmed data stays shown.");
  await see("Session Beta");
  await see("2 subscriptions · 1 enabled · 1 paused");
  assert.equal(calls.filter((call) => call.name === "directory").length, 2);
  assert.deepEqual(page.errors, []);
});

test("switches act independently, wait for the server, and keep the last confirmed state on failure", async (t) => {
  const firstWrite = deferred<unknown>();
  const secondWrite = deferred<unknown>();
  let writes = 0;
  const { page, calls } = await openPanel({
    snapshot: snapshot({
      items: [routine(), routine({ subscriptionId: "sub-2", title: "second-one", enabled: false })],
    }),
    impl: {
      setEnabled: () => (writes++ === 0 ? firstWrite.promise : secondWrite.promise),
    },
  });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  const first = page.screen.getByRole("switch", { name: "Enable pi-x-ide" }) as HTMLButtonElement;
  const second = page.screen.getByRole("switch", { name: "Enable second-one" }) as HTMLButtonElement;
  assert.equal(first.getAttribute("aria-checked"), "true");
  await page.user.click(first);
  await waitFor(() => assert.equal(calls.filter((call) => call.name === "setEnabled").length, 1));
  assert.equal(first.getAttribute("aria-checked"), "true");
  assert.equal(isDisabled(first), true);
  assert.equal(isDisabled(second), false);
  await page.user.click(second);
  await waitFor(() => assert.equal(calls.filter((call) => call.name === "setEnabled").length, 2));
  assert.equal(isDisabled(second), true);
  firstWrite.resolve({ ok: true });
  await waitFor(() => assert.equal(first.getAttribute("aria-checked"), "false"));
  await see("0 enabled · 2 paused");
  secondWrite.resolve({ ok: true });
  await waitFor(() => assert.equal(second.getAttribute("aria-checked"), "true"));
  await see("1 enabled · 1 paused");

  // Failure keeps the confirmed value and shows feedback; a retry can succeed.
  const { page: failPage, calls: failCalls } = await openPanel({
    impl: { setEnabled: () => Promise.reject(new Error("refused")) },
  });
  try {
    await see("pi-x-ide");
    const toggle = failPage.screen.getByRole("switch", { name: "Enable pi-x-ide" }) as HTMLButtonElement;
    await failPage.user.click(toggle);
    await see("The change was not applied. The switch keeps the last confirmed state.");
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    assert.equal(failCalls.filter((call) => call.name === "setEnabled").length, 1);
  } finally {
    await failPage.close(context);
  }
  assert.deepEqual(page.errors, []);
});

test("readers see read-only switches and cannot remove", async (t) => {
  const { page, calls } = await openPanel({ snapshot: snapshot({ canEdit: false }) });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  const toggle = page.screen.getByRole("switch", { name: "Enable pi-x-ide" }) as HTMLButtonElement;
  assert.equal(isDisabled(toggle), true);
  fireEvent.click(toggle);
  await openDetail(page);
  const remove = page.screen.getByRole("button", { name: "Remove subscription" }) as HTMLButtonElement;
  assert.equal(isDisabled(remove), true);
  assert.equal(calls.filter((call) => call.name === "setEnabled" || call.name === "remove").length, 0);
});

test("session settings show the session's copyable Consumer ID for MCP targeting", async (t) => {
  const { page, calls } = await openPanel();
  t.after(() => page.close(context));
  await see("pi-x-ide");
  await see("consumer-72");
  await see("Use this ID as consumer_id in Event Center MCP tools to subscribe this session.");
  const copy = page.screen.getByRole("button", { name: "Copy Consumer ID" }) as HTMLButtonElement;
  const writes: string[] = [];
  document.documentElement.style.setProperty("--semantic-duration-confirmation", "1500ms");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { writes.push(value); } } });
  await page.user.click(copy);
  await waitFor(() => assert.deepEqual(writes, ["consumer-72"]));
  assert.deepEqual(calls.map((call) => call.name), ["list"]);
  assert.equal(JSON.stringify(calls), JSON.stringify(calls).includes("admin") ? "unexpected-key" : JSON.stringify(calls));
  assert.deepEqual(page.errors, []);
});

test("an empty configured session still shows its copyable Consumer ID before any subscription exists", async (t) => {
  const { page } = await openPanel({ snapshot: snapshot({ configured: true, items: [] }) });
  t.after(() => page.close(context));
  await see("No subscriptions in this session");
  await see("consumer-72");
  assert.ok(page.screen.getByRole("button", { name: "Copy Consumer ID" }));
  assert.deepEqual(page.errors, []);
});

test("detail loads without an error flash, shows identity and filters, and reports the GitHub hook as not checked", async (t) => {
  const pendingDetail = deferred<RoutineDetail>();
  let detailCalls = 0;
  const { page, calls } = await openPanel({
    impl: {
      detail: () => {
        detailCalls++;
        if (detailCalls === 1) return pendingDetail.promise;
        return { routine: routine(), instructions: instructions(), deliveries: [delivery()] };
      },
    },
  });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  await page.user.click(page.screen.getByText("pi-x-ide"));
  await see("Loading…");
  notSee("Event Center subscriptions could not be loaded.");
  assert.equal(page.screen.queryByRole("alert"), null);
  pendingDetail.resolve({ routine: routine(), instructions: instructions(), deliveries: [delivery()] });
  await see("Subscription details");
  await see("balaenis/pi-x-ide");
  await see("Enable subscription");
  await see("Turning this off stops new matches only; deliveries already queued can still be claimed.");
  await see("GitHub Webhook");
  await see("Not checked");
  await see("Pi Roam does not read GitHub hook state. Use the Event Center skill to check or configure the webhook.");
  await see("Subscribed events");
  await see("All pull request activity");
  notSee("github.pull_request.*");
  notSee("Excluded actors");
  await see("SSE");
  assert.equal(page.screen.queryByRole("button", { name: "Check connection" }), null, "the panel offers no GitHub hook check");
  assert.deepEqual(calls.filter((call) => call.name === "detail").length, 1);
  assert.deepEqual(calls.filter((call) => call.name === "check").length, 0);
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("This session");
  await page.user.click(page.screen.getByText("pi-x-ide"));
  await see("Subscription details");
  assert.deepEqual(calls.filter((call) => call.name === "detail").length, 2);
  assert.deepEqual(page.errors, []);
});

test("the panel never reports a GitHub hook as verified or missing without checking", async (t) => {
  const { page, calls } = await openPanel();
  t.after(() => page.close(context));
  await openDetail(page);
  await see("Not checked");
  await see("Event Center skill");
  notSee("Verified");
  notSee("Missing");
  notSee("Unverified");
  notSee("Check connection");
  notSee("Check complete: verified.");
  assert.deepEqual(calls.filter((call) => call.name === "check").length, 0);
  assert.deepEqual(page.errors, []);
});

test("delivery records show type, times, attempts, safe error and the ACK caveat", async (t) => {
  const deliveries = [
    delivery({
      id: "del-2",
      type: "github.pull_request.closed",
      status: "dead_letter",
      receivedAt: minutesAgo(15),
      deliveredAt: undefined,
      attempts: 5,
      maxAttempts: 5,
      error: "consumer_refused",
    }),
    delivery({ id: "del-1", type: "github.issue.opened", attempts: 1, maxAttempts: 5 }),
  ];
  const { page, calls } = await openPanel({
    impl: { detail: () => ({ routine: routine({ failed: true }), deliveries }) },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("Recent deliveries");
  await see("Received by session");
  await see("Delivery failed · retries exhausted");
  await page.user.click(document.querySelector('[data-delivery="del-2"]')!);
  await see("Delivery details");
  await see("github.pull_request.closed");
  await see("5 / 5");
  await see("consumer_refused");
  await see("None");
  await see("Successful delivery only means the session accepted the input; it does not mean the agent finished processing it.");
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("Subscription details");
  await page.user.click(document.querySelector('[data-delivery="del-1"]')!);
  await see("Delivered");
  await see("1 / 5");
  notSee("consumer_refused");
  assert.deepEqual(calls.filter((call) => call.name === "detail").length, 1);
  assert.deepEqual(page.errors, []);
});

test("technical details show IDs, transport and filters and return to detail", async (t) => {
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [routine({ excludeActors: ["dependabot[bot]"], scopeMode: "current" })] }),
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await page.user.click(page.screen.getByText("Technical details"));
  await see("Consumer ID");
  await see("consumer-72");
  await see("Source ID");
  await see("src-1");
  await see("Subscription ID");
  await see("sub-1");
  await see('{"types":["github.issue.opened","github.pull_request.*"]}');
  await see('["dependabot[bot]"]');
  await see("current");
  await see("Click an ID's text to select it for copying.");
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("Subscription details");
  assert.deepEqual(calls.filter((call) => call.name === "detail").length, 1);
});

test("removal explains cascade cleanup, cancels without a call, and updates only after the server accepts", async (t) => {
  const pendingRemove = deferred<unknown>();
  let removeCalls = 0;
  const { page, calls } = await openPanel({
    impl: {
      remove: () => {
        removeCalls++;
        return pendingRemove.promise;
      },
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await page.user.click(page.screen.getByRole("button", { name: "Remove subscription" }));
  await see("Remove subscription?");
  await see("Removing it also deletes this subscription's delivery records. Shared sources, webhooks, and other sessions are unaffected.");
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  await see("Subscription details");
  assert.equal(calls.filter((call) => call.name === "remove").length, 0);
  await page.user.click(page.screen.getByRole("button", { name: "Remove subscription" }));
  await see("Remove subscription?");
  const confirm = page.screen.getByRole("button", { name: "Remove subscription" }) as HTMLButtonElement;
  const cancel = page.screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
  await page.user.click(confirm);
  await waitFor(() => assert.equal(removeCalls, 1));
  assert.equal(isDisabled(confirm), true);
  assert.equal(isDisabled(cancel), true);
  notSee("Subscription removed.");
  pendingRemove.resolve({ ok: true });
  await see("Subscription removed.");
  await see("No subscriptions in this session");
  notSee("pi-x-ide");
  assert.equal(calls.filter((call) => call.name === "remove").length, 1);
  assert.deepEqual(page.errors, []);
});

test("a failed removal preserves the subscription and stays on confirmation", async (t) => {
  const { page } = await openPanel({ impl: { remove: () => Promise.reject(new Error("refused")) } });
  t.after(() => page.close(context));
  await openDetail(page);
  await page.user.click(page.screen.getByRole("button", { name: "Remove subscription" }));
  await page.user.click(page.screen.getByRole("button", { name: "Remove subscription" }));
  await see("The subscription was not removed and is unchanged. Try again.");
  await see("Remove subscription?");
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  await see("Subscription details");
  await see("pi-x-ide");
  assert.deepEqual(page.errors, []);
});

test("a failed initial load shows retry and a changed session shows only its own subscriptions", async (t) => {
  let attempt = 0;
  const panel = await openPanel({
    impl: {
      list: (session) => {
        attempt++;
        if (attempt === 1) throw new Error("api down");
        return snapshot({
          items: [
            session === "session-a"
              ? routine({ subscriptionId: "sub-a", title: "routine-a" })
              : routine({ subscriptionId: "sub-b", title: "routine-b" }),
          ],
        });
      },
    },
  });
  t.after(() => panel.page.close(context));
  await see("Event Center subscriptions could not be loaded.");
  await panel.page.user.click(panel.page.screen.getByRole("button", { name: "Try again" }));
  await see("routine-a");
  await panel.page.user.click(panel.page.screen.getByText("routine-a"));
  await see("Subscription details");
  panel.render(SESSION_B);
  await see("routine-b");
  notSee("routine-a");
  await see("This session");
  assert.ok(panel.sessions.includes("session-a"));
  assert.ok(panel.sessions.includes("session-b"));
  assert.deepEqual(panel.page.errors, []);
});

test("stale detail from a previous subscription does not overwrite the active one", async (t) => {
  const detailA = deferred<RoutineDetail>();
  let detailCalls = 0;
  const { page, calls } = await openPanel({
    snapshot: snapshot({
      items: [
        routine({ subscriptionId: "sub-a", title: "routine-a" }),
        routine({ subscriptionId: "sub-b", title: "routine-b", types: ["github.release.published"], kind: "watcher", intervalSeconds: 900 }),
      ],
    }),
    impl: {
      detail: (_session, id) => {
        detailCalls++;
        if (id === "sub-a" && detailCalls === 1) return detailA.promise;
        return {
          routine:
            id === "sub-a"
              ? routine({ subscriptionId: "sub-a", title: "routine-a" })
              : routine({ subscriptionId: "sub-b", title: "routine-b", types: ["github.release.published"], kind: "watcher", intervalSeconds: 900 }),
          instructions: instructions(),
          deliveries: [],
        };
      },
    },
  });
  t.after(() => page.close(context));
  await see("routine-a");
  await page.user.click(page.screen.getByText("routine-a"));
  await see("Loading…");
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("routine-b");
  await page.user.click(page.screen.getByText("routine-b"));
  await see("Subscription details");
  await see("routine-b");
  detailA.resolve({ routine: routine({ subscriptionId: "sub-a", title: "routine-a" }), instructions: instructions(), deliveries: [delivery()] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await see("routine-b");
  notSee("routine-a");
  assert.deepEqual(calls.filter((call) => call.name === "detail").length, 2);
  assert.deepEqual(page.errors, []);
});

test("a delayed toggle completion wins over an older list refresh", async (t) => {
  const pendingToggle = deferred<unknown>();
  let listCount = 0;
  const { page } = await openPanel({
    impl: {
      list: () => {
        listCount++;
        return snapshot({ items: [routine({ enabled: true })] });
      },
      setEnabled: () => pendingToggle.promise,
    },
  });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  const toggle = page.screen.getByRole("switch", { name: "Enable pi-x-ide" }) as HTMLButtonElement;
  await page.user.click(toggle);
  await waitFor(() => assert.equal(isDisabled(toggle), true));
  await page.user.click(page.screen.getByLabelText("Refresh"));
  await see("Refreshed ·");
  assert.equal(listCount, 2);
  pendingToggle.resolve({ ok: true });
  await waitFor(() => assert.equal(toggle.getAttribute("aria-checked"), "false"));
  await see("0 enabled · 1 paused");
  assert.deepEqual(page.errors, []);
});

test("a later refresh accepts a subscription changed outside the panel", async (t) => {
  const { page } = await openPanel();
  t.after(() => page.close(context));
  await see("pi-x-ide");
  const toggle = page.screen.getByRole("switch", { name: "Enable pi-x-ide" });
  await page.user.click(toggle);
  await see("0 enabled · 1 paused");
  // Another editor re-enabled the subscription before this refresh started.
  await page.user.click(page.screen.getByLabelText("Refresh"));
  await see("Refreshed ·");
  assert.equal(toggle.getAttribute("aria-checked"), "true");
});

test("unauthorized sessions stay unavailable without listing", async (t) => {
  const { page, calls } = await openPanel({ impl: { authorize: false } });
  t.after(() => page.close(context));
  await see("You cannot view this session's subscriptions.");
  assert.equal(calls.length, 0);
});

test("unknown statuses and legacy or empty filters stay explicit", async (t) => {
  const first = await openPanel({
    snapshot: snapshot({
      items: [
        routine({ subscriptionId: "sub-1", title: "unknown-source", sourceStatus: "mystery", consumerStatus: "active" }),
        routine({ subscriptionId: "sub-2", title: "unknown-consumer", sourceStatus: "active", consumerStatus: "" }),
      ],
    }),
  });
  try {
    await see("unknown-source");
    await see("Source status unknown");
    await see("unknown-consumer");
    await see("Consumer status unknown");
    notSee("Listening");
  } finally {
    await first.page.close(context);
  }
  const second = await openPanel({
    snapshot: snapshot({
      items: [
        routine({
          subscriptionId: "sub-3",
          title: "legacy-scope",
          scopeMode: "legacy_v1",
          types: ["github.pull_request.*"],
        }),
        routine({ subscriptionId: "sub-5", title: "legacy-v2", scopeMode: "legacy_v2", types: ["github.pull_request.*"] }),
        routine({ subscriptionId: "sub-6", title: "deploy", kind: "webhook", types: ["deploy.succeeded"] }),
        routine({ subscriptionId: "sub-4", title: "empty-filter", scopeMode: "current", types: [] }),
      ],
    }),
  });
  try {
    await see("legacy-scope");
    await see("github.pull_request.*");
    notSee("All pull request activity");
    await see("empty-filter");
    await see("Webhook · Deployment succeeded");
    await see("All events in effective scope");
  } finally {
    await second.page.close(context);
  }
});

test("single-type event rules show every rule and condition in detail and never claim all events", async (t) => {
  const withRules = routine({
    subscriptionId: "sub-rules",
    title: "event-rules",
    types: [],
    conditions: [],
    rules: [
      { type: "github.issue.opened", conditions: [] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "attempt", operator: "in", values: [1, true] }] },
    ],
    excludeActors: ["blocked"],
    scopeMode: "current",
  });
  const invalidRules = routine({
    subscriptionId: "sub-invalid",
    title: "invalid-rules",
    types: [],
    conditions: [],
    rules: [{ type: "", conditions: [] }],
    scopeMode: "current",
  });
  const { page } = await openPanel({ snapshot: snapshot({ items: [withRules, invalidRules] }) });
  t.after(() => page.close(context));
  await see("event-rules");
  await see("3 event rules");
  await see("invalid-rules");
  await see("1 event rule");
  notSee("All events in effective scope");
  await page.user.click(page.screen.getByText("event-rules"));
  await see("Subscription details");
  await see("Subscribed events");
  notSee("Event rule 1 of");
  notSee("Matches when this event type");
  notSee("github.issue.opened");
  notSee("github.workflow_run.completed");
  const workflows = page.screen.getAllByText("Workflow run completed");
  assert.equal(workflows.length, 2);
  assert.equal(workflows[0]!.nextElementSibling?.textContent, "conclusion in failure, startup_failure, timed_out");
  assert.equal(workflows[1]!.nextElementSibling?.textContent, "attempt in 1, true");
  await see("Issue opened");
  await see("blocked");
  notSee("All events in effective scope");
  assert.equal(/group/i.test(bodyText()), false, "no group wording remains");
  assert.deepEqual(page.errors, []);
  await page.user.click(page.screen.getByLabelText("Back"));
  await page.user.click(page.screen.getByText("invalid-rules"));
  await see("Subscription details");
  await see("No event type specified");
  notSee("All events in effective scope");
  assert.deepEqual(page.errors, []);
});

test("legacy conditions stay visible in detail, preview and technical details", async (t) => {
  const condition = { field: "conclusion", operator: "in", values: ["failure", 3, true] } as const;
  const conditioned = routine({
    subscriptionId: "sub-conditions",
    title: "conditioned",
    types: ["github.workflow_run.completed"],
    conditions: [{ field: condition.field, operator: condition.operator, values: [...condition.values] }],
    rules: [],
  });
  const conditionOnly = routine({
    subscriptionId: "sub-only",
    title: "condition-only",
    types: [],
    conditions: [{ field: condition.field, operator: condition.operator, values: [...condition.values] }],
    rules: [],
  });
  const { page } = await openPanel({ snapshot: snapshot({ items: [conditioned, conditionOnly] }) });
  t.after(() => page.close(context));
  await see("conditioned");
  await see("Workflow run completed · 1 condition");
  await see("condition-only");
  await see("1 condition");
  notSee("All events in effective scope");
  await page.user.click(page.screen.getByText("conditioned"));
  await see("Subscription details");
  await see("Workflow run completed");
  await see("conclusion in failure, 3, true");
  await page.user.click(page.screen.getByText("Technical details"));
  await see('{"types":["github.workflow_run.completed"],"conditions":[{"field":"conclusion","operator":"in","values":["failure",3,true]}]}');
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("Subscription details");
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("This session");
  await page.user.click(page.screen.getByText("condition-only"));
  await see("Subscription details");
  await see("conclusion in failure, 3, true");
  notSee("All events in effective scope");
  assert.deepEqual(page.errors, []);
});

test("technical details show single-type rules and Chinese labels cover event rules and conditions", async (t) => {
  const withRules = routine({
    subscriptionId: "sub-rules",
    title: "event-rules",
    types: [],
    conditions: [],
    rules: [
      {
        type: "github.issue.opened",
        conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
      },
    ],
  });
  const { page } = await openPanel({ snapshot: snapshot({ items: [withRules] }), language: "zh-CN", withFacet: true });
  t.after(() => page.close(context));
  await see("1 条事件规则");
  notSee("有效范围内全部事件");
  await page.user.click(page.screen.getByText("event-rules"));
  await see("订阅详情");
  await see("订阅事件");
  await see("Issue 新建");
  notSee("事件规则 1 / 1");
  notSee("github.issue.opened");
  await see("conclusion in failure");
  await page.user.click(page.screen.getByText("技术详情"));
  await see('{"types":[],"rules":[{"type":"github.issue.opened","conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}]}');
  assert.deepEqual(page.errors, []);
});

test("an unpaired session shows a masked pairing link input to editors and pairs on submit", async (t) => {
  let paired = false;
  const link = "https://events.example/connect#one-time-secret-code";
  const active = connection({ consumerId: "consumer-new", connectionId: "conn-new", name: "pi-roam-session-a" });
  const { page, calls } = await openPanel({
    snapshot: snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [] }),
    impl: {
      list: () =>
        paired
          ? snapshot({ connection: active, consumerId: "consumer-new", items: [routine({ consumerId: "consumer-new" })] })
          : snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [] }),
      connect: (_session, connectionUrl) => {
        assert.equal(connectionUrl, link);
        paired = true;
        return active;
      },
    },
  });
  t.after(() => page.close(context));
  await see("Pair this session with Event Center");
  await see("Not paired");
  const input = page.screen.getByLabelText("Connection link") as HTMLInputElement;
  assert.equal(input.type, "password");
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Pair this session" })), true);
  fireEvent.change(input, { target: { value: link } });
  await waitFor(() => assert.equal(isDisabled(page.screen.getByRole("button", { name: "Pair this session" })), false));
  await page.user.click(page.screen.getByRole("button", { name: "Pair this session" }));
  await see("Paired");
  await see("consumer-new");
  await see("pi-x-ide");
  assert.deepEqual(
    calls.filter((call) => call.name === "connect").map((call) => ({ name: call.name, session: call.session, args: call.args })),
    [{ name: "connect", session: "session-a", args: { connectionUrl: link } }],
  );
  await waitFor(() => assert.equal(document.body.innerHTML.includes("one-time-secret-code"), false));
  assert.equal(page.screen.queryByLabelText("Connection link"), null);
  assert.equal(JSON.stringify(calls).includes("one-time-secret-code"), true, "the link was only passed to the pairing call");
  await waitFor(() => assert.equal(JSON.stringify(calls.filter((call) => call.name !== "connect")).includes("one-time-secret-code"), false));
  assert.deepEqual(page.errors, []);
});

test("pairing failure is safe, leaves the session unpaired and never echoes the link", async (t) => {
  const link = "https://events.example/connect#failed-secret-code";
  const { page, calls } = await openPanel({
    snapshot: snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [] }),
    impl: { connect: () => Promise.reject(new Error(`raw upstream detail ${link}`)) },
  });
  t.after(() => page.close(context));
  await see("Pair this session with Event Center");
  fireEvent.change(page.screen.getByLabelText("Connection link"), { target: { value: link } });
  await waitFor(() => assert.equal(isDisabled(page.screen.getByRole("button", { name: "Pair this session" })), false));
  await page.user.click(page.screen.getByRole("button", { name: "Pair this session" }));
  await see("Pairing failed. Check the link and ask the Event Center admin for a new one if it expired.");
  await see("Not paired");
  assert.equal(bodyText().includes("raw upstream detail"), false);
  assert.equal(bodyText().includes("failed-secret-code"), false);
  await waitFor(() => assert.equal(isDisabled(page.screen.getByRole("button", { name: "Pair this session" })), false));
  assert.equal((page.screen.getByLabelText("Connection link") as HTMLInputElement).type, "password");
  assert.equal(calls.filter((call) => call.name === "connect").length, 1);
  assert.deepEqual(page.errors, []);
});

test("readers cannot pair or disconnect", async (t) => {
  const unpairedPanel = await openPanel({
    snapshot: snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [], canEdit: false }),
  });
  try {
    await see("Only an editor of this session can pair or disconnect it.");
    assert.equal(unpairedPanel.page.screen.queryByLabelText("Connection link"), null);
    assert.equal(unpairedPanel.page.screen.queryByRole("button", { name: "Pair this session" }), null);
  } finally {
    await unpairedPanel.page.close(context);
  }
  const activePanel = await openPanel({ snapshot: snapshot({ canEdit: false }) });
  try {
    await see("pi-x-ide");
    const disconnect = activePanel.page.screen.getByRole("button", { name: "Disconnect" }) as HTMLButtonElement;
    assert.equal(isDisabled(disconnect), true);
    fireEvent.click(disconnect);
    assert.equal(activePanel.page.screen.queryByText(/Disconnect this session\?/), null);
    assert.equal(activePanel.calls.filter((call) => call.name === "disconnect").length, 0);
  } finally {
    await activePanel.page.close(context);
  }
});

test("disconnecting confirms, shows the unpaired state and preserves the connection on failure", async (t) => {
  const pending = deferred<RoutineConnection>();
  const { page, calls } = await openPanel({ impl: { disconnect: () => pending.promise } });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  await page.user.click(page.screen.getByRole("button", { name: "Disconnect" }));
  await see("Disconnect this session? It stops receiving events here. This session's subscriptions stay on its Consumer; pair again with a new link to resume.");
  assert.equal(document.activeElement, page.screen.getByRole("button", { name: "Cancel" }));
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  assert.equal(page.screen.queryByText(/Disconnect this session\?/), null);
  assert.equal(document.activeElement, page.screen.getByRole("button", { name: "Disconnect" }));
  assert.equal(calls.filter((call) => call.name === "disconnect").length, 0);
  await page.user.click(page.screen.getByRole("button", { name: "Disconnect" }));
  await page.user.click(page.screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => assert.equal(calls.filter((call) => call.name === "disconnect").length, 1));
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Disconnect" })), true);
  pending.resolve(unpaired());
  await see("Pair this session with Event Center");
  await see("Not paired");
  assert.equal(bodyText().includes("pi-x-ide"), false);
  assert.equal(page.screen.queryByRole("button", { name: "Disconnect" }), null);
  assert.equal(page.screen.queryByRole("button", { name: "Copy Consumer ID" }), null);
  assert.deepEqual(page.errors, []);
});

test("a failed disconnect keeps the confirmed connection", async (t) => {
  const { page, calls } = await openPanel({ impl: { disconnect: () => Promise.reject(new Error("raw disconnect failure")) } });
  t.after(() => page.close(context));
  await see("pi-x-ide");
  await page.user.click(page.screen.getByRole("button", { name: "Disconnect" }));
  await page.user.click(page.screen.getByRole("button", { name: "Disconnect" }));
  await see("Disconnect failed. The connection is unchanged. Try again.");
  await see("Paired");
  await see("consumer-72");
  await see("pi-x-ide");
  assert.equal(bodyText().includes("raw disconnect failure"), false);
  assert.equal(calls.filter((call) => call.name === "disconnect").length, 1);
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Disconnect" })), false);
  assert.deepEqual(page.errors, []);
});

test("a revoked connection shows its status and lets an editor pair again with a new link", async (t) => {
  const revoked = connection({ state: "revoked", consumerId: "consumer-72", connectionId: "conn-old", name: undefined, status: undefined });
  let paired = false;
  const active = connection({ state: "active", consumerId: "consumer-90", connectionId: "conn-new", name: "pi-roam-session-a", status: "active" });
  const { page, calls } = await openPanel({
    snapshot: snapshot({ configured: false, stream: "unknown", connection: revoked, consumerId: "consumer-72", items: [] }),
    impl: {
      list: () =>
        paired
          ? snapshot({ connection: active, consumerId: "consumer-90", items: [routine({ consumerId: "consumer-90" })] })
          : snapshot({ configured: false, stream: "unknown", connection: revoked, consumerId: "consumer-72", items: [] }),
      connect: () => {
        paired = true;
        return active;
      },
    },
  });
  t.after(() => page.close(context));
  await see("Revoked");
  await see("This connection was revoked. Pair this session again with a new link.");
  await see("consumer-72");
  await see("Delivery for this Consumer is paused until this session is paired again.");
  assert.ok(page.screen.getByLabelText("Connection link"));
  fireEvent.change(page.screen.getByLabelText("Connection link"), { target: { value: "https://events.example/connect#new-code" } });
  await waitFor(() => assert.equal(isDisabled(page.screen.getByRole("button", { name: "Pair this session" })), false));
  await page.user.click(page.screen.getByRole("button", { name: "Pair this session" }));
  await see("Paired");
  await see("consumer-90");
  await see("pi-x-ide");
  assert.equal(calls.filter((call) => call.name === "connect").length, 1);
  await waitFor(() => assert.equal(bodyText().includes("new-code"), false));
  assert.deepEqual(page.errors, []);
});

test("Chinese pairing messages render for the session panel", async (t) => {
  const { page } = await openPanel({
    language: "zh-CN",
    withFacet: true,
    snapshot: snapshot({ configured: false, stream: "unknown", connection: unpaired(), consumerId: undefined, items: [] }),
  });
  t.after(() => page.close(context));
  await see("配对当前会话");
  await see("未配对");
  await see("粘贴 Event Center 管理员签发的一次性连接链接，当前会话即可接收事件。每个会话有独立连接。");
  assert.ok(page.screen.getByLabelText("连接链接"));
  assert.ok(page.screen.getByRole("button", { name: "配对当前会话" }));
  assert.deepEqual(page.errors, []);
});

test("an unpaired session with an older Consumer shows a pending binding and keeps the old Consumer read-only", async (t) => {
  const { page, calls } = await openPanel({
    snapshot: snapshot({
      configured: false,
      stream: "unknown",
      connection: unpaired({ legacyConsumerId: "consumer-old" }),
      consumerId: undefined,
      items: [],
    }),
  });
  t.after(() => page.close(context));
  await see("Not paired");
  await see("Previous Consumer ID");
  await see("consumer-old");
  await see("Saved by an earlier plugin version. It is not used for delivery.");
  await see("This session kept its older Consumer and subscriptions but receives no events until it is paired again.");
  assert.ok(page.screen.getByLabelText("Connection link"), "an editor can pair the legacy session with a new link");
  assert.equal(page.screen.queryByRole("button", { name: "Copy Consumer ID" }), null, "the old Consumer is display-only");
  assert.deepEqual(calls.map((call) => call.name), ["list"], "displaying the legacy session triggers no Event Center write");
  assert.deepEqual(page.errors, []);
});

test("list marks subscriptions with saved instructions and leaves others unmarked", async (t) => {
  const { page } = await openPanel({
    snapshot: snapshot({
      items: [
        routine({ subscriptionId: "sub-doc", title: "alpha", hasInstructions: true }),
        routine({ subscriptionId: "sub-plain", title: "beta", hasInstructions: false }),
      ],
    }),
  });
  t.after(() => page.close(context));
  await see("alpha");
  await see("beta");
  const marked = document.querySelector('[data-routine="sub-doc"]') as HTMLElement;
  const plain = document.querySelector('[data-routine="sub-plain"]') as HTMLElement;
  assert.match(marked.textContent ?? "", /Instructions set/);
  assert.equal((plain.textContent ?? "").includes("Instructions set"), false);
  assert.equal((document.body.textContent ?? "").match(/Instructions set/g)?.length, 1);
  assert.deepEqual(page.errors, []);
});

test("detail shows persisted instructions as plain text with version, update time and source", async (t) => {
  const raw = "Line 1\n<b>bold</b> <script>window.__xss = 1</script> & **markdown**";
  const { page } = await openPanel({
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: true }),
        instructions: instructions({ text: raw, revision: 4, updatedAt: "2027-01-01T10:20:30Z", updatedBy: "mcp" }),
        deliveries: [delivery()],
      }),
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("Instructions");
  await see("Revision 4");
  await see("Updated");
  await see("MCP");
  assert.ok(document.querySelector('time[datetime="2027-01-01T10:20:30Z"]'), "the modification time is machine-readable");
  const text = document.querySelector("[data-instructions-text]") as HTMLElement;
  assert.ok(text);
  assert.equal(text.textContent, raw, "instructions stay plain text, including markup and Markdown");
  assert.equal(text.querySelector("b, script, strong, em"), null, "instructions are never rendered as HTML or Markdown");
  assert.equal(text.children.length, 0);
  assert.ok(page.screen.getByRole("button", { name: "Edit instructions" }));
  assert.deepEqual(page.errors, []);
});

test("viewers read instructions without editing controls", async (t) => {
  const { page } = await openPanel({
    snapshot: snapshot({ canEdit: false, items: [routine({ hasInstructions: true })] }),
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: true }),
        instructions: instructions({ text: "read only **rule**", revision: 2, updatedAt: "2027-01-01T09:00:00Z", updatedBy: "management" }),
        deliveries: [],
      }),
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("read only **rule**");
  await see("Revision 2");
  await see("Management");
  assert.equal(page.screen.queryByRole("button", { name: /Edit instructions|Add instructions|Clear|Save|Cancel/ }), null);
  assert.equal(page.screen.queryByLabelText("Subscription instructions"), null);
  assert.deepEqual(page.errors, []);
});

test("editors add multiline instructions, prevent duplicate saves and update the marker and metadata", async (t) => {
  const pending = deferred<RoutineInstructionsUpdate>();
  const saved = instructions({ text: "line 1\nline 2 ✨", revision: 1, updatedAt: "2027-01-02T01:02:03Z", updatedBy: "receiver" });
  let writeCalls = 0;
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: false })] }),
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: false }),
        instructions: instructions(),
        deliveries: [],
      }),
      setInstructions: () => {
        writeCalls++;
        return pending.promise;
      },
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("No instructions saved.");
  await see("Revision 0");
  await see("Legacy data");
  await page.user.click(page.screen.getByRole("button", { name: "Add instructions" }));
  const editor = page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement;
  assert.equal(editor.value, "");
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Clear" })), true, "clear is disabled for an empty draft");
  fireEvent.change(editor, { target: { value: "line 1\nline 2 ✨" } });
  await see("15 / 16000");
  const save = page.screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await page.user.click(save);
  await waitFor(() => assert.equal(writeCalls, 1));
  assert.equal(isDisabled(save), true);
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Clear" })), true);
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Cancel" })), true);
  assert.equal((page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement).disabled, true);
  fireEvent.click(save);
  assert.equal(writeCalls, 1, "a duplicate submit while saving starts no second write");
  pending.resolve({ status: "saved", instructions: saved });
  await see("Revision 1");
  await see("Receiver");
  await see("Instructions saved.");
  assert.ok(document.querySelector('time[datetime="2027-01-02T01:02:03Z"]'));
  assert.equal((document.querySelector("[data-instructions-text]") as HTMLElement | null)?.textContent, "line 1\nline 2 ✨");
  assert.equal(page.screen.queryByLabelText("Subscription instructions"), null);
  const write = calls.find((call) => call.name === "setInstructions");
  assert.deepEqual(write, {
    name: "setInstructions",
    session: "session-a",
    args: { subscriptionId: "sub-1", instructions: "line 1\nline 2 ✨", expectedRevision: 0 },
  });
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("This session");
  const row = document.querySelector('[data-routine="sub-1"]') as HTMLElement;
  assert.match(row.textContent ?? "", /Instructions set/);
  assert.deepEqual(page.errors, []);
});

test("editing supports cancel, clear and client-side validation without server calls", async (t) => {
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: true }),
        instructions: instructions({ text: "keep\n- old", revision: 5, updatedBy: "management" }),
        deliveries: [],
      }),
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("keep\n- old");
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  let editor = page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement;
  assert.equal(editor.value, "keep\n- old");
  fireEvent.change(editor, { target: { value: "discarded" } });
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  await see("keep\n- old");
  assert.equal(page.screen.queryByLabelText("Subscription instructions"), null);
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  editor = page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement;
  assert.equal(editor.value, "keep\n- old", "cancel discards the draft");
  await page.user.click(page.screen.getByRole("button", { name: "Clear" }));
  assert.equal(editor.value, "");
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Clear" })), true);
  fireEvent.change(editor, { target: { value: "a😀中" } });
  await see("3 / 16000");
  fireEvent.change(editor, { target: { value: "😀".repeat(16001) } });
  await see("Instructions must be 16000 characters or fewer.");
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Save" })), true);
  fireEvent.change(editor, { target: { value: "good\u0000bad" } });
  await see("Instructions must not contain NUL characters.");
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Save" })), true);
  const validation = document.querySelector('[data-instructions-message="error"]');
  assert.ok(validation);
  assert.equal(validation.textContent?.includes("good"), false, "validation never echoes the draft");
  assert.equal(validation.textContent?.includes("bad"), false, "validation never echoes the draft");
  fireEvent.change(editor, { target: { value: "😀".repeat(16000) } });
  await waitFor(() => assert.equal(isDisabled(page.screen.getByRole("button", { name: "Save" })), false));
  assert.equal(bodyText().includes("Instructions must be 16000 characters or fewer."), false);
  assert.equal(calls.filter((call) => call.name === "setInstructions").length, 0);
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  await see("keep\n- old");
  assert.deepEqual(page.errors, []);
});

test("clearing and saving an empty draft clears saved instructions and removes the list marker", async (t) => {
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: true }),
        instructions: instructions({ text: "rule", revision: 2, updatedBy: "management" }),
        deliveries: [],
      }),
      setInstructions: (_session, _id, text, expectedRevision) => ({
        status: "saved",
        instructions: instructions({ text, revision: expectedRevision + 1, updatedAt: "2027-01-02T00:00:00Z", updatedBy: "receiver" }),
      }),
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  await page.user.click(page.screen.getByRole("button", { name: "Clear" }));
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("No instructions saved.");
  await see("Revision 3");
  const write = calls.find((call) => call.name === "setInstructions");
  assert.deepEqual(write?.args, { subscriptionId: "sub-1", instructions: "", expectedRevision: 2 });
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("This session");
  const row = document.querySelector('[data-routine="sub-1"]') as HTMLElement;
  assert.equal((row.textContent ?? "").includes("Instructions set"), false);
  assert.deepEqual(page.errors, []);
});

test("a failed instruction save keeps the draft and stays editable", async (t) => {
  let attempts = 0;
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: true }),
        instructions: instructions({ text: "old", revision: 1, updatedBy: "management" }),
        deliveries: [],
      }),
      setInstructions: (_session, _id, text, expectedRevision) => {
        attempts++;
        if (attempts === 1) return Promise.reject(new Error("refused"));
        return {
          status: "saved",
          instructions: instructions({ text, revision: expectedRevision + 1, updatedAt: "2027-01-02T00:00:00Z", updatedBy: "receiver" }),
        };
      },
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  const editor = page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: "kept draft" } });
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("The instructions were not saved. Your draft is kept. Try again.");
  assert.equal((page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement).value, "kept draft");
  assert.equal(isDisabled(page.screen.getByRole("button", { name: "Save" })), false);
  await see("Revision 1");
  assert.equal(bodyText().includes("Revision 2"), false, "a failed save does not advance the displayed revision");
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("Instructions saved.");
  assert.equal((document.querySelector("[data-instructions-text]") as HTMLElement | null)?.textContent, "kept draft");
  await see("Revision 2");
  assert.equal(calls.filter((call) => call.name === "setInstructions").length, 2);
  assert.deepEqual(page.errors, []);
});

test("a version conflict keeps the draft, refreshes the latest saved version and saves with the refreshed revision", async (t) => {
  let detailCalls = 0;
  const writes: { instructions: string; expectedRevision: number }[] = [];
  const { page, calls } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      detail: () => {
        detailCalls++;
        return {
          routine: routine({ hasInstructions: true }),
          instructions:
            detailCalls === 1
              ? instructions({ text: "server v1", revision: 1, updatedAt: "2027-01-01T09:00:00Z", updatedBy: "management" })
              : instructions({ text: "server v2", revision: 2, updatedAt: "2027-01-02T09:00:00Z", updatedBy: "receiver" }),
          deliveries: [],
        };
      },
      setInstructions: (_session, _id, text, expectedRevision) => {
        writes.push({ instructions: text, expectedRevision });
        if (expectedRevision === 1) return { status: "conflict" };
        return {
          status: "saved",
          instructions: instructions({ text, revision: expectedRevision + 1, updatedAt: "2027-01-03T09:00:00Z", updatedBy: "receiver" }),
        };
      },
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("server v1");
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  fireEvent.change(page.screen.getByLabelText("Subscription instructions"), { target: { value: "my draft" } });
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("These instructions changed elsewhere. Your draft is kept and the latest saved version was loaded. Review it before saving again.");
  assert.equal((page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement).value, "my draft", "the draft survives the conflict refresh");
  await see("Latest saved version");
  const latest = document.querySelector("[data-instructions-latest]") as HTMLElement;
  assert.ok(latest);
  assert.match(latest.textContent ?? "", /server v2/);
  assert.equal(detailCalls, 2, "the panel refreshes the latest detail after a conflict");
  assert.deepEqual(writes, [{ instructions: "my draft", expectedRevision: 1 }], "a conflict is not retried blindly");
  await see("Revision 2");
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("Instructions saved.");
  await see("Revision 3");
  assert.deepEqual(writes, [
    { instructions: "my draft", expectedRevision: 1 },
    { instructions: "my draft", expectedRevision: 2 },
  ]);
  assert.equal(bodyText().includes("These instructions changed elsewhere."), false, "the conflict notice clears after a successful save");
  assert.ok(document.querySelector('time[datetime="2027-01-03T09:00:00Z"]'));
  assert.equal((document.querySelector("[data-instructions-text]") as HTMLElement | null)?.textContent, "my draft");
  assert.equal(calls.filter((call) => call.name === "detail").length, 2);
  assert.deepEqual(page.errors, []);
});

test("a conflict refresh failure keeps the draft and a later refresh allows saving with the fresh revision", async (t) => {
  let detailCalls = 0;
  const writes: number[] = [];
  const { page } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      list: () => snapshot({ items: [routine({ hasInstructions: true })] }),
      detail: () => {
        detailCalls++;
        if (detailCalls === 2) throw new Error("detail down");
        return {
          routine: routine({ hasInstructions: true }),
          instructions:
            detailCalls === 1
              ? instructions({ text: "server v1", revision: 1, updatedAt: "2027-01-01T09:00:00Z", updatedBy: "management" })
              : instructions({ text: "server v2", revision: 2, updatedAt: "2027-01-02T09:00:00Z", updatedBy: "mcp" }),
          deliveries: [],
        };
      },
      setInstructions: (_session, _id, text, expectedRevision) => {
        writes.push(expectedRevision);
        if (expectedRevision < 2) return { status: "conflict" };
        return {
          status: "saved",
          instructions: instructions({ text, revision: 3, updatedAt: "2027-01-03T09:00:00Z", updatedBy: "receiver" }),
        };
      },
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  fireEvent.change(page.screen.getByLabelText("Subscription instructions"), { target: { value: "my draft" } });
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("These instructions changed elsewhere. Your draft is kept, but the latest version could not be loaded. Refresh and try again.");
  assert.equal((page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement).value, "my draft");
  assert.deepEqual(writes, [1]);
  await page.user.click(page.screen.getByLabelText("Refresh"));
  await see("Revision 2");
  assert.equal((page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement).value, "my draft", "refresh keeps the draft");
  await waitFor(() => assert.equal(isDisabled(page.screen.getByRole("button", { name: "Save" })), false));
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("Instructions saved.");
  await see("Revision 3");
  assert.deepEqual(writes, [1, 2]);
  assert.equal(detailCalls, 3);
  assert.deepEqual(page.errors, []);
});

test("a manual refresh while editing keeps the draft", async (t) => {
  let detailCalls = 0;
  const { page } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      list: () => snapshot({ items: [routine({ hasInstructions: true })] }),
      detail: () => {
        detailCalls++;
        return {
          routine: routine({ hasInstructions: true }),
          instructions:
            detailCalls === 1
              ? instructions({ text: "server v1", revision: 1, updatedBy: "management" })
              : instructions({ text: "server v2", revision: 2, updatedAt: "2027-01-02T00:00:00Z", updatedBy: "receiver" }),
          deliveries: [],
        };
      },
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("server v1");
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  fireEvent.change(page.screen.getByLabelText("Subscription instructions"), { target: { value: "draft survives refresh" } });
  await page.user.click(page.screen.getByLabelText("Refresh"));
  await see("Revision 2");
  assert.equal((page.screen.getByLabelText("Subscription instructions") as HTMLTextAreaElement).value, "draft survives refresh");
  await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
  await see("server v2");
  assert.equal(bodyText().includes("draft survives refresh"), false);
  assert.deepEqual(page.errors, []);
});

test("a delayed refresh response cannot overwrite a confirmed instruction save", async (t) => {
  const pendingRefresh = deferred<RoutineDetail>();
  let detailCalls = 0;
  const { page } = await openPanel({
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      list: () => snapshot({ items: [routine({ hasInstructions: false })] }),
      detail: () => {
        detailCalls++;
        if (detailCalls === 1) {
          return {
            routine: routine({ hasInstructions: true }),
            instructions: instructions({ text: "old text", revision: 1, updatedAt: "2027-01-01T09:00:00Z", updatedBy: "management" }),
            deliveries: [],
          };
        }
        return pendingRefresh.promise;
      },
      setInstructions: (_session, _id, text, expectedRevision) => ({
        status: "saved",
        instructions: instructions({ text, revision: expectedRevision + 1, updatedAt: "2027-01-03T00:00:00Z", updatedBy: "receiver" }),
      }),
    },
  });
  t.after(() => page.close(context));
  await openDetail(page);
  await see("old text");
  await page.user.click(page.screen.getByLabelText("Refresh"));
  await waitFor(() => assert.equal(detailCalls, 2));
  await page.user.click(page.screen.getByRole("button", { name: "Edit instructions" }));
  fireEvent.change(page.screen.getByLabelText("Subscription instructions"), { target: { value: "new text" } });
  await page.user.click(page.screen.getByRole("button", { name: "Save" }));
  await see("Revision 2");
  assert.equal((document.querySelector("[data-instructions-text]") as HTMLElement | null)?.textContent, "new text");
  pendingRefresh.resolve({
    routine: routine({ hasInstructions: true }),
    instructions: instructions({ text: "old text", revision: 1, updatedAt: "2027-01-01T09:00:00Z", updatedBy: "management" }),
    deliveries: [],
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await see("new text");
  assert.equal(bodyText().includes("old text"), false, "the stale refresh does not replace the confirmed save");
  await see("Revision 2");
  await page.user.click(page.screen.getByLabelText("Back"));
  await see("This session");
  const row = document.querySelector('[data-routine="sub-1"]') as HTMLElement;
  assert.match(row.textContent ?? "", /Instructions set/);
  assert.deepEqual(page.errors, []);
});

test("Chinese instruction messages render for the session panel", async (t) => {
  const { page } = await openPanel({
    language: "zh-CN",
    withFacet: true,
    snapshot: snapshot({ items: [routine({ hasInstructions: true })] }),
    impl: {
      detail: () => ({
        routine: routine({ hasInstructions: true }),
        instructions: instructions({ text: "规则正文", revision: 2, updatedAt: "2027-01-01T10:00:00Z", updatedBy: "management" }),
        deliveries: [],
      }),
    },
  });
  t.after(() => page.close(context));
  await see("已设指令");
  await page.user.click(page.screen.getByText("pi-x-ide"));
  await see("订阅详情");
  await see("指令");
  await see("规则正文");
  await see("版本 2");
  await see("管理端");
  await page.user.click(page.screen.getByRole("button", { name: "编辑指令" }));
  await see("保存");
  assert.ok(page.screen.getByLabelText("订阅指令"));
  assert.ok(page.screen.getByRole("button", { name: "清空" }));
  await page.user.click(page.screen.getByRole("button", { name: "取消" }));
  await see("规则正文");
  assert.deepEqual(page.errors, []);
});
