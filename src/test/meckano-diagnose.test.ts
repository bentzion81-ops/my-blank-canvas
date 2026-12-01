import { describe, expect, it } from "vitest";
import { compactMetadata, summarizeSyncLogs, type SyncLogRow } from "../../supabase/functions/meckano-diagnose/context";

const row = (p: Partial<SyncLogRow>): SyncLogRow => ({
  started_at: "2026-11-30T10:00:00Z",
  finished_at: "2026-11-30T10:00:05Z",
  sync_type: "attendance",
  trigger_kind: "manual",
  status: "success",
  records_count: 0,
  error_message: null,
  metadata: {},
  ...p,
});

describe("Meckano diagnosis context", () => {
  it("never sends the sample Meckano user (personal details) to the model", () => {
    const meta = compactMetadata({ fetched: 126, sample_user: { phone: "0559448410" }, manual_failed_days: ["a", "b"] });
    expect(meta).toEqual({ fetched: 126, manual_failed_days_count: 2 });
    expect(JSON.stringify(meta)).not.toContain("0559448410");
  });

  it("reports no scheduled run when every run in the period was manual", () => {
    const s = summarizeSyncLogs([row({}), row({ started_at: "2026-11-29T10:00:00Z", status: "error", error_message: "401" })]);
    expect(s.last_scheduled_run_at).toBeNull();
    expect(s.last_manual_run_at).toBe("2026-11-30T10:00:00Z");
    expect(s.recent_errors).toHaveLength(1);
  });

  it("reports the latest scheduled run and counts runs by type, trigger and status", () => {
    const s = summarizeSyncLogs([
      row({ trigger_kind: "cron", started_at: "2026-11-28T06:30:00Z" }),
      row({ trigger_kind: "cron", started_at: "2026-11-30T06:30:00Z" }),
      row({}),
    ]);
    expect(s.last_scheduled_run_at).toBe("2026-11-30T06:30:00Z");
    expect(s.totals).toContainEqual({ sync_type: "attendance", trigger_kind: "cron", status: "success", count: 2 });
  });
});
