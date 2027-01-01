// Session Routines panel: the current session's Event Center connection (pairing link, status, disconnect), its
// copyable Consumer ID, subscriptions, local transport and delivery diagnostics, and per-subscription controls.
// Pairing links and receiver tokens are never stored in page state beyond the masked input and never echoed. GitHub
// hook state is never inferred here: it stays explicitly not checked and points to the Event Center skill. Writes
// update the confirmed state after the server accepts them.
import { Button, ButtonLink, CopyButton, IconButton, Switch } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { PlainAccess } from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import {
  ArrowBackIcon,
  ChatBubbleIcon,
  CheckIcon,
  ChevronRightIcon,
  CloudSyncIcon,
  CodeIcon,
  DeleteIcon,
  ErrorIcon,
  HistoryIcon,
  LinkIcon,
  RefreshIcon,
  WarningIcon,
  useAction,
  useHeld,
  useLinks,
  useMessages,
  useTargetNames,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { messages, type RoutinesWords } from "./messages.ts";
import {
  EventCenterRoutines,
  type Routine,
  type RoutineCondition,
  type RoutineConnection,
  type RoutineDelivery,
  type RoutineDetail,
  type RoutineDirectory,
  type RoutineInstructions,
  type RoutineInstructionsUpdate,
  type RoutineSnapshot,
  type RoutineStream,
} from "./routines.ts";
import styles from "./routines.module.css";

type Tone = "ok" | "warn" | "bad" | "muted";

type View =
  | { readonly kind: "list" }
  | { readonly kind: "directory" }
  | { readonly kind: "detail"; readonly subscriptionId: string }
  | { readonly kind: "tech"; readonly subscriptionId: string }
  | { readonly kind: "log"; readonly subscriptionId: string; readonly deliveryId: string }
  | { readonly kind: "confirm"; readonly subscriptionId: string };

type Stamp = { readonly kind: "refreshed"; readonly time: string } | { readonly kind: "removed" };
type Health = { readonly tone: Tone; readonly label: string };
type WriteResult = "done" | "failed" | "busy";
type InstructionSaveOutcome =
  | { readonly status: "saved"; readonly instructions: RoutineInstructions }
  | { readonly status: "conflict"; readonly latest?: RoutineInstructions }
  | { readonly status: "failed" };

const MAX_INSTRUCTIONS_CODE_POINTS = 16000;
const EMPTY_INSTRUCTIONS: RoutineInstructions = { text: "", revision: 0, updatedAt: "", updatedBy: "legacy" };

/** What the view needs from the session-scoped remote. Each call answers with the server's confirmed state or throws. */
export type RoutinesSource = {
  list(): Promise<RoutineSnapshot>;
  directory(): Promise<RoutineDirectory>;
  detail(subscriptionId: string): Promise<RoutineDetail>;
  setEnabled(subscriptionId: string, enabled: boolean): Promise<unknown>;
  setInstructions(subscriptionId: string, instructions: string, expectedRevision: number): Promise<RoutineInstructionsUpdate>;
  remove(subscriptionId: string): Promise<unknown>;
  connect(connectionUrl: string): Promise<RoutineConnection>;
  disconnect(): Promise<RoutineConnection>;
};

/** Props of the props-driven view (used by the side part and by an offline browser preview). */
export type RoutinesViewProps = {
  readonly source: RoutinesSource;
  readonly currentSession: SessionId;
  readonly initialSnapshot?: RoutineSnapshot;
  /** Live transport state from the held remote; overrides snapshot.stream while present. */
  readonly liveStream?: RoutineStream;
  readonly t?: RoutinesWords;
  readonly locale?: string;
};

const defaultWords: RoutinesWords = messages;

/** A side entry of SessionParts: one session's Routines, held from its own EventCenterRoutines remote. */
export function RoutinesPanel({ session }: SidePartProps<undefined>) {
  const { t } = useMessages(messages);
  const hold = useHeld(EventCenterRoutines, { session }, ["stream"] as const);
  if (hold.kind === "loading") {
    return <StaticPanel t={t} loading />;
  }
  if (hold.kind === "unavailable") {
    return <StaticPanel t={t} message={t("noAccess")} />;
  }
  if (hold.kind === "failed") {
    return <StaticPanel t={t} message={t("loadFailed")} alert />;
  }
  return <RoutinesSession key={session} session={session} routines={hold.held.plain} liveStream={hold.held.data.stream} />;
}

function StaticPanel({
  t,
  message,
  alert = false,
  loading = false,
}: {
  readonly t: RoutinesWords;
  readonly message?: string;
  readonly alert?: boolean;
  readonly loading?: boolean;
}) {
  return (
    <div className={styles.root} data-routines-panel="">
      <div className={styles.panel}>
        <Header title={t("routinesTitle")} t={t} refreshDisabled />
        <div className={styles.content}>
          {loading ? (
            <div className={styles.note} role="status">
              {t("loading")}
            </div>
          ) : alert ? (
            <div className={styles.alert} role="alert">
              {message}
            </div>
          ) : (
            <div className={styles.note}>{message}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function unwrap<T>(result: { readonly kind: "done"; readonly value: T } | { readonly kind: "failed"; readonly error: string }): T {
  if (result.kind !== "done") throw new Error("event-center: request failed");
  return result.value;
}

function RoutinesSession({
  session,
  routines,
  liveStream,
}: {
  readonly session: SessionId;
  readonly routines: PlainAccess<typeof EventCenterRoutines>;
  readonly liveStream: RoutineStream;
}) {
  const { t, locale } = useMessages(messages);
  const action = useAction(routines);
  const latest = useRef(action);
  latest.current = action;
  const source = useMemo<RoutinesSource>(
    () => ({
      list: async () => unwrap(await latest.current.overlap((ctx) => routines.list({}, ctx))),
      directory: async () => unwrap(await latest.current.overlap((ctx) => routines.directory({}, ctx))),
      detail: async (subscriptionId) =>
        unwrap(await latest.current.overlap((ctx) => routines.detail({ subscriptionId }, ctx))),
      setEnabled: async (subscriptionId, enabled) =>
        unwrap(await latest.current.overlap((ctx) => routines.setEnabled({ subscriptionId, enabled }, ctx))),
      setInstructions: async (subscriptionId, instructions, expectedRevision) =>
        unwrap(
          await latest.current.overlap((ctx) =>
            routines.setInstructions({ subscriptionId, instructions, expectedRevision }, ctx),
          ),
        ),
      remove: async (subscriptionId) =>
        unwrap(await latest.current.overlap((ctx) => routines.remove({ subscriptionId }, ctx))),
      connect: async (connectionUrl) =>
        unwrap(await latest.current.overlap((ctx) => routines.connect({ connectionUrl }, ctx))),
      disconnect: async () =>
        unwrap(await latest.current.overlap((ctx) => routines.disconnect({}, ctx))),
    }),
    [routines],
  );
  return <RoutinesView source={source} currentSession={session} liveStream={liveStream} t={t} locale={locale} />;
}

/** The props-driven Routines view: list, detail, deliveries, technical IDs and removal confirmation. */
export function RoutinesView({ source, currentSession, initialSnapshot, liveStream, t = defaultWords, locale }: RoutinesViewProps) {
  const [snapshot, setSnapshot] = useState<RoutineSnapshot | undefined>(initialSnapshot);
  const [initialLoading, setInitialLoading] = useState(initialSnapshot === undefined);
  const [initialFailed, setInitialFailed] = useState(false);
  const [initialAttempt, setInitialAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [view, setView] = useState<View>({ kind: "list" });
  const [directory, setDirectory] = useState<RoutineDirectory | undefined>();
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const [detail, setDetail] = useState<RoutineDetail | undefined>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stamp, setStamp] = useState<Stamp | undefined>();

  const alive = useRef(true);
  const initialLoad = useRef<{ source: RoutinesSource; promise: Promise<RoutineSnapshot> } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const directoryRef = useRef(directory);
  directoryRef.current = directory;
  const directorySeq = useRef(0);
  const detailSeq = useRef(0);
  const viewSeq = useRef(0);
  const refreshingRef = useRef(false);
  const removingRef = useRef(false);
  const pendingEnabled = useRef(new Set<string>());
  const writeVersion = useRef(0);
  const confirmedEnabled = useRef(new Map<string, { enabled: boolean; version: number }>());
  const confirmedInstructions = useRef(new Map<string, { instructions: RoutineInstructions; version: number }>());
  const removedIds = useRef(new Set<string>());

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Only writes confirmed while this read was in flight can supersede its response.
  const reconcile = (item: Routine, started: number) => {
    const write = confirmedEnabled.current.get(item.subscriptionId);
    let next = write && write.version > started ? { ...item, enabled: write.enabled } : item;
    const instructions = confirmedInstructions.current.get(item.subscriptionId);
    if (instructions && instructions.version > started) {
      next = { ...next, hasInstructions: instructions.instructions.text !== "" };
    }
    return next;
  };

  const reconcileDetail = (next: RoutineDetail, started: number): RoutineDetail => {
    const routine = reconcile(next.routine, started);
    const confirmed = confirmedInstructions.current.get(next.routine.subscriptionId);
    if (confirmed && confirmed.version > started) {
      const instructions = confirmed.instructions;
      return { ...next, routine: { ...routine, hasInstructions: instructions.text !== "" }, instructions };
    }
    return { ...next, routine };
  };

  const readDetail = async (id: string): Promise<RoutineDetail> => {
    const started = writeVersion.current;
    const next = await source.detail(id);
    return reconcileDetail(next, started);
  };

  const navigate = (next: View) => {
    viewSeq.current++;
    setView(next);
  };

  // Load the session's list once per source; a provided initialSnapshot (offline props preview) starts ready.
  useEffect(() => {
    if (initialSnapshot !== undefined) {
      setSnapshot(initialSnapshot);
      setInitialLoading(false);
      setInitialFailed(false);
      return;
    }
    let active = true;
    setInitialLoading(true);
    setInitialFailed(false);
    if (initialLoad.current?.source !== source) {
      initialLoad.current = { source, promise: source.list() };
    }
    void initialLoad.current.promise
      .then(
        (next) => {
          if (!active || !alive.current) return;
          setSnapshot(next);
        },
        () => {
          if (active && alive.current) setInitialFailed(true);
        },
      )
      .finally(() => {
        if (active && alive.current) setInitialLoading(false);
      });
    return () => {
      active = false;
    };
  }, [source, initialSnapshot, initialAttempt]);

  const retryInitial = () => {
    initialLoad.current = null;
    setInitialLoading(true);
    setInitialFailed(false);
    setInitialAttempt((n) => n + 1);
  };

  const refreshAll = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshFailed(false);
    const seq = viewSeq.current;
    const current = viewRef.current;
    try {
      if (current.kind === "directory") {
        const next = await source.directory();
        if (!alive.current || viewSeq.current !== seq) return;
        setDirectory(next);
        setDirectoryFailed(false);
        setStamp({ kind: "refreshed", time: clockNow(locale) });
        return;
      }
      const started = writeVersion.current;
      const list = await source.list();
      if (!alive.current) return;
      const items = list.items.filter(item => !removedIds.current.has(item.subscriptionId)).map(item => reconcile(item, started));
      setSnapshot({ ...list, items });
      if (current.kind !== "list" && viewSeq.current === seq) {
        try {
          const nextDetail = await readDetail(current.subscriptionId);
          if (!alive.current || viewSeq.current !== seq) return;
          if (!removedIds.current.has(current.subscriptionId)) setDetail(nextDetail);
          setDetailFailed(false);
          setDetailLoading(false);
        } catch {
          if (!alive.current || viewSeq.current !== seq) return;
          if (detailRef.current?.routine.subscriptionId === current.subscriptionId) {
            setRefreshFailed(true);
          } else {
            setDetailFailed(true);
            setDetailLoading(false);
          }
          return;
        }
      }
      if (!alive.current || viewSeq.current !== seq) return;
      setStamp({ kind: "refreshed", time: clockNow(locale) });
    } catch {
      if (!alive.current) return;
      if (viewSeq.current === seq) {
        if (current.kind === "directory" && directoryRef.current === undefined) setDirectoryFailed(true);
        else setRefreshFailed(true);
      }
    } finally {
      refreshingRef.current = false;
      if (alive.current) setRefreshing(false);
    }
  };

  const openDirectory = async () => {
    const seq = ++directorySeq.current;
    navigate({ kind: "directory" });
    setDirectory(undefined);
    setDirectoryFailed(false);
    setDirectoryLoading(true);
    setRefreshFailed(false);
    setStamp(undefined);
    try {
      const next = await source.directory();
      if (!alive.current || directorySeq.current !== seq) return;
      setDirectory(next);
    } catch {
      if (!alive.current || directorySeq.current !== seq) return;
      setDirectoryFailed(true);
    } finally {
      if (alive.current && directorySeq.current === seq) setDirectoryLoading(false);
    }
  };

  const openDetail = async (subscriptionId: string) => {
    const seq = ++detailSeq.current;
    navigate({ kind: "detail", subscriptionId });
    setDetail(undefined);
    setDetailFailed(false);
    setDetailLoading(true);
    setRemoveFailed(false);
    setStamp(undefined);
    try {
      const next = await readDetail(subscriptionId);
      if (!alive.current || detailSeq.current !== seq) return;
      if (removedIds.current.has(subscriptionId)) return;
      setDetail(next);
    } catch {
      if (!alive.current || detailSeq.current !== seq) return;
      setDetailFailed(true);
    } finally {
      if (alive.current && detailSeq.current === seq) setDetailLoading(false);
    }
  };

  const backToList = () => {
    directorySeq.current++;
    setDirectoryLoading(false);
    setDirectoryFailed(false);
    detailSeq.current++;
    navigate({ kind: "list" });
    setDetail(undefined);
    setDetailLoading(false);
    setDetailFailed(false);
    setRemoveFailed(false);
    setStamp(undefined);
  };

  const backToDetail = (subscriptionId: string) => {
    setRemoveFailed(false);
    setStamp(undefined);
    if (detail?.routine.subscriptionId === subscriptionId) {
      navigate({ kind: "detail", subscriptionId });
    } else {
      void openDetail(subscriptionId);
    }
  };

  const changeEnabled = async (subscriptionId: string, enabled: boolean): Promise<WriteResult> => {
    if (pendingEnabled.current.has(subscriptionId)) return "busy";
    pendingEnabled.current.add(subscriptionId);
    setPendingIds(new Set(pendingEnabled.current));
    try {
      await source.setEnabled(subscriptionId, enabled);
      confirmedEnabled.current.set(subscriptionId, { enabled, version: ++writeVersion.current });
      if (alive.current) {
        setSnapshot((before) =>
          before
            ? {
                ...before,
                items: before.items.map((item) =>
                  item.subscriptionId === subscriptionId ? { ...item, enabled } : item,
                ),
              }
            : before,
        );
        setDetail((before) =>
          before && before.routine.subscriptionId === subscriptionId
            ? { ...before, routine: { ...before.routine, enabled } }
            : before,
        );
      }
      return "done";
    } catch {
      return "failed";
    } finally {
      pendingEnabled.current.delete(subscriptionId);
      if (alive.current) setPendingIds(new Set(pendingEnabled.current));
    }
  };

  const refreshDetailAfterConflict = async (subscriptionId: string): Promise<RoutineDetail | undefined> => {
    try {
      const next = await readDetail(subscriptionId);
      if (!alive.current) return undefined;
      setDetail((before) => (before && before.routine.subscriptionId === subscriptionId ? next : before));
      setSnapshot((before) =>
        before
          ? {
              ...before,
              items: before.items.map((item) =>
                item.subscriptionId === subscriptionId
                  ? { ...item, hasInstructions: next.routine.hasInstructions }
                  : item,
              ),
            }
          : before,
      );
      return next;
    } catch {
      return undefined;
    }
  };

  const saveInstructions = async (
    subscriptionId: string,
    instructions: string,
    expectedRevision: number,
  ): Promise<InstructionSaveOutcome> => {
    let result: RoutineInstructionsUpdate;
    try {
      result = await source.setInstructions(subscriptionId, instructions, expectedRevision);
    } catch {
      return { status: "failed" };
    }
    if (result?.status === "saved" && result.instructions) {
      const saved = result.instructions;
      confirmedInstructions.current.set(subscriptionId, {
        instructions: saved,
        version: ++writeVersion.current,
      });
      if (alive.current) {
        setDetail((before) =>
          before && before.routine.subscriptionId === subscriptionId
            ? { ...before, routine: { ...before.routine, hasInstructions: saved.text !== "" }, instructions: saved }
            : before,
        );
        setSnapshot((before) =>
          before
            ? {
                ...before,
                items: before.items.map((item) =>
                  item.subscriptionId === subscriptionId ? { ...item, hasInstructions: saved.text !== "" } : item,
                ),
              }
            : before,
        );
      }
      return { status: "saved", instructions: saved };
    }
    if (result?.status === "conflict") {
      const latest = await refreshDetailAfterConflict(subscriptionId);
      return { status: "conflict", ...(latest ? { latest: latest.instructions } : {}) };
    }
    return { status: "failed" };
  };

  const confirmRemove = async (subscriptionId: string) => {
    if (removingRef.current || pendingEnabled.current.has(subscriptionId)) return;
    removingRef.current = true;
    setRemoving(true);
    setRemoveFailed(false);
    try {
      await source.remove(subscriptionId);
      if (!alive.current) return;
      removedIds.current.add(subscriptionId);
      confirmedEnabled.current.delete(subscriptionId);
      confirmedInstructions.current.delete(subscriptionId);
      setSnapshot((before) =>
        before ? { ...before, items: before.items.filter((item) => item.subscriptionId !== subscriptionId) } : before,
      );
      detailSeq.current++;
      viewSeq.current++;
      setDetail(undefined);
      setDetailLoading(false);
      setDetailFailed(false);
      setRemoveFailed(false);
      setView({ kind: "list" });
      setStamp({ kind: "removed" });
    } catch {
      if (alive.current) setRemoveFailed(true);
    } finally {
      removingRef.current = false;
      if (alive.current) setRemoving(false);
    }
  };

  const openLog = (subscriptionId: string, deliveryId: string) => {
    setStamp(undefined);
    navigate({ kind: "log", subscriptionId, deliveryId });
  };

  const applyConnection = (connection: RoutineConnection) => {
    setSnapshot((before) => {
      const base = before ?? {
        configured: false,
        canEdit: false,
        stream: "unknown" as RoutineStream,
        connection,
        items: [],
      };
      if (connection.state !== "active") {
        return { ...base, configured: false, stream: "unknown", connection, consumerId: undefined, items: [] };
      }
      return {
        ...base,
        configured: true,
        connection,
        ...(connection.consumerId ? { consumerId: connection.consumerId } : {}),
      };
    });
  };

  const connectSession = async (connectionUrl: string): Promise<RoutineConnection> => {
    const connection = await source.connect(connectionUrl);
    if (!alive.current) return connection;
    applyConnection(connection);
    if (connection.state === "active") {
      const started = writeVersion.current;
      try {
        const list = await source.list();
        if (!alive.current) return connection;
        setSnapshot({ ...list, items: list.items.map((item) => reconcile(item, started)) });
        setInitialFailed(false);
        setInitialLoading(false);
        setRefreshFailed(false);
      } catch {
        if (alive.current) setRefreshFailed(true);
      }
    }
    return connection;
  };

  const disconnectSession = async (): Promise<RoutineConnection> => {
    const connection = await source.disconnect();
    if (!alive.current) return connection;
    directorySeq.current++;
    detailSeq.current++;
    viewSeq.current++;
    setDirectory(undefined);
    setDirectoryLoading(false);
    setDirectoryFailed(false);
    setDetail(undefined);
    setDetailLoading(false);
    setDetailFailed(false);
    setRemoveFailed(false);
    setPendingIds(new Set());
    pendingEnabled.current.clear();
    confirmedEnabled.current.clear();
    confirmedInstructions.current.clear();
    removedIds.current.clear();
    setInitialLoading(false);
    setInitialFailed(false);
    setRefreshFailed(false);
    setView({ kind: "list" });
    setStamp(undefined);
    setSnapshot((before) => ({
      configured: false,
      canEdit: before?.canEdit ?? false,
      stream: "unknown",
      connection,
      items: [],
    }));
    return connection;
  };

  const title =
    view.kind === "list"
      ? t("routinesTitle")
      : view.kind === "directory"
        ? t("directoryTitle")
        : view.kind === "detail"
        ? t("detailTitle")
        : view.kind === "tech"
          ? t("technicalTitle")
          : view.kind === "log"
            ? t("deliveryDetailsTitle")
            : t("confirmTitle");

  const onBack =
    view.kind === "list"
      ? undefined
      : view.kind === "directory" || view.kind === "detail"
        ? backToList
        : () => backToDetail(view.subscriptionId);

  const stream: RoutineStream = liveStream ?? snapshot?.stream ?? "unknown";

  let content: ReactNode;
  if (initialLoading && snapshot === undefined) {
    content = (
      <div className={styles.note} role="status">
        {t("loading")}
      </div>
    );
  } else if (initialFailed && snapshot === undefined) {
    content = (
      <>
        <div className={styles.alert} role="alert">
          {t("loadFailed")}
        </div>
        <Group>
          <ActionButton label={t("retry")} icon={<RefreshIcon aria-hidden="true" />} onClick={retryInitial} />
        </Group>
      </>
    );
  } else if (view.kind === "list") {
    content =
      snapshot === undefined ? null : snapshot.connection.state === "active" ? (
        <>
          <ListView
            snapshot={snapshot}
            stream={stream}
            t={t}
            locale={locale}
            pendingIds={pendingIds}
            onOpen={openDetail}
            onToggle={changeEnabled}
            onOpenDirectory={() => void openDirectory()}
          />
          <ConnectionSection
            connection={snapshot.connection}
            stream={stream}
            canEdit={snapshot.canEdit}
            onDisconnect={disconnectSession}
            t={t}
          />
        </>
      ) : (
        <PairingView
          connection={snapshot.connection}
          canEdit={snapshot.canEdit}
          onConnect={connectSession}
          onOpenDirectory={() => void openDirectory()}
          t={t}
        />
      );
  } else if (view.kind === "directory") {
    if (directory !== undefined) {
      content = (
        <DirectoryView
          directory={directory}
          currentSession={currentSession}
          t={t}
          locale={locale}
          onCurrent={backToList}
        />
      );
    } else if (directoryLoading || !directoryFailed) {
      content = (
        <div className={styles.note} role="status">
          {t("loading")}
        </div>
      );
    } else {
      content = (
        <>
          <div className={styles.alert} role="alert">
            {t("directoryLoadFailed")}
          </div>
          <Group>
            <ActionButton label={t("retry")} icon={<RefreshIcon aria-hidden="true" />} onClick={() => void openDirectory()} />
          </Group>
        </>
      );
    }
  } else if (view.kind === "detail") {
    const routine = detail?.routine ?? snapshot?.items.find((item) => item.subscriptionId === view.subscriptionId);
    if (!detail && detailLoading) {
      content = (
        <div className={styles.note} role="status">
          {t("loading")}
        </div>
      );
    } else if (!routine || !detail) {
      content = <MissingDetail t={t} onRetry={() => void openDetail(view.subscriptionId)} />;
    } else {
      content = (
        <DetailView
          routine={detail.routine}
          instructions={detail.instructions ?? EMPTY_INSTRUCTIONS}
          deliveries={detail.deliveries}
          stream={stream}
          canEdit={snapshot?.canEdit ?? false}
          pending={pendingIds.has(routine.subscriptionId)}
          t={t}
          locale={locale}
          onToggle={changeEnabled}
          onSaveInstructions={(instructions, expectedRevision) =>
            saveInstructions(routine.subscriptionId, instructions, expectedRevision)
          }
          onOpenLog={(deliveryId) => openLog(routine.subscriptionId, deliveryId)}
          onTech={() => {
            setStamp(undefined);
            navigate({ kind: "tech", subscriptionId: routine.subscriptionId });
          }}
          onRemove={() => {
            setStamp(undefined);
            setRemoveFailed(false);
            navigate({ kind: "confirm", subscriptionId: routine.subscriptionId });
          }}
        />
      );
    }
  } else if (view.kind === "tech") {
    const routine = detail?.routine;
    content = routine ? (
      <TechView routine={routine} t={t} />
    ) : (
      <MissingDetail t={t} onRetry={() => void openDetail(view.subscriptionId)} />
    );
  } else if (view.kind === "log") {
    const routine = detail?.routine;
    const record = detail?.deliveries.find((each) => each.id === view.deliveryId);
    content =
      routine && record ? (
        <LogView routine={routine} delivery={record} t={t} locale={locale} />
      ) : (
        <MissingDetail t={t} onRetry={() => void openDetail(view.subscriptionId)} />
      );
  } else {
    const routine = detail?.routine ?? snapshot?.items.find((item) => item.subscriptionId === view.subscriptionId);
    content = routine ? (
      <ConfirmView
        routine={routine}
        t={t}
        removing={removing}
        pending={pendingIds.has(routine.subscriptionId)}
        removeFailed={removeFailed}
        onConfirm={() => void confirmRemove(routine.subscriptionId)}
        onCancel={() => backToDetail(routine.subscriptionId)}
      />
    ) : (
      <MissingDetail t={t} onRetry={() => void openDetail(view.subscriptionId)} />
    );
  }

  const inDirectory = view.kind === "directory";
  const canRefresh = inDirectory
    ? !directoryLoading && !refreshing
    : !initialLoading && !refreshing && (snapshot !== undefined || initialFailed);
  const onRefresh = inDirectory
    ? () => void refreshAll()
    : snapshot === undefined && initialFailed
      ? retryInitial
      : () => void refreshAll();
  return (
    <div className={styles.root} data-routines-panel="">
      <div className={styles.panel}>
        <Header
          title={title}
          t={t}
          back={onBack}
          onRefresh={onRefresh}
          refreshDisabled={!canRefresh}
          stamp={stamp?.kind === "refreshed" ? t("refreshedAt", stamp.time) : undefined}
        />
        <div className={styles.content}>
          {stamp?.kind === "removed" ? (
            <div className={styles.note} role="status">
              {t("removed")}
            </div>
          ) : null}
          {refreshFailed ? (
            <div className={styles.alert} role="alert">
              {t("refreshFailed")}
            </div>
          ) : null}
          {content}
        </div>
      </div>
    </div>
  );
}

function MissingDetail({ t, onRetry }: { readonly t: RoutinesWords; readonly onRetry: () => void }) {
  return (
    <>
      <div className={styles.alert} role="alert">
        {t("loadFailed")}
      </div>
      <Group>
        <ActionButton label={t("retry")} icon={<RefreshIcon aria-hidden="true" />} onClick={onRetry} />
      </Group>
    </>
  );
}

function ListView({
  snapshot,
  stream,
  t,
  locale,
  pendingIds,
  onOpen,
  onToggle,
  onOpenDirectory,
}: {
  readonly snapshot: RoutineSnapshot;
  readonly stream: RoutineStream;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly pendingIds: ReadonlySet<string>;
  readonly onOpen: (subscriptionId: string) => void | Promise<void>;
  readonly onToggle: (subscriptionId: string, enabled: boolean) => Promise<WriteResult>;
  readonly onOpenDirectory: () => void;
}) {
  const total = snapshot.items.length;
  const enabled = snapshot.items.filter((routine) => routine.enabled).length;
  const failed = snapshot.items.filter((routine) => routine.failed);
  return (
    <>
      <StreamNotice stream={stream} t={t} />
      <SectionBar
        title={t("summaryCurrent")}
        detail={total > 0 ? t("summaryCounts", enabled, total - enabled) : undefined}
        action={<DirectoryShortcut t={t} onOpen={onOpenDirectory} />}
      />
      {total > 0 ? (
        <>
          <div className={styles.list}>
            {snapshot.items.map((routine) => (
              <RoutineRow
                key={routine.subscriptionId}
                routine={routine}
                stream={stream}
                canEdit={snapshot.canEdit}
                pending={pendingIds.has(routine.subscriptionId)}
                t={t}
                locale={locale}
                onOpen={() => void onOpen(routine.subscriptionId)}
                onToggle={onToggle}
              />
            ))}
          </div>
          <div className={styles.note}>{enabled < total ? t("listSwitchNote") : t("listSwitchScope")}</div>
        </>
      ) : (
        <div className={styles.list}>
          <div className={`${styles.empty} ${styles.emptyInline}`}>
            <CloudSyncIcon aria-hidden="true" />
            <b>{t("emptyTitle")}</b>
            <p>{t("emptyBody")}</p>
          </div>
        </div>
      )}
      {failed.length > 0 ? (
        <Group title={t("attention")}>
          {failed.map((routine) => (
            <InfoRow
              key={routine.subscriptionId}
              leading={<WarningIcon aria-hidden="true" />}
              label={routine.title}
              value={t("viewAction")}
              description={t("attentionFailed")}
              onClick={() => void onOpen(routine.subscriptionId)}
            />
          ))}
        </Group>
      ) : null}
    </>
  );
}

/** Stream problems sit above the subscriptions; a healthy stream shows only in the connection section. */
function StreamNotice({ stream, t }: { readonly stream: RoutineStream; readonly t: RoutinesWords }) {
  if (stream === "disconnected") {
    return (
      <div className={styles.alert} role="alert">
        {t("streamDisconnectedAlert")}
      </div>
    );
  }
  if (stream === "reconnecting") return <div className={styles.note}>{t("streamReconnectingNote")}</div>;
  if (stream === "unknown") return <div className={styles.note}>{t("streamUnknownNote")}</div>;
  return null;
}

function SectionBar({
  title,
  detail,
  action,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className={styles.sectionBar}>
      <div className={styles.sectionHeading}>
        <h2 className={styles.sectionTitle}>{title}</h2>
        {detail ? <span className={styles.sectionDetail}>{detail}</span> : null}
      </div>
      {action}
    </div>
  );
}

function DirectoryShortcut({ t, onOpen }: { readonly t: RoutinesWords; readonly onOpen: () => void }) {
  return (
    <Button
      type="button"
      className={styles.sectionAction}
      hierarchy="tertiary"
      density="compact"
      iconEnd={<ChevronRightIcon aria-hidden="true" />}
      onClick={onOpen}
    >
      {t("directoryEntry")}
    </Button>
  );
}

function DirectoryView({
  directory,
  currentSession,
  t,
  locale,
  onCurrent,
}: {
  readonly directory: RoutineDirectory;
  readonly currentSession: SessionId;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly onCurrent: () => void;
}) {
  const sessions = useMemo(() => directory.items.map((item) => item.session), [directory.items]);
  const names = useTargetNames({ workspaces: sessions });
  const links = useLinks();

  if (directory.items.length === 0) {
    return (
      <div className={styles.empty}>
        <CloudSyncIcon aria-hidden="true" />
        <b>{t("directoryEmptyTitle")}</b>
        <p>{t("directoryEmptyBody")}</p>
      </div>
    );
  }

  const named = directory.items.flatMap((item) => {
    const info = names.workspaces.get(item.session);
    return info ? [{ ...item, name: info.name }] : [];
  });
  if (named.length === 0 && names.loading) {
    return (
      <div className={styles.note} role="status">
        {t("loading")}
      </div>
    );
  }
  if (named.length === 0) {
    return (
      <div className={styles.note} role="status">
        {t("directoryUnavailable")}
      </div>
    );
  }
  named.sort((a, b) => {
    if (a.session === currentSession) return -1;
    if (b.session === currentSession) return 1;
    return a.name.localeCompare(b.name, locale);
  });
  return (
    <>
      <div className={styles.summary}>
        <b>{t("directorySummary", named.length)}</b>
      </div>
      <div className={styles.list}>
        {named.map((item) => {
          const content = (
            <span className={styles.body}>
              <span className={styles.directoryName}>
                <span className={styles.bodyTitle}>{item.name}</span>
                {item.session === currentSession ? (
                  <span className={styles.currentTag}>{t("directoryCurrent")}</span>
                ) : null}
              </span>
              <small className={styles.small}>
                {t("directoryCounts", item.total, item.enabled, item.paused)}
              </small>
            </span>
          );
          return (
            <div className={styles.item} key={item.session}>
              {item.session === currentSession ? (
                <Button
                  type="button"
                  className={styles.directoryRow}
                  hierarchy="tertiary"
                  density="compact"
                  iconStart={<ChatBubbleIcon aria-hidden="true" />}
                  iconEnd={<ChevronRightIcon aria-hidden="true" />}
                  onClick={onCurrent}
                >
                  {content}
                </Button>
              ) : (
                <ButtonLink
                  className={styles.directoryRow}
                  href={links.href({ kind: "workspace", workspace: item.session })}
                  hierarchy="tertiary"
                  density="compact"
                  iconStart={<ChatBubbleIcon aria-hidden="true" />}
                  iconEnd={<ChevronRightIcon aria-hidden="true" />}
                >
                  {content}
                </ButtonLink>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

function RoutineRow({
  routine,
  stream,
  canEdit,
  pending,
  t,
  locale,
  onOpen,
  onToggle,
}: {
  readonly routine: Routine;
  readonly stream: RoutineStream;
  readonly canEdit: boolean;
  readonly pending: boolean;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly onOpen: () => void;
  readonly onToggle: (subscriptionId: string, enabled: boolean) => Promise<WriteResult>;
}) {
  const [failed, setFailed] = useState(false);
  const health = healthInfo(routine, stream, t);
  const age = deliveryAge(routine, t, locale);
  const toggle = async (next: boolean) => {
    if (!canEdit || pending) return;
    setFailed(false);
    const result = await onToggle(routine.subscriptionId, next);
    if (result === "failed") setFailed(true);
  };
  return (
    <article className={styles.item} data-routine={routine.subscriptionId}>
      <div className={styles.routine}>
        <button type="button" className={styles.entry} onClick={onOpen}>
          {routine.kind === "github" ? (
            <CodeIcon aria-hidden="true" />
          ) : routine.kind === "watcher" ? (
            <HistoryIcon aria-hidden="true" />
          ) : (
            <LinkIcon aria-hidden="true" />
          )}
          <span className={styles.entryText}>
            <b>{routine.title}</b>
            <span className={styles.entryMeta}>
              <span className={styles.preview}>{typeSummary(routine, t)}</span>
              {routine.hasInstructions ? <span className={styles.tag}>{t("instructionsConfigured")}</span> : null}
              <span className={styles.age}>{age}</span>
            </span>
          </span>
          <StatusPill tone={health.tone} label={health.label} plain />
          <ChevronRightIcon aria-hidden="true" />
        </button>
        <div className={styles.slot}>
          <ToggleSwitch
            checked={routine.enabled}
            disabled={!canEdit || pending}
            label={t("enableRoutine", routine.title)}
            onChange={(next) => void toggle(next)}
          />
        </div>
      </div>
      {failed ? (
        <p className={styles.cardError} role="alert">
          {t("toggleFailed")}
        </p>
      ) : null}
    </article>
  );
}

function DetailView({
  routine,
  instructions,
  deliveries,
  stream,
  canEdit,
  pending,
  t,
  locale,
  onToggle,
  onSaveInstructions,
  onOpenLog,
  onTech,
  onRemove,
}: {
  readonly routine: Routine;
  readonly instructions: RoutineInstructions;
  readonly deliveries: readonly RoutineDelivery[];
  readonly stream: RoutineStream;
  readonly canEdit: boolean;
  readonly pending: boolean;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly onToggle: (subscriptionId: string, enabled: boolean) => Promise<WriteResult>;
  readonly onSaveInstructions: (instructions: string, expectedRevision: number) => Promise<InstructionSaveOutcome>;
  readonly onOpenLog: (deliveryId: string) => void;
  readonly onTech: () => void;
  readonly onRemove: () => void;
}) {
  const health = healthInfo(routine, stream, t);
  const streamLabel = streamInfo(stream, t);
  return (
    <>
      <div className={styles.detailTitle}>{routine.title}</div>
      {routine.repository ? <div className={styles.note}>{routine.repository}</div> : null}
      <div style={{ height: 16 }} />
      <div className={styles.detailGrid}>
        <div>
          <Group>
            <EnableRow routine={routine} canEdit={canEdit} pending={pending} t={t} onToggle={onToggle} />
            <InfoRow label={t("runState")} value={<StatusPill tone={health.tone} label={health.label} />} />
            <InfoRow label={t("trigger")} value={triggerLabel(routine, t)} />
            <InfoRow
              label={t("lastReceived")}
              value={
                routine.lastReceivedAt ? (
                  <AgeText iso={routine.lastReceivedAt} t={t} locale={locale} missing={t("noneShort")} />
                ) : (
                  t("noneShort")
                )
              }
            />
            <InfoRow
              label={t("lastDelivered")}
              value={
                routine.lastDeliveredAt ? (
                  <AgeText iso={routine.lastDeliveredAt} t={t} locale={locale} missing={t("noneShort")} />
                ) : (
                  t("noneShort")
                )
              }
            />
          </Group>
          <Group title={t("subscribedEvents")}>
            {routine.rules.length > 0 ? (
              routine.rules.map((rule, index) => (
                <InfoRow
                  key={index}
                  label={rule.type ? friendlyType(rule.type, t, routine.scopeMode) : t("unconfiguredTypes")}
                  description={rule.conditions.map(conditionText).join(" · ")}
                  value=""
                />
              ))
            ) : routine.types.length > 0 ? (
              routine.types.map((type) => (
                <InfoRow key={type} label={friendlyType(type, t, routine.scopeMode)} value="" />
              ))
            ) : routine.conditions.length === 0 ? (
              <InfoRow label={t("allEventsInScope")} value="" />
            ) : null}
            {routine.rules.length === 0
              ? routine.conditions.map((condition, index) => <ConditionRow key={index} condition={condition} />)
              : null}
            {routine.excludeActors.length > 0 ? (
              <InfoRow label={t("excludedActors")} value={routine.excludeActors.join(", ")} />
            ) : null}
          </Group>
        </div>
        <aside className={styles.detailGridAside}>
          <Group title={t("diagnostics")}>
            {routine.kind === "github" ? (
              <InfoRow label={t("githubWebhook")} value={t("notChecked")} description={t("notCheckedHint")} />
            ) : null}
            <InfoRow label={t("sourceLabel")} value={sourceStatusText(routine.sourceStatus, t)} />
            <InfoRow label={t("subscriptionLabel")} value={routine.enabled ? t("enabled") : t("paused")} />
            <InfoRow label={t("consumerLabel")} value={consumerStatusText(routine.consumerStatus, t)} />
            <InfoRow label={t("streamLabel")} value={<StatusPill tone={streamLabel.tone} label={streamLabel.label} />} />
          </Group>
        </aside>
      </div>
      <InstructionsSection
        key={routine.subscriptionId}
        instructions={instructions}
        canEdit={canEdit}
        t={t}
        locale={locale}
        onSave={onSaveInstructions}
      />
      <Group title={t("recentDeliveries")}>
        {deliveries.length > 0 ? (
          deliveries.map((delivery) => {
            const kind = deliveryKind(delivery);
            return (
              <InfoRow
                key={delivery.id}
                leading={
                  kind === "delivered" ? (
                    <CheckIcon aria-hidden="true" />
                  ) : kind === "failed" ? (
                    <ErrorIcon aria-hidden="true" />
                  ) : (
                    <HistoryIcon aria-hidden="true" />
                  )
                }
                label={friendlyType(delivery.type, t)}
                value={deliveryAgeText(delivery, t, locale)}
                description={
                  kind === "failed" ? (
                    <span className={styles.bad}>{deliveryDescription(delivery, t)}</span>
                  ) : (
                    deliveryDescription(delivery, t)
                  )
                }
                onClick={() => onOpenLog(delivery.id)}
                dataId={delivery.id}
              />
            );
          })
        ) : (
          <InfoRow label={t("noDeliveries")} description={t("noDeliveriesHint")} value="" />
        )}
      </Group>
      <Group title={t("management")}>
        <InfoRow leading={<CodeIcon aria-hidden="true" />} label={t("technicalDetails")} value="" onClick={onTech} />
        <ActionButton
          label={t("removeSubscription")}
          icon={<DeleteIcon aria-hidden="true" />}
          danger
          disabled={!canEdit || pending}
          onClick={onRemove}
        />
      </Group>
    </>
  );
}

function instructionCodePointLength(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

function instructionSourceLabel(source: RoutineInstructions["updatedBy"], t: RoutinesWords): string {
  switch (source) {
    case "management":
      return t("instructionsSourceManagement");
    case "receiver":
      return t("instructionsSourceReceiver");
    case "mcp":
      return t("instructionsSourceMcp");
    case "legacy":
      return t("instructionsSourceLegacy");
    default:
      return t("instructionsSourceUnknown");
  }
}

function instructionDraftError(value: string, t: RoutinesWords): string | undefined {
  if (value.includes("\u0000")) return t("instructionsNul");
  if (instructionCodePointLength(value) > MAX_INSTRUCTIONS_CODE_POINTS) return t("instructionsTooLong");
  return undefined;
}

/**
 * Read-only instructions view for viewers and the editor for this session's editors. A draft lives only here: a
 * parent refresh (list/detail) never clears it, a save sends the draft with the revision it was based on, and a CAS
 * conflict keeps the draft while the parent refreshes the latest saved version. Saving is single-flight so duplicate
 * clicks cannot start a second write.
 */
function InstructionsSection({
  instructions,
  canEdit,
  t,
  locale,
  onSave,
}: {
  readonly instructions: RoutineInstructions;
  readonly canEdit: boolean;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly onSave: (instructions: string, expectedRevision: number) => Promise<InstructionSaveOutcome>;
}) {
  const editorId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(instructions.text);
  const [baseRevision, setBaseRevision] = useState(instructions.revision);
  const [baseText, setBaseText] = useState(instructions.text);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [conflict, setConflict] = useState<"none" | "loaded" | "refresh_failed">("none");
  const [latestSaved, setLatestSaved] = useState<RoutineInstructions | undefined>();
  const alive = useRef(true);
  const savingRef = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // If the automatic conflict refresh failed, a later manual refresh updates the saved state; adopt its revision so
  // the next explicit save is not rejected forever, while the draft stays untouched.
  useEffect(() => {
    if (editing && conflict !== "none" && instructions.revision !== baseRevision) {
      setBaseRevision(instructions.revision);
      setBaseText(instructions.text);
      setLatestSaved(instructions);
      setConflict("loaded");
    }
  }, [editing, conflict, instructions, baseRevision]);

  const draftError = editing ? instructionDraftError(draft, t) : undefined;
  const sourceLabel = instructionSourceLabel(instructions.updatedBy, t);

  const beginEdit = () => {
    if (!canEdit || savingRef.current) return;
    setDraft(instructions.text);
    setBaseRevision(instructions.revision);
    setBaseText(instructions.text);
    setSaveFailed(false);
    setSavedNote(false);
    setConflict("none");
    setLatestSaved(undefined);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (savingRef.current) return;
    setEditing(false);
    setDraft(instructions.text);
    setSaveFailed(false);
    setConflict("none");
    setLatestSaved(undefined);
  };

  const save = async () => {
    if (!canEdit || savingRef.current || draftError !== undefined) return;
    if (draft === baseText) {
      setEditing(false);
      setSaveFailed(false);
      setConflict("none");
      setLatestSaved(undefined);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    setSavedNote(false);
    setConflict("none");
    setLatestSaved(undefined);
    const outcome = await onSave(draft, baseRevision);
    savingRef.current = false;
    if (!alive.current) return;
    setSaving(false);
    if (outcome.status === "saved") {
      setDraft(outcome.instructions.text);
      setBaseText(outcome.instructions.text);
      setBaseRevision(outcome.instructions.revision);
      setEditing(false);
      setSavedNote(true);
    } else if (outcome.status === "conflict") {
      if (outcome.latest) {
        setBaseRevision(outcome.latest.revision);
        setBaseText(outcome.latest.text);
        setLatestSaved(outcome.latest);
        setConflict("loaded");
      } else {
        setConflict("refresh_failed");
      }
    } else {
      setSaveFailed(true);
    }
  };

  return (
    <Group title={t("instructionsTitle")}>
      <div className={styles.item}>
        <div className={styles.instructionsBlock} data-instructions-section="">
          <div className={styles.instructionsMeta}>
            <span>{t("instructionsRevision", instructions.revision)}</span>
            <span>
              {t("instructionsUpdatedAt")}{" "}
              {parseTime(instructions.updatedAt) ? (
                <TimeText iso={instructions.updatedAt} t={t} locale={locale} missing={t("unknownTime")} />
              ) : (
                t("unknownTime")
              )}
            </span>
            <span>{sourceLabel}</span>
          </div>
          {canEdit && !editing ? (
            <div className={styles.actions}>
              <Button type="button" hierarchy="tertiary" density="compact" onClick={beginEdit}>
                {instructions.text ? t("editInstructions") : t("addInstructions")}
              </Button>
            </div>
          ) : null}
          {editing ? (
            <>
              {saveFailed ? (
                <div className={styles.alert} role="alert">
                  {t("instructionsSaveFailed")}
                </div>
              ) : null}
              {conflict !== "none" ? (
                <>
                  <div className={styles.alert} role="alert">
                    {conflict === "loaded" ? t("instructionsConflict") : t("instructionsConflictRefreshFailed")}
                  </div>
                  {conflict === "loaded" ? (
                    <div className={styles.instructionsLatest} data-instructions-latest="">
                      <span className={styles.small}>{t("instructionsLatestSaved")}</span>
                      <p className={styles.instructionsText}>{latestSaved?.text || t("instructionsEmpty")}</p>
                    </div>
                  ) : null}
                </>
              ) : null}
              <div className={styles.instructionsField}>
                <label className={styles.pairLabel} htmlFor={editorId}>
                  {t("instructionsLabel")}
                </label>
                <textarea
                  id={editorId}
                  className={styles.instructionsTextarea}
                  value={draft}
                  rows={6}
                  spellCheck={false}
                  disabled={saving}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (saveFailed) setSaveFailed(false);
                  }}
                />
                <div className={styles.instructionsFoot}>
                  <small className={styles.small} data-instructions-message={draftError ? "error" : "hint"}>
                    {draftError ?? t("instructionsHint")}
                  </small>
                  <small className={styles.instructionsCounter}>
                    {t("instructionsCounter", instructionCodePointLength(draft))}
                  </small>
                </div>
                <small className={styles.small}>{t("instructionsCountHint")}</small>
              </div>
              <div className={styles.actions}>
                <Button
                  type="button"
                  hierarchy="primary"
                  density="compact"
                  disabled={saving || draftError !== undefined}
                  onClick={() => void save()}
                >
                  {t("saveInstructions")}
                </Button>
                <Button
                  type="button"
                  hierarchy="tertiary"
                  density="compact"
                  disabled={saving || draft.length === 0}
                  onClick={() => setDraft("")}
                >
                  {t("clearInstructions")}
                </Button>
                <Button type="button" hierarchy="tertiary" density="compact" disabled={saving} onClick={cancelEdit}>
                  {t("cancel")}
                </Button>
              </div>
            </>
          ) : (
            <>
              {savedNote ? (
                <div className={styles.note} role="status">
                  {t("instructionsSaved")}
                </div>
              ) : null}
              <p
                className={`${styles.instructionsText}${instructions.text ? "" : ` ${styles.instructionsEmpty}`}`}
                data-instructions-text=""
              >
                {instructions.text || t("instructionsEmpty")}
              </p>
            </>
          )}
        </div>
      </div>
    </Group>
  );
}

function filterJson(routine: Routine): string {
  return JSON.stringify({
    types: routine.types,
    ...(routine.conditions.length > 0 ? { conditions: routine.conditions } : {}),
    ...(routine.rules.length > 0 ? { rules: routine.rules } : {}),
  });
}

function conditionText(condition: RoutineCondition): string {
  const values = condition.values.map((value) => (typeof value === "string" ? value : String(value))).join(", ");
  return `${condition.field} in ${values}`;
}

function ConditionRow({ condition }: { readonly condition: RoutineCondition }) {
  return <InfoRow label={<span className={styles.mono}>{conditionText(condition)}</span>} value="" />;
}

function EnableRow({
  routine,
  canEdit,
  pending,
  t,
  onToggle,
}: {
  readonly routine: Routine;
  readonly canEdit: boolean;
  readonly pending: boolean;
  readonly t: RoutinesWords;
  readonly onToggle: (subscriptionId: string, enabled: boolean) => Promise<WriteResult>;
}) {
  const [failed, setFailed] = useState(false);
  const toggle = async (next: boolean) => {
    if (!canEdit || pending) return;
    setFailed(false);
    const result = await onToggle(routine.subscriptionId, next);
    if (result === "failed") setFailed(true);
  };
  return (
    <div className={styles.item}>
      <div className={styles.row}>
        <span className={styles.body}>
          <span className={styles.bodyTitle}>{t("enableSubscription")}</span>
          <small className={styles.small}>{t("toggleScope")}</small>
        </span>
        <span className={styles.spacer} />
        <ToggleSwitch
          checked={routine.enabled}
          disabled={!canEdit || pending}
          label={t("enableRoutine", routine.title)}
          onChange={(next) => void toggle(next)}
        />
      </div>
      {failed ? (
        <p className={styles.cardError} role="alert">
          {t("toggleFailed")}
        </p>
      ) : null}
    </div>
  );
}

/** The paired session's connection: one status line, the copyable Consumer ID and disconnect with confirmation. */
function ConnectionSection({
  connection,
  stream,
  canEdit,
  onDisconnect,
  t,
}: {
  readonly connection: RoutineConnection;
  readonly stream: RoutineStream;
  readonly canEdit: boolean;
  readonly onDisconnect: () => Promise<RoutineConnection>;
  readonly t: RoutinesWords;
}) {
  const [confirming, setConfirming] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectFailed, setDisconnectFailed] = useState(false);
  const alive = useRef(true);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    setConfirming(false);
    setDisconnectFailed(false);
  }, [connection.connectionId]);
  // The confirmation replaces the button that opened it, so keyboard focus moves with it and back on cancel.
  useEffect(() => {
    if (confirming) {
      cancelButton.current?.focus();
    } else if (returnFocus.current) {
      disconnectButton.current?.focus();
    }
    returnFocus.current = false;
  }, [confirming]);

  const disconnect = async () => {
    if (!canEdit || disconnecting) return;
    setDisconnecting(true);
    setDisconnectFailed(false);
    try {
      await onDisconnect();
      if (alive.current) setConfirming(false);
    } catch {
      if (alive.current) setDisconnectFailed(true);
    } finally {
      if (alive.current) setDisconnecting(false);
    }
  };

  const asking = confirming && canEdit;
  return (
    <>
      <SectionBar
        title={t("connectionLabel")}
        action={
          asking ? undefined : (
            <Button
              ref={disconnectButton}
              type="button"
              className={`${styles.sectionAction} ${styles.quiet}`}
              hierarchy="tertiary"
              density="compact"
              disabled={!canEdit || disconnecting}
              onClick={() => {
                if (!canEdit) return;
                setDisconnectFailed(false);
                setConfirming(true);
              }}
            >
              {t("disconnectAction")}
            </Button>
          )
        }
      />
      <div className={styles.list}>
        {asking ? (
          <div className={`${styles.item} ${styles.confirm}`} role="group" aria-label={t("disconnectAction")}>
            <p>{t("disconnectConfirm")}</p>
            {disconnectFailed ? (
              <div className={styles.alert} role="alert">
                {t("disconnectFailed")}
              </div>
            ) : null}
            <div className={styles.actions}>
              <Button
                type="button"
                hierarchy="secondary"
                semantic="negative"
                disabled={disconnecting}
                onClick={() => void disconnect()}
              >
                {t("confirmDisconnect")}
              </Button>
              <Button
                ref={cancelButton}
                type="button"
                hierarchy="tertiary"
                disabled={disconnecting}
                onClick={() => {
                  returnFocus.current = true;
                  setConfirming(false);
                  setDisconnectFailed(false);
                }}
              >
                {t("cancel")}
              </Button>
            </div>
          </div>
        ) : null}
        <InfoRow
          label={t("connectionStatus")}
          value={<StatusPill tone={streamInfo(stream, t).tone} label={t("pairedStream", stream)} plain />}
        />
        {connection.consumerId ? (
          <ConsumerRow consumerId={connection.consumerId} hint={t("consumerIdHint")} t={t} />
        ) : null}
      </div>
    </>
  );
}

function ConsumerRow({
  consumerId,
  hint,
  t,
}: {
  readonly consumerId: string;
  readonly hint: string;
  readonly t: RoutinesWords;
}) {
  return (
    <InfoRow
      label={t("consumerId")}
      description={
        <>
          <span className={`${styles.mono} ${styles.consumerId}`}>{consumerId}</span>
          {hint}
        </>
      }
      value={<CopyButton aria-label={t("copyConsumerId")} copiedLabel={t("copied")} density="compact" value={consumerId} />}
    />
  );
}

/** An unpaired or revoked session: the pairing form first, then what is known about its connection. */
function PairingView({
  connection,
  canEdit,
  onConnect,
  onOpenDirectory,
  t,
}: {
  readonly connection: RoutineConnection;
  readonly canEdit: boolean;
  readonly onConnect: (connectionUrl: string) => Promise<RoutineConnection>;
  readonly onOpenDirectory: () => void;
  readonly t: RoutinesWords;
}) {
  const inputId = useId();
  const [link, setLink] = useState("");
  const [pairing, setPairing] = useState(false);
  const [pairFailed, setPairFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const pair = async () => {
    const value = link.trim();
    if (!canEdit || pairing || !value) return;
    setPairing(true);
    setPairFailed(false);
    try {
      await onConnect(value);
      if (alive.current) setLink("");
    } catch {
      if (alive.current) setPairFailed(true);
    } finally {
      if (alive.current) setPairing(false);
    }
  };

  const revoked = connection.state === "revoked";
  return (
    <>
      {revoked ? (
        <div className={styles.alert} role="alert">
          {t("revokedBody")}
        </div>
      ) : null}
      <SectionBar title={t("pairTitle")} action={<DirectoryShortcut t={t} onOpen={onOpenDirectory} />} />
      <p className={styles.pairBody}>{t("pairBody")}</p>
      {canEdit ? (
        <>
          {pairFailed ? (
            <div className={styles.alert} role="alert">
              {t("pairFailed")}
            </div>
          ) : null}
          <div className={styles.pairField}>
            <label className={styles.pairLabel} htmlFor={inputId}>
              {t("pairingLink")}
            </label>
            <input
              id={inputId}
              className={styles.pairInput}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={link}
              disabled={pairing}
              onChange={(event) => {
                setLink(event.target.value);
                if (pairFailed) setPairFailed(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void pair();
                }
              }}
            />
            <small className={styles.small}>{t("pairingHint")}</small>
          </div>
          <div className={styles.actions}>
            <Button
              type="button"
              hierarchy="primary"
              disabled={pairing || !link.trim()}
              onClick={() => void pair()}
            >
              {t("pairAction")}
            </Button>
          </div>
        </>
      ) : (
        <div className={styles.note}>{t("pairViewerNote")}</div>
      )}
      <SectionBar title={t("connectionLabel")} />
      <div className={styles.list}>
        <InfoRow
          label={t("connectionStatus")}
          value={
            <StatusPill
              tone={revoked ? "bad" : "muted"}
              label={revoked ? t("statusRevoked") : t("statusUnpaired")}
              plain
            />
          }
        />
        {connection.consumerId ? (
          <ConsumerRow consumerId={connection.consumerId} hint={t("consumerIdRevokedHint")} t={t} />
        ) : connection.legacyConsumerId ? (
          <InfoRow
            label={t("legacyConsumerLabel")}
            description={
              <>
                <span className={`${styles.mono} ${styles.consumerId}`}>{connection.legacyConsumerId}</span>
                {t("legacyConsumerHint")}
              </>
            }
            value=""
          />
        ) : null}
      </div>
      {!revoked && connection.legacyConsumerId ? <div className={styles.note}>{t("legacyConsumerNote")}</div> : null}
    </>
  );
}

function TechView({ routine, t }: { readonly routine: Routine; readonly t: RoutinesWords }) {
  return (
    <>
      <div className={styles.note}>{routine.title}</div>
      <Group>
        <InfoRow
          label={t("consumerId")}
          description={<span className={styles.mono}>{routine.consumerId}</span>}
          value={<CopyButton aria-label={t("copyConsumerId")} copiedLabel={t("copied")} density="compact" value={routine.consumerId} />}
        />
        <InfoRow label={t("sourceId")} description={<span className={styles.mono}>{routine.sourceId}</span>} value="" />
        <InfoRow
          label={t("subscriptionId")}
          description={<span className={styles.mono}>{routine.subscriptionId}</span>}
          value=""
        />
        <InfoRow label={t("transport")} value={t("transportSse")} />
        <InfoRow
          label={t("eventFilters")}
          description={<span className={styles.mono}>{filterJson(routine)}</span>}
          value=""
        />
        <InfoRow
          label={t("excludedActorsFilter")}
          description={<span className={styles.mono}>{JSON.stringify(routine.excludeActors)}</span>}
          value=""
        />
        <InfoRow label={t("scopeMode")} description={<span className={styles.mono}>{routine.scopeMode}</span>} value="" />
      </Group>
      <div className={styles.note}>{t("copyHint")}</div>
    </>
  );
}

function LogView({
  routine,
  delivery,
  t,
  locale,
}: {
  readonly routine: Routine;
  readonly delivery: RoutineDelivery;
  readonly t: RoutinesWords;
  readonly locale?: string;
}) {
  const kind = deliveryKind(delivery);
  const failure =
    delivery.error !== undefined && delivery.error !== ""
      ? delivery.error
      : kind === "failed"
        ? delivery.maxAttempts > 0 && delivery.attempts >= delivery.maxAttempts
          ? t("failureExhausted")
          : t("deliveryFailed")
        : undefined;
  return (
    <>
      <div className={styles.note}>{routine.title}</div>
      <Group>
        <InfoRow
          label={friendlyType(delivery.type, t)}
          value={
            kind === "delivered" ? (
              t("delivered")
            ) : kind === "failed" ? (
              <span className={styles.bad}>{t("failed")}</span>
            ) : (
              deliveryStatusLabel(delivery, t)
            )
          }
        />
        <InfoRow label={t("eventType")} description={<span className={styles.mono}>{delivery.type}</span>} value="" />
        <InfoRow
          label={t("receivedAt")}
          value={<TimeText iso={delivery.receivedAt} t={t} locale={locale} missing={t("unknownTime")} />}
        />
        <InfoRow
          label={t("acknowledgedAt")}
          value={<TimeText iso={delivery.deliveredAt} t={t} locale={locale} missing={t("noConfirmation")} />}
        />
        <InfoRow
          label={t("attempts")}
          value={delivery.maxAttempts > 0 ? `${delivery.attempts} / ${delivery.maxAttempts}` : String(delivery.attempts)}
        />
        {failure !== undefined ? <InfoRow label={t("failureReason")} description={failure} value="" /> : null}
      </Group>
      <div className={styles.note}>{t("ackNote")}</div>
    </>
  );
}

function ConfirmView({
  routine,
  t,
  removing,
  pending,
  removeFailed,
  onConfirm,
  onCancel,
}: {
  readonly routine: Routine;
  readonly t: RoutinesWords;
  readonly removing: boolean;
  readonly pending: boolean;
  readonly removeFailed: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <>
      <div className={styles.note}>{t("confirmBody", routine.title)}</div>
      {removeFailed ? (
        <div className={styles.alert} role="alert">
          {t("removeFailed")}
        </div>
      ) : null}
      <Group>
        <ActionButton
          label={t("confirmRemove")}
          icon={<DeleteIcon aria-hidden="true" />}
          danger
          disabled={removing || pending}
          onClick={onConfirm}
        />
        <ActionButton label={t("cancel")} disabled={removing} onClick={onCancel} />
      </Group>
    </>
  );
}

function Header({
  title,
  t,
  back,
  onRefresh,
  refreshDisabled = false,
  stamp,
}: {
  readonly title: string;
  readonly t: RoutinesWords;
  readonly back?: () => void;
  readonly onRefresh?: () => void;
  readonly refreshDisabled?: boolean;
  readonly stamp?: string;
}) {
  return (
    <header className={styles.header}>
      {back ? (
        <IconButton
          className={styles.ico}
          density="compact"
          hierarchy="tertiary"
          aria-label={t("back")}
          title={t("back")}
          onClick={back}
        >
          <ArrowBackIcon aria-hidden="true" />
        </IconButton>
      ) : (
        <CloudSyncIcon aria-hidden="true" />
      )}
      <h1 className={styles.title}>{title}</h1>
      <span className={styles.spacer} />
      <span className={styles.stamp} role="status">
        {stamp}
      </span>
      <IconButton
        className={styles.ico}
        density="compact"
        hierarchy="tertiary"
        aria-label={t("refresh")}
        title={t("refresh")}
        disabled={refreshDisabled}
        onClick={onRefresh}
      >
        <RefreshIcon aria-hidden="true" />
      </IconButton>
    </header>
  );
}

function StatusPill({
  tone,
  label,
  plain = false,
}: {
  readonly tone: Tone;
  readonly label: string;
  /** Mark and text without the pill background, for status inside a list row. */
  readonly plain?: boolean;
}) {
  return (
    <span className={`${styles.status} ${styles[tone]}${plain ? ` ${styles.plain}` : ""}`} data-tone={tone}>
      <i className={styles.mark} aria-hidden="true">
        {tone === "ok" ? <CheckIcon /> : tone === "bad" ? <ErrorIcon /> : null}
      </i>
      {label}
    </span>
  );
}

function Group({ title, children }: { readonly title?: string; readonly children: ReactNode }) {
  return (
    <>
      {title ? <h2 className={styles.heading}>{title}</h2> : null}
      <div className={styles.list}>{children}</div>
    </>
  );
}

function InfoRow({
  leading,
  label,
  value,
  description,
  onClick,
  dataId,
}: {
  readonly leading?: ReactNode;
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly description?: ReactNode;
  readonly onClick?: () => void;
  readonly dataId?: string;
}) {
  const inner = (
    <>
      {leading}
      <span className={styles.body}>
        <span className={styles.bodyTitle}>{label}</span>
        {description !== undefined && description !== "" ? <small className={styles.small}>{description}</small> : null}
      </span>
      <span className={styles.value}>{value}</span>
      {onClick ? <ChevronRightIcon aria-hidden="true" /> : null}
    </>
  );
  return (
    <div className={styles.item}>
      {onClick ? (
        <button
          type="button"
          className={`${styles.row} ${styles.rowButton}`}
          onClick={onClick}
          data-delivery={dataId}
        >
          {inner}
        </button>
      ) : (
        <div className={styles.row}>{inner}</div>
      )}
    </div>
  );
}

function ActionButton({
  label,
  icon,
  danger = false,
  disabled = false,
  onClick,
}: {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onClick?: () => void;
}) {
  return (
    <div className={styles.item}>
      <Button
        type="button"
        className={styles.actionButton}
        hierarchy="tertiary"
        semantic={danger ? "negative" : "neutral"}
        density="compact"
        disabled={disabled}
        iconStart={icon}
        onClick={onClick}
      >
        {label}
      </Button>
    </div>
  );
}

function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (next: boolean) => void;
}) {
  return (
    <Switch.Root
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onCheckedChange={(next) => {
        if (!disabled) onChange(next);
      }}
    >
      <Switch.Thumb />
    </Switch.Root>
  );
}

function AgeText({
  iso,
  t,
  locale,
  missing,
}: {
  readonly iso: string | undefined;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly missing: string;
}) {
  const date = parseTime(iso);
  if (date === undefined || iso === undefined) return <>{missing}</>;
  return (
    <time className={styles.time} dateTime={iso} title={fullTime(date, locale)}>
      {relativeAge(date, t, locale)}
    </time>
  );
}

function TimeText({
  iso,
  t,
  locale,
  missing,
}: {
  readonly iso: string | undefined;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly missing: string;
}) {
  const date = parseTime(iso);
  if (date === undefined || iso === undefined) return <>{missing}</>;
  return (
    <time className={styles.time} dateTime={iso} title={fullTime(date, locale)}>
      {clockTime(date, locale)}
    </time>
  );
}

function parseTime(iso: string | undefined): Date | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function clockNow(locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(
    new Date(),
  );
}

function fullTime(date: Date, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(date);
}

function clockTime(date: Date, locale: string | undefined): string {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return new Intl.DateTimeFormat(
    locale,
    sameDay
      ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }
      : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" },
  ).format(date);
}

function relativeAge(date: Date, t: RoutinesWords, locale: string | undefined): string {
  const ms = Date.now() - date.getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return t("justNow");
  if (ms < 3_600_000) return t("minutesAgo", Math.max(1, Math.floor(ms / 60_000)));
  if (ms < 86_400_000) return t("hoursAgo", Math.floor(ms / 3_600_000));
  if (ms < 7 * 86_400_000) return t("daysAgo", Math.floor(ms / 86_400_000));
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
}

function deliveryAgeText(delivery: RoutineDelivery, t: RoutinesWords, locale?: string): string {
  const date = parseTime(delivery.deliveredAt) ?? parseTime(delivery.receivedAt);
  if (date === undefined) return t("noDeliveryAge");
  const age = relativeAge(date, t, locale);
  return delivery.deliveredAt ? t("ageDelivered", age) : t("ageReceived", age);
}

function deliveryAge(routine: Routine, t: RoutinesWords, locale?: string): string {
  const delivered = parseTime(routine.lastDeliveredAt);
  if (delivered !== undefined) return t("ageDelivered", relativeAge(delivered, t, locale));
  const received = parseTime(routine.lastReceivedAt);
  if (received !== undefined) return t("ageReceived", relativeAge(received, t, locale));
  return t("noDeliveryAge");
}

function pollLabel(seconds: number, t: RoutinesWords): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return t("pollEveryHours", seconds / 3600);
  if (seconds >= 60 && seconds % 60 === 0) return t("pollEveryMinutes", seconds / 60);
  return t("pollEverySeconds", seconds);
}

function triggerLabel(routine: Routine, t: RoutinesWords): string {
  if (routine.kind === "github") return t("triggerGithub");
  if (routine.kind === "webhook") return t("triggerWebhook");
  return routine.intervalSeconds !== undefined && routine.intervalSeconds > 0
    ? pollLabel(routine.intervalSeconds, t)
    : t("triggerWatcher");
}

function friendlyType(type: string, t: RoutinesWords, scopeMode?: string): string {
  switch (type) {
    case "github.issue.opened":
      return t("typeIssueOpened");
    case "github.issue.closed":
      return t("typeIssueClosed");
    case "github.pull_request.*":
      return scopeMode === "current" ? t("typePullRequestAll") : type;
    case "github.pull_request.opened":
      return t("typePullRequestOpened");
    case "github.pull_request.closed":
      return t("typePullRequestClosed");
    case "github.workflow_run.completed":
      return t("typeWorkflowCompleted");
    case "github.release.published":
      return t("typeReleasePublished");
    case "deploy.succeeded":
      return t("typeDeploySucceeded");
    default:
      return type || t("eventTypeFallback");
  }
}

function typeSummary(routine: Routine, t: RoutinesWords): string {
  const types =
    routine.rules.length > 0
      ? t("rulesSummary", routine.rules.length)
      : routine.types.length > 0
        ? routine.types.map((type) => friendlyType(type, t, routine.scopeMode)).join(" · ")
        : "";
  const parts = [
    types,
    ...(routine.rules.length === 0 && routine.conditions.length > 0 ? [t("conditionCount", routine.conditions.length)] : []),
  ].filter((part) => part !== "");
  if (parts.length === 0) parts.push(t("allEventsInScope"));
  const summary = parts.join(" · ");
  if (routine.kind === "watcher" && routine.intervalSeconds !== undefined && routine.intervalSeconds > 0) {
    return `${summary} · ${pollLabel(routine.intervalSeconds, t)}`;
  }
  return routine.kind === "webhook" ? `${t("triggerWebhook")} · ${summary}` : summary;
}

function streamInfo(stream: RoutineStream, t: RoutinesWords): Health {
  switch (stream) {
    case "connected":
      return { tone: "ok", label: t("streamConnected") };
    case "reconnecting":
      return { tone: "warn", label: t("streamReconnecting") };
    case "disconnected":
      return { tone: "bad", label: t("streamDisconnected") };
    case "connecting":
      return { tone: "warn", label: t("streamConnecting") };
    case "unknown":
      return { tone: "muted", label: t("streamUnknown") };
  }
}

function normalized(value: string): string {
  return value.trim().toLowerCase();
}

function isActiveStatus(value: string): boolean {
  return ["active", "enabled", "ok", "healthy", "running"].includes(normalized(value));
}

function healthInfo(routine: Routine, stream: RoutineStream, t: RoutinesWords): Health {
  if (!routine.enabled) return { tone: "muted", label: t("healthPaused") };
  if (stream === "reconnecting") return { tone: "warn", label: t("streamReconnecting") };
  if (stream === "disconnected") return { tone: "bad", label: t("streamDisconnected") };
  if (stream === "connecting") return { tone: "warn", label: t("streamConnecting") };
  if (stream === "unknown") return { tone: "muted", label: t("streamUnknown") };
  if (routine.failed) return { tone: "bad", label: t("healthFailed") };
  const source = normalized(routine.sourceStatus);
  if (source === "paused") return { tone: "muted", label: t("healthSourcePaused") };
  if (["disabled", "inactive", "archived"].includes(source)) return { tone: "warn", label: t("healthSourceInactive") };
  if (!isActiveStatus(routine.sourceStatus)) return { tone: "muted", label: t("healthSourceUnknown") };
  const consumer = normalized(routine.consumerStatus);
  if (consumer === "paused") return { tone: "warn", label: t("healthConsumerUnavailable") };
  if (["disabled", "inactive", "revoked", "error", "failed"].includes(consumer)) {
    return { tone: "bad", label: t("healthConsumerUnavailable") };
  }
  if (!isActiveStatus(routine.consumerStatus)) return { tone: "muted", label: t("healthConsumerUnknown") };
  return { tone: "ok", label: t("healthListening") };
}

function genericStatus(value: string, t: RoutinesWords): string {
  const status = normalized(value);
  if (status === "active" || status === "enabled" || status === "ok" || status === "healthy" || status === "running") {
    return t("statusNormal");
  }
  if (status === "paused") return t("statusPaused");
  if (status === "disabled") return t("statusDisabled");
  if (status === "inactive") return t("statusInactive");
  if (status === "revoked") return t("statusRevoked");
  if (status === "error" || status === "failed" || status === "failure") return t("statusError");
  if (status === "archived") return t("statusArchived");
  if (!status) return t("unknown");
  return value.trim();
}

function sourceStatusText(value: string, t: RoutinesWords): string {
  if (isActiveStatus(value)) return t("statusNormal");
  return genericStatus(value, t);
}

function consumerStatusText(value: string, t: RoutinesWords): string {
  if (isActiveStatus(value)) return t("statusAvailable");
  return genericStatus(value, t);
}

function deliveryKind(delivery: RoutineDelivery): "delivered" | "failed" | "pending" {
  const status = normalized(delivery.status);
  if (["dead_letter", "failed", "expired", "dead"].includes(status)) return "failed";
  if (delivery.error && !delivery.deliveredAt && delivery.maxAttempts > 0 && delivery.attempts >= delivery.maxAttempts) {
    return "failed";
  }
  if (["acknowledged", "ack", "acked", "delivered", "completed", "success"].includes(status) || delivery.deliveredAt) {
    return "delivered";
  }
  if (delivery.maxAttempts > 0 && delivery.attempts >= delivery.maxAttempts && !delivery.deliveredAt) return "failed";
  return "pending";
}

function deliveryStatusLabel(delivery: RoutineDelivery, t: RoutinesWords): string {
  const status = normalized(delivery.status);
  if (status === "retry") return t("deliveryRetry");
  if (status === "pending") return t("deliveryPending");
  if (status === "leased") return t("deliveryLeased");
  if (["acknowledged", "ack", "acked", "delivered", "completed", "success"].includes(status)) return t("delivered");
  if (["dead_letter", "failed", "expired", "dead"].includes(status)) return t("failed");
  return delivery.status || t("unknown");
}

function deliveryDescription(delivery: RoutineDelivery, t: RoutinesWords): string {
  const kind = deliveryKind(delivery);
  if (kind === "delivered") return t("deliveryReceived");
  if (kind === "failed") {
    return delivery.maxAttempts > 0 && delivery.attempts >= delivery.maxAttempts
      ? t("deliveryFailedStopped")
      : t("deliveryFailed");
  }
  const status = normalized(delivery.status);
  if (status === "retry") {
    return delivery.maxAttempts > 0
      ? `${t("deliveryRetry")} · ${t("deliveryAttempts", delivery.attempts, delivery.maxAttempts)}`
      : t("deliveryRetry");
  }
  if (status === "leased") return t("deliveryLeased");
  if (status === "pending") return t("deliveryPending");
  return delivery.status || t("deliveryPending");
}
