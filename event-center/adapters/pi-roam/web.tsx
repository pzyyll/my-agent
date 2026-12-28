// Event Center plugin page: native per-tool switches plus the minimal owner-operated approval panel (approve/list/revoke).
// The panel calls the owner-only EventCenterGrants remote; no separate Web Admin is needed.
import { useEffect, useRef, useState } from "react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  ActionRow,
  ErrorLine,
  ForumIcon,
  InputRow,
  RowList,
  RowNote,
  thingPage,
  useAction,
  useHeld,
  useMessages,
  type ThingSettingsProps,
} from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { EVENT_CENTER_SWITCHES, EventCenterGrants, EventCenterSettingsKind, EventCenterToolsKind } from "./contract.ts";
import { SWITCH_LABEL_KEYS, messages } from "./messages.ts";
import { SettingsPanel } from "./settings.tsx";

type GrantView = { readonly session: string; readonly repository: string; readonly operations: readonly string[]; readonly approvedAt: string };

/** Owner-only panel drawn at the end of the Event Center tools Settings part. */
export function EventCenterGrantsPanel(_props: ThingSettingsProps) {
  const { t } = useMessages(messages);
  const hold = useHeld(EventCenterGrants, {}, []);
  const plain = hold.kind === "ready" ? hold.held.plain : undefined;
  const action = useAction(plain);
  // useAction recreates its action object when pending changes; keep the latest only in a ref and key the initial
  // load on the held remote handle. That load runs once per hold, not once per pending transition.
  const actionRef = useRef(action);
  actionRef.current = action;
  const [grants, setGrants] = useState<readonly GrantView[] | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [session, setSession] = useState("");
  const [repository, setRepository] = useState("");
  const [operations, setOperations] = useState("");

  useEffect(() => {
    if (plain === undefined) return;
    let current = true;
    void actionRef.current.overlap(async (ctx) => plain.list({}, ctx)).then((result) => {
      if (!current) return;
      if (result.kind === "done") {
        setGrants(result.value as readonly GrantView[]);
        setFailure(undefined);
      } else if (result.kind === "failed") {
        setFailure(result.error);
      }
    });
    return () => { current = false; };
  }, [plain]);

  if (hold.kind === "loading") return null;
  if (hold.kind === "unavailable") {
    return (
      <RowList>
        <RowNote>{t("ownerOnly")}</RowNote>
      </RowList>
    );
  }
  if (hold.kind === "failed") return <ErrorLine text={hold.error} />;

  const refreshAfter = async (operation?: (ctx: any) => Promise<unknown>) => {
    const plain = hold.held.plain;
    const result = await action.overlap(async (ctx) => {
      if (operation !== undefined) await operation(ctx);
      return await plain.list({}, ctx);
    });
    if (result.kind === "done") {
      setGrants(result.value as readonly GrantView[]);
      setFailure(undefined);
    } else if (result.kind === "failed") {
      setFailure(result.error);
    }
  };
  const parsedOperations = operations.split(/[,\s]+/).map((item) => item.trim()).filter((item) => item.length > 0);
  const canApprove = session.trim().length > 0 && repository.trim().length > 0 && parsedOperations.length > 0;

  return (
    <RowList>
      <RowNote>{t("grantsTitle")}</RowNote>
      <RowNote>{t("grantsNote")}</RowNote>
      <InputRow label={t("sessionLabel")} value={session} onChange={setSession} placeholder="Session UUID" />
      <InputRow label={t("repositoryLabel")} value={repository} onChange={setRepository} placeholder="owner/name or *" />
      <InputRow label={t("operationsLabel")} value={operations} onChange={setOperations} placeholder={t("operationsPlaceholder")} />
      <ActionRow
        label={t("approve")}
        disabled={!canApprove || action.pending}
        onChoose={() => void refreshAfter((ctx) => hold.held.plain.approve({ session: session.trim() as never, repository: repository.trim(), operations: parsedOperations as never }, ctx))}
      />
      <ActionRow label={t("refresh")} disabled={action.pending} onChoose={() => void refreshAfter()} />
      {grants === undefined ? null : grants.length === 0 ? <RowNote>{t("noGrants")}</RowNote> : grants.map((grant) => (
        <RowNote
          key={grant.session + "\u0000" + grant.repository}
          end={(
            <ActionRow
              label={t("revoke")}
              disabled={action.pending}
              onChoose={() => void refreshAfter((ctx) => hold.held.plain.revoke({ session: grant.session as never, repository: grant.repository }, ctx))}
            />
          )}
        >
          {grant.session + " · " + grant.repository + " · " + grant.operations.join(", ") + " · " + grant.approvedAt}
        </RowNote>
      ))}
      <ErrorLine text={failure} />
    </RowList>
  );
}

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
    more: EventCenterGrantsPanel,
  });
});
