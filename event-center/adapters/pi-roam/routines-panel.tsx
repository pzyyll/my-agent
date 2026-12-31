// Session Routines panel: the current session's Event Center subscriptions, transport health, delivery history,
// source checks and per-subscription controls. The view only shows states the server reported; writes update the
// confirmed state after the server accepts them, and unknown states stay explicitly unknown.
import { Button, ButtonLink, IconButton, Switch } from "@earendil-works/elanor-react";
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
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { messages, type RoutinesWords } from "./messages.ts";
import {
  EventCenterRoutines,
  type Routine,
  type RoutineCheck,
  type RoutineCondition,
  type RoutineDelivery,
  type RoutineDetail,
  type RoutineDirectory,
  type RoutineRule,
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

/** What the view needs from the session-scoped remote. Each call answers with the server's confirmed state or throws. */
export type RoutinesSource = {
  list(): Promise<RoutineSnapshot>;
  directory(): Promise<RoutineDirectory>;
  detail(subscriptionId: string): Promise<RoutineDetail>;
  check(subscriptionId: string): Promise<RoutineCheck>;
  setEnabled(subscriptionId: string, enabled: boolean): Promise<unknown>;
  remove(subscriptionId: string): Promise<unknown>;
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
      check: async (subscriptionId) =>
        unwrap(await latest.current.overlap((ctx) => routines.check({ subscriptionId }, ctx))),
      setEnabled: async (subscriptionId, enabled) =>
        unwrap(await latest.current.overlap((ctx) => routines.setEnabled({ subscriptionId, enabled }, ctx))),
      remove: async (subscriptionId) =>
        unwrap(await latest.current.overlap((ctx) => routines.remove({ subscriptionId }, ctx))),
    }),
    [routines],
  );
  return <RoutinesView source={source} currentSession={session} liveStream={liveStream} t={t} locale={locale} />;
}

/** The props-driven Routines view: list, detail, check, deliveries, technical IDs and removal confirmation. */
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
  const [checkPending, setCheckPending] = useState(false);
  const [checkResult, setCheckResult] = useState<RoutineCheck | undefined>();
  const [checkFailed, setCheckFailed] = useState(false);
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
  const checkSeq = useRef(0);
  const checkPendingRef = useRef(false);
  const refreshingRef = useRef(false);
  const removingRef = useRef(false);
  const pendingEnabled = useRef(new Set<string>());
  const writeVersion = useRef(0);
  const confirmedEnabled = useRef(new Map<string, { enabled: boolean; version: number }>());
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
    return write && write.version > started ? { ...item, enabled: write.enabled } : item;
  };

  const readDetail = async (id: string): Promise<RoutineDetail> => {
    const started = writeVersion.current;
    const next = await source.detail(id);
    return { ...next, routine: reconcile(next.routine, started) };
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
    checkSeq.current++;
    checkPendingRef.current = false;
    setCheckPending(false);
    navigate({ kind: "detail", subscriptionId });
    setDetail(undefined);
    setDetailFailed(false);
    setDetailLoading(true);
    setCheckResult(undefined);
    setCheckFailed(false);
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
    checkSeq.current++;
    checkPendingRef.current = false;
    setCheckPending(false);
    navigate({ kind: "list" });
    setDetail(undefined);
    setDetailLoading(false);
    setDetailFailed(false);
    setCheckResult(undefined);
    setCheckFailed(false);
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

  const runCheck = async (subscriptionId: string) => {
    if (checkPendingRef.current) return;
    checkPendingRef.current = true;
    const seq = ++checkSeq.current;
    setCheckPending(true);
    setCheckFailed(false);
    try {
      const result = await source.check(subscriptionId);
      if (!alive.current || checkSeq.current !== seq) return;
      setCheckResult(result);
      setCheckFailed(false);
    } catch {
      if (!alive.current || checkSeq.current !== seq) return;
      setCheckResult(undefined);
      setCheckFailed(true);
    } finally {
      if (checkSeq.current === seq) {
        checkPendingRef.current = false;
        if (alive.current) setCheckPending(false);
      }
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
      setSnapshot((before) =>
        before ? { ...before, items: before.items.filter((item) => item.subscriptionId !== subscriptionId) } : before,
      );
      detailSeq.current++;
      checkSeq.current++;
      checkPendingRef.current = false;
      viewSeq.current++;
      setDetail(undefined);
      setDetailLoading(false);
      setDetailFailed(false);
      setCheckPending(false);
      setCheckResult(undefined);
      setCheckFailed(false);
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

  const items = snapshot?.items ?? [];
  const showsStream = view.kind === "list" && items.length > 0 && snapshot !== undefined;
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
    content = (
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
          deliveries={detail.deliveries}
          stream={stream}
          canEdit={snapshot?.canEdit ?? false}
          pending={pendingIds.has(routine.subscriptionId)}
          t={t}
          locale={locale}
          onToggle={changeEnabled}
          onCheck={() => void runCheck(routine.subscriptionId)}
          checkPending={checkPending}
          checkResult={checkResult}
          checkFailed={checkFailed}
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
          status={showsStream ? streamInfo(stream, t) : undefined}
        />
        <div className={styles.content}>
          {stamp ? (
            <div className={styles.note} role="status">
              {stamp.kind === "removed" ? t("removed") : t("refreshedAt", stamp.time)}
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
  readonly snapshot: RoutineSnapshot | undefined;
  readonly stream: RoutineStream;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly pendingIds: ReadonlySet<string>;
  readonly onOpen: (subscriptionId: string) => void | Promise<void>;
  readonly onToggle: (subscriptionId: string, enabled: boolean) => Promise<WriteResult>;
  readonly onOpenDirectory: () => void;
}) {
  if (!snapshot) return null;
  if (!snapshot.configured) {
    return (
      <div className={styles.empty}>
        <CloudSyncIcon aria-hidden="true" />
        <b>{t("setupTitle")}</b>
        <p>{t("setupBody")}</p>
      </div>
    );
  }
  if (snapshot.items.length === 0) {
    return (
      <>
        <DirectoryShortcut t={t} onOpen={onOpenDirectory} />
        <div className={`${styles.empty} ${styles.emptyWithShortcut}`}>
          <CloudSyncIcon aria-hidden="true" />
          <b>{t("emptyTitle")}</b>
          <p>{t("emptyBody")}</p>
        </div>
      </>
    );
  }
  const enabled = snapshot.items.filter((routine) => routine.enabled).length;
  const failed = snapshot.items.filter((routine) => routine.failed);
  return (
    <>
      <DirectoryShortcut t={t} onOpen={onOpenDirectory} />
      {stream === "reconnecting" ? <div className={styles.note}>{t("streamReconnectingNote")}</div> : null}
      {stream === "disconnected" ? (
        <div className={styles.alert} role="alert">
          {t("streamDisconnectedAlert")}
        </div>
      ) : null}
      {stream === "unknown" ? <div className={styles.note}>{t("streamUnknownNote")}</div> : null}
      <div className={styles.summary}>
        <b>{t("summaryCurrent")}</b>
        <span className={styles.count}>{snapshot.items.length}</span>
        <span className={styles.spacer} />
        <span>{t("summaryCounts", enabled, snapshot.items.length - enabled)}</span>
      </div>
      <section className={styles.lane}>
        {snapshot.items.map((routine) => (
          <RoutineCard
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
      </section>
      {failed.length > 0 ? (
        <Group title={t("attention")}>
          {failed.map((routine) => (
            <InfoRow
              key={routine.subscriptionId}
              leading={<WarningIcon aria-hidden="true" />}
              label={routine.name}
              value={t("viewAction")}
              description={t("attentionFailed")}
              onClick={() => void onOpen(routine.subscriptionId)}
            />
          ))}
        </Group>
      ) : null}
      <div className={styles.note}>{t("listSwitchNote")}</div>
    </>
  );
}

function DirectoryShortcut({ t, onOpen }: { readonly t: RoutinesWords; readonly onOpen: () => void }) {
  return (
    <div className={styles.directoryShortcut}>
      <Button
        type="button"
        className={styles.directoryEntry}
        hierarchy="secondary"
        density="compact"
        iconStart={<ChatBubbleIcon aria-hidden="true" />}
        iconEnd={<ChevronRightIcon aria-hidden="true" />}
        onClick={onOpen}
      >
        {t("directoryEntry")}
        <span className={styles.spacer} />
      </Button>
    </div>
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

  if (!directory.configured) {
    return (
      <div className={styles.empty}>
        <CloudSyncIcon aria-hidden="true" />
        <b>{t("setupTitle")}</b>
        <p>{t("setupBody")}</p>
      </div>
    );
  }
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

function RoutineCard({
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
    <article className={styles.card} data-routine={routine.subscriptionId}>
      <button type="button" className={styles.entry} onClick={onOpen}>
        <span className={styles.line}>
          {routine.kind === "github" ? (
            <CodeIcon aria-hidden="true" />
          ) : routine.kind === "watcher" ? (
            <HistoryIcon aria-hidden="true" />
          ) : (
            <LinkIcon aria-hidden="true" />
          )}
          <b>{routine.name}</b>
        </span>
        <span className={styles.preview}>{typeSummary(routine, t)}</span>
        <span className={styles.meta}>
          <StatusPill tone={health.tone} label={health.label} />
          <span className={styles.age}>{age}</span>
          <ChevronRightIcon aria-hidden="true" />
        </span>
      </button>
      <div className={styles.slot}>
        <ToggleSwitch
          checked={routine.enabled}
          disabled={!canEdit || pending}
          label={t("enableRoutine", routine.name)}
          onChange={(next) => void toggle(next)}
        />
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
  deliveries,
  stream,
  canEdit,
  pending,
  t,
  locale,
  onToggle,
  onCheck,
  checkPending,
  checkResult,
  checkFailed,
  onOpenLog,
  onTech,
  onRemove,
}: {
  readonly routine: Routine;
  readonly deliveries: readonly RoutineDelivery[];
  readonly stream: RoutineStream;
  readonly canEdit: boolean;
  readonly pending: boolean;
  readonly t: RoutinesWords;
  readonly locale?: string;
  readonly onToggle: (subscriptionId: string, enabled: boolean) => Promise<WriteResult>;
  readonly onCheck: () => void;
  readonly checkPending: boolean;
  readonly checkResult: RoutineCheck | undefined;
  readonly checkFailed: boolean;
  readonly onOpenLog: (deliveryId: string) => void;
  readonly onTech: () => void;
  readonly onRemove: () => void;
}) {
  const health = healthInfo(routine, stream, t);
  const check = checkInfo(checkResult, t);
  let feedback: string | undefined;
  if (checkFailed) feedback = t("checkFailed");
  else if (checkResult) {
    const base =
      checkResult.status === "verified"
        ? t("checkVerified")
        : checkResult.status === "inactive"
          ? t("checkInactive")
          : checkResult.status === "missing"
            ? t("checkMissing")
            : t("checkUnknown");
    feedback = checkResult.status === "verified" && routine.failed ? `${base} ${t("checkHistoryKept")}` : base;
  }
  const streamLabel = streamInfo(stream, t);
  return (
    <>
      <div className={styles.detailTitle}>{routine.name}</div>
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
          <Group title={t("sessionSubscriptions")}>
            {routine.rules.length > 0 ? (
              routine.rules.map((rule, index) => (
                <RuleRows
                  key={index}
                  rule={rule}
                  index={index}
                  total={routine.rules.length}
                  routine={routine}
                  t={t}
                />
              ))
            ) : routine.types.length > 0 ? (
              routine.types.map((type) => (
                <InfoRow
                  key={type}
                  label={friendlyType(type, t, routine.scopeMode)}
                  description={<span className={styles.mono}>{type}</span>}
                  value=""
                />
              ))
            ) : routine.conditions.length === 0 ? (
              <InfoRow label={t("allEventsInScope")} value="" />
            ) : null}
            {routine.rules.length === 0
              ? routine.conditions.map((condition, index) => <ConditionRow key={index} condition={condition} />)
              : null}
            <InfoRow
              label={t("excludedActors")}
              value={routine.excludeActors.length > 0 ? routine.excludeActors.join(", ") : t("noneValue")}
            />
          </Group>
        </div>
        <aside className={styles.detailGridAside}>
          <Group title={t("diagnostics")}>
            {routine.kind === "github" ? (
              <InfoRow label={t("githubWebhook")} value={check.value} description={check.description} />
            ) : null}
            <InfoRow label={t("sourceLabel")} value={sourceStatusText(routine.sourceStatus, t)} />
            <InfoRow label={t("subscriptionLabel")} value={routine.enabled ? t("enabled") : t("paused")} />
            <InfoRow label={t("consumerLabel")} value={consumerStatusText(routine.consumerStatus, t)} />
            <InfoRow label={t("streamLabel")} value={<StatusPill tone={streamLabel.tone} label={streamLabel.label} />} />
            <ActionButton
              label={t("check")}
              icon={<RefreshIcon aria-hidden="true" />}
              onClick={onCheck}
              disabled={checkPending}
            />
          </Group>
          {feedback ? (
            <div className={styles.note} role={checkFailed ? "alert" : "status"}>
              {feedback}
            </div>
          ) : null}
        </aside>
      </div>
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

function RuleRows({
  rule,
  index,
  total,
  routine,
  t,
}: {
  readonly rule: RoutineRule;
  readonly index: number;
  readonly total: number;
  readonly routine: Routine;
  readonly t: RoutinesWords;
}) {
  return (
    <Fragment>
      <InfoRow label={t("ruleGroup", index + 1, total)} description={t("ruleGroupHint")} value="" />
      {rule.types.length > 0 ? (
        rule.types.map((type, typeIndex) => (
          <InfoRow
            key={typeIndex}
            label={friendlyType(type, t, routine.scopeMode)}
            description={<span className={styles.mono}>{type}</span>}
            value=""
          />
        ))
      ) : (
        <InfoRow label={t("unconfiguredTypes")} value="" />
      )}
      {rule.conditions.map((condition, conditionIndex) => (
        <ConditionRow key={conditionIndex} condition={condition} />
      ))}
    </Fragment>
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
          label={t("enableRoutine", routine.name)}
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

function TechView({ routine, t }: { readonly routine: Routine; readonly t: RoutinesWords }) {
  return (
    <>
      <div className={styles.note}>{routine.name}</div>
      <Group>
        <InfoRow
          label={t("consumerId")}
          description={<span className={styles.mono}>{routine.consumerId}</span>}
          value=""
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
      <div className={styles.note}>{routine.name}</div>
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
      <div className={styles.note}>{t("confirmBody", routine.name)}</div>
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
  status,
}: {
  readonly title: string;
  readonly t: RoutinesWords;
  readonly back?: () => void;
  readonly onRefresh?: () => void;
  readonly refreshDisabled?: boolean;
  readonly status?: Health;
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
      {status ? <StatusPill tone={status.tone} label={status.label} /> : null}
      <span className={styles.spacer} />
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

function StatusPill({ tone, label }: { readonly tone: Tone; readonly label: string }) {
  return (
    <span className={`${styles.status} ${styles[tone]}`} data-tone={tone}>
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
      ? t("ruleGroupsSummary", routine.rules.length)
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

function checkInfo(result: RoutineCheck | undefined, t: RoutinesWords): { value: string; description: string } {
  if (!result) return { value: t("unverified"), description: t("unverifiedHint") };
  switch (result.status) {
    case "verified":
      return {
        value: t("verified"),
        description: result.events.length > 0 ? t("registeredEvents", result.events.join(", ")) : t("verifiedNoEvents"),
      };
    case "inactive":
      return { value: t("inactive"), description: t("inactiveGitHubHint") };
    case "missing":
      return { value: t("missing"), description: t("missingGitHubHint") };
    case "unknown":
      return { value: t("unknown"), description: t("unknownGitHubHint") };
  }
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
