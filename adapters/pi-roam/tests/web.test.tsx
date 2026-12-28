// Native owner entry test: the Event Center Settings page panel lists, approves and revokes owner grants through the
// owner-only EventCenterGrants remote. This exercises the operator path without any Web Admin.
import assert from "node:assert/strict";
import { createElement } from "react";
import { test } from "node:test";
import { fireEvent, waitFor } from "@testing-library/dom";
import { allow, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { EventCenterGrants } from "../contract.ts";
import webFacet, { EventCenterGrantsPanel } from "../web.tsx";

test("owner approves, lists and revokes a session grant from the native Event Center settings panel", { timeout: 10000 }, async () => {
  let grants: any[] = [];
  const calls: string[] = [];
  const page = await pageStandIns({
    facets: [{ name: "event.center", facet: webFacet }],
    builtIns: ["things", "preferences"],
    serve: [{
      serve(host) {
        host.serve(EventCenterGrants, (_params, _principal, _admitted) => ({
          list: async () => { calls.push("list"); return grants.map((g) => ({ ...g })); },
          approve: async (args: any) => {
            calls.push("approve");
            const grant = { ...args, approvedAt: "2026-12-28T00:00:00.000Z" };
            grants = grants.filter((g) => !(g.session === args.session && g.repository === args.repository));
            grants.push(grant);
            return grant;
          },
          revoke: async (args: any) => {
            calls.push("revoke");
            const before = grants.length;
            grants = grants.filter((g) => !(g.session === args.session && g.repository === args.repository));
            return { revoked: grants.length < before };
          },
        }), { admit: (_p, _caller, self) => self.derive([], () => allow({})) });
      },
    }],
  }, context);
  try {
    page.render(createElement(EventCenterGrantsPanel, {} as never));
    await waitFor(() => assert.ok(document.body.textContent?.includes("No grants yet"), document.body.textContent ?? ""));
    const sessionInput = document.querySelector('input[placeholder="Session UUID"]') as HTMLInputElement | null;
    const repoInput = document.querySelector('input[placeholder="owner/name or *"]') as HTMLInputElement | null;
    const opsInput = document.querySelector('input[placeholder^="watch_github_repository"]') as HTMLInputElement | null;
    assert.ok(sessionInput && repoInput && opsInput, "grant form inputs rendered");
    fireEvent.change(sessionInput!, { target: { value: "session-owner-1" } });
    fireEvent.change(repoInput!, { target: { value: "acme/repo" } });
    fireEvent.change(opsInput!, { target: { value: "watch_github_repository, register_hook" } });
    const approve = await page.screen.findByText("Approve grant");
    await page.user.click(approve);
    await waitFor(() => assert.ok(document.body.textContent?.includes("session-owner-1 · acme/repo · watch_github_repository, register_hook"), document.body.textContent ?? ""));
    assert.deepEqual(grants, [{ session: "session-owner-1", repository: "acme/repo", operations: ["watch_github_repository", "register_hook"], approvedAt: "2026-12-28T00:00:00.000Z" }]);
    const revoke = await page.screen.findByText("Revoke");
    await page.user.click(revoke);
    await waitFor(() => assert.ok(document.body.textContent?.includes("No grants yet"), document.body.textContent ?? ""));
    assert.deepEqual(grants, []);
    assert.ok(calls.includes("approve") && calls.includes("list") && calls.includes("revoke"));
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close(context);
  }
});
