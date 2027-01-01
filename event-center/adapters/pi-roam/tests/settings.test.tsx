import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { allow, BACKGROUND_CONTEXT as context, deny } from "@earendil-works/pi-roam/v1";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { EventCenterSettings } from "../contract.ts";
import { SettingsPanel } from "../settings.tsx";
import webFacet from "../web.tsx";

async function openSettings(owner = true) {
  const page = await pageStandIns({
    facets: [{ name: "event.center", facet: webFacet }], builtIns: ["things", "preferences", "transcript"],
    serve: [{ serve(host) { host.serve(EventCenterSettings, () => ({
      read: async () => ({ configured: false, baseUrl: "", token: false, github: false }),
      save: async () => { throw new Error("the settings page must not save"); },
      setSecret: async () => { throw new Error("the settings page must not set secrets"); },
      removeSecret: async () => { throw new Error("the settings page must not remove secrets"); },
    }), { admit: (_p: any, _caller: any, self: any) => self.derive([], () => owner ? allow({}) : deny("Owner only")) }); } }],
  }, context);
  page.render(createElement(SettingsPanel));
  return { page };
}

test("the settings page is read-only guidance with no management key or credential inputs", async (t) => {
  const { page } = await openSettings();
  t.after(() => page.close(context));
  await page.screen.findByText("Pair each session separately");
  await page.screen.findByText(/Open a session's Routines panel to paste a link/);
  await page.screen.findByText(/no longer stores an Event Center token/);
  assert.equal(document.querySelector("input, textarea, select"), null, "no editable field remains on the settings page");
  assert.equal(document.querySelector("button"), null, "the settings page offers no credential actions");
  assert.equal(document.querySelector('input[type="password"]'), null);
  assert.equal(page.screen.queryByText(/Set Event Center token|Replace Event Center token|Remove Event Center token/), null);
  assert.equal(page.screen.queryByText(/GitHub token/), null);
  assert.equal(document.body.textContent?.includes("Owner approvals"), false);
  assert.deepEqual(page.errors, []);
});

test("only the owner sees the connection guidance", async (t) => {
  const { page } = await openSettings(false);
  t.after(() => page.close(context));
  await page.screen.findByText(/Only the owner/);
  assert.equal(document.querySelector("input"), null);
  assert.equal(page.screen.queryByText("Pair each session separately"), null);
  assert.deepEqual(page.errors, []);
});
