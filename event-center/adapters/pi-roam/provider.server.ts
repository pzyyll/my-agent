import { isDeepStrictEqual } from "node:util";
import { type Ctx, type FacetHost, type PiRoamPrincipal, invalid } from "@earendil-works/pi-roam/v1";
import { createAgentTools, EventCenterClient, EventCenterError, sameSubscriptionConditions, sameSubscriptionRules } from "@event-center/sdk";
import { EventCenterProvider, EventCenterSourceDirectory } from "./contract.server.ts";
import type { SettingsService } from "./settings.server.ts";

// Never forward HTTP response bodies, credentials or raw transport errors to a consumer.
async function request<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const status = error instanceof EventCenterError ? ` (HTTP ${error.status})` : "";
    throw new Error(`Event Center request failed${status}`);
  }
}

const MAX_TITLE_CODE_POINTS = 120;

// A provider queue has no session or source display name to borrow: title it by its consuming plugin name.
function providerSubscriptionTitle(plugin: string): string {
  const singleLine = plugin.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const candidate = singleLine === "" ? "Plugin subscription" : `Plugin ${singleLine}`;
  let title = "";
  let count = 0;
  for (const codePoint of candidate) {
    if (count >= MAX_TITLE_CODE_POINTS) break;
    title += codePoint;
    count += 1;
  }
  return title.trim() || "Plugin subscription";
}

export function serveProvider(host: FacetHost<PiRoamPrincipal>, settings: SettingsService) {
  host.serve(EventCenterSourceDirectory, () => ({
    list: (_, ctx) => request(async () => {
      const { configured, baseUrl, admin } = await settings.connection(ctx, ["token"]);
      if (!configured || !baseUrl || !admin) throw new Error("Event Center is not configured");
      const client = new EventCenterClient({ baseUrl, apiKey: admin });
      const sources = [];
      const seen = new Set<string>();
      let cursor = "";
      for (;;) {
        ctx.abortSignal?.throwIfAborted();
        const page = await client.listSources(cursor ? new URLSearchParams({ cursor }).toString() : "", ctx.abortSignal);
        for (const { source } of page.items) {
          const { id, name, provider, external_id } = source;
          const repository = provider === "github" && external_id && /^[\w-]+\/[\w.-]+$/.test(external_id) ? external_id : undefined;
          sources.push({ id, label: name, provider, ...(repository ? { repository } : {}) });
        }
        if (!page.next_cursor) return { sources };
        cursor = page.next_cursor;
        if (seen.has(cursor)) throw new Error("Repeated source cursor");
        seen.add(cursor);
      }
    }),
  }), { untraced: true });

  host.serve(EventCenterProvider, ({ plugin }) => {
    const identity = (ctx: Ctx<PiRoamPrincipal>) => request(() => settings.pluginConsumer(ctx, plugin));
    const deliveryTitle = providerSubscriptionTitle(plugin);
    const deliveries = async (ctx: Ctx<PiRoamPrincipal>) => {
      const { baseUrl, apiKey, consumerId } = await identity(ctx);
      return new EventCenterClient({ baseUrl, apiKey, consumerId });
    };
    return {
      ensureConsumer: async (_, ctx) => ({ consumerId: (await identity(ctx)).consumerId }),
      subscribe: async ({ sourceId, filter }, ctx) => {
        const { baseUrl, apiKey, consumerId } = await identity(ctx);
        const client = new EventCenterClient({ baseUrl, apiKey });
        const tools = createAgentTools({ client, consumerId });
        const sub = await request(() => tools.events_subscribe({ consumer_id: consumerId, source_id: sourceId, title: deliveryTitle, filter }));
        if (sub.pending_repair) throw invalid("args", sub.pending_repair.reason);
        // Unlike a session watch, a plugin queue must not silently reuse a broader or narrower filter.
        for (const field of ["types", "exclude_actors"] as const) {
          if (!isDeepStrictEqual(new Set(sub.filter?.[field]), new Set(filter?.[field]))) {
            throw invalid("args", "subscription_filter_mismatch");
          }
        }
        if (!sameSubscriptionConditions(sub.filter?.conditions, filter?.conditions)) {
          throw invalid("args", "subscription_filter_mismatch");
        }
        if (!sameSubscriptionRules(sub.filter?.rules, filter?.rules)) {
          throw invalid("args", "subscription_filter_mismatch");
        }
        return { subscriptionId: sub.id };
      },
      claim: async ({ limit = 10, waitSeconds = 20 }, ctx) => {
        const client = await deliveries(ctx);
        const batch = await request(() => client.claim({ limit, wait_seconds: waitSeconds }, ctx.abortSignal));
        return { items: batch.items.map(({ delivery_id, lease_token, lease_expires_at, event }) => {
          const { id, source_id, external_id, type, subject, payload, occurred_at, received_at } = event;
          return { deliveryId: delivery_id, leaseToken: lease_token, leaseExpiresAt: lease_expires_at,
            event: { id, source_id, external_id, type, ...(subject === undefined ? {} : { subject }), payload, occurred_at, received_at } };
        }) };
      },
      ack: async ({ deliveryId, leaseToken }, ctx) => {
        const client = await deliveries(ctx);
        const { status } = await request(() => client.ack(deliveryId, leaseToken));
        if (status !== "acknowledged") throw new Error("Unexpected Event Center ACK status");
        return { status } as const;
      },
      nack: async ({ deliveryId, leaseToken, error }, ctx) => {
        const client = await deliveries(ctx);
        const { status } = await request(() => client.nack(deliveryId, leaseToken, error));
        if (status !== "retry" && status !== "dead_letter") throw new Error("Unexpected Event Center NACK status");
        return { status };
      },
    };
  }, { untraced: true });
}
