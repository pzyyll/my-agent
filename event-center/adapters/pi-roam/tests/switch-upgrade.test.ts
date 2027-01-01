import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { EventCenterToolsKind } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

test("a v1 Event Center store keeps disabled tools when new switches become available", { timeout: 45000 }, async () => {
  const old = mkdtempSync(path.join(tmpdir(), "ec-switch-v1-"));
  // Freeze the shipped declaration, independent of the current plugin's switch names and version.
  copyFileSync(path.join(root, "plugin.json"), path.join(old, "plugin.json"));
  writeFileSync(path.join(old, "server.ts"), `
    import { defineFacet, plugin } from "@earendil-works/pi-roam/v1";
    import { switchesValue, toolSwitches } from "@earendil-works/pi-roam/v1/harness";
    import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
    const ec = plugin("event.center");
    const names = ["list_sources", "watch_github_repository", "watch_github_releases", "create_webhook",
      "list_subscriptions", "subscribe", "unsubscribe", "pause", "resume", "history"] as const;
    const kind = ec.thing("tools", { ...toolSwitches(names, "Event Center"),
      seed: { name: "Event Center", input: { disabled: ["subscribe", "manage"] } } });
    const value = ec.thingValue(kind, "switches", switchesValue(names));
    export default defineFacet(host => serveToolSwitches(host, kind, names, value));
  `);
  const v1 = await testServer({ plugins: [old], leaveOut: ["ssh"] }, context);
  try {
    const workspace = (await thingsStore(v1.host, context)).pi;
    const thing = await v1.host.root(async (ctx) => {
      const ref = await ctx.get(OneThing, { kind: EventCenterToolsKind.name });
      return ref.thing.value;
    }, context);
    assert.ok(thing);
    const params = { workspace, thing: thing as never };
    await v1.stop(context);
    const current = await testServer({ dataDir: v1.dataDir, plugins: [root], leaveOut: ["ssh"] }, context);
    try {
      await current.host.root(async (ctx) => {
        const switches = await ctx.get(EventCenterToolsKind.contract, params, { readyTimeout: 8000 });
        assert.deepEqual(switches.disabled?.value, ["subscribe", "manage"]);
        assert.deepEqual(await switches.switchTool!({ tool: "replay_event", on: false }, ctx), ["subscribe", "replay_event", "manage"]);
      }, context);
    } finally { await current.close(context); }
  } finally {
    await v1.close(context);
    rmSync(old, { recursive: true, force: true });
  }
});
