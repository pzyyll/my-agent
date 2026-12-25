// Session eligibility and a server-side snapshot of a Roam session (its title, whether its main conversation works,
// and where it works). The bridge reconciles its Hub bindings from these; peer selection lives in peers.ts so the
// web facet never bundles this server-only module.

import { normalizeRoomId } from "@agent-hub/core";
import {
  type Context,
  type Ctx,
  idOf,
  isChordError,
  type PiRoamPrincipal,
  type Reference,
  SessionId,
  sessionOf,
  type ThingListRow,
  ThingsList,
  Workspace,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { HubSettingsRow } from "./contract.ts";

/** What a server-side read says of a live session. */
export type HubSessionSnapshot = {
  readonly session: SessionId;
  readonly title: string;
  /** Whether the session's main conversation runs now (its summary's run is `busy`). */
  readonly running: boolean;
  /** Where the session's agents work now; `null` when no folder is set. */
  readonly location: Location | null;
};

/** Whether `location` is a folder on `thisDevice` (the local machine's machine thing id). */
export function isLocalLocation(
  location: Location | null,
  thisDevice: string,
): location is Location {
  return location !== null && location.machine === thisDevice && location.folder.length > 0;
}

/** The Hub room of a local folder: the normalized git root (or the folder itself when it is in no repository). */
export function roomOfFolder(location: Location): string {
  return normalizeRoomId(location.folder);
}

/**
 * Session `session` as the server sees it now, read in `root` (the server's host context); `undefined` when no live
 * session of that id exists (archived, removed, or another kind of workspace). Every hold is released before it returns.
 */
export async function readSessionSnapshot(
  root: Ctx<PiRoamPrincipal>,
  session: SessionId,
  context: Context,
): Promise<HubSessionSnapshot | undefined> {
  let place: Reference<typeof Workspace>;
  try {
    place = await root.get(Workspace, { workspace: session });
  } catch (error) {
    if (isChordError(error, "forbidden")) return undefined;
    throw error;
  }
  try {
    const info = place.info.value;
    if (!info.present || info.kind !== SessionWorkspace.name) return undefined;
    const things = await root.get(Things, {});
    const [facts] = await things.factsOf({ rows: [session] }, context);
    const summary = (facts?.summary ?? null) as { readonly run?: unknown } | null;
    const location = await readSessionLocation(root, session, context);
    return {
      session,
      title: info.name.trim(),
      running: summary?.run === "busy",
      location,
    };
  } catch (error) {
    if (isChordError(error, "forbidden")) return undefined;
    throw error;
  } finally {
    place.release();
  }
}

/** The folder the session's agents work in now (its agent thing's `location`), read as the server; `null` without one. */
async function readSessionLocation(
  root: Ctx<PiRoamPrincipal>,
  session: SessionId,
  context: Context,
): Promise<Location | null> {
  let listed: Reference<typeof ThingsList> | undefined;
  let agent: Reference<typeof AgentKind.contract> | undefined;
  try {
    listed = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
    const watch = await listed.list.watch(context);
    const rows = watch.value.rows;
    await watch.stop();
    const own = ownAgentRow(rows);
    if (own === undefined) return null;
    const thing = idOf(AgentKind, own);
    if (thing === undefined) return null;
    agent = await root.get(AgentKind.contract, { workspace: session, thing });
    return agent.location.value ?? null;
  } catch (error) {
    if (isChordError(error, "forbidden")) return null;
    throw error;
  } finally {
    agent?.release();
    listed?.release();
  }
}

/** The session's own agent thing among a things list's rows (living in the session, not one coming down from above). */
export function ownAgentRow(rows: readonly ThingListRow[]): ThingListRow | undefined {
  return rows.findLast(
    (row) => row.kind === AgentKind.name && row.from === null && !row.hidden && row.letIn,
  );
}

/**
 * Whether a session with `settings`, `snapshot` and `thisDevice` should hold a Hub binding now: enabled, a main local
 * session folder, and either open (a person has it), running, or explicitly listening while closed.
 */
export function shouldBind(input: {
  readonly settings: HubSettingsRow | undefined;
  readonly snapshot: HubSessionSnapshot | undefined;
  readonly open: boolean;
  readonly thisDevice: string;
}): boolean {
  const { settings, snapshot, open, thisDevice } = input;
  if (settings?.enabled === false || snapshot === undefined) return false;
  if (!isLocalLocation(snapshot.location, thisDevice)) return false;
  return open || snapshot.running || (settings?.keepListening ?? true);
}

/** The session a workspace id names, when it is a session: `sessionOf` for callers that already know. */
export function asSession(workspace: WorkspaceId): SessionId {
  return sessionOf(workspace);
}
