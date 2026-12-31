// Server-only public contract. Calling plugin() here declares the upstream plugin's namespace for the shared object;
// this package registers no facets or tools and contains no SDK, credentials, or implementation.
import { arr, bool, int, method, obj, oneOf, opt, plugin, str, union, unknown } from "@earendil-works/pi-roam/v1";

const eventCenterPlugin = plugin("event.center");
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
const conditionValue = union([str({ min: 1, max: 256 }), bool(), int({ min: -9007199254740991, max: 9007199254740991 })]);
const condition = obj({
  field: str({ min: 1, max: 64 }),
  operator: oneOf("in"),
  values: arr(conditionValue, { min: 1, max: 32 }),
});
const rule = obj({
  types: arr(str({ min: 1 }), { min: 1, max: 64 }),
  conditions: opt(arr(condition, { max: 16 })),
});
const filter = obj({
  types: opt(arr(str())),
  exclude_actors: opt(arr(str())),
  conditions: opt(arr(condition, { max: 16 })),
  rules: opt(arr(rule, { min: 1, max: 16 })),
});

/** One independent queue per Pi and consuming plugin. No SDK or Vault dependency in the public API. */
export const EventCenterProvider = eventCenterPlugin.local("provider", {
  version: 1,
  params: { plugin: str({ min: 1, max: 100 }) },
  members: {
    ensureConsumer: method(obj({}), obj({ consumerId: id })),
    subscribe: method(obj({
      sourceId: id,
      filter: opt(filter),
    }), obj({ subscriptionId: id })),
    claim: method(obj({ limit: opt(int({ min: 1, max: 100 })), waitSeconds: opt(int({ min: 0, max: 60 })) }), obj({ items: arr(delivery) })),
    ack: method(obj(lease), obj({ status: oneOf("acknowledged") })),
    nack: method(obj({ ...lease, error: opt(str({ max: 1000 })) }), obj({ status: oneOf("retry", "dead_letter") })),
  },
});

/** Local availability wake signal keyed by consuming plugin. Shares the plugin consumer without changing v1. */
export const EventCenterAvailability = eventCenterPlugin.local("availability", {
  version: 1,
  params: { plugin: str({ min: 1, max: 100 }) },
  members: {
    waitForChange: method(obj({ after: str({ max: 200 }) }), obj({ revision: str({ min: 1, max: 200 }) })),
  },
});

/** Server-only display data. Consumers must authorize administrators before listing sources. */
export const EventCenterSourceDirectory = eventCenterPlugin.local("source-directory", {
  version: 1,
  params: {},
  members: {
    list: method(obj({}), obj({ sources: arr(obj({ id: str(), label: str(), repository: opt(str()), provider: opt(str()) })) })),
  },
});
