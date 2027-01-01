import { describe, expect, test } from "bun:test";
import {
  SubscriptionRulesUnsupportedError,
  assertSubscriptionRulesSupported,
  filterCarriesRules,
  type HealthFetcher,
} from "../src/lib/subscription-rules.ts";
import {
  submitSubscriptionPreview,
  submitSubscriptionSave,
  type SubscriptionRouteDeps,
} from "../src/routes/subscriptions.tsx";
import type { PreviewRequestBody } from "../src/lib/github-event-selection.ts";

const singleTypeFilter = {
  rules: [
    { type: "github.issue.opened" },
    {
      type: "github.workflow_run.completed",
      conditions: [{ field: "conclusion", operator: "in" as const, values: ["failure"] }],
    },
  ],
  exclude_actors: ["blocked"],
};

function healthResponse(data: unknown, status = 200) {
  return { data, response: new Response(null, { status }) };
}

function okHealth(data: unknown): HealthFetcher {
  return async () => healthResponse(data);
}

const newHealth = {
  status: "ok",
  version: "new",
  subscription_rules: true,
  subscription_rule_format: "single_type_v1",
};

const createPayload = {
  kind: "create" as const,
  body: {
    consumer_id: "con-1",
    source_id: "src-1",
    title: "Rules alerts",
    enabled: true,
    filter: singleTypeFilter,
  },
};

const patchPayload = {
  kind: "patch" as const,
  id: "sub-1",
  body: { filter: singleTypeFilter },
};

const previewBody: PreviewRequestBody = {
  source_id: "src-1",
  subscription_id: "sub-1",
  filter: singleTypeFilter,
};

describe("subscription rules health capability guard", () => {
  test("detects filters that carry rules, even an empty rules array", () => {
    expect(filterCarriesRules({ rules: [] })).toBe(true);
    expect(filterCarriesRules(singleTypeFilter)).toBe(true);
    expect(filterCarriesRules({ types: ["github.push"] })).toBe(false);
    expect(filterCarriesRules({ conditions: [] })).toBe(false);
    expect(filterCarriesRules({})).toBe(false);
    expect(filterCarriesRules(null)).toBe(false);
    expect(filterCarriesRules(undefined)).toBe(false);
  });

  test("old filters never fetch healthz and are never blocked", async () => {
    let calls = 0;
    const failingHealth: HealthFetcher = async () => {
      calls += 1;
      throw new Error("must not be called");
    };
    await expect(assertSubscriptionRulesSupported({ types: ["github.push"] }, failingHealth)).resolves.toBeUndefined();
    await expect(assertSubscriptionRulesSupported({}, failingHealth)).resolves.toBeUndefined();
    expect(calls).toBe(0);
  });

  test("requires both subscription_rules === true and single_type_v1 format before allowing rules", async () => {
    let calls = 0;
    const fetchOk: HealthFetcher = async () => {
      calls += 1;
      return healthResponse(newHealth);
    };
    await expect(assertSubscriptionRulesSupported(singleTypeFilter, fetchOk)).resolves.toBeUndefined();
    expect(calls).toBe(1);

    for (const data of [
      { status: "ok", version: "1.0.0" },
      { status: "ok", version: "1.0.0", subscription_rules: false, subscription_rule_format: "single_type_v1" },
      { status: "ok", version: "1.0.0", subscription_rules: "true", subscription_rule_format: "single_type_v1" },
      { status: "ok", version: "1.0.0", subscription_rule_format: "single_type_v1" },
      { status: "ok", version: "1.0.0", subscription_rules: true },
      { status: "ok", version: "1.0.0", subscription_rules: true, subscription_rule_format: "grouped_v1" },
      { status: "ok", version: "1.0.0", subscription_rules: true, subscription_rule_format: "single_type_v2" },
      { status: "ok", version: "1.0.0", subscription_rules: true, subscription_rule_format: "" },
      null,
    ]) {
      const error = await assertSubscriptionRulesSupported(singleTypeFilter, okHealth(data)).catch((err) => err);
      expect(error).toBeInstanceOf(SubscriptionRulesUnsupportedError);
      expect(String((error as Error).message)).toContain("subscription_rules");
      expect(String((error as Error).message)).toContain("subscription_rule_format");
      expect(String((error as Error).message)).toContain("single_type_v1");
      expect(String((error as Error).message)).toContain("全部事件");
    }
  });

  test("fails closed when healthz fails or returns an HTTP error", async () => {
    const throwing: HealthFetcher = async () => {
      throw new Error("offline");
    };
    const networkError = await assertSubscriptionRulesSupported(singleTypeFilter, throwing).catch((err) => err);
    expect(networkError).toBeInstanceOf(SubscriptionRulesUnsupportedError);
    expect(String((networkError as Error).message)).toContain("subscription_rules");
    expect(String((networkError as Error).message)).toContain("offline");

    const httpError = await assertSubscriptionRulesSupported(
      singleTypeFilter,
      async () => ({ error: { title: "down", detail: "HTTP 503" }, response: new Response(null, { status: 503 }) }),
    ).catch((err) => err);
    expect(httpError).toBeInstanceOf(SubscriptionRulesUnsupportedError);
    expect(String((httpError as Error).message)).toContain("subscription_rules");
  });
});

describe("subscriptions route blocks rules writes and previews on old servers", () => {
  function trackingDeps(healthData: unknown, opts: { healthThrows?: boolean } = {}) {
    const calls = { create: [] as unknown[], patch: [] as unknown[], preview: [] as unknown[], health: 0 };
    const deps: SubscriptionRouteDeps = {
      fetchHealthz: async () => {
        calls.health += 1;
        if (opts.healthThrows) throw new Error("offline");
        return healthResponse(healthData);
      },
      createSubscription: async (input) => {
        calls.create.push(input);
        return { data: { id: "created" }, response: new Response(null, { status: 201 }) };
      },
      patchSubscription: async (input) => {
        calls.patch.push(input);
        return { data: { id: "sub-1" }, response: new Response(null, { status: 200 }) };
      },
      previewSubscription: async (input) => {
        calls.preview.push(input);
        return {
          data: { sample_size: 1, matched_count: 1, items: [] },
          response: new Response(null, { status: 200 }),
        };
      },
    };
    return { calls, deps };
  }

  test("blocks create, replace and preview when health omits subscription_rules or the new format", async () => {
    for (const health of [
      { status: "ok", version: "old" },
      { status: "ok", version: "grouped", subscription_rules: true },
      { status: "ok", version: "partial", subscription_rule_format: "single_type_v1" },
      { status: "ok", version: "wrong-format", subscription_rules: true, subscription_rule_format: "grouped_v1" },
    ]) {
      const { calls, deps } = trackingDeps(health);
      await expect(submitSubscriptionSave(createPayload, deps)).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
      await expect(submitSubscriptionSave(patchPayload, deps)).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
      await expect(submitSubscriptionPreview(previewBody, deps)).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
      expect(calls.create).toHaveLength(0);
      expect(calls.patch).toHaveLength(0);
      expect(calls.preview).toHaveLength(0);
      expect(calls.health).toBe(3);
    }
  });

  test("blocks create, replace and preview when healthz fails", async () => {
    const { calls, deps } = trackingDeps(null, { healthThrows: true });
    await expect(submitSubscriptionSave(createPayload, deps)).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
    await expect(submitSubscriptionSave(patchPayload, deps)).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
    await expect(submitSubscriptionPreview(previewBody, deps)).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
    expect(calls.create).toHaveLength(0);
    expect(calls.patch).toHaveLength(0);
    expect(calls.preview).toHaveLength(0);
  });

  test("allows create, replace and preview with rules only after both capability fields match", async () => {
    const { calls, deps } = trackingDeps(newHealth);
    await submitSubscriptionSave(createPayload, deps);
    await submitSubscriptionSave(patchPayload, deps);
    const preview = await submitSubscriptionPreview(previewBody, deps);
    expect(preview).toEqual({ sample_size: 1, matched_count: 1, items: [] });
    expect(calls.health).toBe(3);
    expect(calls.create).toEqual([{ body: createPayload.body }]);
    expect(calls.patch).toEqual([{ path: { id: "sub-1" }, body: patchPayload.body }]);
    expect(calls.preview).toEqual([{ body: previewBody }]);
  });

  test("old filters keep working without any healthz request even if healthz fails", async () => {
    const oldCreate = {
      ...createPayload,
      body: { ...createPayload.body, filter: { types: ["github.issue.opened"] } },
    };
    const oldPatch = { ...patchPayload, body: { filter: { types: ["github.issue.opened"] } } };
    const oldPreview: PreviewRequestBody = {
      ...previewBody,
      filter: { types: ["github.issue.opened"], conditions: [] },
    };
    const { calls, deps } = trackingDeps(null, { healthThrows: true });
    await submitSubscriptionSave(oldCreate, deps);
    await submitSubscriptionSave(oldPatch, deps);
    await submitSubscriptionPreview(oldPreview, deps);
    expect(calls.health).toBe(0);
    expect(calls.create).toHaveLength(1);
    expect(calls.patch).toHaveLength(1);
    expect(calls.preview).toHaveLength(1);
  });
});
