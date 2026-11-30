export type DailyTotal = { meckEmp: string; date: string; hours: number };

// Meckano users whose calculated hours exceed what their punches explain.
// Only these can have manual reports that the punch feed leaves out.
export function manualReportCandidates(
  reportHours: Map<string, number>,
  punchHours: Map<string, number>,
  toleranceHours = 0.5,
): Set<string> {
  const out = new Set<string>();
  for (const [meckEmp, hours] of reportHours) {
    if (hours > 0 && hours - (punchHours.get(meckEmp) ?? 0) > toleranceHours) out.add(meckEmp);
  }
  return out;
}

// A day counts as a manual report only when Meckano has hours for it and no
// punch at all, so punch-based days are never overridden or counted twice.
export function manualReportDays(totals: DailyTotal[], punchDays: Set<string>): DailyTotal[] {
  return totals.filter((t) =>
    Number.isFinite(t.hours) && t.hours > 0 && t.hours <= 24 && !punchDays.has(`${t.meckEmp}|${t.date}`)
  );
}

export function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}
