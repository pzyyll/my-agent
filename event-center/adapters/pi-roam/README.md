# Event Center

Native Pi Roam adapter for Event Center. Each session owns an automatically provisioned Event Center consumer. Ask any session in natural language to monitor a repository: the model calls the Event Center tools, the server creates or reuses the session's consumer and key, registers the GitHub webhook, subscribes the consumer, and long-polls deliveries back into that same session as untrusted plugin input. Credentials are read on the server and never reach the model or worker.

## One-time connection setup

Open **Settings → Things → Event Center** as the Pi owner and set:

- **Event Center URL**: the HTTPS origin, for example `https://events.llmtech.de`.
- **Event Center token**: one management API key with permission to create consumers, subscribe, and manage sources. The plugin creates each session's consumer and delivery key automatically and stores them in Vault.
- **GitHub token (optional)**: the built-in GitHub route. When present it is preferred for GitHub REST calls.

That is the only Event Center configuration. You do not enter session ids, consumer ids, consumer keys, repository names, or approvals. Save the URL before adding tokens. Remove the Event Center token before changing the URL. Tokens remain in Pi Vault across restarts and are never shown again; replacing or removing the Event Center token drops the cached per-session consumers so they are provisioned again when needed.

### GitHub access order

1. **Built-in GitHub token**: the optional Vault token above. Calls GitHub's REST API directly.
2. **Official GitHub MCP**: the agent may use its configured GitHub MCP tools for GitHub operations those tools support. The official GitHub MCP server currently exposes no repository-webhook creation tool, so automatic hook registration cannot use it and continues to the next route.
3. **gh CLI**: when no built-in token is saved, hook list/registration runs `gh api` using the machine's existing GitHub CLI login. The webhook secret is sent to `gh` over stdin, never in command arguments or tool results.

If no route can manage webhooks the watcher result contains `pending_repair` with a safe reason code instead of claiming success. The GitHub token needs permission to manage repository webhooks for the target repositories; repositories without that permission and third-party repositories cannot receive automatic Issue/PR webhooks. Release watches still work through Event Center's polling watcher.

Before the first global save, the legacy environment variables listed in the [project README](../../README.md#pi-roam-adapter) remain available for tests and development. A saved global configuration takes precedence over them.

## Tools and events

The plugin registers ten `event__center__tools__*` management tools through Pi Roam's native tool-switch kind: sources, repository and release watches, webhook creation, subscriptions, pause/resume, and history. Tool calls run through a worker-only broker on the server. The consumer id is always the server-derived session; tool arguments cannot choose another session.

`watch_github_repository` defaults to registering the GitHub webhook and subscribes the calling session to Issue and PR events. `watch_github_releases` creates or reuses a release watcher and subscribes the same session. Multiple sessions can monitor different repositories, or the same repository with separate subscriptions and delivery state.

Each delivery is placed in its owning session's main conversation with `author.kind = plugin`, `requestId = event.id`, and an untrusted-data notice. ACK happens only after Pi Roam accepts the input; transport failures retry ACK, and refusal uses NACK. `EVENT_CENTER_SESSION` and the old Owner approvals flow are no longer used with global settings.
