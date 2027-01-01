// Declaration tests for eventCenterTools(): inputs decoded the way Pi Roam decodes tool call arguments
// (validateToolArguments: structuredClone + pi-schema parse with coerce: true) and outputs checked without coercion,
// as the harness checks structuredOutput. No live worker, broker or Event Center server is involved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentTool, checkValue, type JsonObject } from "@earendil-works/pi-roam/v1";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { EVENT_CENTER_SWITCHES, EventCenterToolsKind } from "../contract.ts";
import {
  getSubscriptionDescription,
  manageSubscriptionDescription,
  previewSubscriptionDescription,
} from "../subscription-schemas.ts";
import {
  addGithubHookEventsDescription,
  checkGithubHookDescription,
} from "../hook-schemas.ts";
import {
  getEventDescription,
  listDeliveriesDescription,
  replayEventDescription,
} from "../delivery-schemas.ts";
import { eventCenterTools } from "./support/legacy-tools.ts";
import { eventConnectionTools } from "../worker.ts";

const VERBS = [
  "list_sources",
  "watch_github_repository",
  "watch_github_releases",
  "create_webhook",
  "list_subscriptions",
  "manage_subscription",
  "unsubscribe",
  "pause",
  "resume",
  "history",
  "get_subscription",
  "preview_subscription",
  "check_github_hook",
  "add_github_hook_events",
  "get_event",
  "list_deliveries",
  "replay_event",
] as const;

const RETIRED_VERBS = ["subscribe", "set_subscription_conditions", "set_subscription_rules"] as const;
const READ_VERBS = [
  "list_sources",
  "list_subscriptions",
  "history",
  "get_subscription",
  "preview_subscription",
  "check_github_hook",
  "get_event",
  "list_deliveries",
] as const;
const MUTATION_VERBS = [
  "watch_github_repository",
  "watch_github_releases",
  "create_webhook",
  "manage_subscription",
  "unsubscribe",
  "pause",
  "resume",
  "add_github_hook_events",
  "replay_event",
] as const;
const LEGACY_SWITCHES = [
  "list_sources",
  "watch_github_repository",
  "watch_github_releases",
  "create_webhook",
  "list_subscriptions",
  "subscribe",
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
const rejectsOutput = (verb: Verb, value: unknown, what: string = verb) =>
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
  title: "Acme issues",
  enabled: true,
  filter: { types: ["github.issue.opened"] },
  scope_mode: "current",
  created_at: "2026-12-31T00:00:00Z",
  updated_at: "2026-12-31T00:00:00Z",
};
// Some worker tests return subscriptions without scope_mode and timestamps; the schema must accept both.
const minimalSubscription = { id: "sub-2", consumer_id: "consumer-1", source_id: "src-2", title: "Minimal watch", enabled: true, filter: {} };
const { title: _subscriptionTitle, ...untitledSubscription } = subscription;
const condition = { field: "conclusion", operator: "in", values: ["failure", 1, "1", true, "true"] };
const legacyFilter = { types: ["github.issue.opened"], conditions: [], exclude_actors: ["dependabot[bot]"] };
const rulesFilter = { rules: [{ type: "github.issue.opened", conditions: [] }], exclude_actors: ["blocked"] };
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
const delivery = {
  id: "del-1",
  subscription_id: "sub-1",
  consumer_id: "consumer-1",
  event_id: "evt-1",
  status: "acknowledged",
  attempt_count: 1,
  max_attempts: 5,
  next_attempt_at: "2026-12-31T00:00:02Z",
  acked_at: "2026-12-31T00:00:03Z",
  created_at: "2026-12-31T00:00:00Z",
  updated_at: "2026-12-31T00:00:03Z",
};

test("eventCenterTools exposes all 17 closed input contracts and non-empty output contracts; retired verbs are gone", () => {
  assert.equal(VERBS.length, 17);
  assert.deepEqual(eventCenterTools().map((entry) => entry.name).sort(), VERBS.map((verb) => agentTool(EventCenterToolsKind.name, verb)).sort());
  for (const retired of RETIRED_VERBS) {
    assert.equal(tools.has(agentTool(EventCenterToolsKind.name, retired)), false, `retired verb ${retired} must not be exposed`);
  }
  for (const verb of VERBS) {
    const declared = tool(verb);
    assert.equal(declared.parameters.type, "object", `${verb} parameters type`);
    assert.equal(declared.parameters.additionalProperties, false, `${verb} parameters closed`);
    assert.ok(declared.description.trim().length > 0, `${verb} description`);
    assert.ok(Object.keys(declared.structuredOutputSchema).length > 0, `${verb} output schema is not empty`);
  }
});

test("switches keep every legacy name and add the four retired-tool switches plus the platform event_connection switch", () => {
  for (const legacy of LEGACY_SWITCHES) assert.ok((EVENT_CENTER_SWITCHES as readonly string[]).includes(legacy), `legacy switch ${legacy} must stay valid`);
  for (const added of ["check_github_hook", "add_github_hook_events", "list_deliveries", "replay_event", "event_connection"]) {
    assert.ok((EVENT_CENTER_SWITCHES as readonly string[]).includes(added), `missing switch ${added}`);
  }
  assert.equal(new Set(EVENT_CENTER_SWITCHES).size, EVENT_CENTER_SWITCHES.length);
  assert.equal(EVENT_CENTER_SWITCHES.length, 15);
});

test("event_connection is the only platform tool: closed input, no session parameter, safe output without credentials", () => {
  const declared = eventConnectionTools();
  assert.equal(declared.length, 1);
  const tool = declared[0] as any;
  assert.equal(tool.name, agentTool(EventCenterToolsKind.name, "event_connection"));
  assert.equal(tool.scope, "main");
  assert.notEqual(tool.replay, "safe", "the tool includes writes and must not be replay safe");
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.required, ["action"]);
  assert.deepEqual(tool.parameters.properties.action.enum, ["status", "connect", "disconnect"]);
  assert.equal("session" in tool.parameters.properties, false, "no parameter can select another session");
  const decode = (args: JsonObject) => validateToolArguments(tool, { type: "toolCall", id: "test-call", name: tool.name, arguments: args });
  assert.doesNotThrow(() => decode({ action: "status" }));
  assert.doesNotThrow(() => decode({ action: "connect", connection_url: "https://events.example/connect#code" }));
  assert.doesNotThrow(() => decode({ action: "disconnect" }));
  assert.throws(() => decode({ action: "status", session: "other-session" }), /Validation failed|Invalid arguments/);
  assert.throws(() => decode({ action: "connect", connection_url: "https://events.example/connect#code", session: "other-session" }), /Validation failed|Invalid arguments/);
  assert.throws(() => decode({ action: "connect", connection_url: "https://events.example/connect#code", consumer_id: "c" }), /Validation failed|Invalid arguments/);
  assert.throws(() => decode({ action: "other" }), /Validation failed|Invalid arguments/);
  assert.equal(checkValue(tool.structuredOutputSchema, { state: "unpaired" }), undefined);
  assert.equal(checkValue(tool.structuredOutputSchema, { state: "active", consumerId: "c", connectionId: "conn", pairedAt: "2026-01-01T00:00:00Z", name: "n" }), undefined);
  assert.notEqual(checkValue(tool.structuredOutputSchema, { state: "active", token: "secret" }), undefined, "output schema rejects a token field");
  assert.equal(checkValue(tool.structuredOutputSchema, { state: "revoked", consumerId: "c", legacyConsumerId: "old" }), undefined);
});

test("read-only replay annotations stay on reads and off mutations", () => {
  for (const verb of READ_VERBS) assert.equal(tool(verb).replay, "safe", `${verb} is a read and must be replay safe`);
  for (const verb of MUTATION_VERBS) assert.notEqual(tool(verb).replay, "safe", `${verb} is a mutation and must not be replay safe`);
  assert.equal(tool("list_sources").scope, "main");
  assert.equal(tool("manage_subscription").scope, "main");
  assert.equal(tool("replay_event").scope, "main");
});

test("new tool declarations reuse the schema file descriptions", () => {
  assert.equal(tool("manage_subscription").description, manageSubscriptionDescription);
  assert.equal(tool("get_subscription").description, getSubscriptionDescription);
  assert.equal(tool("preview_subscription").description, previewSubscriptionDescription);
  assert.equal(tool("check_github_hook").description, checkGithubHookDescription);
  assert.equal(tool("add_github_hook_events").description, addGithubHookEventsDescription);
  assert.equal(tool("get_event").description, getEventDescription);
  assert.equal(tool("list_deliveries").description, listDeliveriesDescription);
  assert.equal(tool("replay_event").description, replayEventDescription);
});

test("defaults and limits of the kept tools remain machine-readable and described", () => {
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

  assert.match(tool("unsubscribe").description, /delivery records/);
  assert.match(tool("unsubscribe").description, /shared source/);
  assert.match(tool("pause").description, /shared source/);
  assert.match(tool("resume").description, /shared source/);

  const manageText = tool("manage_subscription").description;
  for (const expected of ["create", "update", "pause", "resume", "pending_repair", "subscription_filter_mismatch", "subscription_disabled", "exclude_actors", "compare-and-swap", "title"]) {
    assert.ok(manageText.includes(expected), `manage_subscription description mentions ${expected}`);
  }
  assert.match(tool("preview_subscription").description, /50/);
  assert.match(tool("preview_subscription").description, /never changes/);
  assert.match(tool("check_github_hook").description, /read-only/i);
  assert.match(tool("check_github_hook").description, /indeterminate/);
  for (const verb of ["add_github_hook_events", "replay_event"] as const) assert.match(tool(verb).description, /explicit user authorization/i);
  assert.match(tool("replay_event").description, /idempotency_key/);
  assert.match(tool("replay_event").description, /409/);
  assert.match(tool("list_deliveries").description, /intake/);
  assert.match(tool("list_deliveries").description, /1-100/);
});

test("manage_subscription accepts only the fields of its action and never silently drops nulls or unknown fields", () => {
  assert.deepEqual(decode("manage_subscription", { action: "create", source_id: "src-1", title: "My watch" }), { action: "create", source_id: "src-1", title: "My watch" });
  assert.deepEqual(decode("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", filter: {} }).filter, {});
  assert.deepEqual(decode("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", filter: legacyFilter }).filter, legacyFilter);
  assert.deepEqual(decode("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", filter: rulesFilter }).filter, rulesFilter);

  rejects("manage_subscription", { action: "create" });
  rejects("manage_subscription", { action: "create", source_id: "src-1" });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: null });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "" });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "x".repeat(121) });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "line\nbreak" });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "nul\u0000title" });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "del\u007ftitle" });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "x".repeat(120) + "😀" });
  assert.equal(decode("manage_subscription", { action: "create", source_id: "src-1", title: "😀".repeat(120) }).title, "😀".repeat(120));
  rejects("manage_subscription", { action: "create", source_id: "src-1", subscription_id: "sub-1", title: "My watch" });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", filter: null });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", surprise: true });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", filter: { types: ["x"], rules: [{ type: "x" }] } });
  rejects("manage_subscription", { action: "create", source_id: "src-1", title: "My watch", filter: { rules: [] } });

  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", title: "Renamed" }), { action: "update", subscription_id: "sub-1", title: "Renamed" });
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", title: "Renamed", filter: { exclude_actors: [] } }).filter, { exclude_actors: [] });
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: [] } }).filter, { conditions: [] });
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { exclude_actors: [] } }).filter, { exclude_actors: [] });
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules, exclude_actors: ["bot"] } }).filter, { rules, exclude_actors: ["bot"] });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1" });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", title: null });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", title: "" });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", title: "x".repeat(121) });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", title: "line\rbreak" });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: {} });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", title: "Renamed", filter: {} });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { types: ["github.issue.opened"] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", title: "Renamed", filter: { types: ["github.issue.opened"] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules, conditions: [] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: null } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { exclude_actors: null } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: null });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", source_id: "src-1", filter: { exclude_actors: [] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { exclude_actors: [], surprise: true } });

  assert.deepEqual(decode("manage_subscription", { action: "pause", subscription_id: "sub-1" }), { action: "pause", subscription_id: "sub-1" });
  assert.deepEqual(decode("manage_subscription", { action: "resume", subscription_id: "sub-1" }), { action: "resume", subscription_id: "sub-1" });
  rejects("manage_subscription", { action: "pause" });
  rejects("manage_subscription", { action: "resume" });
  rejects("manage_subscription", { action: "pause", subscription_id: "sub-1", filter: { exclude_actors: [] } });
  rejects("manage_subscription", { action: "pause", subscription_id: "sub-1", title: "Renamed" });
  rejects("manage_subscription", { action: "resume", subscription_id: "sub-1", title: "Renamed" });
  rejects("manage_subscription", { action: "pause", subscription_id: "sub-1", title: null });
  rejects("manage_subscription", { action: "resume", subscription_id: "sub-1", source_id: "src-1" });
  rejects("manage_subscription", { action: "resume", source_id: "src-1" });
  rejects("manage_subscription", { action: "delete", subscription_id: "sub-1" });
});

test("get_subscription and preview_subscription validate their exact shapes", () => {
  assert.deepEqual(decode("get_subscription", { subscription_id: "sub-1" }), { subscription_id: "sub-1" });
  rejects("get_subscription", {});
  rejects("get_subscription", { subscription_id: "" });
  rejects("get_subscription", { subscription_id: "sub-1", extra: true });

  assert.deepEqual(decode("preview_subscription", { source_id: "src-1", filter: {} }), { source_id: "src-1", filter: {} });
  assert.deepEqual(decode("preview_subscription", { source_id: "src-1", filter: { rules }, event_id: "evt-1" }), { source_id: "src-1", filter: { rules }, event_id: "evt-1" });
  assert.deepEqual(decode("preview_subscription", { subscription_id: "sub-1" }), { subscription_id: "sub-1" });
  assert.deepEqual(decode("preview_subscription", { subscription_id: "sub-1", filter: legacyFilter, event_id: "evt-1" }).filter, legacyFilter);
  rejects("preview_subscription", {});
  rejects("preview_subscription", { source_id: "src-1" });
  rejects("preview_subscription", { source_id: "src-1", subscription_id: "sub-1", filter: {} });
  rejects("preview_subscription", { source_id: "src-1", filter: null });
  rejects("preview_subscription", { source_id: "src-1", filter: { types: ["x"], rules: [{ type: "x" }] } });
  rejects("preview_subscription", { subscription_id: "sub-1", filter: null });
  rejects("preview_subscription", { subscription_id: "sub-1", filter: { rules: [{ type: "x" }], conditions: [] } });
  rejects("preview_subscription", { subscription_id: "sub-1", event_id: "" });
  rejects("preview_subscription", { subscription_id: "sub-1", surprise: true });
});

test("hook tool inputs are closed and reject nulls and wildcards", () => {
  assert.deepEqual(decode("check_github_hook", { source_id: "src-1" }), { source_id: "src-1" });
  assert.deepEqual(decode("check_github_hook", { source_id: "src-1", subscription_id: "sub-1", events: ["issues", "pull_request"] }), { source_id: "src-1", subscription_id: "sub-1", events: ["issues", "pull_request"] });
  rejects("check_github_hook", {});
  rejects("check_github_hook", { source_id: "" });
  rejects("check_github_hook", { source_id: "src-1", subscription_id: null });
  rejects("check_github_hook", { source_id: "src-1", events: null });
  rejects("check_github_hook", { source_id: "src-1", events: [] });
  rejects("check_github_hook", { source_id: "src-1", events: ["*"] });
  rejects("check_github_hook", { source_id: "src-1", events: ["Bad-Name"] });
  rejects("check_github_hook", { source_id: "src-1", events: Array.from({ length: 51 }, () => "issues") });
  rejects("check_github_hook", { source_id: "src-1", repository: "acme/repo" });

  const add = { source_id: "src-1", events: ["issues"] };
  assert.deepEqual(decode("add_github_hook_events", add), add);
  rejects("add_github_hook_events", { ...add, events: [] });
  rejects("add_github_hook_events", { ...add, events: ["*"] });
  rejects("add_github_hook_events", { ...add, events: ["bad category"] });
  rejects("add_github_hook_events", { ...add, events: Array.from({ length: 51 }, () => "issues") });
  rejects("add_github_hook_events", { ...add, repository: "acme/repo" });
  rejects("add_github_hook_events", { source_id: "src-1", events: ["issues"], hook_id: 9001 });
});

test("replay_event requires only an event, a subscription and an idempotency key", () => {
  const replay = { event_id: "evt-1", subscription_id: "sub-1", idempotency_key: "replay-key-1" };
  assert.deepEqual(decode("replay_event", replay), replay);
  rejects("replay_event", { ...replay, event_id: "" });
  rejects("replay_event", { ...replay, subscription_id: "" });
  rejects("replay_event", { ...replay, idempotency_key: "" });
  rejects("replay_event", { ...replay, idempotency_key: "   " });
  rejects("replay_event", { ...replay, idempotency_key: "k".repeat(201) });
  rejects("replay_event", { ...replay, surprise: true });
  assert.equal(decode("replay_event", { ...replay, idempotency_key: "k".repeat(200) }).idempotency_key.length, 200);
});

test("list_deliveries and get_event inputs are closed and bounded", () => {
  assert.deepEqual(decode("list_deliveries", { subscription_id: "sub-1" }), { subscription_id: "sub-1" });
  assert.deepEqual(
    decode("list_deliveries", { subscription_id: "sub-1", event_id: "evt-1", status: "retry", limit: 25, cursor: "cursor-1" }),
    { subscription_id: "sub-1", event_id: "evt-1", status: "retry", limit: 25, cursor: "cursor-1" },
  );
  for (const status of ["pending", "leased", "retry", "acknowledged", "dead_letter"]) {
    assert.equal(decode("list_deliveries", { subscription_id: "sub-1", status }).status, status);
  }
  rejects("list_deliveries", {});
  rejects("list_deliveries", { subscription_id: "" });
  rejects("list_deliveries", { subscription_id: "sub-1", status: "delivered" });
  rejects("list_deliveries", { subscription_id: "sub-1", limit: 0 });
  rejects("list_deliveries", { subscription_id: "sub-1", limit: 101 });
  rejects("list_deliveries", { subscription_id: "sub-1", cursor: "" });
  rejects("list_deliveries", { subscription_id: "sub-1", consumer_id: "consumer-other" });
  rejects("list_deliveries", { subscription_id: "sub-1", surprise: true });

  assert.deepEqual(decode("get_event", { event_id: "evt-1" }), { event_id: "evt-1" });
  rejects("get_event", {});
  rejects("get_event", { event_id: "" });
  rejects("get_event", { event_id: "evt-1", extra: true });
});

test("single-type rules and top-level filters parse separately; mixed forms and empty rules are rejected without dropping fields", () => {
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules } }).filter.rules, rules);
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "github.issue.opened", conditions: [] }] } }).filter.rules[0].conditions, []);

  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ types: ["github.issue.opened"] }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "github.issue.opened", types: ["github.issue.opened"] }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "github.issue.opened", extra: true }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ conditions: [] }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "" }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: Array.from({ length: 65 }, (_, index) => ({ type: `github.event.${index}` })) } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "github.issue.opened", conditions: "failure" }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "github.issue.opened", conditions: Array.from({ length: 17 }, () => condition) }] } });
  assert.equal(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: Array.from({ length: 64 }, (_, index) => ({ type: `github.event.${index}` })) } }).filter.rules.length, 64);

  assert.deepEqual(decode("watch_github_repository", { repository: "acme/repo", register: false, filter: legacyFilter }).filter, legacyFilter);
  assert.deepEqual(decode("watch_github_repository", { repository: "acme/repo", register: false, filter: rulesFilter }).filter, rulesFilter);
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { types: ["github.issue.opened"], rules: [{ type: "github.issue.opened" }] } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { rules: [{ type: "github.issue.opened" }], conditions: [] } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { types: ["github.issue.opened"], surprise: true } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { rules: [] } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { rules: [{ types: ["github.issue.opened"] }] } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: [] });
  // Pi Roam drops null in optional properties whose schema rejects null. Scope-affecting nulls must be rejected rather
  // than dropped, so they never silently widen a subscription.
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: null });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { types: null } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { conditions: null } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { exclude_actors: null } });
  rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { rules: [{ type: "x", conditions: null }] } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "x", conditions: null }] } });
});

test("conditions accept exact JSON-typed values, preserve explicit empty arrays and reject invalid values", () => {
  const kept = [{ field: "conclusion", operator: "in", values: ["failure", 1, "1", true, "true", false, -5, 9007199254740991, -9007199254740991, "null"] }];
  assert.deepEqual(decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: kept } }).filter.conditions, kept);
  const cleared = decode("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: [] } });
  assert.deepEqual(cleared.filter, { conditions: [] });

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
    rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: [invalid] } });
    rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { rules: [{ type: "github.workflow_run.completed", conditions: [invalid] }] } });
    rejects("watch_github_repository", { repository: "acme/repo", register: false, filter: { conditions: [invalid] } });
    rejects("preview_subscription", { source_id: "src-1", filter: { conditions: [invalid] } });
  }
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: "failure" } });
  rejects("manage_subscription", { action: "update", subscription_id: "sub-1", filter: { conditions: Array.from({ length: 17 }, () => condition) } });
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
  rejectsOutput("list_subscriptions", [untitledSubscription], "list_subscriptions without title");
  rejectsOutput("list_subscriptions", [{ ...subscription, title: "" }], "empty subscription title");
  rejectsOutput("list_subscriptions", [{ ...subscription, title: "line\nbreak" }], "multi-line subscription title");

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

test("output schemas describe management, lookup and preview results", () => {
  acceptsOutput("manage_subscription", { action: "create", changed: true, subscription });
  acceptsOutput("manage_subscription", { action: "update", changed: false, subscription: minimalSubscription });
  acceptsOutput("manage_subscription", { action: "create", changed: true, subscription, pending_repair: pendingRepair });
  rejectsOutput("manage_subscription", { changed: true, subscription });
  rejectsOutput("manage_subscription", { action: "delete", changed: true, subscription });
  rejectsOutput("manage_subscription", { action: "create", changed: "yes", subscription });
  rejectsOutput("manage_subscription", { action: "create", changed: true });
  rejectsOutput("manage_subscription", { action: "create", changed: true, subscription, pending_repair: { reason: "missing fields" } });

  acceptsOutput("get_subscription", subscription);
  acceptsOutput("get_subscription", minimalSubscription);
  rejectsOutput("get_subscription", untitledSubscription, "subscription without title");
  rejectsOutput("get_subscription", { items: [subscription] });
  rejectsOutput("get_subscription", { ...minimalSubscription, enabled: "yes" });

  acceptsOutput("preview_subscription", { sample_size: 0, matched_count: 0, items: [] });
  acceptsOutput("preview_subscription", { sample_size: 1, matched_count: 1, items: [{ event_id: "evt-1", type: "github.issue.opened", matched: true, reasons: [] }] });
  acceptsOutput("preview_subscription", { sample_size: 2, matched_count: 0, items: [{ event_id: "evt-1", type: "github.issue.opened", matched: false, reasons: ["type", "actor"] }] });
  rejectsOutput("preview_subscription", { sample_size: -1, matched_count: 0, items: [] });
  rejectsOutput("preview_subscription", { sample_size: 1, matched_count: 0, items: [{ event_id: "evt-1", type: "github.issue.opened", matched: "no", reasons: [] }] });
  rejectsOutput("preview_subscription", { sample_size: 1, matched_count: 0, items: [{ event_id: "evt-1", type: "github.issue.opened", matched: false, reasons: [1] }] });
  rejectsOutput("preview_subscription", { items: [] });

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

test("output schemas describe hook diagnosis and additive repair results", () => {
  const diagnosis = {
    source_id: "src-1", repository: "acme/repo", webhook_url: "https://events.test/hooks/wh_1",
    stored_hook_id: 9001, hook_found: true, hook_id: 9001, matched_by: "stored_id",
    stored_id_matches: true, url_matches: true, active: true,
    registered: ["issues"], requested: ["issues"], missing: [], indeterminate: [], ok: true, reasons: [],
  };
  acceptsOutput("check_github_hook", diagnosis);
  acceptsOutput("check_github_hook", { ...diagnosis, subscription_id: "sub-1", stored_hook_id: null, hook_found: false, active: false, ok: false, reasons: ["github_hook_missing"], pending_repair: pendingRepair });
  rejectsOutput("check_github_hook", { ...diagnosis, ok: "yes" });
  rejectsOutput("check_github_hook", { ...diagnosis, matched_by: "guess" });
  rejectsOutput("check_github_hook", { ...diagnosis, pending_repair: { reason: "missing fields" } });
  rejectsOutput("check_github_hook", { source_id: "src-1" });

  const repaired = { source_id: "src-1", repository: "acme/repo", webhook_url: "https://events.test/hooks/wh_1", hook_id: 9001, changed: true, requested: ["issues"], added: ["issues"], registered: ["issues"] };
  acceptsOutput("add_github_hook_events", repaired);
  acceptsOutput("add_github_hook_events", { ...repaired, changed: false, added: [], registered: ["issues"] });
  rejectsOutput("add_github_hook_events", { ...repaired, changed: "yes" });
  rejectsOutput("add_github_hook_events", { ...repaired, hook_id: 0 });
  rejectsOutput("add_github_hook_events", { ...repaired, lease_token: "leak" });
});

test("output schemas for event and delivery diagnosis allowlist safe fields only", () => {
  acceptsOutput("get_event", event);
  acceptsOutput("get_event", { id: "evt-minimal" });
  rejectsOutput("get_event", { ...event, id: 42 });
  rejectsOutput("get_event", { type: "github.issue.opened" });

  acceptsOutput("list_deliveries", { items: [] });
  acceptsOutput("list_deliveries", { items: [delivery] });
  acceptsOutput("list_deliveries", { items: [delivery, { ...delivery, id: "del-2", status: "dead_letter", acked_at: null }], next_cursor: "cursor-2" });
  rejectsOutput("list_deliveries", { items: [{ ...delivery, lease_token: "secret-lease" }] });
  rejectsOutput("list_deliveries", { items: [{ ...delivery, lease_expires_at: "2026-12-31T00:05:00Z" }] });
  rejectsOutput("list_deliveries", { items: [{ ...delivery, error: "raw upstream error" }] });
  rejectsOutput("list_deliveries", { items: [{ ...delivery, status: "unknown" }] });
  rejectsOutput("list_deliveries", { next_cursor: "cursor-only" });
  rejectsOutput("list_deliveries", { items: [{ ...delivery, id: 7 }] });

  acceptsOutput("replay_event", delivery);
  acceptsOutput("replay_event", { ...delivery, id: "del-replay", status: "pending", acked_at: null });
  rejectsOutput("replay_event", { items: [delivery] });
  rejectsOutput("replay_event", { ...delivery, lease_token: "secret-lease" });
  rejectsOutput("replay_event", { ...delivery, error: "raw upstream error" });
  rejectsOutput("replay_event", { ...delivery, id: 7 });
});
