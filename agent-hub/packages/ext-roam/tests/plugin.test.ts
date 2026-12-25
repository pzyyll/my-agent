// The actual package loaded by Pi Roam's plugin loader, not a snapshot of its manifest: the server facet serves its
// contracts and the worker facet installs the Agent Hub tools and prompt section in a real harness. The web facet is
// loaded from the same package by the page stand-ins in web.test.tsx.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  builtInPlugin,
  owner,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  type TestServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import type { DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubSessionSettings } from "../contract.ts";
import { context, removeDir, ROOT, startTestHub, tempDir } from "./support.ts";

let hubHome: string;
let daemon: DaemonHandle;

before(async () => {
  hubHome = tempDir("roam-hub-plugin-home-");
  daemon = await startTestHub(hubHome);
});

after(async () => {
  await daemon?.close();
  removeDir(hubHome);
});

test("the Roam plugin loader discovers the package and serves its server facet", async () => {
  const t: TestServer = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, context);
  try {
    assert.deepEqual(t.errors, []);
    const boss = await owner(t, context);
    const client = await t.client(boss, context);
    const ref = await client.get(
      HubSessionSettings,
      { session: ids.session("not-a-session") },
      context,
    );
    try {
      // The contract is served by the loaded server facet: a session without a row reads as enabled.
      assert.equal(ref.enabled.value, true);
    } finally {
      ref.release();
    }
  } finally {
    await t.close(context);
  }
});

test("the package's worker facet builds and installs its tools and prompt section", async () => {
  const t: TestServer = await testServer(
    { plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] },
    context,
  );
  let h: Awaited<ReturnType<typeof testHarness>> | undefined;
  try {
    h = await testHarness(
      t,
      {
        plugins: [ROOT, builtInPlugin("mentions")],
      },
      context,
    );
    h.respond([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: "return { list_agents: typeof tools.agent__hub__roam__tools__list_agents, send: typeof tools.agent__hub__roam__tools__send, reply: typeof tools.agent__hub__roam__tools__reply, rename: typeof tools.agent__hub__roam__tools__rename, wait: typeof tools.agent__hub__roam__tools__wait, blackboard: typeof tools.agent__hub__roam__tools__blackboard, claim: typeof tools.agent__hub__roam__tools__claim };",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Present.")]),
    ]);
    assert.equal((await h.ask("Which tools do you have?", context)).status, "done");
    const result = h.results()[0];
    assert.ok(result !== undefined && !result.isError, "the script ran with the installed tools");
    const json = JSON.parse(
      result.text.slice(result.text.indexOf("Output:\n") + "Output:\n".length),
    );
    assert.deepEqual(json, {
      list_agents: "function",
      send: "function",
      reply: "function",
      rename: "function",
      wait: "function",
      blackboard: "function",
      claim: "function",
    });
    assert.ok(h.sections().has("agent-hub-peers"), "the prompt section is installed");
    assert.deepEqual(h.errors, []);
  } finally {
    await h?.close(context);
    await t.close(context);
  }
});
