// Pure helpers that shrink sync history into what the diagnosis model needs.
// No Deno or npm imports here, so the app's tests can import this file.

export type SyncLogRow = {
  started_at: string;
  finished_at: string | null;
  sync_type: string;
  trigger_kind: string;
  status: string;
  records_count: number | null;
  error_message: string | null;
  metadata: unknown;
};

type Primitive = string | number | boolean | null;

// Keeps counters and short notes; drops nested objects such as the sample
// Meckano user, which carries phone numbers and is useless for diagnosis.
export function compactMetadata(metadata: unknown): Record<string, Primitive> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  const out: Record<string, Primitive> = {};
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    if (value === null) out[key] = null;
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value.slice(0, 200);
    else if (Array.isArray(value)) out[`${key}_count`] = value.length;
  }
  return out;
}

export function summarizeSyncLogs(rows: SyncLogRow[], recentLimit = 25) {
  const sorted = [...rows].sort((a, b) => b.started_at.localeCompare(a.started_at));
  const totals = new Map<string, { sync_type: string; trigger_kind: string; status: string; count: number }>();
  for (const r of sorted) {
    const key = `${r.sync_type}|${r.trigger_kind}|${r.status}`;
    const t = totals.get(key) ?? { sync_type: r.sync_type, trigger_kind: r.trigger_kind, status: r.status, count: 0 };
    t.count += 1;
    totals.set(key, t);
  }
  const compact = (r: SyncLogRow) => ({
    started_at: r.started_at,
    finished_at: r.finished_at,
    sync_type: r.sync_type,
    trigger_kind: r.trigger_kind,
    status: r.status,
    records_count: r.records_count ?? 0,
    error_message: r.error_message ? r.error_message.slice(0, 500) : null,
    metadata: compactMetadata(r.metadata),
  });
  return {
    total_runs: sorted.length,
    totals: [...totals.values()],
    last_scheduled_run_at: sorted.find((r) => r.trigger_kind === "cron")?.started_at ?? null,
    last_manual_run_at: sorted.find((r) => r.trigger_kind !== "cron")?.started_at ?? null,
    stuck_running: sorted.filter((r) => r.status === "running" && !r.finished_at).length,
    recent_errors: sorted.filter((r) => r.status === "error").slice(0, 10).map(compact),
    recent_runs: sorted.slice(0, recentLimit).map(compact),
  };
}
