// Input and output contracts for session subscription management, lookup and preview. These schemas use only
// Pi Roam v1 builders and reuse the subscription filter/result schemas from tool-schemas.ts; no server imports.
import { arr, bool, described, int, nul, obj, oneOf, opt, str, union } from "@earendil-works/pi-roam/v1";
import { PendingRepair, rejectNullFields, Subscription, SubscriptionFilter, SubscriptionTitle } from "./tool-schemas.ts";

// Scope-affecting optional fields accept null in their property schema (so the decoder keeps it) and the parent
// object rejects explicit nulls through tool-schemas.ts rejectNullFields.

const nullableId = (description: string) => described(union([str({ min: 1 }), nul()]), description);
const nullableFilter = (description: string) => described(union([SubscriptionFilter, nul()]), description);

export const manageSubscriptionDescription =
  "Manages this session's Event Center subscriptions. action selects the exact input fields. " +
  "create requires source_id and title (trimmed, 1-120 characters, no control characters) and optional filter and uses the ensure result: an equivalent existing subscription is reused without writing; a disabled or differing existing subscription is never overwritten and returns pending_repair with subscription_disabled or subscription_filter_mismatch. " +
  "update requires subscription_id and at least one of title or filter. title alone changes only the title and preserves the filter; when title is omitted the stored title is preserved. filter is a non-empty patch with rules OR legacy conditions plus optional exclude_actors, or exclude_actors alone. types cannot be patched; mixed forms, explicit nulls, unknown fields and empty rules are rejected. update preserves omitted fields, replaces arrays, allows [] to clear conditions or exclude_actors, removes top-level types and conditions when rules are set, refuses conditions on rule filters, preserves scope, ownership and enabled state, makes at most one PATCH, and does not write when the resulting state is identical. " +
  "pause and resume accept only subscription_id and PATCH enabled only; they reject title. Returns { action, changed, subscription, pending_repair? } with the stored subscription including its current title. Foreign or missing subscription ids fail identically. Keep unsubscribe separate for deletion. update is read/merge/write, not a server-side compare-and-swap; another editor can change the subscription between the read and the PATCH.";

const manageSubscriptionBase = obj({
  action: described(oneOf("create", "update", "pause", "resume"), 'Required action: "create", "update", "pause" or "resume". Each action accepts only its documented fields.'),
  source_id: opt(nullableId("Event Center source id; required for create and rejected for other actions.")),
  subscription_id: opt(nullableId("Subscription id owned by this session; required for update, pause and resume and rejected for create.")),
  title: opt(described(union([SubscriptionTitle, nul()]), "Create: required subscription title (trimmed, 1-120 Unicode code points, no control characters). Update: optional title; when supplied it must satisfy the same bounds and only the title changes, and when omitted the stored title is preserved. Rejected for pause and resume.")),
  filter: opt(nullableFilter(
    "For create: optional full subscription filter (legacy top-level form or rules form, never mixed), default {} matching all events. " +
    "For update: non-empty patch object containing rules OR conditions plus optional exclude_actors, or exclude_actors alone; types, explicit nulls and unknown fields are rejected, and [] clears conditions or exclude_actors.",
  )),
}, { description: "Arguments for manage_subscription." });

export const manageSubscriptionParameters = rejectNullFields({
  ...manageSubscriptionBase,
  allOf: [
    {
      if: { required: ["action"], properties: { action: { const: "create" } } },
      then: { required: ["source_id", "title"], not: { required: ["subscription_id"] } },
    },
    {
      if: { required: ["action"], properties: { action: { const: "update" } } },
      then: {
        required: ["subscription_id"],
        anyOf: [{ required: ["title"] }, { required: ["filter"] }],
        not: { required: ["source_id"] },
        properties: {
          filter: {
            not: { required: ["types"] },
            anyOf: [{ required: ["rules"] }, { required: ["conditions"] }, { required: ["exclude_actors"] }],
          },
        },
      },
    },
    {
      if: { required: ["action"], properties: { action: { const: "pause" } } },
      then: { required: ["subscription_id"], not: { anyOf: [{ required: ["source_id"] }, { required: ["filter"] }, { required: ["title"] }] } },
    },
    {
      if: { required: ["action"], properties: { action: { const: "resume" } } },
      then: { required: ["subscription_id"], not: { anyOf: [{ required: ["source_id"] }, { required: ["filter"] }, { required: ["title"] }] } },
    },
  ],
}, ["source_id", "subscription_id", "title", "filter"], "manage_subscription arguments. action selects the exact fields: create takes source_id, title and optional filter; update takes subscription_id and at least one of title or filter; pause and resume take only subscription_id and reject title. Explicit nulls are rejected, not dropped.");

export const manageSubscriptionResult = obj({
  action: described(oneOf("create", "update", "pause", "resume"), "The action that was requested."),
  changed: described(bool(), "true when this call created or changed the stored subscription; false when no write was needed or an existing subscription was preserved unchanged."),
  subscription: Subscription,
  pending_repair: opt(PendingRepair),
}, { description: "Result of manage_subscription. pending_repair appears for create when an existing subscription was kept unchanged because it is disabled or differs." });

export const getSubscriptionDescription =
  "Returns one Event Center subscription owned by this session by id (read-only; no credentials or raw event bodies are exposed). Foreign or missing subscription ids fail identically before any write. Use list_subscriptions for bulk pages or other sessions' subscriptions.";

export const getSubscriptionParameters = obj({
  subscription_id: described(str({ min: 1 }), "Subscription id owned by this session."),
}, { description: "Arguments for get_subscription." });

export const getSubscriptionResult = Subscription;

export const previewSubscriptionDescription =
  "Evaluates a candidate subscription filter against stored source events without writing the subscription or creating deliveries. " +
  "Provide either { source_id, filter, event_id? } or { subscription_id, filter?, event_id? }. source_id requires filter; subscription_id derives the owned source, uses the saved filter when filter is omitted, and preserves the subscription's legacy scope. " +
  "Without event_id the server samples at most the latest 50 source events in descending receive order; event_id evaluates only that event on the same source. " +
  "Returns the native preview { sample_size, matched_count, items } where each item has event_id, type, matched and safe ordered reasons (legacy_scope, type, actor, condition; empty when matched). " +
  "Preview uses current settings and historical samples and is not proof of a past dispatch. This tool never changes filters, subscriptions or deliveries. Foreign or missing subscription ids fail identically.";

const previewSubscriptionBase = obj({
  source_id: opt(nullableId("Source id for a source-based preview; requires filter and must not be combined with subscription_id.")),
  subscription_id: opt(nullableId("Owned subscription id for a subscription-based preview; derives source_id and, when filter is omitted, the saved filter while preserving legacy scope.")),
  filter: opt(nullableFilter("Candidate subscription filter (legacy top-level form or rules form, never mixed). Required with source_id; optional with subscription_id and defaults to the saved filter.")),
  event_id: opt(nullableId("Optional event id on the same source to evaluate instead of the latest 50 source events.")),
}, { description: "Arguments for preview_subscription." });

export const previewSubscriptionParameters = rejectNullFields({
  ...previewSubscriptionBase,
  oneOf: [{ required: ["source_id"] }, { required: ["subscription_id"] }],
  allOf: [
    {
      if: { required: ["source_id"] },
      then: { required: ["filter"], not: { required: ["subscription_id"] } },
    },
  ],
}, ["source_id", "subscription_id", "filter", "event_id"], "preview_subscription arguments. Use exactly one of source_id+filter or subscription_id with optional filter and event_id. Explicit nulls, mixed forms and unknown fields are rejected.");

export const SubscriptionPreviewItem = obj({
  event_id: described(str({ min: 1 }), "Stored event id."),
  type: described(str(), "Stored event type."),
  matched: described(bool(), "Whether the candidate filter matches this event under the effective scope."),
  reasons: described(arr(str()), "Safe ordered exclusion reasons: legacy_scope, type, actor or condition; empty when matched. Reasons never include attribute names or values."),
}, { open: true, description: "One previewed stored event with its match result and exclusion reasons." });

export const SubscriptionPreview = obj({
  sample_size: described(int({ min: 0 }), "Number of sampled stored events (at most 50, or 1 with event_id)."),
  matched_count: described(int({ min: 0 }), "Number of sampled events matched by the candidate filter."),
  items: described(arr(SubscriptionPreviewItem), "Per-event match results in receive order."),
}, { open: true, description: "Native Event Center subscription preview response. It reports current-settings matches against stored events and never creates deliveries." });

export const previewSubscriptionResult = SubscriptionPreview;
