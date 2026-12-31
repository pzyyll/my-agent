// M2 GitHub hook tool tests: check_github_hook diagnosis (read-only) and additive add_github_hook_events repair.
// Handlers call a real EventCenterClient against a local HTTP fixture and the GitHub REST route against a local
// GitHub fixture; no real Event Center or GitHub is contacted.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { EventCenterClient, GitHubApiError } from "@event-center/sdk";
import type { SessionTools } from "../session-tools.server.ts";
import {
  addGithubHookEventsDescription,
  addGithubHookEventsParameters,
  addGithubHookEventsResult,
  checkGithubHookDescription,
  checkGithubHookParameters,
  checkGithubHookResult,
} from "../hook-schemas.ts";
import { addGithubHookEvents, checkGithubHook } from "../hook-tools.server.ts";
import { githubRegistrar, type CommandRunner } from "../github.server.ts";

const WEBHOOK_URL = "https://events.test/hooks/wh_1";
const TOKEN = "gh_token_test";
const EC_TOKEN = "ec_manage_test";

type GhHook = { id: number | string; config: { url: string; secret?: string }; events: string[]; active: boolean };
type RequestRecord = { method: string; path: string; query: string; auth?: string; body: any };
type Fixture = {
  ecUrl: string;
  ghUrl: string;
  ec: { sources: Record<string, any>; requests: RequestRecord[] };
  gh: { hooks: GhHook[]; requests: RequestRecord[]; applyAddEvents: boolean };
  close(): Promise<void>;
};

async function readBody(req: any): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as any).port}`)));
}

async function startFixture(): Promise<Fixture> {
  const ec = { sources: {} as Record<string, any>, requests: [] as RequestRecord[] };
  const gh = { hooks: [] as GhHook[], requests: [] as RequestRecord[], applyAddEvents: true };
  const ecServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = method === "GET" ? {} : await readBody(req);
    ec.requests.push({ method, path: url.pathname, query: url.search, ...(req.headers.authorization ? { auth: String(req.headers.authorization) } : {}), body });
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const match = /^\/api\/v1\/sources\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && match) {
      const entry = ec.sources[decodeURIComponent(match[1]!)];
      if (!entry) return send(404, { title: "Not Found", detail: "source not found" });
      return send(200, entry);
    }
    return send(404, { title: "Not Found" });
  });
  const ghServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = method === "GET" ? {} : await readBody(req);
    gh.requests.push({ method, path: url.pathname, query: url.search, ...(req.headers.authorization ? { auth: String(req.headers.authorization) } : {}), body });
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const hooksPath = /^\/repos\/([^/]+\/[^/]+)\/hooks$/.exec(url.pathname);
    if (method === "GET" && hooksPath) return send(200, gh.hooks);
    const hookPath = /^\/repos\/([^/]+\/[^/]+)\/hooks\/([^/]+)$/.exec(url.pathname);
    if (method === "PATCH" && hookPath) {
      const hook = gh.hooks.find((candidate) => String(candidate.id) === decodeURIComponent(hookPath[2]!));
      if (!hook) return send(404, { message: "Not Found" });
      if (Array.isArray(body.add_events) && gh.applyAddEvents) {
        hook.events = [...hook.events, ...body.add_events.filter((event: any) => typeof event === "string" && !hook.events.includes(event))];
      }
      return send(200, hook);
    }
    return send(404, { message: "Not Found" });
  });
  const ecUrl = await listen(ecServer);
  const ghUrl = await listen(ghServer);
  return {
    ecUrl,
    ghUrl,
    ec,
    gh,
    async close() {
      ecServer.closeAllConnections();
      ghServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => ecServer.close(() => resolve())),
        new Promise<void>((resolve) => ghServer.close(() => resolve())),
      ]);
    },
  };
}

function githubSource(overrides: { source?: Record<string, unknown>; webhook?: Record<string, unknown> } = {}) {
  return {
    source: {
      id: "src-gh",
      name: "GitHub acme/repo",
      kind: "webhook",
      provider: "github",
      external_id: "acme/repo",
      status: "active",
      metadata: { github_hook_id: 9001 },
      created_at: "2026-12-31T08:00:00Z",
      updated_at: "2026-12-31T08:00:00Z",
      ...(overrides.source ?? {}),
    },
    webhook: { source_id: "src-gh", url: WEBHOOK_URL, verification_type: "hmac_sha256", ...(overrides.webhook ?? {}) },
  };
}

function hook(id: number | string, url: string, active: boolean, events: string[]): GhHook {
  return { id, config: { url, secret: "hook-secret" }, events: [...events], active };
}

function subscription(id: string, sourceId: string, filter: unknown, extra: Record<string, unknown> = {}) {
  return { id, consumer_id: "consumer-1", source_id: sourceId, enabled: true, filter, ...extra };
}

function sessionDeps(fixture: Fixture, subscriptions: Record<string, any> = {}): SessionTools {
  const client = new EventCenterClient({ baseUrl: fixture.ecUrl, apiKey: EC_TOKEN });
  return {
    client,
    tools: {} as any,
    consumerId: "consumer-1",
    github: { github: TOKEN, githubUrl: fixture.ghUrl },
    ownedSubscription: async (id: string) => {
      const found = subscriptions[id];
      if (!found) throw invalid("args", "subscription not found for this session");
      return found;
    },
  } as unknown as SessionTools;
}

function decode(parameters: any, name: string, args: unknown): any {
  return validateToolArguments({ name, parameters } as any, { type: "toolCall", id: "test-call", name, arguments: args as any });
}

async function withHookAdditions<T>(enabled: boolean, run: () => Promise<T>): Promise<T> {
  const key = "EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS";
  const saved = process.env[key];
  if (enabled) process.env[key] = "1";
  else delete process.env[key];
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
}

function rejects(parameters: any, name: string, args: unknown) {
  assert.throws(() => decode(parameters, name, args), /Validation failed|Invalid arguments/);
}

test("check_github_hook verifies stored id, exact URL, active state and inferred categories without mutating", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks.push(hook(9001, WEBHOOK_URL, true, ["issues", "pull_request", "release", "workflow_run", "ping"]));
    const sub = subscription("sub-1", "src-gh", {
      rules: [
        { type: "github.issue.opened" },
        { type: "github.pull_request.*" },
        { type: "github.workflow_run.completed" },
      ],
    });
    const deps = sessionDeps(fixture, { "sub-1": sub });
    const result = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-1" }, deps);
    const issue = checkValue(checkGithubHookResult, result);
    assert.equal(issue, undefined, `result rejected: ${issue}`);
    assert.ok(checkGithubHookDescription.length > 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasons, []);
    assert.equal(result.source_id, "src-gh");
    assert.equal(result.subscription_id, "sub-1");
    assert.equal(result.repository, "acme/repo");
    assert.equal(result.webhook_url, WEBHOOK_URL);
    assert.equal(result.stored_hook_id, 9001);
    assert.equal(result.hook_id, 9001);
    assert.equal(result.hook_found, true);
    assert.equal(result.matched_by, "stored_id");
    assert.equal(result.stored_id_matches, true);
    assert.equal(result.url_matches, true);
    assert.equal(result.active, true);
    assert.deepEqual(result.registered, ["issues", "pull_request", "release", "workflow_run", "ping"]);
    assert.deepEqual(result.requested, ["issues", "pull_request", "workflow_run"]);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.indeterminate, []);
    assert.equal("pending_repair" in result, false);
    assert.ok(!JSON.stringify(result).includes("hook-secret"));
    assert.ok(!JSON.stringify(result).includes(TOKEN));
    assert.deepEqual(fixture.ec.requests.map((request) => `${request.method} ${request.path}`), ["GET /api/v1/sources/src-gh"]);
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET" && request.auth === `Bearer ${EC_TOKEN}`));
    assert.equal(fixture.gh.requests.length, 1);
    assert.equal(fixture.gh.requests[0]!.method, "GET");
    assert.equal(fixture.gh.requests[0]!.path, "/repos/acme/repo/hooks");
    assert.equal(fixture.gh.requests[0]!.auth, `Bearer ${TOKEN}`);
  } finally {
    await fixture.close();
  }
});

test("check_github_hook reports missing categories and checks explicit events without subscription inference", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks.push(hook(9001, WEBHOOK_URL, true, ["issues", "release"]));
    const sub = subscription("sub-1", "src-gh", { types: ["github.issue.opened", "github.workflow_run.completed"] });
    const deps = sessionDeps(fixture, { "sub-1": sub });

    const inferred = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-1" }, deps);
    assert.equal(checkValue(checkGithubHookResult, inferred), undefined, `result rejected: ${checkValue(checkGithubHookResult, inferred)}`);
    assert.equal(inferred.ok, false);
    assert.deepEqual(inferred.requested, ["issues", "workflow_run"]);
    assert.deepEqual(inferred.registered, ["issues", "release"]);
    assert.deepEqual(inferred.missing, ["workflow_run"]);
    assert.deepEqual(inferred.reasons, ["github_hook_events_mismatch"]);
    assert.deepEqual(inferred.pending_repair, {
      repository: "acme/repo",
      sourceId: "src-gh",
      reason: "github_hook_events_mismatch",
      webhookUrl: WEBHOOK_URL,
      subscriptionId: "sub-1",
    });

    const explicitOk = await checkGithubHook({ source_id: "src-gh", events: ["release", "issues"] }, deps);
    assert.equal(explicitOk.ok, true);
    assert.deepEqual(explicitOk.requested, ["release", "issues"]);
    assert.deepEqual(explicitOk.missing, []);
    assert.equal("subscription_id" in explicitOk, false);

    const explicitMissing = await checkGithubHook({ source_id: "src-gh", events: ["release", "pull_request"] }, deps);
    assert.equal(explicitMissing.ok, false);
    assert.deepEqual(explicitMissing.missing, ["pull_request"]);
    assert.deepEqual(explicitMissing.pending_repair, {
      repository: "acme/repo",
      sourceId: "src-gh",
      reason: "github_hook_events_mismatch",
      webhookUrl: WEBHOOK_URL,
    });

    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
    assert.ok(fixture.gh.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("check_github_hook reports indeterminate wildcards and unknown filter patterns", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks.push(hook(9001, WEBHOOK_URL, true, ["issues"]));
    const subs = {
      "sub-wild": subscription("sub-wild", "src-gh", { types: ["github.issue.opened", "github.*", "custom.event"] }),
      "sub-all": subscription("sub-all", "src-gh", {}),
      "sub-legacy": subscription("sub-legacy", "src-gh", { types: ["github.pull_request.*"] }, { scope_mode: "legacy_v2" }),
      "sub-malformed": subscription("sub-malformed", "src-gh", { rules: [{ type: "github.*.opened" }] }),
    };
    const deps = sessionDeps(fixture, subs);

    const wild = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-wild" }, deps);
    assert.equal(checkValue(checkGithubHookResult, wild), undefined, `result rejected: ${checkValue(checkGithubHookResult, wild)}`);
    assert.equal(wild.ok, false);
    assert.deepEqual(wild.requested, ["issues"]);
    assert.deepEqual(wild.indeterminate, ["github.*", "custom.event"]);
    assert.deepEqual(wild.missing, []);
    assert.deepEqual(wild.reasons, ["github_hook_categories_indeterminate"]);
    assert.equal(wild.pending_repair?.reason, "github_hook_categories_indeterminate");

    const all = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-all" }, deps);
    assert.equal(all.ok, false);
    assert.deepEqual(all.requested, []);
    assert.deepEqual(all.indeterminate, ["*"]);
    assert.deepEqual(all.reasons, ["github_hook_categories_indeterminate"]);

    const legacy = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-legacy" }, deps);
    assert.equal(legacy.ok, false);
    assert.deepEqual(legacy.requested, []);
    assert.deepEqual(legacy.indeterminate, ["github.pull_request.*"]);

    const malformed = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-malformed" }, deps);
    assert.equal(malformed.ok, false);
    assert.deepEqual(malformed.requested, []);
    assert.deepEqual(malformed.indeterminate, ["github.*.opened"]);
  } finally {
    await fixture.close();
  }
});

test("check_github_hook reports stored id, URL, active and ambiguity problems without guessing", async () => {
  const fixture = await startFixture();
  try {
    const deps = sessionDeps(fixture);
    fixture.ec.sources["src-gh"] = githubSource();

    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, false, ["issues"])];
    let result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(checkValue(checkGithubHookResult, result), undefined, `result rejected: ${checkValue(checkGithubHookResult, result)}`);
    assert.equal(result.ok, false);
    assert.equal(result.hook_found, true);
    assert.equal(result.active, false);
    assert.deepEqual(result.reasons, ["github_hook_inactive"]);

    fixture.gh.hooks = [hook(9001, "https://other.test/hook", true, ["issues"])];
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.stored_id_matches, true);
    assert.equal(result.url_matches, false);
    assert.deepEqual(result.reasons, ["github_hook_url_mismatch"]);

    fixture.gh.hooks = [];
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.hook_found, false);
    assert.equal("hook_id" in result, false);
    assert.equal("matched_by" in result, false);
    assert.deepEqual(result.missing, ["issues"]);
    assert.deepEqual(result.reasons, ["github_hook_missing"]);

    fixture.gh.hooks = [hook(8000, WEBHOOK_URL, true, ["issues"])];
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.hook_found, true);
    assert.equal(result.hook_id, 8000);
    assert.equal(result.matched_by, "url");
    assert.equal(result.stored_id_matches, false);
    assert.equal(result.url_matches, true);
    assert.deepEqual(result.reasons, ["github_hook_id_mismatch"]);

    fixture.ec.sources["src-gh"] = githubSource({ source: { metadata: {} } });
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.stored_hook_id, null);
    assert.equal(result.matched_by, "url");
    assert.equal(result.stored_id_matches, false);
    assert.deepEqual(result.reasons, ["github_hook_id_missing"]);

    fixture.ec.sources["src-gh"] = githubSource({ source: { metadata: { github_hook_id: "../9001" } } });
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.stored_hook_id, null);
    assert.deepEqual(result.reasons, ["github_hook_id_invalid"]);

    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"]), hook(9002, WEBHOOK_URL, true, ["issues"])];
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.hook_found, true);
    assert.equal(result.hook_id, 9001);
    assert.deepEqual(result.reasons, ["github_hook_ambiguous"]);

    fixture.gh.hooks = [hook(8000, WEBHOOK_URL, true, ["issues"]), hook(8001, WEBHOOK_URL, true, ["issues"])];
    result = await checkGithubHook({ source_id: "src-gh", events: ["issues"] }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.hook_found, false);
    assert.deepEqual(result.reasons, ["github_hook_ambiguous"]);

    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
    assert.ok(fixture.gh.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("check_github_hook rejects invalid inputs, foreign subscriptions and non-GitHub sources before GitHub calls", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.ec.sources["src-generic"] = {
      source: { id: "src-generic", name: "Generic", kind: "webhook", provider: "generic", external_id: "", status: "active", metadata: {}, created_at: "2026-12-31T08:00:00Z", updated_at: "2026-12-31T08:00:00Z" },
      webhook: { source_id: "src-generic", url: "https://events.test/hooks/generic", verification_type: "hmac_sha256" },
    };
    fixture.ec.sources["src-watcher"] = {
      source: { id: "src-watcher", name: "Release acme/repo", kind: "watcher", provider: "github", external_id: "acme/repo", status: "active", metadata: {}, created_at: "2026-12-31T08:00:00Z", updated_at: "2026-12-31T08:00:00Z" },
      watcher: { source_id: "src-watcher", interval_seconds: 900, config: { repository: "acme/repo", interval_seconds: 900, include_prereleases: false } },
    };
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"])];
    const subs = {
      "sub-other-source": subscription("sub-other-source", "src-other", { types: ["github.issue.opened"] }),
    };
    const deps = sessionDeps(fixture, subs);

    for (const bad of [
      { source_id: "src-gh", events: ["*"] },
      { source_id: "src-gh", events: ["Bad-Event"] },
      { source_id: "src-gh", events: ["issues", "bad name"] },
      { source_id: "src-gh", events: [] },
      { source_id: "src-gh", events: "issues" },
      { source_id: "src-gh", events: ["issues"], subscription_id: null },
      { source_id: "src-gh", events: null },
      { source_id: "src-gh", subscription_id: null },
      { source_id: "", events: ["issues"] },
      { source_id: "src-gh", events: ["issues"], subscription_id: "sub-missing" },
      { source_id: "src-gh", events: ["issues"], subscription_id: "sub-other-source" },
    ]) {
      await assert.rejects(
        () => checkGithubHook(bad as any, deps),
        (error: any) => error?.code === "invalid" || /invalid|must|subscription|source/i.test(String(error?.message ?? error)),
      );
      assert.equal(fixture.gh.requests.length, 0, `no GitHub call for ${JSON.stringify(bad)}`);
    }

    await assert.rejects(() => checkGithubHook({ source_id: "src-generic" }, deps), (error: any) => error?.code === "invalid");
    await assert.rejects(() => checkGithubHook({ source_id: "src-watcher" }, deps), (error: any) => error?.code === "invalid");
    await assert.rejects(() => checkGithubHook({ source_id: "src-missing" }, deps), (error: any) => error?.code === "invalid");
    assert.equal(fixture.gh.requests.length, 0, "invalid sources never reach GitHub");
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));

    const decoded = decode(checkGithubHookParameters, "check_github_hook", { source_id: "src-gh", subscription_id: "sub-1", events: ["issues", "ping"] });
    assert.deepEqual(decoded, { source_id: "src-gh", subscription_id: "sub-1", events: ["issues", "ping"] });
    for (const bad of [
      { source_id: "src-gh", subscription_id: null },
      { source_id: "src-gh", events: null },
      { source_id: "src-gh", events: ["*"] },
      { source_id: "src-gh", events: [] },
      { source_id: "src-gh", events: ["issues"], extra: true },
      { source_id: "" },
      {},
    ]) {
      rejects(checkGithubHookParameters, "check_github_hook", bad);
    }
  } finally {
    await fixture.close();
  }
});

test("add_github_hook_events rejects disabled server gate and unconfirmed or invalid requests before any lookup", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"])];
    const deps = sessionDeps(fixture);
    const valid = { source_id: "src-gh", events: ["pull_request"], confirm: true as const };
    await withHookAdditions(false, async () => {
      await assert.rejects(
        () => addGithubHookEvents(valid as any, deps),
        (error: any) => error?.code === "forbidden" && /disabled/i.test(String(error?.message)),
      );
    });
    await withHookAdditions(true, async () => {
      for (const bad of [
        { ...valid, confirm: false },
        { ...valid, confirm: "true" },
        { ...valid, confirm: 1 },
        { ...valid, confirm: null },
        { source_id: "src-gh", events: ["pull_request"] },
        { ...valid, events: ["*"] },
        { ...valid, events: ["Bad-Event"] },
        { ...valid, events: ["issues", "bad name"] },
        { ...valid, events: [] },
        { ...valid, events: "issues" },
        { ...valid, source_id: "" },
      ]) {
        await assert.rejects(() => addGithubHookEvents(bad as any, deps), (error: any) => error?.code === "invalid");
      }
    });
    assert.equal(fixture.ec.requests.length, 0, "denied calls never look up Event Center");
    assert.equal(fixture.gh.requests.length, 0, "denied calls never call GitHub");
    // Schema: confirm must be literal true, not coerced from "true", 1 or "1".
    assert.deepEqual(decode(addGithubHookEventsParameters, "add_github_hook_events", valid), valid);
    const future = decode(addGithubHookEventsParameters, "add_github_hook_events", { source_id: "src-gh", events: ["future_event"], confirm: true });
    assert.deepEqual(future.events, ["future_event"]);
    for (const bad of [
      { source_id: "src-gh", events: ["pull_request"] },
      { ...valid, confirm: false },
      { ...valid, confirm: "true" },
      { ...valid, confirm: 1 },
      { ...valid, confirm: "1" },
      { ...valid, confirm: null },
      { ...valid, events: ["*"] },
      { ...valid, events: ["Bad-Event"] },
      { ...valid, events: [] },
      { ...valid, events: ["issues"], extra: true },
      { ...valid, source_id: "" },
    ]) rejects(addGithubHookEventsParameters, "add_github_hook_events", bad);
  } finally {
    await fixture.close();
  }
});

test("add_github_hook_events PATCHes only missing deduplicated categories and verifies again", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues", "release"])];
    const deps = sessionDeps(fixture);
    const result = await withHookAdditions(true, () =>
      // future_event is syntactically valid but not in any hardcoded list: GitHub decides whether it exists.
      addGithubHookEvents({ source_id: "src-gh", events: ["issues", "pull_request", "issues", "workflow_run", "future_event"], confirm: true }, deps),
    );
    const issue = checkValue(addGithubHookEventsResult, result);
    assert.equal(issue, undefined, `result rejected: ${issue}`);
    assert.ok(addGithubHookEventsDescription.length > 0);
    assert.equal(result.source_id, "src-gh");
    assert.equal(result.repository, "acme/repo");
    assert.equal(result.webhook_url, WEBHOOK_URL);
    assert.equal(result.hook_id, 9001);
    assert.equal(result.changed, true);
    assert.deepEqual(result.requested, ["issues", "pull_request", "workflow_run", "future_event"]);
    assert.deepEqual(result.added, ["pull_request", "workflow_run", "future_event"]);
    assert.deepEqual(result.registered, ["issues", "release", "pull_request", "workflow_run", "future_event"]);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
    assert.ok(!JSON.stringify(result).includes("hook-secret"));
    const ghPaths = fixture.gh.requests.map((request) => `${request.method} ${request.path}`);
    assert.deepEqual(ghPaths, [
      "GET /repos/acme/repo/hooks",
      "PATCH /repos/acme/repo/hooks/9001",
      "GET /repos/acme/repo/hooks",
    ]);
    assert.ok(fixture.gh.requests.every((request) => request.auth === `Bearer ${TOKEN}`));
    const patch = fixture.gh.requests[1]!;
    assert.deepEqual(patch.body, { add_events: ["pull_request", "workflow_run", "future_event"] });
    assert.ok(!JSON.stringify(patch.body).includes("hook-secret"));
    assert.deepEqual(fixture.gh.hooks[0]!.config, { url: WEBHOOK_URL, secret: "hook-secret" });
    assert.deepEqual(fixture.gh.hooks[0]!.events, ["issues", "release", "pull_request", "workflow_run", "future_event"]);
    assert.deepEqual(fixture.ec.requests.map((request) => `${request.method} ${request.path}`), ["GET /api/v1/sources/src-gh"]);
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("add_github_hook_events is a no-op when all requested categories are registered", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues", "pull_request", "release"])];
    const deps = sessionDeps(fixture);
    const result = await withHookAdditions(true, () =>
      addGithubHookEvents({ source_id: "src-gh", events: ["issues", "pull_request"], confirm: true }, deps),
    );
    assert.equal(checkValue(addGithubHookEventsResult, result), undefined, `result rejected: ${checkValue(addGithubHookEventsResult, result)}`);
    assert.equal(result.changed, false);
    assert.deepEqual(result.added, []);
    assert.deepEqual(result.requested, ["issues", "pull_request"]);
    assert.deepEqual(result.registered, ["issues", "pull_request", "release"]);
    assert.deepEqual(fixture.gh.requests.map((request) => `${request.method} ${request.path}`), ["GET /repos/acme/repo/hooks"]);
    assert.deepEqual(fixture.gh.hooks[0]!.events, ["issues", "pull_request", "release"]);
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("check and add treat registered events [\"*\"] as full coverage and refuse unknown missing event lists", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["*"])];
    const deps = sessionDeps(fixture);
    const sub = subscription("sub-1", "src-gh", { types: ["github.issue.opened", "github.pull_request.*"] });
    const check = await checkGithubHook({ source_id: "src-gh", subscription_id: "sub-1" }, sessionDeps(fixture, { "sub-1": sub }));
    assert.equal(checkValue(checkGithubHookResult, check), undefined, `result rejected: ${checkValue(checkGithubHookResult, check)}`);
    assert.equal(check.ok, true);
    assert.deepEqual(check.registered, ["*"]);
    assert.deepEqual(check.requested, ["issues", "pull_request"]);
    assert.deepEqual(check.missing, []);
    assert.deepEqual(check.reasons, []);

    const add = await withHookAdditions(true, () =>
      addGithubHookEvents({ source_id: "src-gh", events: ["pull_request"], confirm: true }, deps),
    );
    assert.equal(checkValue(addGithubHookEventsResult, add), undefined, `result rejected: ${checkValue(addGithubHookEventsResult, add)}`);
    assert.equal(add.changed, false);
    assert.deepEqual(add.added, []);
    assert.deepEqual(add.registered, ["*"]);
    assert.ok(fixture.gh.requests.every((request) => request.method === "GET"), "wildcard coverage needs no PATCH");
    assert.deepEqual(fixture.gh.hooks[0]!.events, ["*"]);

    // A hook without an events list is unknown state: diagnosis reports it and add refuses to write blindly.
    fixture.gh.hooks = [{ id: 9001, config: { url: WEBHOOK_URL, secret: "hook-secret" }, active: true } as any];
    const unknown = await checkGithubHook({ source_id: "src-gh", events: ["pull_request"] }, deps);
    assert.equal(unknown.ok, false);
    assert.deepEqual(unknown.registered, []);
    assert.deepEqual(unknown.missing, []);
    assert.deepEqual(unknown.reasons, ["github_hook_events_unknown"]);
    const beforePatches = fixture.gh.requests.filter((request) => request.method === "PATCH").length;
    await assert.rejects(
      () => withHookAdditions(true, () => addGithubHookEvents({ source_id: "src-gh", events: ["pull_request"], confirm: true }, deps)),
      (error: any) => /github_hook_events_unknown/.test(String(error?.message)),
    );
    assert.equal(fixture.gh.requests.filter((request) => request.method === "PATCH").length, beforePatches);
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("add_github_hook_events fails safely when post-write verification still misses the categories", async () => {
  const fixture = await startFixture();
  try {
    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"])];
    fixture.gh.applyAddEvents = false;
    const deps = sessionDeps(fixture);
    await assert.rejects(
      () => withHookAdditions(true, () => addGithubHookEvents({ source_id: "src-gh", events: ["pull_request"], confirm: true }, deps)),
      (error: any) => {
        assert.match(String(error?.message), /github_hook_verification_failed/);
        assert.ok(!String(error?.message).includes(TOKEN));
        assert.ok(!String(error?.message).includes("hook-secret"));
        return true;
      },
    );
    assert.deepEqual(fixture.gh.requests.map((request) => `${request.method} ${request.path}`), [
      "GET /repos/acme/repo/hooks",
      "PATCH /repos/acme/repo/hooks/9001",
      "GET /repos/acme/repo/hooks",
    ]);
    assert.deepEqual(fixture.gh.requests[1]!.body, { add_events: ["pull_request"] });
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("add_github_hook_events rejects inactive, mismatched, ambiguous, missing or invalid hooks without PATCH", async () => {
  const fixture = await startFixture();
  try {
    const deps = sessionDeps(fixture);
    const run = async (pattern: RegExp) => {
      await assert.rejects(
        () => withHookAdditions(true, () => addGithubHookEvents({ source_id: "src-gh", events: ["pull_request"], confirm: true }, deps)),
        (error: any) => {
          const message = String(error?.message ?? error);
          assert.match(message, pattern);
          assert.ok(!message.includes(TOKEN));
          assert.ok(!message.includes("hook-secret"));
          return true;
        },
      );
    };
    fixture.ec.sources["src-gh"] = githubSource();

    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, false, ["issues"])];
    await run(/github_hook_inactive/);

    fixture.gh.hooks = [hook(9001, "https://other.test/hook", true, ["issues"])];
    await run(/github_hook_url_mismatch/);

    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"]), hook(9002, WEBHOOK_URL, true, ["issues"])];
    await run(/github_hook_ambiguous/);

    fixture.gh.hooks = [hook(8000, WEBHOOK_URL, true, ["issues"])];
    await run(/github_hook_id_mismatch/);

    fixture.ec.sources["src-gh"] = githubSource({ source: { metadata: {} } });
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"])];
    await run(/github_hook_id_missing/);

    fixture.ec.sources["src-gh"] = githubSource({ source: { metadata: { github_hook_id: "../9001" } } });
    await run(/github_hook_id_invalid/);

    fixture.ec.sources["src-gh"] = githubSource();
    fixture.gh.hooks = [];
    await run(/github_hook_missing/);

    fixture.ec.sources["src-gh"] = githubSource({ webhook: { url: "" } });
    fixture.gh.hooks = [hook(9001, WEBHOOK_URL, true, ["issues"])];
    await run(/webhook_url_missing/);

    fixture.ec.sources["src-generic"] = {
      source: { id: "src-generic", name: "Generic", kind: "webhook", provider: "generic", external_id: "", status: "active", metadata: {}, created_at: "2026-12-31T08:00:00Z", updated_at: "2026-12-31T08:00:00Z" },
      webhook: { source_id: "src-generic", url: "https://events.test/hooks/generic", verification_type: "hmac_sha256" },
    };
    const beforeGeneric = fixture.gh.requests.length;
    await assert.rejects(
      () => withHookAdditions(true, () => addGithubHookEvents({ source_id: "src-generic", events: ["pull_request"], confirm: true }, deps)),
      (error: any) => error?.code === "invalid",
    );
    assert.equal(fixture.gh.requests.length, beforeGeneric, "non-GitHub sources never reach GitHub");

    assert.equal(fixture.gh.requests.filter((request) => request.method === "PATCH").length, 0, "no rejected case sends PATCH");
    assert.ok(fixture.ec.requests.every((request) => request.method === "GET"));
  } finally {
    await fixture.close();
  }
});

test("githubRegistrar addEvents uses one route per write, verifies lost responses with GET only and rejects redirects", async () => {
  const WEBHOOK = WEBHOOK_URL;
  const fetches: { url: string; method: string; auth?: string; body?: string; redirect?: string }[] = [];
  const tokenFetch = (async (url: any, init?: any) => {
    const headers = init?.headers ?? {};
    fetches.push({ url: String(url), method: String(init?.method ?? "GET"), auth: headers.Authorization ?? headers.authorization, ...(init?.redirect !== undefined ? { redirect: String(init.redirect) } : {}), ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    return new Response(JSON.stringify({ id: 9001 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let tokenRunCalls = 0;
  const noRun: CommandRunner = async () => {
    tokenRunCalls++;
    return { stdout: "[]", stderr: "", code: 0 };
  };
  const tokenRegistrar = githubRegistrar({ github: "secret-token", githubUrl: "https://gh.example", fetch: tokenFetch, run: noRun });
  await tokenRegistrar.addEvents({ repository: "acme/repo", hookId: 9001, events: ["issues"] });
  assert.equal(tokenRunCalls, 0);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0]!.url, "https://gh.example/repos/acme/repo/hooks/9001");
  assert.equal(fetches[0]!.method, "PATCH");
  assert.equal(fetches[0]!.auth, "Bearer secret-token");
  assert.equal(fetches[0]!.redirect, "error", "token REST calls never follow redirects");
  assert.deepEqual(JSON.parse(fetches[0]!.body!), { add_events: ["issues"] });

  const lostCalls: string[] = [];
  const lostRedirects: string[] = [];
  const lostFetch = (async (url: any, init?: any) => {
    lostCalls.push(`${init?.method ?? "GET"} ${String(url)}`);
    if (init?.redirect !== undefined) lostRedirects.push(String(init.redirect));
    if (init?.method === "PATCH") throw new Error("network lost");
    return new Response(JSON.stringify([{ id: 9001, config: { url: WEBHOOK }, events: ["issues"], active: true }]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let lostRunCalls = 0;
  const lostRegistrar = githubRegistrar({
    github: "secret-token",
    githubUrl: "https://gh.example",
    fetch: lostFetch,
    run: async () => {
      lostRunCalls++;
      return { stdout: "[]", stderr: "", code: 0 };
    },
  });
  await lostRegistrar.addEvents({ repository: "acme/repo", hookId: 9001, events: ["issues"] });
  assert.equal(lostRunCalls, 0, "a verified-applied change is not retried");
  assert.equal(lostCalls.length, 2);
  assert.equal(lostCalls[0]!.startsWith("PATCH "), true);
  assert.equal(lostCalls[1]!.startsWith("GET "), true);
  assert.ok(lostRedirects.every((value) => value === "error"));

  // Token write fails and verification shows the categories are still missing: the safe error is returned and gh is
  // never invoked, so a token-configured call cannot switch identity or retry the PATCH through another route.
  const deniedCalls: string[] = [];
  const deniedFetch = (async (url: any, init?: any) => {
    deniedCalls.push(`${init?.method ?? "GET"} ${String(url)}`);
    return new Response("denied secret-body", { status: 403 });
  }) as typeof fetch;
  let deniedRunCalls = 0;
  const deniedRegistrar = githubRegistrar({
    github: "secret-token",
    githubUrl: "https://gh.example",
    fetch: deniedFetch,
    run: async () => {
      deniedRunCalls++;
      return { stdout: JSON.stringify([{ id: 9001, active: true, events: ["issues"], config: { url: WEBHOOK } }]), stderr: "", code: 0 };
    },
  });
  await assert.rejects(
    () => deniedRegistrar.addEvents({ repository: "acme/repo", hookId: 9001, events: ["pull_request"] }),
    (error: any) => {
      assert.ok(error instanceof GitHubApiError && error.status === 403);
      assert.ok(!String(error.message).includes("secret-token") && !String(error.message).includes("secret-body"));
      return true;
    },
  );
  assert.equal(deniedRunCalls, 0, "token route failure never falls back to gh or retries the PATCH");
  assert.deepEqual(deniedCalls.map((call) => call.split(" ")[0]), ["PATCH", "GET"], "only a GET verification follows the failed token PATCH");

  // A lost response where GET shows the hook still misses categories (or is missing/inactive/moved) is not re-PATCHed.
  let unmatchedRunCalls = 0;
  const unmatchedFetch = (async (_url: any, init?: any) => {
    if (init?.method === "PATCH") throw new Error("network lost");
    return new Response(JSON.stringify([{ id: 9001, config: { url: "https://other.test/hook" }, events: ["issues"], active: false }]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const unmatchedRegistrar = githubRegistrar({
    github: "secret-token",
    githubUrl: "https://gh.example",
    fetch: unmatchedFetch,
    run: async () => {
      unmatchedRunCalls++;
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  await assert.rejects(
    () => unmatchedRegistrar.addEvents({ repository: "acme/repo", hookId: 9001, events: ["pull_request"] }),
    (error: any) => error instanceof Error && !String(error.message).includes("secret-token"),
  );
  assert.equal(unmatchedRunCalls, 0, "changed or still-missing hook state never triggers another write");

  const directGh: { args: string[]; input?: string }[] = [];
  const ghOnly = githubRegistrar({
    run: async (_program, args, input) => {
      directGh.push({ args, ...(input !== undefined ? { input } : {}) });
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  await ghOnly.addEvents({ repository: "acme/repo", hookId: 9001, events: ["release"] });
  assert.equal(directGh.length, 1);
  assert.deepEqual(directGh[0]!.args.slice(0, 4), ["api", "--method", "PATCH", "repos/acme/repo/hooks/9001"]);
  assert.deepEqual(JSON.parse(directGh[0]!.input!), { add_events: ["release"] });
  const deniedGh = githubRegistrar({ run: async () => ({ stdout: "", stderr: "HTTP 403: resource not accessible raw-body", code: 1 }) });
  await assert.rejects(
    () => deniedGh.addEvents({ repository: "acme/repo", hookId: 9001, events: ["release"] }),
    (error: any) => error instanceof GitHubApiError && error.status === 403 && /add_events/.test(error.message) && !String(error.message).includes("raw-body"),
  );
});
