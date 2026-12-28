import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubApiError } from "@event-center/sdk";
import { createGhRegistrar, githubRegistrar, type CommandRunner } from "../github.server.ts";

test("GitHub access prefers the built-in token and falls back to gh on token failure", async () => {
  let ghCalls = 0;
  const run: CommandRunner = async (_program, args) => {
    ghCalls++;
    if (args.includes("GET")) return { stdout: JSON.stringify([]), stderr: "", code: 0 };
    return { stdout: JSON.stringify({ id: 9002 }), stderr: "", code: 0 };
  };
  let auth: string | undefined;
  const fakeFetch = (async (_url: any, init?: any) => {
    auth = init?.headers?.Authorization;
    return new Response(JSON.stringify([{ id: 1, config: { url: "https://events.example/hooks/existing" }, events: ["issues"], active: true }]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const preferred = githubRegistrar({ github: "builtin-token", fetch: fakeFetch, run });
  assert.equal((await preferred.list("acme/repo"))[0]!.id, 1);
  assert.equal(auth, "Bearer builtin-token");
  assert.equal(ghCalls, 0);

  const denied = (async () => new Response("denied", { status: 401 })) as typeof fetch;
  const fallback = githubRegistrar({ github: "expired-token", fetch: denied, run });
  assert.deepEqual(await fallback.list("acme/repo"), []);
  assert.equal(ghCalls, 1);
  const registered = await fallback.register({ repository: "acme/repo", webhookUrl: "https://events.example/hooks/new", secret: "s3cret", events: ["issues"] });
  assert.equal(registered.id, 9002);
  assert.equal(ghCalls, 3, "failed token registration lists through gh before registering");
});

test("gh fallback lists and registers hooks without putting the webhook secret in argv", async () => {
  const calls: { program: string; args: string[]; input?: string }[] = [];
  const run: CommandRunner = async (program, args, input) => {
    calls.push({ program, args, input });
    if (args.includes("GET")) return { stdout: JSON.stringify([{ id: 7, active: true, events: ["issues"], config: { url: "https://old" } }]), stderr: "", code: 0 };
    return { stdout: JSON.stringify({ id: 9001 }), stderr: "", code: 0 };
  };
  const registrar = createGhRegistrar({ run });
  const hooks = await registrar.list("acme/repo");
  assert.deepEqual(hooks, [{ id: 7, url: "https://old", events: ["issues"], active: true }]);
  const created = await registrar.register({ repository: "acme/repo", webhookUrl: "https://events.example/hooks/1", secret: "very-secret-value", events: ["issues", "pull_request"] });
  assert.equal(created.id, 9001);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.program === "gh" && !c.args.join(" ").includes("very-secret-value")));
  assert.match(calls[1]!.input ?? "", /"secret":"very-secret-value"/);
  assert.deepEqual(JSON.parse(calls[1]!.input!), { name: "web", active: true, events: ["issues", "pull_request"], config: { url: "https://events.example/hooks/1", content_type: "json", secret: "very-secret-value", insecure_ssl: "0" } });
});

test("gh failures are reduced to status codes and unavailable errors", async () => {
  const forbidden = createGhRegistrar({ run: async () => ({ stdout: "", stderr: "HTTP 403: resource not accessible by integration", code: 1 }) });
  await assert.rejects(() => forbidden.list("acme/repo"), (error: unknown) => error instanceof GitHubApiError && error.status === 403 && !error.message.includes("integration"));
  const missing = createGhRegistrar({ run: async () => { throw new Error("github_gh_not_found"); } });
  await assert.rejects(() => missing.list("acme/repo"), /github_gh_not_found/);
});
