// Event Center pages: the global connection form, the native per-tool switches and the session Routines side panel.
// Delivery identity and authorization are automatic per session; there is no separate approvals screen.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudSyncIcon, ForumIcon, plugin, thingPage } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { EVENT_CENTER_SWITCHES, EventCenterSettingsKind, EventCenterToolsKind } from "./contract.ts";
import { SWITCH_LABEL_KEYS, messages } from "./messages.ts";
import { RoutinesPanel } from "./routines-panel.tsx";
import { SettingsPanel } from "./settings.tsx";

const eventCenterWeb = plugin("event.center");

/** The session's Routines side entry: one session's subscriptions, delivery history and controls. */
export const RoutinesPane = eventCenterWeb.sidePart<undefined>("routines");

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  self.contribute(SessionParts, [
    sidePart({
      token: RoutinesPane,
      title: messages.message("routinesTitle"),
      icon: CloudSyncIcon,
      component: RoutinesPanel,
    }),
  ]);
  thingPage(self, EventCenterSettingsKind, {
    title: messages.message("settingsTitle"),
    icon: ForumIcon,
    views: [],
    configuration: true,
    settings: { component: SettingsPanel, read: [] },
  });
  switchesPage(self, EventCenterToolsKind, {
    title: messages.message("kindTitle"),
    icon: ForumIcon,
    note: messages.message("toolsNote"),
    hiddenLine: messages.message("toolsHidden"),
    switches: EVENT_CENTER_SWITCHES,
    labels: Object.fromEntries(EVENT_CENTER_SWITCHES.map((name) => [name, { label: messages.message(SWITCH_LABEL_KEYS[name]) }])) as never,
  });
});
