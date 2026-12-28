// Texts for the Event Center tools Settings page and owner approval panel.
import { EVENT_CENTER_SWITCHES } from "./contract.ts";
import { eventCenterPlugin } from "./plugin.ts";

/** Message key and visible operation name for each of the ten per-tool switches. */
export const SWITCH_LABEL_KEYS: Record<(typeof EVENT_CENTER_SWITCHES)[number], string> = {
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
};

export const messages = eventCenterPlugin.messages({
  en: {
    kindTitle: "Event Center",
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
    grantsTitle: "Owner approvals",
    grantsNote: "Only the owner of this Pi can approve a session, repository and exact operations. Every management tool is denied by default; approvals are held in memory and reset on restart. The Event Center receiving session is isolated and cannot be approved.",
    ownerOnly: "Only the owner of this Pi can manage Event Center approvals.",
    sessionLabel: "Session id",
    repositoryLabel: "Repository",
    operationsLabel: "Operations",
    operationsPlaceholder: "watch_github_repository,register_hook,rotate_secret",
    approve: "Approve grant",
    revoke: "Revoke",
    refresh: "Refresh grants",
    noGrants: "No grants yet: every management tool call is denied by default.",
  },
});
