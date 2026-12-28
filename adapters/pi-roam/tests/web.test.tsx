// Native owner entry test: the Event Center Settings page panel lists, approves and revokes owner grants through the
// owner-only EventCenterGrants remote. This exercises the operator path without any Web Admin.
import assert from "node:assert/strict";
import { createElement } from "react";
import { test } from "node:test";
import { fireEvent, waitFor } from "@testing-library/dom";
import { allow, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { EVENT_CENTER_SWITCHES, EventCenterGrants } from "../contract.ts";
import { SWITCH_LABEL_KEYS, messages } from "../messages.ts";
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

test("delayed remote list settles without repeated requests and re-enables actions", { timeout: 15000 }, async () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let grants: any[] = [];
  const calls: string[] = [];
  const page = await pageStandIns({
    facets: [{ name: "event.center", facet: webFacet }],
    builtIns: ["things", "preferences"],
    serve: [{
      serve(host) {
        host.serve(EventCenterGrants, (_params, _principal, _admitted) => ({
          list: async () => { await sleep(120); calls.push("list"); return grants.map((g) => ({ ...g })); },
          approve: async (args: any) => { await sleep(120); calls.push("approve"); const grant = { ...args, approvedAt: "2026-12-28T00:00:00.000Z" }; grants = [...grants.filter((g) => !(g.session === args.session && g.repository === args.repository)), grant]; return grant; },
          revoke: async (args: any) => { await sleep(120); calls.push("revoke"); const before = grants.length; grants = grants.filter((g) => !(g.session === args.session && g.repository === args.repository)); return { revoked: grants.length < before }; },
        }), { admit: (_p, _caller, self) => self.derive([], () => allow({})) });
      },
    }],
  }, context);
  const buttonOf = (element: Element) => (element.closest("button") ?? element) as HTMLButtonElement;
  try {
    page.render(createElement(EventCenterGrantsPanel, {} as never));
    await waitFor(() => assert.ok(document.body.textContent?.includes("No grants yet"), document.body.textContent ?? ""), { timeout: 3000 });
    await sleep(450);
    assert.equal(calls.filter((c) => c === "list").length, 1, "initial delayed list runs once after settling: " + JSON.stringify(calls));
    const refresh = buttonOf(await page.screen.findByText("Refresh grants"));
    assert.equal(refresh.disabled, false, "Refresh is enabled after initial load settles");

    const sessionInput = document.querySelector('input[placeholder="Session UUID"]') as HTMLInputElement;
    const repoInput = document.querySelector('input[placeholder="owner/name or *"]') as HTMLInputElement;
    const opsInput = document.querySelector('input[placeholder^="watch_github_repository"]') as HTMLInputElement;
    fireEvent.change(sessionInput, { target: { value: "session-delay" } });
    fireEvent.change(repoInput, { target: { value: "acme/delay" } });
    fireEvent.change(opsInput, { target: { value: "watch_github_repository" } });
    const approve = buttonOf(await page.screen.findByText("Approve grant"));
    await waitFor(() => assert.equal(approve.disabled, false, "Approve enabled once the form is complete"));
    await page.user.click(approve);
    await waitFor(() => assert.ok(document.body.textContent?.includes("session-delay · acme/delay · watch_github_repository"), document.body.textContent ?? ""), { timeout: 3000 });
    await sleep(450);
    assert.equal(calls.filter((c) => c === "list").length, 2, "one initial + one refresh after approve, no repeats: " + JSON.stringify(calls));
    assert.equal(buttonOf(await page.screen.findByText("Refresh grants")).disabled, false, "Refresh re-enabled after approve settles");
    assert.equal(buttonOf(await page.screen.findByText("Approve grant")).disabled, false, "Approve re-enabled after approve settles");

    const revoke = buttonOf(await page.screen.findByText("Revoke"));
    await page.user.click(revoke);
    await waitFor(() => assert.ok(document.body.textContent?.includes("No grants yet"), document.body.textContent ?? ""), { timeout: 3000 });
    await sleep(450);
    assert.equal(calls.filter((c) => c === "list").length, 3, "one initial + one per mutation, no repeats after revoke: " + JSON.stringify(calls));
    assert.equal(buttonOf(await page.screen.findByText("Refresh grants")).disabled, false, "Refresh re-enabled after revoke settles");
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close(context);
  }
});

test("each of the ten Event Center tool switches shows its own operation name", () => {
  assert.equal(EVENT_CENTER_SWITCHES.length, 10);
  const catalog = (messages.translations as Array<{ locale?: string; messages?: Record<string, string> }>).find((entry) => entry.locale === "en")?.messages;
  assert.ok(catalog, "English messages catalog exists");
  const labels = EVENT_CENTER_SWITCHES.map((name) => {
    const key = SWITCH_LABEL_KEYS[name];
    assert.ok(key, "label key exists for " + name);
    const label = catalog![key];
    assert.ok(label, "label text exists for " + name);
    assert.ok(label.includes(name), "label for " + name + " names the operation: " + label);
    return label;
  });
  assert.equal(new Set(labels).size, EVENT_CENTER_SWITCHES.length, "all ten labels are distinct: " + JSON.stringify(labels));
});
