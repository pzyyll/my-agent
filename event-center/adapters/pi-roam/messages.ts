// Texts for the Event Center tools Settings page and owner approval panel.
import { eventCenterPlugin } from "./plugin.ts";

/** Message key and visible operation name for each of the ten per-tool switches. */
export const SWITCH_LABEL_KEYS = {
  list_sources: "tool_list_sources",
  watch_github_repository: "tool_watch_github_repository",
  watch_github_releases: "tool_watch_github_releases",
  create_webhook: "tool_create_webhook",
  list_subscriptions: "tool_list_subscriptions",
  subscribe: "tool_subscribe",
  unsubscribe: "tool_unsubscribe",
  pause: "tool_pause",
  resume: "tool_resume",
  history: "tool_history",
} as const;

export const messages = eventCenterPlugin.messages({
  en: {
    kindTitle: "Event Center",
    view: "Event Center settings",
    settingsTitle: "Event Center connection",
    settingsOwner: "Only the owner of this Pi can manage the Event Center connection.",
    settingsError: "Event Center could not complete the request. Check the settings and try again.",
    baseUrl: "Event Center URL",
    saveSettings: "Save settings",
    settingsHint: "Now create or open any session and ask it to monitor repositories. No session ids or approvals are needed.",
    tokenLocked: "The Event Center token belongs to this server. Remove the Event Center token before changing the URL. Current URL:",
    vaultNote: "Credentials are stored in Pi Vault and never shown again.",
    tokenScopeHint: "Use one Event Center API key with the management scopes and deliveries:consume. The plugin does not create per-session keys.",
    eventCenterToken: "Event Center token",
    githubToken: "GitHub token (optional)",
    setToken: "Set Event Center token",
    replaceToken: "Replace Event Center token",
    removeToken: "Remove Event Center token",
    setGithub: "Set GitHub token",
    replaceGithub: "Replace GitHub token",
    removeGithub: "Remove GitHub token",
    toolsNote: "Event Center management tools: sources, GitHub repository and release watches, and subscriptions.",
    toolsHidden: "Disabled here: agents here and below get no Event Center tools.",
    tool_list_sources: "List sources (list_sources)",
    tool_watch_github_repository: "Watch GitHub repository (watch_github_repository)",
    tool_watch_github_releases: "Watch GitHub releases (watch_github_releases)",
    tool_create_webhook: "Create webhook (create_webhook)",
    tool_list_subscriptions: "List subscriptions (list_subscriptions)",
    tool_subscribe: "Subscribe consumer (subscribe)",
    tool_unsubscribe: "Unsubscribe (unsubscribe)",
    tool_pause: "Pause source (pause)",
    tool_resume: "Resume source (resume)",
    tool_history: "Event history (history)",
  },
});
