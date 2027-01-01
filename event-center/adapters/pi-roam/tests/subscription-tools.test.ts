// Session manage_subscription handler tests: title is required on create, optional but validated when supplied
// on update, preserved when omitted, and rejected by pause/resume. The fake deps record every write; no Event
// Center service, database or credential is involved.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionTools } from "../session-tools.server.ts";
import { manageSubscription } from "../subscription-tools.server.ts";

type WriteCall =
  | { kind: "ensure"; input: Record<string, unknown> }
  | { kind: "patch"; id: string; body: Record<string, unknown> };

const baseSubscription = {
  id: "sub-1",
  consumer_id: "consumer-1",
  source_id: "src-1",
  title: "Existing title",
  enabled: true,
  filter: { types: ["github.issue.opened"] },
  scope_mode: "current",
  created_at: "2026-12-31T08:00:00Z",
  updated_at: "2026-12-31T08:00:00Z",
};

function setup(options: { current?: Record<string, unknown>; ensured?: Record<string, unknown> } = {}) {
  const calls: WriteCall[] = [];
  let stored: Record<string, unknown> = { ...baseSubscription, ...(options.current ?? {}) };
  const ensured = options.ensured ?? {
    changed: true,
    subscription: { ...stored, id: "sub-new", title: "Created title" },
  };
  let ownedCalls = 0;
  const deps = {
    consumerId: "consumer-1",
    client: {
      patchSubscription: async (id: string, body: Record<string, unknown>) => {
        calls.push({ kind: "patch", id, body });
        stored = { ...stored, ...body, updated_at: "2026-12-31T09:00:00Z" };
        return stored;
      },
    },
    tools: {
      events_ensure_subscription: async (input: Record<string, unknown>) => {
        calls.push({ kind: "ensure", input });
        return ensured;
      },
    },
    ownedSubscription: async (id: string) => {
      ownedCalls += 1;
      if (id !== stored.id) throw new Error("subscription not found");
      return stored;
    },
  } as unknown as SessionTools;
  return { deps, calls, get stored() { return stored; }, get ownedCalls() { return ownedCalls; } };
}

const rejects = (args: unknown, deps: SessionTools, pattern: RegExp) =>
  assert.rejects(() => manageSubscription(args, deps), (error: any) => {
    assert.match(String(error?.message ?? error), pattern);
    return true;
  });

test("manage_subscription create requires a trimmed 1-120 single-line title and keeps pending_repair semantics", async () => {
  {
    const { deps, calls } = setup();
    await rejects({ action: "create", source_id: "src-1" }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: null }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: 7 }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: "   " }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: "bad\ntitle" }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: "bad\u0000title" }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: "bad\u007ftitle" }, deps, /title/);
    await rejects({ action: "create", source_id: "src-1", title: "x".repeat(121) }, deps, /title/);
    assert.equal(calls.length, 0, "invalid titles never reach Event Center");
  }

  {
    const { deps, calls } = setup();
    const result = await manageSubscription({ action: "create", source_id: "src-1", title: "  My watch  " }, deps);
    assert.deepEqual(calls, [{
      kind: "ensure",
      input: { consumer_id: "consumer-1", source_id: "src-1", title: "My watch" },
    }]);
    assert.equal(result.action, "create");
    assert.equal(result.changed, true);
    assert.equal(result.subscription.title, "Created title");
  }

  {
    // Code point bounds count Unicode code points, not UTF-16 units.
    const emoji = "😀".repeat(120);
    const { deps, calls } = setup();
    const result = await manageSubscription({ action: "create", source_id: "src-1", title: `  ${emoji}  `, filter: {} }, deps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.kind, "ensure");
    assert.equal((calls[0] as { input: Record<string, unknown> }).input.title, emoji);
    assert.deepEqual((calls[0] as { input: Record<string, unknown> }).input.filter, {});
    assert.equal(result.subscription.title, "Created title");
    await rejects({ action: "create", source_id: "src-1", title: emoji + "x" }, deps, /title/);
    assert.equal(calls.length, 1, "an overlong title is rejected before any write");
  }

  {
    // Existing subscription coverage is preserved: the call reports the reused subscription and pending repair.
    const existing = { ...baseSubscription, id: "sub-existing", title: "Kept title", filter: { types: ["github.pull_request.*"] } };
    const pendingRepair = { repository: "*", sourceId: "src-1", reason: "subscription_filter_mismatch", webhookUrl: "", subscriptionId: "sub-existing" };
    const { deps, calls } = setup({ ensured: { changed: false, subscription: existing, pending_repair: pendingRepair } });
    const result = await manageSubscription({ action: "create", source_id: "src-1", title: "Requested title" }, deps);
    assert.deepEqual(calls, [{
      kind: "ensure",
      input: { consumer_id: "consumer-1", source_id: "src-1", title: "Requested title" },
    }]);
    assert.equal(result.changed, false);
    assert.equal(result.subscription.title, "Kept title", "the existing subscription title is not overwritten");
    assert.equal(result.action, "create");
    assert.deepEqual((result as { pending_repair?: unknown }).pending_repair, pendingRepair);
  }
});

test("manage_subscription update accepts title-only, title+filter or filter-only and preserves omitted fields", async () => {
  {
    const { deps, calls } = setup();
    const result = await manageSubscription({ action: "update", subscription_id: "sub-1", title: "  Renamed watch  " }, deps);
    assert.deepEqual(calls, [{ kind: "patch", id: "sub-1", body: { title: "Renamed watch" } }]);
    assert.equal(result.action, "update");
    assert.equal(result.changed, true);
    assert.equal(result.subscription.title, "Renamed watch");
    assert.deepEqual(result.subscription.filter, { types: ["github.issue.opened"] }, "title-only update keeps the filter");
  }

  {
    const { deps, calls } = setup();
    const result = await manageSubscription({
      action: "update",
      subscription_id: "sub-1",
      title: "Renamed watch",
      filter: { exclude_actors: ["bot"] },
    }, deps);
    assert.deepEqual(calls, [{
      kind: "patch",
      id: "sub-1",
      body: { title: "Renamed watch", filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] } },
    }]);
    assert.equal(result.changed, true);
    assert.equal(result.subscription.title, "Renamed watch");
    assert.deepEqual(result.subscription.filter, { types: ["github.issue.opened"], exclude_actors: ["bot"] });
  }

  {
    // Filter-only updates keep working without title; the stored title is returned unchanged.
    const { deps, calls } = setup();
    const result = await manageSubscription({
      action: "update",
      subscription_id: "sub-1",
      filter: { exclude_actors: ["bot"] },
    }, deps);
    assert.deepEqual(calls, [{
      kind: "patch",
      id: "sub-1",
      body: { filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] } },
    }]);
    assert.equal(result.changed, true);
    assert.equal(result.subscription.title, "Existing title");
  }

  {
    // A supplied title identical to the stored title is omitted from the PATCH while the filter change is written.
    const { deps, calls } = setup();
    const result = await manageSubscription({
      action: "update",
      subscription_id: "sub-1",
      title: "  Existing title  ",
      filter: { exclude_actors: ["bot"] },
    }, deps);
    assert.deepEqual(calls, [{
      kind: "patch",
      id: "sub-1",
      body: { filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] } },
    }]);
    assert.equal(result.changed, true);
    assert.equal(result.subscription.title, "Existing title");
  }
});

test("manage_subscription update reports changed=false without a PATCH when nothing changes", async () => {
  {
    const { deps, calls } = setup();
    const result = await manageSubscription({ action: "update", subscription_id: "sub-1", title: " Existing title " }, deps);
    assert.equal(calls.length, 0, "identical title makes no write");
    assert.equal(result.changed, false);
    assert.equal(result.subscription.title, "Existing title");
  }
  {
    const { deps, calls } = setup();
    const result = await manageSubscription({
      action: "update",
      subscription_id: "sub-1",
      title: "Existing title",
      filter: { conditions: [], exclude_actors: [] },
    }, deps);
    assert.equal(calls.length, 0, "semantically equivalent title and filter make no write");
    assert.equal(result.changed, false);
    assert.equal(result.subscription.title, "Existing title");
  }
  {
    const { deps, calls } = setup();
    const result = await manageSubscription({
      action: "update",
      subscription_id: "sub-1",
      filter: { conditions: [] },
    }, deps);
    assert.equal(calls.length, 0);
    assert.equal(result.changed, false);
    assert.equal(result.subscription.title, "Existing title");
  }
});

test("manage_subscription update validates title only when supplied and requires title or filter", async () => {
  {
    const { deps, calls } = setup();
    await rejects({ action: "update", subscription_id: "sub-1" }, deps, /title or filter/);
    await rejects({ action: "update", subscription_id: "sub-1", title: "" }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: "   " }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: null }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: 42 }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: "line\nbreak" }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: "nul\u0000title" }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: "x".repeat(121) }, deps, /title/);
    await rejects({ action: "update", subscription_id: "sub-1", title: "x".repeat(121), filter: { exclude_actors: ["bot"] } }, deps, /title/);
    assert.equal(calls.length, 0, "invalid updates make no write");
  }
  {
    // Omitting title is never a title validation failure.
    const { deps, calls } = setup();
    const result = await manageSubscription({ action: "update", subscription_id: "sub-1", filter: { exclude_actors: ["bot"] } }, deps);
    assert.equal(calls.length, 1);
    assert.equal(result.changed, true);
  }
});

test("manage_subscription pause and resume reject title and keep enabled-only PATCH behavior", async () => {
  for (const action of ["pause", "resume"] as const) {
    const { deps, calls } = setup();
    await rejects({ action, subscription_id: "sub-1", title: "New title" }, deps, /title/);
    await rejects({ action, subscription_id: "sub-1", title: null }, deps, /title/);
    assert.equal(calls.length, 0, `${action} with title makes no write`);
  }

  {
    const { deps, calls } = setup();
    const paused = await manageSubscription({ action: "pause", subscription_id: "sub-1" }, deps);
    assert.deepEqual(calls, [{ kind: "patch", id: "sub-1", body: { enabled: false } }]);
    assert.equal(paused.changed, true);
    assert.equal(paused.subscription.title, "Existing title");
  }
  {
    const { deps, calls } = setup({ current: { enabled: false } });
    const result = await manageSubscription({ action: "pause", subscription_id: "sub-1" }, deps);
    assert.equal(calls.length, 0);
    assert.equal(result.changed, false);
    assert.equal(result.subscription.title, "Existing title");
  }
  {
    const { deps, calls } = setup();
    const resumed = await manageSubscription({ action: "resume", subscription_id: "sub-1" }, deps);
    assert.equal(calls.length, 0, "already enabled resume makes no write");
    assert.equal(resumed.changed, false);
    assert.equal(resumed.subscription.title, "Existing title");
  }
});
