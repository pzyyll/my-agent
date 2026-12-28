import {
  type Ctx,
  type FacetHost,
  type PiRoamPrincipal,
  type Static,
  method,
  nul,
  obj,
  str,
  union,
  invalid,
} from "@earendil-works/pi-roam/v1";
import { admitOwner, OneThing, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { EventCenterSettings, EventCenterSettingsKind } from "./contract.ts";
import { eventCenterPlugin } from "./plugin.ts";

type Context = Ctx<PiRoamPrincipal>;
type Slot = "admin" | "consumer" | "github";
// The row exists only after the first save. Credential columns are opaque Vault tokens.
const fields = {
  baseUrl: str(),
  session: str(),
  consumerId: str(),
  admin: str(),
  consumer: str(),
  github: str(),
};
const Row = obj(fields);
type Config = Static<typeof Row>;
const Table = eventCenterPlugin.table("connection", {
  version: 1,
  columns: { id: str(), ...fields },
  key: ["id"],
});
const Store = eventCenterPlugin.local("connection-store", {
  version: 1,
  params: {},
  members: { read: method(obj({}), union([Row, nul()])), save: method(Row, nul()) },
});

function environment(): Config {
  const env = process.env;
  return {
    baseUrl: env.EVENT_CENTER_URL?.trim().replace(/\/+$/, "") ?? "",
    session: env.EVENT_CENTER_SESSION?.trim() ?? "",
    consumerId: env.EVENT_CENTER_CONSUMER_ID?.trim() ?? "",
    admin: env.EVENT_CENTER_ADMIN_KEY?.trim() ?? "",
    consumer: env.EVENT_CENTER_CONSUMER_KEY?.trim() ?? "",
    github: env.EVENT_CENTER_GITHUB_TOKEN?.trim() ?? "",
  };
}
function view(row: Config | null) {
  let { baseUrl, session, consumerId } = row ?? environment();
  // An old environment URL may contain userinfo or a query. Never send it to the page.
  if (!row && baseUrl) {
    try {
      baseUrl = endpoint(baseUrl);
    } catch {
      baseUrl = "";
    }
  }
  return {
    configured: !!row,
    baseUrl,
    session,
    consumerId,
    admin: !!row?.admin,
    consumer: !!row?.consumer,
    github: !!row?.github,
  };
}
function endpoint(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid("args", "Enter an HTTPS origin");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw invalid("args", "Use an HTTPS origin without credentials, path, query or fragment");
  }
  return url.origin;
}
async function binding(ctx: Context) {
  const thing = (await ctx.get(OneThing, { kind: EventCenterSettingsKind.name })).thing.value;
  if (!thing) throw new Error("Event Center settings are not ready");
  return { thing, secrets: await ctx.get(Secrets, {}) };
}

export async function connection(ctx: Context, slots: Slot[] = []) {
  const row = await (await ctx.get(Store, {})).read({}, ctx);
  if (!row)
    return {
      ...environment(),
      configured: false,
      githubUrl: process.env.EVENT_CENTER_GITHUB_API_URL?.trim() || undefined,
    };
  const config = {
    ...row,
    configured: true,
    admin: "",
    consumer: "",
    github: "",
    githubUrl: undefined,
  };
  for (const slot of slots) {
    if (!row[slot]) continue;
    const { thing, secrets } = await binding(ctx);
    config[slot] = await withSecret(
      secrets,
      { thing, token: row[slot] },
      (bytes) => new TextDecoder().decode(bytes),
      ctx,
    );
  }
  return config;
}

export function serveSettings(host: FacetHost<PiRoamPrincipal>, changed: () => void) {
  thingServer(host, EventCenterSettingsKind, { implement: () => ({}) });
  host.serve(
    Store,
    (_params, self) => {
      const table = self.table(Table);
      return {
        read: (_args, ctx) =>
          self.tx(async (tx) => {
            const row = await tx.get(table, { id: "global" });
            if (!row) return null;
            const { id, ...config } = row;
            return config;
          }, ctx),
        save: (row, ctx) =>
          self.tx(async (tx) => {
            tx.put(table, { id: "global", ...row });
            return null;
          }, ctx),
      };
    },
    { untraced: true },
  );
  // Serialize edits across owner pages so two simultaneous writes cannot lose a Vault binding.
  let previous = Promise.resolve();
  function edit<T>(fn: () => Promise<T>) {
    const result = previous.then(fn);
    previous = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  host.serve(
    EventCenterSettings,
    (_params, _principal, _admitted, self) => {
      const store = self.get(Store, {});
      const update = (ctx: Context, slot: Slot, input?: string) =>
        edit(async () => {
          const row = await store.read({}, ctx);
          if (!row) throw invalid("args", "Save the connection first");
          const { thing, secrets } = await binding(ctx);
          const token = row[slot];
          if (input === undefined) {
            await store.save({ ...row, [slot]: "" }, ctx);
            changed();
            if (token) await secrets.remove({ thing, token }, ctx);
            return view({ ...row, [slot]: "" });
          }
          if (!/^[!-~]+$/.test(input.trim())) throw invalid("args", "Invalid credential");
          const value = new TextEncoder().encode(input.trim());
          try {
            if (token) await secrets.replace({ thing, token, value }, ctx);
            else {
              const added = await secrets.put({ thing, value }, ctx);
              await store.save({ ...row, [slot]: added }, ctx);
            }
          } finally {
            value.fill(0);
          }
          changed();
          return view(await store.read({}, ctx));
        });
      return {
        read: async (_, ctx) => view(await store.read({}, ctx)),
        save: (args, ctx) =>
          edit(async () => {
            const before = await store.read({}, ctx);
            const baseUrl = endpoint(args.baseUrl);
            if (before && before.baseUrl !== baseUrl && (before.admin || before.consumer))
              throw invalid("args", "Remove Event Center keys before changing servers");
            const row = {
              admin: "",
              consumer: "",
              github: "",
              ...before,
              baseUrl,
              consumerId: args.consumerId.trim(),
              session: args.session.trim(),
            };
            await store.save(row, ctx);
            changed();
            return view(row);
          }),
        setSecret: ({ slot, value }, ctx) => update(ctx, slot, value),
        removeSecret: ({ slot }, ctx) => update(ctx, slot),
      };
    },
    { admit: admitOwner, untraced: true },
  );
}
