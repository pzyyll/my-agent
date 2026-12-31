export function formatTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

export function formatVersionLabel(version?: string | null): string {
  const value = version?.trim();
  if (!value) return "—";
  return /^\d/.test(value) ? `v${value}` : value;
}

export function splitCSV(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export type BatchReplayResult = {
  succeeded: string[];
  failed: Array<{ id: string; error: string }>;
};

export async function runBatchReplay(
  ids: string[],
  replayFn: (id: string) => Promise<unknown>,
): Promise<BatchReplayResult> {
  const result: BatchReplayResult = { succeeded: [], failed: [] };
  for (const id of ids) {
    try {
      await replayFn(id);
      result.succeeded.push(id);
    } catch (err) {
      result.failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
