// Only trusted Pi server facets can resolve this local object. Use a fixed plugin name, never user input.
import { arr, int, method, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-roam/v1";
import { eventCenterPlugin } from "./plugin.ts";

const id = str({ min: 1, max: 200 });
const lease = { deliveryId: id, leaseToken: str({ min: 1 }) };
const delivery = obj({
  ...lease,
  leaseExpiresAt: str(),
  event: obj({
    id, source_id: id, external_id: str(), type: str(), subject: opt(str()),
    payload: unknown(), occurred_at: str(), received_at: str(),
  }),
});

/** One independent queue per Pi and consuming plugin. No SDK or Vault dependency in the public API. */
export const EventCenterProvider = eventCenterPlugin.local("provider", {
  version: 1,
  params: { plugin: str({ min: 1, max: 100 }) },
  members: {
    ensureConsumer: method(obj({}), obj({ consumerId: id })),
    subscribe: method(obj({
      sourceId: id,
      filter: opt(obj({ types: opt(arr(str())), exclude_actors: opt(arr(str())) })),
    }), obj({ subscriptionId: id })),
    claim: method(obj({ limit: opt(int({ min: 1, max: 100 })), waitSeconds: opt(int({ min: 0, max: 60 })) }), obj({ items: arr(delivery) })),
    ack: method(obj(lease), obj({ status: oneOf("acknowledged") })),
    nack: method(obj({ ...lease, error: opt(str({ max: 1000 })) }), obj({ status: oneOf("retry", "dead_letter") })),
  },
});
