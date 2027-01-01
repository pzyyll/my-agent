// Global Event Center settings page. The plugin no longer stores or asks for a session management key here:
// each session pairs itself from its Routines panel with a one-time connection link, and operators keep
// management credentials in the Event Center MCP server configuration. The owner-only remote read remains so a
// non-owner sees who can manage the page, and older stored provider configuration stays untouched server-side.
import { RowList, RowNote, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { EventCenterSettings } from "./contract.ts";
import { messages } from "./messages.ts";

export function SettingsPanel() {
  const { t } = useMessages(messages);
  const hold = useHeld(EventCenterSettings, {}, []);
  if (hold.kind === "loading") return null;
  if (hold.kind !== "ready") return <RowList><RowNote>{t("settingsOwner")}</RowNote></RowList>;
  return (
    <RowList>
      <RowNote>{t("settingsInfoTitle")}</RowNote>
      <RowNote>{t("settingsInfoBody")}</RowNote>
      <RowNote>{t("settingsAgentNote")}</RowNote>
      <RowNote>{t("settingsLegacyNote")}</RowNote>
    </RowList>
  );
}
