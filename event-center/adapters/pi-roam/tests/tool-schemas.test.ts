// Contract tests for eventCenterTools(): inputs decoded the way Pi Roam decodes tool call arguments (validateToolArguments:
// structuredClone + pi-schema parse with coerce: true) and outputs checked without coercion, as the harness checks
// structuredOutput. No live worker, broker or Event Center server is involved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentTool, checkValue, type JsonObject } from "@earendil-works/pi-roam/v1";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { EventCenterToolsKind } from "../contract.ts";
import { eventCenterTools } from "../worker.ts";

const VERBS = [
  "list_sources",
  "watch_github_repository",
  "watch_github_releases",
  "create_webhook",
  "list_subscriptions",
  "subscribe",
  "set_subscription_conditions",
  "set_subscription_rules",
  "unsubscribe",
  "pause",
  "resume",
  "history",
] as const;

type Verb = (typeof VERBS)[number];
const tools = new Map(eventCenterTools().map((tool) => [tool.name, tool as any]));
const tool = (verb: Verb) => {
  const found = tools.get(agentTool(EventCenterToolsKind.name, verb));
  assert.ok(found, `missing tool ${verb}`);
  return found;
};
const decode = (verb: Verb, args: unknown): any =>
  validateToolArguments(tool(verb), { type: "toolCall", id: "test-call", name: tool(verb).name, arguments: args as JsonObject });
const rejects = (verb: Verb, args: unknown) => assert.throws(() => decode(verb, args), /Validation failed|Invalid arguments/);
const acceptsOutput = (verb: Verb, value: unknown, what = verb) =>
  assert.equal(checkValue(tool(verb).structuredOutputSchema, value), undefined, `${what} output rejected: ${checkValue(tool(verb).structuredOutputSchema, value)}`);
const rejectsOutput = (verb: Verb, value: unknown, what = verb) =>
  assert.notEqual(checkValue(tool(verb).structuredOutputSchema, value), undefined, `${what} output unexpectedly accepted`);

const source = {
  id: "src-1",
  name: "GitHub acme/repo",
  kind: "webhook",
  provider: "github",
  external_id: "acme/repo",
  status: "active",
  metadata: { github_hook_id: 9001, dynamic: { nested: true } },
};
const webhook = { source_id: "src-1", url: "https://events.test/hooks/wh_1", verification_type: "hmac_sha256" };
const subscription = {
  id: "sub-1",
  consumer_id: "consumer-1",
  source_id: "src-1",
  enabled: true,
  filter: { types: ["github.issue.opened"] },
  scope_mode: "current",
  created_at: "2026-12-31T00:00:00Z",
  updated_at: "2026-12-31T00:00:00Z",
};
// The worker tests' fake server returns subscriptions without scope_mode and timestamps; the schema must accept both.
const minimalSubscription = { id: "sub-2", consumer_id: "consumer-1", source_id: "src-2", enabled: true, filter: {} };
const condition = { field: "conclusion", operator: "in", values: ["failure", 1, "1", true, "true"] };
const rules = [
  { type: "github.issue.opened" },
  { type: "github.workflow_run.completed", conditions: [condition] },
];
const pendingRepair = {
  repository: "acme/repo",
  sourceId: "src-1",
  reason: "subscription_filter_mismatch",
  webhookUrl: "https://events.test/hooks/wh_1",
  subscriptionId: "sub-1",
};
const event = {
  id: "evt-1",
  source_id: "src-1",
  external_id: "delivery-1",
  type: "github.workflow_run.completed",
  subject: "acme/repo",
  payload: { action: "completed", conclusion: "failure", extra: { kept: true } },
  occurred_at: "2026-12-31T00:00:00Z",
  received_at: "2026-12-31T00:00:01Z",
  duplicate_count: 0,
  cloudevent: { specversion: "1.0", id: "evt-1", source: "event-center", type: "github.workflow_run.completed", time: "2026-12-31T00:00:00Z", datacontenttype: "application/json", data: { conclusion: "failure" } },
};

test("eventCenterTools exposes all 12 closed input contracts and non-empty output contracts", () => {
  assert.deepEqual(eventCenterTools().map((entry) => entry.name).sort(), VERBS.map((verb) => agentTool(EventCenterToolsKind.name, verb)).sort());
  for (const verb of VERBS) {
    const declared = tool(verb);
    assert.equal(declared.parameters.type, "object", `${verb} parameters type`);
    assert.equal(declared.parameters.additionalProperties, false, `${verb} parameters closed`);
    assert.ok(declared.description.trim().length > 0, `${verb} description`);
    assert.ok(Object.keys(declared.structuredOutputSchema).length > 0, `${verb} output schema is not empty`);
  }
});

test("defaults and limits are machine-readable and described", () => {
  const listSources = tool("list_sources").parameters.properties;
  assert.equal(listSources.page.default, false);
  assert.equal(listSources.query.default, "");
  assert.match(tool("list_sources").description, /page: true/);
  assert.match(tool("list_sources").description, /next_cursor/);
  assert.match(tool("list_sources").description, /limit/);
  assert.match(tool("list_sources").description, /50/);
  assert.match(tool("list_sources").description, /kind/);
  assert.match(tool("list_sources").description, /status/);

  const watchRepo = tool("watch_github_repository").parameters.properties;
  assert.equal(watchRepo.register.default, true);
  assert.deepEqual(watchRepo.registerEvents.default, ["issues", "pull_request", "release", "workflow_run", "ping"]);
  assert.equal(watchRepo.repository.minLength, 1);
  assert.equal(watchRepo.name.maxLength, 200);
  const repoText = tool("watch_github_repository").description;
  for (const expected of ["register", "issues", "pull_request", "release", "workflow_run", "ping", "github.issue.opened", "github.pull_request.*", "github.workflow_run.completed", "pending_repair", "subscription_filter_mismatch", "subscription_disabled"]) {
    assert.ok(repoText.includes(expected), `watch_github_repository description mentions ${expected}`);
  }

  const watchReleases = tool("watch_github_releases").parameters.properties;
  assert.equal(watchReleases.interval_seconds.default, 900);
  assert.equal(watchReleases.interval_seconds.minimum, 30);
  assert.equal(watchReleases.interval_seconds.maximum, 86400);
  assert.equal(watchReleases.include_prereleases.default, false);
  assert.equal(watchReleases.repository.minLength, 1);
  const releasesText = tool("watch_github_releases").description;
  for (const expected of ["900", "30", "86400", "github.release.published", "pending_repair"]) assert.ok(releasesText.includes(expected), `watch_github_releases description mentions ${expected}`);

  const webhookParams = tool("create_webhook").parameters.properties;
  assert.equal(webhookParams.name.minLength, 1);
  assert.equal(webhookParams.name.maxLength, 200);
  assert.equal(webhookParams.verification_type.default, "hmac_sha256");
  assert.match(tool("create_webhook").description, /hmac_sha256/);
  assert.match(tool("create_webhook").description, /secret/i);

  for (const verb of ["list_subscriptions", "history"] as const) {
    const params = tool(verb).parameters.properties;
    assert.equal(params.page.default, false);
    assert.equal(params.query.default, "");
    assert.match(tool(verb).description, /page: true/);
    assert.match(tool(verb).description, /next_cursor/);
    assert.match(tool(verb).description, /limit/);
    assert.match(tool(verb).description, /cursor/);
  }
  assert.match(tool("list_subscriptions").description, /consumer_id/);
  assert.match(tool("list_subscriptions").description, /source_id/);
  assert.match(tool("history").description, /source_id/);
  assert.match(tool("history").description, /type/);

  const conditionsParams = tool("set_subscription_conditions").parameters.properties;
  assert.equal(conditionsParams.conditions.maxItems, 16);
  assert.ok(conditionsParams.conditions.description.includes("[]"));
  assert.match(tool("set_subscription_conditions").description, /set_subscription_rules/);
  assert.match(tool("set_subscription_conditions").description, /exact JSON type/i);
  assert.match(tool("set_subscription_conditions").description, /1-32/);

  const rulesParams = tool("set_subscription_rules").parameters.properties;
  assert.equal(rulesParams.rules.minItems, 1);
  assert.equal(rulesParams.rules.maxItems, 64);
  assert.equal(rulesParams.rules.items.additionalProperties, false);
  assert.equal(rulesParams.rules.items.properties.type.minLength, 1);
  assert.equal(rulesParams.rules.items.properties.conditions.anyOf[0].maxItems, 16);
  const rulesText = tool("set_subscription_rules").description;
  for (const expected of ["1-64", "single-type", "types", "conditions", "single_type_v1", "exclude_actors"]) assert.ok(rulesText.includes(expected), `set_subscription_rules description mentions ${expected}`);

  const filter = tool("subscribe").parameters.properties.filter;
  assert.ok(filter);
  assert.match(tool("subscribe").description, /pending_repair/);
  assert.match(tool("subscribe").description, /subscription_filter_mismatch/);
  assert.match(tool("subscribe").description, /subscription_disabled/);
  assert.match(tool("subscribe").description, /exclude_actors/);

  assert.match(tool("unsubscribe").description, /delivery records/);
  assert.match(tool("unsubscribe").description, /shared source/);
  assert.match(tool("pause").description, /shared source/);
  assert.match(tool("resume").description, /shared source/);
});

test("single-type rules and top-level filters parse separately; mixed forms and empty rules are rejected without dropping fields", () => {
  const decodedRules = decode("set_subscription_rules", { subscription_id: "sub-1", rules });
  assert.deepEqual(decodedRules, { subscription_id: "sub-1", rules });
  assert.deepEqual(decode("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "github.issue.opened", conditions: [] }] }).rules[0].conditions, []);

  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ types: ["github.issue.opened"] }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "github.issue.opened", types: ["github.issue.opened"] }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "github.issue.opened", extra: true }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ conditions: [] }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "" }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: Array.from({ length: 65 }, (_, index) => ({ type: `github.event.${index}` })) });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "github.issue.opened", conditions: "failure" }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "github.issue.opened", conditions: Array.from({ length: 17 }, () => condition) }] });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules, extra: "not dropped" });
  assert.deepEqual(decode("set_subscription_rules", { subscription_id: "sub-1", rules: Array.from({ length: 64 }, (_, index) => ({ type: `github.event.${index}` })) }).rules.length, 64);

  // Legacy top-level filters and event-rule filters are separate shapes; exclude_actors is shared and kept.
  const legacyFilter = { types: ["github.issue.opened"], conditions: [], exclude_actors: ["dependabot[bot]"] };
  assert.deepEqual(decode("subscribe", { source_id: "src-1", filter: legacyFilter }).filter, legacyFilter);
  const rulesFilter = { rules: [{ type: "github.issue.opened", conditions: [] }], exclude_actors: ["blocked"] };
  assert.deepEqual(decode("subscribe", { source_id: "src-1", filter: rulesFilter }).filter, rulesFilter);
  assert.deepEqual(decode("watch_github_repository", { repository: "acme/repo", register: false, filter: legacyFilter }).filter, legacyFilter);
  assert.deepEqual(decode("subscribe", { source_id: "src-1" }), { source_id: "src-1" });
  assert.deepEqual(decode("subscribe", { source_id: "src-1", filter: {} }).filter, {});
  assert.deepEqual(decode("subscribe", { source_id: "src-1", filter: { conditions: [] } }).filter, { conditions: [] });

  rejects("subscribe", { source_id: "src-1", filter: { types: ["github.issue.opened"], rules: [{ type: "github.issue.opened" }] } });
  rejects("subscribe", { source_id: "src-1", filter: { rules: [{ type: "github.issue.opened" }], conditions: [] } });
  rejects("subscribe", { source_id: "src-1", filter: { rules: [{ type: "github.issue.opened" }], types: [] } });
  rejects("subscribe", { source_id: "src-1", filter: { types: ["github.issue.opened"], surprise: true } });
  rejects("subscribe", { source_id: "src-1", filter: { rules: [] } });
  rejects("subscribe", { source_id: "src-1", filter: { rules: [{ types: ["github.issue.opened"] }] } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { rules: [{ type: "github.issue.opened" }], conditions: [] } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: [] });
  // Pi Roam drops null in optional properties whose schema rejects null. Scope-affecting nulls must be rejected rather
  // than dropped, so they never silently widen a subscription.
  rejects("subscribe", { source_id: "src-1", filter: null });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: null });
  rejects("subscribe", { source_id: "src-1", filter: { types: ["x"], conditions: null } });
  rejects("subscribe", { source_id: "src-1", filter: { types: null } });
  rejects("subscribe", { source_id: "src-1", filter: { exclude_actors: null } });
  rejects("subscribe", { source_id: "src-1", filter: { rules: [{ type: "x", conditions: null }] } });
  rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "x", conditions: null }] });
});

test("conditions accept exact JSON-typed values, preserve explicit empty arrays and reject invalid values", () => {
  const kept = [{ field: "conclusion", operator: "in", values: ["failure", 1, "1", true, "true", false, -5, 9007199254740991, -9007199254740991, "null"] }];
  assert.deepEqual(decode("set_subscription_conditions", { subscription_id: "sub-1", conditions: kept }).conditions, kept);
  const cleared = decode("set_subscription_conditions", { subscription_id: "sub-1", conditions: [] });
  assert.deepEqual(cleared, { subscription_id: "sub-1", conditions: [] });
  assert.ok(Object.hasOwn(cleared, "conditions"));

  const invalidConditions = [
    { field: "bad-field", operator: "in", values: ["failure"] },
    { field: "", operator: "in", values: ["failure"] },
    { field: "x".repeat(65), operator: "in", values: ["failure"] },
    { field: "conclusion", operator: "notin", values: ["failure"] },
    { field: "conclusion", operator: "in", values: [] },
    { field: "conclusion", operator: "in", values: Array.from({ length: 33 }, () => "x") },
    { field: "conclusion", operator: "in", values: null },
    { field: "conclusion", operator: "in", values: [null] },
    { field: "conclusion", operator: "in", values: [1.5] },
    { field: "conclusion", operator: "in", values: [9007199254740992] },
    { field: "conclusion", operator: "in", values: [""] },
    { field: "conclusion", operator: "in", values: ["x".repeat(257)] },
    { field: "conclusion", operator: "in", values: [{}] },
    { field: "conclusion", operator: "in", values: [[]] },
    { field: "conclusion", operator: "in", values: ["failure"], extra: true },
    { field: "conclusion", operator: "in" },
    { field: "conclusion", operator: "in", values: ["failure"], unexpected: 1 },
  ];
  for (const invalid of invalidConditions) {
    rejects("set_subscription_conditions", { subscription_id: "sub-1", conditions: [invalid] });
    rejects("set_subscription_rules", { subscription_id: "sub-1", rules: [{ type: "github.workflow_run.completed", conditions: [invalid] }] });
    rejects("subscribe", { source_id: "src-1", filter: { conditions: [invalid] } });
  }
  rejects("set_subscription_conditions", { subscription_id: "sub-1" });
  rejects("set_subscription_conditions", { subscription_id: "sub-1", conditions: "failure" });
  rejects("set_subscription_conditions", { subscription_id: "sub-1", conditions: Array.from({ length: 17 }, () => condition) });
  rejects("create_webhook", { name: "" });
  rejects("create_webhook", { name: "x".repeat(201) });
  rejects("create_webhook", { name: "hook", verification_type: "nope" });
  assert.equal(decode("create_webhook", { name: "hook", verification_type: "bearer" }).verification_type, "bearer");
  rejects("watch_github_releases", { repository: "acme/repo", interval_seconds: 29 });
  rejects("watch_github_releases", { repository: "acme/repo", interval_seconds: 86401 });
  assert.equal(decode("watch_github_releases", { repository: "acme/repo", interval_seconds: 30 }).interval_seconds, 30);
  assert.equal(decode("watch_github_releases", { repository: "acme/repo", interval_seconds: 86400 }).interval_seconds, 86400);
  rejects("watch_github_repository", { repository: "" });
  rejects("watch_github_repository", { repository: "acme/repo", name: "x".repeat(201) });
  rejects("watch_github_repository", { repository: "" });
});

test("the three list tools expose an optional page flag with its default and accept query strings unchanged", () => {
  for (const verb of ["list_sources", "list_subscriptions", "history"] as const) {
    const page = tool(verb).parameters.properties.page;
    assert.equal(page.type, "boolean");
    assert.equal(page.default, false);
    assert.equal(tool(verb).parameters.required?.includes("page") ?? false, false);
    assert.deepEqual(decode(verb, { query: "limit=10&cursor=a+b%26c", page: true }), { query: "limit=10&cursor=a+b%26c", page: true });
    assert.deepEqual(decode(verb, { query: "limit=10", page: false }), { query: "limit=10", page: false });
    assert.deepEqual(decode(verb, { query: "limit=10" }), { query: "limit=10" });
    assert.deepEqual(decode(verb, {}), {});
    rejects(verb, { page: "yes" });
  }
});

test("output schemas accept actual arrays and page objects for list_sources, list_subscriptions and history", () => {
  acceptsOutput("list_sources", []);
  acceptsOutput("list_sources", [{ source, webhook }]);
  acceptsOutput("list_sources", { items: [{ source, webhook }] });
  acceptsOutput("list_sources", { items: [{ source, webhook }], next_cursor: "cursor-2" });
  rejectsOutput("list_sources", { items: "not-an-array" });
  rejectsOutput("list_sources", { next_cursor: "cursor-2" });

  acceptsOutput("list_subscriptions", []);
  acceptsOutput("list_subscriptions", [subscription]);
  acceptsOutput("list_subscriptions", [minimalSubscription]);
  acceptsOutput("list_subscriptions", { items: [subscription], next_cursor: "cursor-2" });
  rejectsOutput("list_subscriptions", { items: [{ ...subscription, enabled: "yes" }] });

  acceptsOutput("history", []);
  acceptsOutput("history", [event]);
  acceptsOutput("history", [{ id: "evt-minimal" }]);
  acceptsOutput("history", { items: [event, { id: "evt-minimal" }], next_cursor: "cursor-2" });
  rejectsOutput("history", { items: [{ ...event, id: 42 }] });
});

test("output schemas describe success, partial success and repair results for the watch tools", () => {
  acceptsOutput("watch_github_repository", { source, created: true, registration: { id: 9001 }, subscription });
  acceptsOutput("watch_github_repository", { source, created: true, registration: { id: "9001", recovered: true }, subscription });
  acceptsOutput("watch_github_repository", { source, created: false, subscription, registration: { id: 9001 } });
  acceptsOutput("watch_github_repository", { source, created: true, subscription, pending_repair: pendingRepair });
  acceptsOutput("watch_github_repository", { source, created: false, pending_repair: { repository: "acme/repo", sourceId: "src-1", reason: "source_paused", webhookUrl: "" } });
  rejectsOutput("watch_github_repository", { source });
  rejectsOutput("watch_github_repository", { source, created: true, pending_repair: { reason: "missing fields" } });
  rejectsOutput("watch_github_repository", { created: true });

  const watcher = { source_id: "src-1", interval_seconds: 900, config: { repository: "acme/repo", interval_seconds: 900, include_prereleases: false } };
  acceptsOutput("watch_github_releases", { source: { ...source, kind: "watcher", provider: "github" }, created: true, watcher, subscription });
  acceptsOutput("watch_github_releases", { source: { ...source, kind: "watcher", provider: "github" }, created: false, watcher, subscription, pending_repair: { repository: "acme/repo", sourceId: "src-1", reason: "source_paused", webhookUrl: "" } });
  rejectsOutput("watch_github_releases", { source, created: "yes" });

  acceptsOutput("create_webhook", { source: { id: "src-g", name: "hook", kind: "webhook", provider: "generic", status: "active", metadata: {} }, webhook });
  rejectsOutput("create_webhook", { webhook });
});

test("output schemas describe subscription results and shared source controls", () => {
  acceptsOutput("subscribe", subscription);
  acceptsOutput("subscribe", minimalSubscription);
  acceptsOutput("subscribe", { subscription, pending_repair: { repository: "*", sourceId: "src-1", reason: "subscription_disabled", webhookUrl: "", subscriptionId: "sub-1" } });
  rejectsOutput("subscribe", { pending_repair: pendingRepair });

  const withConditions = { ...subscription, filter: { types: ["github.workflow_run.completed"], exclude_actors: ["bot"], conditions: [condition] } };
  const withRules = { ...subscription, filter: { exclude_actors: ["bot"], rules } };
  acceptsOutput("set_subscription_conditions", withConditions);
  acceptsOutput("set_subscription_conditions", minimalSubscription);
  rejectsOutput("set_subscription_conditions", { ...subscription, filter: { types: ["x"], rules: [{ type: "y" }] } });
  acceptsOutput("set_subscription_rules", withRules);
  rejectsOutput("set_subscription_rules", { ...subscription, filter: { rules: [] } });

  acceptsOutput("unsubscribe", { unsubscribed: "sub-1" });
  rejectsOutput("unsubscribe", {});
  acceptsOutput("pause", source);
  acceptsOutput("resume", source);
  rejectsOutput("pause", { source });
  rejectsOutput("resume", { id: 42 });

  // Dynamic server data stays available on sources, events and metadata (open objects), and validation does not mutate it.
  const dynamicEvent = { ...event, summary: { conclusion: "failure" }, payload: { action: "completed", dynamic_field: [1, 2, 3] } };
  const before = structuredClone(dynamicEvent);
  acceptsOutput("history", [dynamicEvent]);
  assert.deepEqual(dynamicEvent, before);
  acceptsOutput("list_sources", [{ source: { ...source, metadata: { arbitrary: { deep: true } }, extra_field: "kept" }, webhook, extra_wrapper_field: "kept" }]);
});
