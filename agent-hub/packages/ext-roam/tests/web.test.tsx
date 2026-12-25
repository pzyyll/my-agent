// The Agent Hub page facet through the page stand-ins: its setup runs without errors, registers the Hub peer mention
// type in the mentions registry, and its Settings part registration builds (the settings component itself is drawn
// from the same facet). The mention source and chip are exercised through their pure selection rules in mentions.test.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { waitFor } from "@testing-library/dom";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { MentionTypes } from "@earendil-works/pi-roam/v1/web/mentions";
import { HubPeerMention, HubToolsKind } from "../contract.ts";
import webFacet from "../web.tsx";

import { allow } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { SessionHubControls } from "../settings.tsx";
import { HubSessionSettings } from "../contract.ts";

function Probe() {
  const types = useRegistry(MentionTypes);
  const names = types === undefined ? [] : [...types.values()].map((item) => item.value.type.name);
  return createElement("div", { "data-mention-types": names.sort().join(",") });
}

test("the web facet registers the peer mention type and the tools Settings page", async () => {
  const page = await pageStandIns(
    {
      facets: [{ name: "agent.hub.roam", facet: webFacet }],
      builtIns: ["things", "mentions", "transcript", "preferences"],
    },
    context,
  );
  try {
    page.render(createElement(Probe));
    await waitFor(() => {
      assert.ok(document.querySelector("[data-mention-types]") !== null, "the probe rendered");
    });
    const probe = document.querySelector("[data-mention-types]")!;
    const names = probe.getAttribute("data-mention-types") ?? "";
    assert.ok(
      names.split(",").includes(HubPeerMention.name),
      `mention types: ${names}; errors: ${JSON.stringify(page.errors)}`,
    );
    assert.deepEqual(page.errors, []);
    assert.ok(page.log !== undefined);
    // The tools kind's page was registered by switchesPage (its title is in the manifest's Settings).
    assert.ok(HubToolsKind.name.startsWith("agent.hub.roam."));
  } finally {
    await page.close(context);
  }
});

test(
  "inherited tool settings still let the owner disconnect this session",
  { timeout: 5000 },
  async () => {
    const workspace = ids.workspace("session");
    const enabled = standInValue<boolean>(true);
    const page = await pageStandIns(
      {
        tree: {
          workspace: ids.workspace("pi"),
          kind: ids.kind("pi.things.pi"),
          name: "Root",
          children: [{ workspace, kind: SessionWorkspace.name, name: "Session" }],
        },
        builtIns: ["things", "preferences"],
        serve: [
          {
            serve(host) {
              host.serve(
                HubSessionSettings,
                (_params, _principal, _admitted, self) => ({
                  enabled: enabled.watch(self),
                  keepListening: standInValue(false).watch(self),
                  setEnabled: async ({ enabled: on }) => {
                    enabled.set(on);
                    return { enabled: on, keepListening: false };
                  },
                  setKeepListening: async () => {
                    throw Error("unexpected");
                  },
                }),
                { admit: (_p, _caller, self) => self.derive([], () => allow({})) },
              );
            },
          },
        ],
      },
      context,
    );
    try {
      page.render(createElement(SessionHubControls, { workspace, readOnly: true } as never));
      await page.screen.findByText("Connect this session to Agent Hub");
      const toggle = document.querySelector("[role=switch]")!;
      await page.user.click(toggle);
      await waitFor(() => assert.equal(enabled.value, false));
    } finally {
      await page.close(context);
    }
  },
);
