// The Agent Hub plugin on the page: its tools' Settings part (native switches plus the per-session opt-in controls)
// and its composer mention type for Agent Hub peers. It never talks to the Hub daemon: peer lists and settings come
// from the plugin's server facet.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ForumIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { HUB_SWITCHES, HubToolsKind } from "./contract.ts";
import { registerHubPeerMentions } from "./mentions.ts";
import { messages } from "./messages.ts";
import { SessionHubControls } from "./settings.tsx";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  switchesPage(self, HubToolsKind, {
    title: messages.message("kindTitle"),
    icon: ForumIcon,
    note: messages.message("toolsNote"),
    hiddenLine: messages.message("toolsHidden"),
    switches: HUB_SWITCHES,
    labels: {
      list_agents: { label: messages.message("toolListAgents") },
      send: { label: messages.message("toolSend") },
      reply: { label: messages.message("toolReply") },
      rename: { label: messages.message("toolRename") },
      wait: { label: messages.message("toolWait") },
      blackboard: { label: messages.message("toolBlackboard") },
      claim: { label: messages.message("toolClaim") },
    },
    more: SessionHubControls,
  });
  registerHubPeerMentions(self);
});
