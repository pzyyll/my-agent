import { useEffect, useRef, useState } from "react";
import {
  ActionRow,
  ErrorLine,
  InputRow,
  RowList,
  RowNote,
  useAction,
  useHeld,
  useMessages,
  type PlainAccess,
} from "@earendil-works/pi-roam/v1/web";
import { EventCenterSettings } from "./contract.ts";
import { messages } from "./messages.ts";

type Settings = PlainAccess<typeof EventCenterSettings>;
type Status = Awaited<ReturnType<Settings["read"]>>;
type Slot = "admin" | "consumer" | "github";
type Fields = Pick<Status, "baseUrl" | "consumerId" | "session">;
type SecretDraft = Record<Slot, string>;

const CREDENTIALS = [
  {
    slot: "consumer",
    label: "consumerKey",
    setAction: "setConsumer",
    replaceAction: "replaceConsumer",
    removeAction: "removeConsumer",
  },
  {
    slot: "admin",
    label: "admin",
    setAction: "setAdmin",
    replaceAction: "replaceAdmin",
    removeAction: "removeAdmin",
  },
  {
    slot: "github",
    label: "githubToken",
    setAction: "setGithub",
    replaceAction: "replaceGithub",
    removeAction: "removeGithub",
  },
] as const;
const EMPTY_SECRETS: SecretDraft = { admin: "", consumer: "", github: "" };

export function SettingsPanel() {
  const { t } = useMessages(messages);
  const hold = useHeld(EventCenterSettings, {}, []);
  if (hold.kind === "loading") return null;
  if (hold.kind !== "ready")
    return (
      <RowList>
        <RowNote>{t("settingsOwner")}</RowNote>
      </RowList>
    );
  return <Connection settings={hold.held.plain} />;
}

function Connection({ settings }: { settings: Settings }) {
  const { t } = useMessages(messages);
  const action = useAction(settings);
  const latest = useRef(action);
  latest.current = action;
  const [saved, setSaved] = useState<Status>();
  const [draft, setDraft] = useState<Fields>({ baseUrl: "", consumerId: "", session: "" });
  const [secrets, setSecrets] = useState<SecretDraft>(EMPTY_SECRETS);

  useEffect(() => {
    let current = true;
    void latest.current
      .overlap(async (ctx) => settings.read({}, ctx))
      .then((result) => {
        if (!current || result.kind !== "done") return;
        setSaved(result.value);
        setDraft(result.value);
      });
    return () => {
      current = false;
    };
  }, [settings]);

  if (!saved) return action.error ? <ErrorLine text={t("settingsError")} /> : null;

  const dirty =
    draft.baseUrl.trim() !== saved.baseUrl ||
    draft.consumerId.trim() !== saved.consumerId ||
    draft.session.trim() !== saved.session;
  const hasKeys = saved.admin || saved.consumer;
  const accept = (result: Status) => {
    setSaved(result);
    setDraft(result);
    setSecrets(EMPTY_SECRETS);
  };
  const save = async () => {
    if (action.pending) return;
    const result = await action.run(async (ctx) =>
      settings.save(
        {
          baseUrl: draft.baseUrl.trim(),
          consumerId: draft.consumerId.trim(),
          session: draft.session.trim(),
        },
        ctx,
      ),
    );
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
      {saved.configured && hasKeys ? (
        <RowNote>
          {t("keysLocked")} {saved.baseUrl}
        </RowNote>
      ) : (
        <InputRow
          label={t("baseUrl")}
          value={draft.baseUrl}
          onChange={(baseUrl) => setDraft({ ...draft, baseUrl })}
        />
      )}
      <InputRow
        label={t("consumerId")}
        value={draft.consumerId}
        onChange={(consumerId) => setDraft({ ...draft, consumerId })}
      />
      <InputRow
        label={t("receivingSession")}
        value={draft.session}
        onChange={(session) => setDraft({ ...draft, session })}
      />
      <RowNote>{t("settingsHint")}</RowNote>
      <ActionRow
        label={t("saveSettings")}
        disabled={action.pending || !draft.baseUrl.trim() || !dirty}
        onChoose={() => void save()}
      />
      {saved.configured && !dirty && (
        <>
          <RowNote>{t("vaultNote")}</RowNote>
          {CREDENTIALS.map(({ slot, label, setAction, replaceAction, removeAction }) => {
            const present = saved[slot];
            return (
              <RowList key={slot}>
                <InputRow
                  secret
                  label={t(label)}
                  value={secrets[slot]}
                  onChange={(value) => setSecrets((before) => ({ ...before, [slot]: value }))}
                  onSubmit={() => void setSecret(slot)}
                />
                <ActionRow
                  label={t(present ? replaceAction : setAction)}
                  disabled={action.pending || !secrets[slot].trim()}
                  onChoose={() => void setSecret(slot)}
                />
                {present && (
                  <ActionRow
                    label={t(removeAction)}
                    disabled={action.pending}
                    onChoose={() => void removeSecret(slot)}
                  />
                )}
              </RowList>
            );
          })}
        </>
      )}
      <ErrorLine text={action.error ? t("settingsError") : undefined} />
    </RowList>
  );
}
