// Global Event Center connection: the Event Center token is the single API key for management and delivery. The
// plugin provisions each session's consumer automatically and reuses this key with the consumer id. The optional
// GitHub token selects the built-in GitHub API route; without it the plugin uses the signed-in gh CLI.
import { useEffect, useRef, useState } from "react";
import { ActionRow, ErrorLine, InputRow, RowList, RowNote, useAction, useHeld, useMessages, type PlainAccess } from "@earendil-works/pi-roam/v1/web";
import { EventCenterSettings } from "./contract.ts";
import { messages } from "./messages.ts";

type Settings = PlainAccess<typeof EventCenterSettings>;
type Status = Awaited<ReturnType<Settings["read"]>>;
type Slot = "token" | "github";
type SecretDraft = Record<Slot, string>;
const CREDENTIALS = [
  { slot: "token", label: "eventCenterToken", setAction: "setToken", replaceAction: "replaceToken", removeAction: "removeToken" },
  { slot: "github", label: "githubToken", setAction: "setGithub", replaceAction: "replaceGithub", removeAction: "removeGithub" },
] as const;
const EMPTY_SECRETS: SecretDraft = { token: "", github: "" };

export function SettingsPanel() {
  const { t } = useMessages(messages);
  const hold = useHeld(EventCenterSettings, {}, []);
  if (hold.kind === "loading") return null;
  if (hold.kind !== "ready") return <RowList><RowNote>{t("settingsOwner")}</RowNote></RowList>;
  return <Connection settings={hold.held.plain} />;
}

function Connection({ settings }: { settings: Settings }) {
  const { t } = useMessages(messages);
  const action = useAction(settings);
  const latest = useRef(action);
  latest.current = action;
  const [saved, setSaved] = useState<Status>();
  const [baseUrl, setBaseUrl] = useState("");
  const [secrets, setSecrets] = useState<SecretDraft>(EMPTY_SECRETS);
  useEffect(() => {
    let current = true;
    void latest.current.overlap(async (ctx) => settings.read({}, ctx)).then((result) => {
      if (!current || result.kind !== "done") return;
      setSaved(result.value); setBaseUrl(result.value.baseUrl);
    });
    return () => { current = false; };
  }, [settings]);
  if (!saved) return action.error ? <ErrorLine text={t("settingsError")} /> : null;
  const dirty = baseUrl.trim() !== saved.baseUrl;
  const accept = (result: Status) => { setSaved(result); setBaseUrl(result.baseUrl); setSecrets(EMPTY_SECRETS); };
  const save = async () => {
    if (action.pending) return;
    const result = await action.run(async (ctx) => settings.save({ baseUrl: baseUrl.trim() }, ctx));
    if (result.kind === "done") accept(result.value);
  };
  const setSecret = async (slot: Slot) => {
    if (action.pending || !secrets[slot].trim()) return;
    const value = secrets[slot].trim();
    setSecrets((before) => ({ ...before, [slot]: "" }));
    const result = await action.run(async (ctx) => settings.setSecret({ slot, value }, ctx));
    if (result.kind === "done") accept(result.value);
  };
  const removeSecret = async (slot: Slot) => {
    if (action.pending) return;
    const result = await action.run(async (ctx) => settings.removeSecret({ slot }, ctx));
    if (result.kind === "done") accept(result.value);
  };
  return (
    <RowList>
      {saved.configured && saved.token ? <RowNote>{t("tokenLocked")} {saved.baseUrl}</RowNote> : (
        <InputRow label={t("baseUrl")} value={baseUrl} onChange={setBaseUrl} />
      )}
      <RowNote>{t("settingsHint")}</RowNote>
      <ActionRow label={t("saveSettings")} disabled={action.pending || !baseUrl.trim() || !dirty} onChoose={() => void save()} />
      {saved.configured && !dirty && (
        <>
          <RowNote>{t("vaultNote")}</RowNote>
          <RowNote>{t("tokenScopeHint")}</RowNote>
          {CREDENTIALS.map(({ slot, label, setAction, replaceAction, removeAction }) => {
            const present = saved[slot];
            return (
              <RowList key={slot}>
                <InputRow secret label={t(label)} value={secrets[slot]} onChange={(value) => setSecrets((before) => ({ ...before, [slot]: value }))} onSubmit={() => void setSecret(slot)} />
                <ActionRow label={t(present ? replaceAction : setAction)} disabled={action.pending || !secrets[slot].trim()} onChoose={() => void setSecret(slot)} />
                {present && <ActionRow label={t(removeAction)} disabled={action.pending} onChoose={() => void removeSecret(slot)} />}
              </RowList>
            );
          })}
        </>
      )}
      <ErrorLine text={action.error ? t("settingsError") : undefined} />
    </RowList>
  );
}
