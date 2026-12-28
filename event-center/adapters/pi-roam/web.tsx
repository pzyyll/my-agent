// Event Center pages: the global connection form and the native per-tool switches. Delivery identity and authorization
// are automatic per session; there is no separate approvals screen.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ForumIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { EVENT_CENTER_SWITCHES, EventCenterSettingsKind, EventCenterToolsKind } from "./contract.ts";
import { SWITCH_LABEL_KEYS, messages } from "./messages.ts";
import { SettingsPanel } from "./settings.tsx";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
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
