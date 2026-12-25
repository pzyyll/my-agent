// The Agent Hub plugin's per-session connection controls, shown on the HubToolsKind Settings part when that face is opened
// at a session. Only the owner of this Pi is admitted by HubSessionSettings; everyone else sees the owner-only note.

import { sessionOf, type SessionId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  ErrorLine,
  useAction,
  useHeld,
  useMessages,
  useWorkspace,
  type ThingSettingsProps,
} from "@earendil-works/pi-roam/v1/web";
import { RowList, RowNote, SwitchRow } from "@earendil-works/pi-roam/v1/web";
import { HubSessionSettings } from "./contract.ts";
import { messages } from "./messages.ts";

/** The settings read from the session's controls. */
const READ = ["enabled", "keepListening"] as const;
/** What the part reads of the place it is shown at. */
const INFO = ["info"] as const;

/**
 * The per-session Agent Hub switches, drawn as the Settings part's last rows (`switchesPage`'s `more`): only where
 * the face is opened at a session (nothing on a place's or Pi's own face).
 */
export function SessionHubControls({ workspace }: ThingSettingsProps) {
  const { t } = useMessages(messages);
  const place = useWorkspace(workspace, INFO);
  if (place.kind === "loading") return null;
  if (place.kind === "unavailable") {
    return (
      <RowList>
        <RowNote>{t("ownerOnly")}</RowNote>
      </RowList>
    );
  }
  if (place.kind === "failed") return <ErrorLine text={place.error} />;
  if (place.held.data.info.kind !== SessionWorkspace.name) return null;
  return <SessionSwitches session={sessionOf(workspace)} />;
}

/** Session `session`'s Agent Hub switches, read live and written at once. */
function SessionSwitches({ session }: { readonly session: SessionId }) {
  const { t } = useMessages(messages);
  // Inherited tool switches are read-only. HubSessionSettings authorizes session edits separately.
  const hold = useHeld(HubSessionSettings, { session }, READ);
  const edit = hold.kind === "ready" ? hold.held.plain : undefined;
  const action = useAction(edit);
  if (hold.kind === "loading") return null;
  if (hold.kind === "unavailable") {
    return (
      <RowList>
        <RowNote>{t("ownerOnly")}</RowNote>
      </RowList>
    );
  }
  if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
  const { enabled, keepListening } = hold.held.data;
  return (
    <>
      <RowList>
        <SwitchRow
          checked={enabled}
          data={{ "data-agent-hub-enable": "" }}
          disabled={action.pending}
          description={t("enableLine")}
          label={t("enable")}
          onChange={
            edit === undefined
              ? undefined
              : (on) => void action.overlap((ctx) => edit.setEnabled({ enabled: on }, ctx))
          }
        />
        <SwitchRow
          checked={keepListening}
          data={{ "data-agent-hub-keep-listening": "" }}
          disabled={action.pending}
          description={t("keepListeningLine")}
          label={t("keepListening")}
          onChange={
            edit === undefined
              ? undefined
              : (on) =>
                  void action.overlap((ctx) => edit.setKeepListening({ keepListening: on }, ctx))
          }
        />
      </RowList>
      <ErrorLine text={action.error} />
    </>
  );
}
