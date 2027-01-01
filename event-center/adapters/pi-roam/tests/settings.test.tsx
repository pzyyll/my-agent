import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { fireEvent } from "@testing-library/dom";
import { allow, BACKGROUND_CONTEXT as context, deny } from "@earendil-works/pi-roam/v1";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { EventCenterSettings } from "../contract.ts";
import { SettingsPanel } from "../settings.tsx";
import webFacet from "../web.tsx";

async function openSettings(owner = true) {
  let state = { configured: false, baseUrl: "", token: false, github: false };
  const secrets = new Map<string, string>();
  const page = await pageStandIns({
    facets: [{ name: "event.center", facet: webFacet }], builtIns: ["things", "preferences", "transcript"],
    serve: [{ serve(host) { host.serve(EventCenterSettings, () => ({
      read: async () => state,
      save: async ({ baseUrl }: { baseUrl: string }) => (state = { ...state, baseUrl, configured: true }),
      setSecret: async ({ slot, value }: { slot: "token" | "github"; value: string }) => { secrets.set(slot, value); return state = { ...state, [slot]: true }; },
      removeSecret: async ({ slot }: { slot: "token" | "github" }) => { secrets.delete(slot); return state = { ...state, [slot]: false }; },
    }), { admit: (_p: any, _caller: any, self: any) => self.derive([], () => owner ? allow({}) : deny("Owner only")) }); } }],
  }, context);
  page.render(createElement(SettingsPanel));
  return { page, secrets, state: () => state };
}

test("owner saves only the URL and sees only the Event Center token field", async (t) => {
  const { page, state } = await openSettings(); t.after(() => page.close(context));
  const url = await page.screen.findByLabelText("Event Center URL");
  assert.equal(document.querySelector('input[type="password"]'), null);
  fireEvent.change(url, { target: { value: "https://events.example.org" } });
  await page.user.click(page.screen.getByText("Save settings"));
  await page.screen.findByLabelText("Event Center token");
  // The slimmed plugin no longer offers a GitHub credential entry; the legacy Vault value stays untouched.
  assert.equal(page.screen.queryByLabelText("GitHub token (optional)"), null);
  assert.equal(page.screen.queryByText("GitHub token (optional)"), null);
  assert.equal(document.body.textContent?.includes("GitHub token"), false);
  assert.equal(page.screen.queryByText(/Set GitHub token|Replace GitHub token|Remove GitHub token/), null);
  assert.equal(document.querySelector('input[placeholder*="Session"]'), null);
  assert.equal(document.body.textContent?.includes("Owner approvals"), false);
  assert.equal(state().baseUrl, "https://events.example.org");
  assert.deepEqual(page.errors, []);
});

test("only the owner sees the form", async (t) => {
  const { page } = await openSettings(false); t.after(() => page.close(context));
  await page.screen.findByText(/Only the owner/); assert.equal(document.querySelector("input"), null);
});

test("owner sets, replaces and removes the Event Center token without echo", async (t) => {
  const { page, secrets } = await openSettings(); t.after(() => page.close(context));
  fireEvent.change(await page.screen.findByLabelText("Event Center URL"), { target: { value: "https://events.example.org" } });
  await page.user.click(page.screen.getByText("Save settings"));
  for (const verb of ["Set", "Replace"]) {
    const input = await page.screen.findByLabelText("Event Center token") as HTMLInputElement;
    assert.equal(input.type, "password"); assert.equal(input.value, "");
    const value = `token-${verb}-private`;
    fireEvent.change(input, { target: { value } });
    await page.user.click(page.screen.getByText(`${verb} Event Center token`));
    await page.screen.findByText("Remove Event Center token");
    assert.equal(secrets.get("token"), value);
    assert.equal(secrets.has("github"), false);
    assert.equal((page.screen.getByLabelText("Event Center token") as HTMLInputElement).value, "");
    assert.ok(!document.body.innerHTML.includes(value));
    assert.equal(!!page.screen.queryByLabelText("Event Center URL"), false);
  }
  await page.user.click(page.screen.getByText("Remove Event Center token"));
  await page.screen.findByText("Set Event Center token"); assert.equal(secrets.has("token"), false);
  assert.ok(page.screen.queryByLabelText("Event Center URL"));
  assert.deepEqual(page.errors, []);
});
