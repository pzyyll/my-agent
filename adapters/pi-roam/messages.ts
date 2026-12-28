// Texts for the Event Center tools Settings page and owner approval panel.
import { eventCenterPlugin } from "./plugin.ts";

export const messages = eventCenterPlugin.messages({
  en: {
    kindTitle: "Event Center",
    toolsNote: "Event Center management tools: sources, GitHub repository and release watches, and subscriptions.",
    toolsHidden: "Disabled here: agents here and below get no Event Center tools.",
    toolLabel: "Event Center management tool",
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
