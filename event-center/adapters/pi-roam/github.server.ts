// Built-in GitHub connection for Event Center's repository watcher: the Vault GitHub token first, then the authenticated
// gh CLI. Secrets go to the REST body over stdin, never to process arguments, results or the model context.
import { spawn } from "node:child_process";
import { GitHubApiError, createGitHubRegistrar, type GitHubHookInfo, type GitHubRegistrar } from "@event-center/sdk";

export type CommandResult = { stdout: string; stderr: string; code: number | string | null };
export type CommandRunner = (program: string, args: string[], input?: string) => Promise<CommandResult>;
export type GitHubAddEventsInput = { repository: string; hookId: string | number; events: string[] };
export type GitHubHookRegistrar = GitHubRegistrar & {
  addEvents(input: GitHubAddEventsInput): Promise<void>;
};

const SAFE_WRITE_MESSAGES = new Set(["github_gh_not_found", "github_gh_unavailable", "github_command_timeout", "github_gh_failed", "github_add_events_failed", "github_repository_invalid"]);

/** Runs a command without a shell and with a bounded lifetime. */
export const runCommand: CommandRunner = (program, args, input) => new Promise((resolve, reject) => {
  const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stdout = "", stderr = "", settled = false;
  const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
  const timer = setTimeout(() => { child.kill(); finish(() => reject(new Error("github_command_timeout"))); }, 30_000);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(new Error(error.code === "ENOENT" ? "github_gh_not_found" : "github_gh_unavailable"))));
  child.on("close", (code) => finish(() => resolve({ stdout, stderr, code })));
  child.stdin.on("error", () => {});
  child.stdin.end(input ?? "");
});

function ghStatus(stderr: string): number {
  const match = /HTTP (\d{3})/.exec(stderr);
  return match ? Number(match[1]) : 0;
}

function repositoryPath(repository: string): string {
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts.some((part) => part === "." || part === "..")) {
    throw new Error("github_repository_invalid");
  }
  return parts.map(encodeURIComponent).join("/");
}

function directBaseUrl(githubUrl?: string): string {
  return (githubUrl ?? "https://api.github.com").replace(/\/+$/, "");
}

function safeWriteError(error: unknown): Error {
  if (error instanceof GitHubApiError) return error;
  if (error instanceof Error && SAFE_WRITE_MESSAGES.has(error.message)) return error;
  return new Error("github_add_events_failed");
}

/** GitHub REST through the user's existing gh login. No token is read from or exposed by this adapter. */
export function createGhRegistrar(options: { run?: CommandRunner; program?: string } = {}): GitHubHookRegistrar {
  const run = options.run ?? runCommand;
  const program = options.program ?? "gh";
  const gh = async (operation: string, args: string[], input?: string) => {
    const result = await run(program, args, input);
    if (result.code !== 0) {
      const status = ghStatus(result.stderr);
      throw status > 0 ? new GitHubApiError(operation, status) : new Error(result.code === "ENOENT" ? "github_gh_not_found" : "github_gh_failed");
    }
    return result.stdout;
  };
  return {
    async list(repository): Promise<GitHubHookInfo[]> {
      const raw = JSON.parse(await gh("list_hooks", ["api", "--method", "GET", `repos/${repository}/hooks?per_page=100`])) as unknown;
      if (!Array.isArray(raw)) throw new Error("hook_list_invalid");
      return raw.flatMap((entry: any) => entry?.id === undefined || entry.id === null ? [] : [{
        id: entry.id as string | number,
        ...(entry.config?.url ?? entry.url ? { url: entry.config?.url ?? entry.url } : {}),
        ...(Array.isArray(entry.events) ? { events: entry.events as string[] } : {}),
        ...(typeof entry.active === "boolean" ? { active: entry.active } : {}),
      }]);
    },
    async register({ repository, webhookUrl, secret, events }) {
      const input = JSON.stringify({ name: "web", active: true, events, config: { url: webhookUrl, content_type: "json", secret, insecure_ssl: "0" } });
      const created = JSON.parse(await gh("register", ["api", "--method", "POST", `repos/${repository}/hooks`, "--input", "-"], input)) as { id?: string | number };
      if (created?.id === undefined || created.id === null || created.id === "") throw new Error("hook_id_missing");
      return { id: created.id };
    },
    async addEvents({ repository, hookId, events }) {
      const path = `repos/${repositoryPath(repository)}/hooks/${encodeURIComponent(String(hookId))}`;
      await gh("add_events", ["api", "--method", "PATCH", path, "--input", "-"], JSON.stringify({ add_events: events }));
    },
  };
}

function createDirectAddEvents(config: { baseUrl?: string; token: string; fetch?: typeof fetch }): (input: GitHubAddEventsInput) => Promise<void> {
  const base = directBaseUrl(config.baseUrl);
  const fetchImpl = config.fetch ?? fetch;
  return async ({ repository, hookId, events }) => {
    const path = `repos/${repositoryPath(repository)}/hooks/${encodeURIComponent(String(hookId))}`;
    let response: Response;
    try {
      response = await fetchImpl(`${base}/${path}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ add_events: events }),
      });
    } catch {
      throw new Error("github_add_events_failed");
    }
    if (!response.ok) throw new GitHubApiError("add_events", response.status);
  };
}

export type GitHubAccessOptions = { github?: string; githubUrl?: string; fetch?: typeof fetch; run?: CommandRunner; program?: string };

/** Built-in GitHub token first, then the signed-in gh CLI. */
export function githubRegistrar(config: GitHubAccessOptions): GitHubHookRegistrar {
  const token = config.github?.trim();
  const gh = createGhRegistrar({ run: config.run, program: config.program });
  if (!token) return gh;
  // Token REST calls never follow redirects, so a redirected request cannot forward the bearer token or a secret body.
  const rawFetch = config.fetch ?? fetch;
  const directFetch = ((input: any, init?: any) => rawFetch(input, { ...(init ?? {}), redirect: "error" })) as typeof fetch;
  const direct = createGitHubRegistrar({ baseUrl: config.githubUrl, token, fetch: directFetch });
  const directAddEvents = createDirectAddEvents({ baseUrl: config.githubUrl, token, fetch: directFetch });
  const registrar: GitHubHookRegistrar = {
    async list(repository) {
      try { return await direct.list(repository); }
      catch { return await gh.list(repository); }
    },
    async register(input) {
      try { return await direct.register(input); }
      catch {
        // REST may have created the hook before the response was lost. Look before retrying through gh so that a token
        // failure cannot silently duplicate the webhook.
        try {
          const existing = (await gh.list(input.repository)).find((hook) => hook.url === input.webhookUrl);
          if (existing) return { id: existing.id };
        } catch { /* reports the gh registration attempt below */ }
        return await gh.register(input);
      }
    },
    async addEvents(input) {
      // One route per write: with a token only the token REST route writes; gh is never used as a retry or identity
      // fallback. A failed token PATCH may still have applied (for example a lost response), so only a GET through the
      // same token route may accept the applied state; otherwise the safe error is returned without another PATCH.
      let directError: unknown;
      try {
        await directAddEvents(input);
        return;
      } catch (error) {
        directError = error;
      }
      try {
        const hooks = await direct.list(input.repository);
        const hook = hooks.find((candidate) => String(candidate.id) === String(input.hookId));
        const current = Array.isArray(hook?.events) ? hook.events : [];
        if (hook && (current.includes("*") || input.events.every((event) => current.includes(event)))) return;
      } catch {
        // Unverifiable: report the original safe error without retrying the write.
      }
      throw safeWriteError(directError);
    },
  };
  return registrar;
}
