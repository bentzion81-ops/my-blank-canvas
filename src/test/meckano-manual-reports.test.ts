import { describe, expect, it } from "vitest";
import {
  daysBetween, manualReportCandidates, manualReportDays,
} from "../../supabase/functions/meckano-sync/manual-reports";

describe("Meckano manual reports", () => {
  it("picks up an employee whose hours exist in Meckano without any punch", () => {
    const candidates = manualReportCandidates(new Map([["740106", 178.5], ["666667", 120]]), new Map([["666667", 120]]));
    expect([...candidates]).toEqual(["740106"]);
  });
  it("adds manual days and leaves days that have punches untouched", () => {
    const days = manualReportDays([
      { meckEmp: "740106", date: "2026-11-09", hours: 9 },
      { meckEmp: "740106", date: "2026-11-10", hours: 14 },
      { meckEmp: "740106", date: "2026-11-13", hours: 0 },
    ], new Set(["740106|2026-11-10"]));
    expect(days).toEqual([{ meckEmp: "740106", date: "2026-11-09", hours: 9 }]);
  });
  it("lists every calendar day in the range", () => {
    expect(daysBetween("2026-11-29", "2026-12-01")).toEqual(["2026-11-29", "2026-11-30", "2026-12-01"]);
  });
});
