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
  let state = {
    configured: false,
    baseUrl: "",
    consumerId: "",
    session: "",
    admin: false,
    consumer: false,
    github: false,
  };
  const secrets = new Map<string, string>();
  const page = await pageStandIns(
    {
      facets: [{ name: "event.center", facet: webFacet }],
      builtIns: ["things", "preferences"],
      serve: [
        {
          serve(host) {
            host.serve(
              EventCenterSettings,
              () => ({
                read: async () => state,
                save: async (fields) => (state = { ...state, ...fields, configured: true }),
                setSecret: async ({ slot, value }) => {
                  secrets.set(slot, value);
                  return (state = { ...state, [slot]: true });
                },
                removeSecret: async ({ slot }) => {
                  secrets.delete(slot);
                  return (state = { ...state, [slot]: false });
                },
              }),
              {
                admit: (_params, _caller, self) =>
                  self.derive([], () => (owner ? allow({}) : deny("Owner only"))),
              },
            );
          },
        },
      ],
    },
    context,
  );
  page.render(createElement(SettingsPanel));
  return { page, secrets, state: () => state };
}

test("owner saves a base URL without a consumer ID or receiving session before adding credentials", async (t) => {
  const { page, state } = await openSettings();
  t.after(() => page.close(context));
  const url = await page.screen.findByLabelText("Base URL");
  assert.equal(document.querySelector('input[type="password"]'), null);
  fireEvent.change(url, { target: { value: "https://events.example.org" } });
  await page.user.click(page.screen.getByText("Save settings"));
  await page.screen.findByLabelText("Admin key");
  assert.equal(state().baseUrl, "https://events.example.org");
  assert.equal(state().consumerId, "");
  assert.equal(state().session, "");
  assert.deepEqual(page.errors, []);
});

test("only the owner sees the connection form", async (t) => {
  const { page } = await openSettings(false);
  t.after(() => page.close(context));
  await page.screen.findByText(/Only the owner/);
  assert.equal(document.querySelector("input"), null);
});

test("owner sets, replaces and removes each masked credential independently without echo", async (t) => {
  const { page, secrets } = await openSettings();
  t.after(() => page.close(context));
  fireEvent.change(await page.screen.findByLabelText("Base URL"), {
    target: { value: "https://events.example.org" },
  });
  await page.user.click(page.screen.getByText("Save settings"));
  const slots = [
    ["github", "GitHub token"],
    ["admin", "Admin key"],
    ["consumer", "Consumer key"],
  ] as const;
  for (const [slot, label] of slots) {
    for (const verb of ["Set", "Replace"]) {
      const input = (await page.screen.findByLabelText(label)) as HTMLInputElement;
      assert.equal(input.type, "password");
      assert.equal(input.value, "");
      const value = `${slot}-${verb}-private`;
      fireEvent.change(input, { target: { value } });
      await page.user.click(page.screen.getByText(`${verb} ${label}`));
      await page.screen.findByText(`Remove ${label}`);
      assert.equal(secrets.get(slot), value);
      assert.equal((page.screen.getByLabelText(label) as HTMLInputElement).value, "");
      assert.ok(!document.body.innerHTML.includes(value));
    }
    assert.equal(!!page.screen.queryByLabelText("Base URL"), slot === "github");
  }
  assert.equal(secrets.size, 3);
  for (const [slot, label] of slots) {
    await page.user.click(page.screen.getByText(`Remove ${label}`));
    await page.screen.findByText(`Set ${label}`);
    assert.equal(secrets.has(slot), false);
    assert.equal(!!page.screen.queryByLabelText("Base URL"), slot === "consumer");
  }
  assert.deepEqual(page.errors, []);
});
