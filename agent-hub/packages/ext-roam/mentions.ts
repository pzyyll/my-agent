// Agent Hub peers on the page: a composer mention type of its own (@ list group). The source asks the server for the
// selectable peers of the session's room (same room, online, neither this session nor another local Roam session) and
// filters them locally by the typed query. Picking one inserts a chip carrying the peer's stable Agent Hub id; nothing
// is sent until the agent calls its send tool.

import { useEffect, useState } from "react";
import { ForumIcon, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import {
  mentionType,
  type SourceItem,
  type SourceProps,
} from "@earendil-works/pi-roam/v1/web/mentions";
import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import { HubPeers, HubPeerMention, type HubPeer, type HubPeerSubject } from "./contract.ts";
import { messages } from "./messages.ts";
import { matchingPeers } from "./peers.ts";

/** Registers Agent Hub peers in the composer's @ list: a group of its own. */
export function registerHubPeerMentions(self: FacetSelf): void {
  mentionType(self, HubPeerMention, {
    title: messages.message("peerGroupTitle"),
    icon: ForumIcon,
    source: HubPeerSource,
    describe: () => messages.message("peerMention"),
  });
}

/** What one source renders: a plain component reading the session's peer list once, then filtering by query. */
function HubPeerSource({ query, where, report }: SourceProps<HubPeerSubject>) {
  const session = where.session;
  const hold = useHeld(HubPeers, session === undefined ? undefined : { session }, []);
  const action = useAction(hold.kind === "ready" ? hold.held.plain : undefined);
  const [peers, setPeers] = useState<readonly HubPeer[] | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (session === undefined) {
      setPeers([]);
      setFailure(undefined);
      return;
    }
    if (hold.kind === "unavailable") {
      setPeers([]);
      setFailure(undefined);
      return;
    }
    if (hold.kind === "failed") {
      setPeers([]);
      setFailure(hold.error);
      return;
    }
    if (hold.kind !== "ready") return;
    let current = true;
    const plain = hold.held.plain;
    void action
      .overlap(async (ctx) => plain.list({}, ctx))
      .then((result) => {
        if (!current) return;
        if (result.kind === "done") {
          setPeers(result.value);
          setFailure(undefined);
        } else if (result.kind === "failed") {
          setPeers([]);
          setFailure(result.error);
        }
      });
    return () => {
      current = false;
    };
  }, [hold, action]);

  useEffect(() => {
    if (peers === undefined) {
      report({ query, items: [], done: false });
      return;
    }
    if (failure !== undefined) {
      report({ query, items: [], done: true, error: failure });
      return;
    }
    const items: readonly SourceItem<HubPeerSubject>[] = matchingPeers(peers, query);
    report({ query, items, done: true });
  }, [query, peers, failure, report]);

  return null;
}
