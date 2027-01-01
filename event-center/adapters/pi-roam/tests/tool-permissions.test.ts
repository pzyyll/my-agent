// Host tool switches for the Event Center worker: the retired business tools stay unregistered under every stored
// switch list, legacy disabled choices neither grant nor withhold anything, and the platform event_connection tool
// follows its host switch (event_connection / manage). No Event Center request happens on local status calls.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
import { createReceiverFixture } from "./support/receiver-fixture.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION", "EVENT_CENTER_TRANSPORT"];
const LEGACY_VERBS = [
  "list_sources", "watch_github_repository", "watch_github_releases", "create_webhook", "list_subscriptions",
  "manage_subscription", "unsubscribe", "pause", "resume", "history", "get_subscription", "preview_subscription",
  "check_github_hook", "add_github_hook_events", "get_event", "list_deliveries", "replay_event",
];

async function runScript(h: any, code: string): Promise<any> {
  h.respond([fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
  const settled = await h.ask("Run this script.", context);
  assert.equal(settled.status, "done");
  const text = h.results().at(-1)!.text as string;
  const marker = text.split("Output:\n");
  return JSON.parse((marker[1] ?? text).trim());
}

test("legacy switches never restore retired tools; the platform event_connection tool follows its host switch only", { timeout: 120000 }, async () => {
  const fixture = await createReceiverFixture();
  const fixtureUrl = await fixture.listen();
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.EVENT_CENTER_URL = fixtureUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_operator_only_admin";
  process.env.EVENT_CENTER_CONSUMER_ID = "11111111-1111-1111-1111-111111111111";
  process.env.EVENT_CENTER_SESSION = "legacy-session";
  process.env.EVENT_CENTER_CONSUMER_KEY = "ec_legacy_consumer_key";
  process.env.EVENT_CENTER_TRANSPORT = "long-poll";
  const cases: { disabled: string[]; connectionOff: boolean }[] = [
    { disabled: [], connectionOff: false },
    { disabled: ["subscribe", "history", "replay_event"], connectionOff: false },
    { disabled: ["event_connection"], connectionOff: true },
    { disabled: ["manage"], connectionOff: false },
  ];
  try {
    for (const { disabled, connectionOff } of cases) {
      const folder = mkdtempSync(path.join(tmpdir(), "ec-permissions-"));
      let t: any, h: any;
      try {
        t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
        const device = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
        h = await testHarness(t, {
          plugins: [ROOT, builtInPlugin("mentions")],
          location: { machine: device as never, folder: ids.folder(realpathSync(folder)) },
        }, context);
        const store = await thingsStore(t.host, context);
        const boss = await owner(t, context);
        const made = await store.make(
          { kind: EventCenterToolsKind.name, name: "Event Center", workspace: h.workspace, input: { disabled }, by: { kind: "person", person: boss.person } },
          context,
        );
        assert.ok(made);
        // Allow the harness to observe the held thing before the request.
        await new Promise((resolve) => setTimeout(resolve, 250));
        const names = LEGACY_VERBS.map((verb) => `event__center__tools__${verb}`);
        const result = await runScript(h, `
          const out = { legacy: {}, connection: {} };
          for (const name of ${JSON.stringify(names)}) {
            let tool;
            try { tool = tools[name]; } catch { tool = undefined; }
            if (typeof tool !== "function") { out.legacy[name] = "missing"; continue; }
            try { await tool({}); out.legacy[name] = "called"; } catch { out.legacy[name] = "refused"; }
          }
          let tool;
          try { tool = tools.event__center__tools__event_connection; } catch { tool = undefined; }
          if (typeof tool !== "function") { out.connection.availability = "missing"; return out; }
          out.connection.availability = "function";
          try { out.connection.status = await tool({ action: "status" }); }
          catch (error) { out.connection.status = "refused"; }
          return out;
        `);
        for (const name of names) {
          assert.equal(result.legacy[name], "missing", `${name} must not be registered (legacy switches ${JSON.stringify(disabled)})`);
        }
        if (connectionOff) {
          // The host switches the tool off: it is either omitted or refused at call time, never reports status.
          assert.notEqual(result.connection.status?.state, "unpaired", "a switched-off event_connection tool is not callable");
        } else {
          assert.equal(result.connection.availability, "function", "event_connection is offered unless its switch is off");
          assert.deepEqual(result.connection.status, { state: "unpaired" }, "legacy disabled entries do not gate the platform tool");
        }
        assert.equal(fixture.state.requests.length, 0, "no old tool call or local status reaches Event Center");
        assert.equal(fixture.openStreams("11111111-1111-1111-1111-111111111111"), 0, "old env variables start no receiver stream");
      } finally {
        await h?.close(context).catch(() => {});
        await t?.close(context).catch(() => {});
        rmSync(folder, { recursive: true, force: true });
      }
    }
  } finally {
    await fixture.close();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});
