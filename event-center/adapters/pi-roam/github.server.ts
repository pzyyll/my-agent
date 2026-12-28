// Built-in GitHub connection for Event Center's repository watcher: the Vault GitHub token first, then the authenticated
// gh CLI. Secrets go to the REST body over stdin, never to process arguments, results or the model context.
import { spawn } from "node:child_process";
import { GitHubApiError, createGitHubRegistrar, type GitHubHookInfo, type GitHubRegistrar } from "@event-center/sdk";

export type CommandResult = { stdout: string; stderr: string; code: number | string | null };
export type CommandRunner = (program: string, args: string[], input?: string) => Promise<CommandResult>;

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

/** GitHub REST through the user's existing gh login. No token is read from or exposed by this adapter. */
export function createGhRegistrar(options: { run?: CommandRunner; program?: string } = {}): GitHubRegistrar {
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
  };
}

export type GitHubAccessOptions = { github?: string; githubUrl?: string; fetch?: typeof fetch; run?: CommandRunner; program?: string };

/** Built-in GitHub token first, then the signed-in gh CLI. */
export function githubRegistrar(config: GitHubAccessOptions): GitHubRegistrar {
  const token = config.github?.trim();
  const gh = createGhRegistrar({ run: config.run, program: config.program });
  if (!token) return gh;
  const direct = createGitHubRegistrar({ baseUrl: config.githubUrl, token, fetch: config.fetch });
  return {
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
  };
}
