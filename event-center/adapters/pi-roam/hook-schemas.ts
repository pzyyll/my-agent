// Input and output contracts for the M2 GitHub hook tools: check_github_hook (read-only diagnosis) and
// add_github_hook_events (gated additive repair). Pure schemas: no server imports; shared contracts come from
// tool-schemas.ts.
import { arr, bool, described, int, nul, obj, oneOf, opt, str, union } from "@earendil-works/pi-roam/v1";
import { LiteralTrue, PendingRepair, rejectNullFields } from "./tool-schemas.ts";

const MAX_EVENTS = 50;
// GitHub hook event names are lowercase identifiers such as issues, pull_request, workflow_run or ping. GitHub
// decides whether a syntactically valid name exists; only shape and wildcard rejection are enforced here.
const EVENT_NAME_PATTERN = "^[a-z][a-z0-9_]{0,63}$";

function describedEvent() {
  return described(
    str({ min: 1, max: 64, pattern: EVENT_NAME_PATTERN }),
    "GitHub hook event category name, such as issues, pull_request, release, workflow_run, or ping. Names are syntax-checked only; GitHub decides whether the category exists.",
  );
}

const HookId = described(
  union([str({ min: 1, max: 64 }), int({ min: 1 })]),
  "GitHub webhook hook id (string or positive integer).",
);

export const checkGithubHookParameters = rejectNullFields(
  obj({
    source_id: described(str({ min: 1, max: 256 }), "Event Center GitHub webhook source id; repository, webhook URL and stored hook id are resolved from Event Center, never from arguments."),
    subscription_id: opt(described(union([str({ min: 1, max: 256 }), nul()]), "Optional subscription id owned by this session. It must use source_id; when events is omitted its filter is used to infer required hook categories.")),
    events: opt(described(union([arr(describedEvent(), { min: 1, max: MAX_EVENTS }), nul()]), `Optional 1-${MAX_EVENTS} GitHub hook event categories to check as registered. Wildcard *, malformed names and duplicates are handled strictly (wildcard rejected, duplicates deduplicated). When omitted and subscription_id is given, needed categories are inferred conservatively from the subscription filter.`)),
  }, { description: "Arguments for check_github_hook. Unknown fields are rejected." }),
  ["subscription_id", "events"],
  "check_github_hook arguments. subscription_id and events must be omitted or valid; explicit null is rejected, not dropped.",
);

export const checkGithubHookResult = obj({
  source_id: described(str({ min: 1 }), "Event Center source id."),
  subscription_id: opt(described(str({ min: 1 }), "Owned subscription id when one was supplied.")),
  repository: described(str(), "GitHub repository owner/name resolved from the Event Center source."),
  webhook_url: described(str(), "Exact Event Center webhook URL; empty when the source has none."),
  stored_hook_id: described(union([HookId, nul()]), "Hook id stored in Event Center source metadata, or null when missing or invalid."),
  hook_found: described(bool(), "True when one hook was resolved by stored id or exact URL."),
  hook_id: opt(described(HookId, "Resolved GitHub hook id when a hook was found.")),
  matched_by: opt(described(oneOf("stored_id", "url"), "How the resolved hook was matched: stored Event Center hook id or exact Event Center webhook URL.")),
  stored_id_matches: described(bool(), "True when the resolved hook id equals the stored Event Center hook id."),
  url_matches: described(bool(), "True when the resolved hook URL equals the Event Center webhook URL exactly."),
  active: described(bool(), "True when the resolved hook is active; false when inactive or not found."),
  registered: described(arr(str()), "GitHub hook event categories currently registered on the resolved hook."),
  requested: described(arr(str()), "Deduplicated categories checked: explicit events, or conservatively inferred from the optional subscription filter."),
  missing: described(arr(str()), "Requested categories not registered on the resolved hook."),
  indeterminate: described(arr(str()), "Wildcard or unknown filter patterns whose required hook categories cannot be inferred safely."),
  ok: described(bool(), "True when no diagnosis reason was found."),
  reasons: described(arr(str()), "Safe diagnosis reason codes; empty when ok is true."),
  pending_repair: opt(PendingRepair),
}, { description: "Result of check_github_hook. Read-only diagnosis; no hook, source or subscription is changed." });

export const addGithubHookEventsParameters = obj({
  source_id: described(str({ min: 1, max: 256 }), "Event Center GitHub webhook source id whose existing GitHub hook receives the categories."),
  events: described(
    arr(describedEvent(), { min: 1, max: MAX_EVENTS }),
    `Required 1-${MAX_EVENTS} GitHub hook event categories to ensure are registered. Duplicates are removed and already-registered categories are ignored. Wildcard * and malformed names are rejected; GitHub decides whether a syntactically valid category exists.`,
  ),
  confirm: described(LiteralTrue, "Must be the literal boolean true, supplied only after explicit user authorization for this specific hook change; never inferred from other fields or treated as proof of human approval."),
}, { description: "Arguments for add_github_hook_events. confirm must be exactly true; only missing valid categories are sent with PATCH add_events." });

export const addGithubHookEventsResult = obj({
  source_id: described(str({ min: 1 }), "Event Center source id."),
  repository: described(str({ min: 1 }), "GitHub repository owner/name resolved from the Event Center source."),
  webhook_url: described(str({ min: 1 }), "Exact Event Center webhook URL verified before and after writing."),
  hook_id: described(HookId, "GitHub hook id that was verified and kept."),
  changed: described(bool(), "True when PATCH add_events was sent; false for a no-op when all requested categories were already registered."),
  requested: described(arr(str()), "Deduplicated valid categories requested."),
  added: described(arr(str()), "Missing categories sent in PATCH add_events; empty for a no-op."),
  registered: described(arr(str()), "Categories registered on the hook before the no-op or after verified write."),
}, { description: "Result of add_github_hook_events. Only missing hook event categories were added; URL, secret, active state, other categories and subscriptions were not changed." });

export const checkGithubHookDescription =
  "Diagnoses the GitHub webhook hook of one Event Center GitHub webhook source (read-only). " +
  "Resolves the repository, webhook URL and stored hook id from Event Center; never takes a repository, URL or hook id from arguments. " +
  "Lists GitHub hooks through the configured token or gh route, verifies the stored hook id and exact webhook URL, checks the active state and reports registered and missing hook event categories. " +
  "events checks explicit category names (1-50; strict syntax only, wildcard * rejected, duplicates deduplicated). When events is omitted and an owned subscription_id on the same source is given, needed categories are inferred conservatively from its filter (for example github.issue.opened needs the issues category); wildcard or unknown patterns are reported in indeterminate. " +
  "Duplicate or ambiguous hooks are reported as ambiguous instead of guessed. Never creates, patches or deletes hooks, sources or subscriptions.";

export const addGithubHookEventsDescription =
  "Adds missing GitHub webhook hook event categories to the existing hook of one Event Center GitHub webhook source. " +
  "Requires the server deployment opt-in EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS=1, literal boolean confirm: true and explicit user authorization for this specific change; confirm alone is never proof of human approval. " +
  "Resolves the source, repository, exact webhook URL and stored hook id from Event Center; rejects wildcard *, malformed names, inactive, mismatched, missing or ambiguous hooks before writing. " +
  "Sends only PATCH add_events for missing, deduplicated, syntactically valid categories; GitHub decides whether each category exists. " +
  "Verifies the hook again after writing and fails safely if the categories are still missing. Never changes the webhook URL, secret, active state, other categories, subscriptions or sources; the hook is shared by every session using this source.";
