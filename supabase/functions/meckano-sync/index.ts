// Meckano sync edge function
// Actions: discover | probe_path | sync_departments | sync_employees | sync_attendance | sync_all
// Auth: logged-in user (JWT) OR cron header `x-cron-secret: <SERVICE_ROLE_KEY>`

import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { aggregateDailyShifts } from "./shift-segments.ts";
import { departmentLinkAction } from "./department-links.ts";
import { type DailyTotal, daysBetween, manualReportCandidates, manualReportDays } from "./manual-reports.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Meckano supports two API surfaces:
//   - Legacy REST (key header): https://app.meckano.co.il/rest    — used for /users, /departments
//   - Documented API (Basic Auth):  https://app.meckano.co.il/api.php  — used for /attendance
const MECKANO_REST_BASE = "https://app.meckano.co.il/rest";
const MECKANO_API_BASE = "https://app.meckano.co.il/api.php";
const MECKANO_KEY = Deno.env.get("MECKANO_API_KEY") ?? "";
const MECKANO_USERNAME = Deno.env.get("MECKANO_USERNAME") ?? "";
const MECKANO_PASSWORD = Deno.env.get("MECKANO_PASSWORD") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

function basicAuthHeader() {
  return "Basic " + btoa(`${MECKANO_USERNAME}:${MECKANO_PASSWORD}`);
}

function jres(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Legacy REST fetch (uses MECKANO_API_KEY in `key` header)
async function meckanoFetch(path: string, init: RequestInit = {}) {
  const res = await fetch(`${MECKANO_REST_BASE}${path}`, {
    ...init,
    headers: {
      "key": MECKANO_KEY,
      "Content-Type": "application/json",
      "Accept": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, ok: res.ok, data, raw: text };
}

// Documented API fetch (uses Basic Auth — username/password)
async function meckanoApiFetch(path: string, init: RequestInit = {}) {
  const res = await fetch(`${MECKANO_API_BASE}${path}`, {
    ...init,
    headers: {
      "Authorization": basicAuthHeader(),
      "Content-Type": "application/json",
      "Accept": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, ok: res.ok, data, raw: text };
}

async function startLog(syncType: string, isCron: boolean, userId: string | null, metadata: any = {}) {
  const { data } = await admin.from("sync_logs").insert({
    sync_type: syncType,
    status: "running",
    triggered_by: userId,
    trigger_kind: isCron ? "cron" : "manual",
    metadata,
  }).select("id").single();
  return data?.id as string | undefined;
}
async function endLog(id: string | undefined, patch: any) {
  if (!id) return;
  await admin.from("sync_logs").update({ ...patch, finished_at: new Date().toISOString() }).eq("id", id);
}

// ---------- DEPARTMENTS → CLIENTS (create-only) ----------
async function syncDepartments(isCron: boolean, userId: string | null) {
  const logId = await startLog("departments", isCron, userId);
  try {
    const attempts = ["/departments", "/department", "/groups", "/userGroups"];
    let list: any[] | null = null;
    let usedPath: string | null = null;
    const errors: any[] = [];
    for (const p of attempts) {
      const r = await meckanoFetch(p);
      if (r.ok) {
        const arr = Array.isArray(r.data)
          ? r.data
          : (r.data as any)?.data ?? (r.data as any)?.departments ?? [];
        if (Array.isArray(arr)) { list = arr; usedPath = p; break; }
      }
      errors.push({ path: p, status: r.status, body: r.raw.slice(0, 200) });
    }
    if (!list) {
      await endLog(logId, { status: "error", error_message: "No departments endpoint matched", metadata: { attempts: errors } });
      return { ok: false, error: "No departments endpoint matched", attempts: errors };
    }

    const { data: existing } = await admin.from("clients").select("id, name, company_id");
    const byName = new Map((existing ?? []).map((c: any) => [String(c.name).trim().toLowerCase(), c]));
    const byCompanyId = new Map((existing ?? []).filter((c: any) => c.company_id).map((c: any) => [String(c.company_id), c]));

    const toInsert: any[] = [];
    let skipped = 0;
    for (const d of list) {
      const deptId = String(d.id ?? d.departmentId ?? d.department_id ?? d.code ?? "");
      const name = String(d.name ?? d.title ?? d.departmentName ?? d.department_name ?? "").trim();
      if (!name) { skipped++; continue; }
      if (deptId && byCompanyId.has(deptId)) { skipped++; continue; }
      if (byName.has(name.toLowerCase())) { skipped++; continue; }
      toInsert.push({
        name,
        company_id: deptId || null,
        client_type: "business",
        billing_type: "fixed",
        status: "active",
      });
    }

    let created = 0;
    if (toInsert.length) {
      const { data, error } = await admin.from("clients").insert(toInsert).select("id");
      if (error) throw error;
      created = data?.length ?? 0;
    }

    await endLog(logId, {
      status: "success",
      records_count: created,
      metadata: { used_path: usedPath, total: list.length, created, skipped },
    });
    return { ok: true, used_path: usedPath, total: list.length, created, skipped };
  } catch (e) {
    await endLog(logId, { status: "error", error_message: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) });
    return { ok: false, error: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) };
  }
}

// ---------- EMPLOYEES (upsert by meckano_employee_id) ----------
async function syncEmployees(isCron: boolean, userId: string | null) {
  const logId = await startLog("employees", isCron, userId);
  try {
    const r = await meckanoFetch("/users");
    if (!r.ok) throw new Error(`Meckano /users returned ${r.status}: ${r.raw.slice(0, 300)}`);
    const list: any[] = Array.isArray(r.data)
      ? r.data
      : (r.data as any)?.users ?? (r.data as any)?.data ?? [];

    const rows = list.map((u: any) => {
      const meckanoId = String(u.employeeId ?? u.id ?? u.userId ?? u.employee_id ?? "");
      const fullName = String(u.fullName ?? u.name ?? `${u.firstName ?? u.first_name ?? ""} ${u.lastName ?? u.last_name ?? ""}`).trim();
      const [first = "Unknown", ...rest] = fullName.split(/\s+/);
      const last = rest.join(" ") || "—";
      const deptObj = u.department && typeof u.department === "object" ? u.department : null;
      const deptId = String(
        u.departmentId ?? u.department_id ?? u.deptId ?? u.dept_id ??
        deptObj?.id ?? deptObj?.code ?? u.department ?? "",
      );
      const deptName = String(
        u.departmentName ?? u.department_name ?? u.deptName ?? u.dept_name ??
        deptObj?.name ?? deptObj?.title ?? deptObj?.departmentName ?? "",
      ).trim();
      const deptNameNorm = deptName.toLowerCase();
      const isInactiveDepartment =
        /inactive|inactive employees|former/.test(deptNameNorm) ||
        /לא\s*-?\s*פעיל/.test(deptNameNorm);

      const statusStr = String(u.statusName ?? u.employeeStatus ?? u.employee_status ?? "").toLowerCase();
      const hasEndDate = !!(u.employedUntil_ts || u.employedUntil_dt || u.terminationDate || u.termination_date || u.endDate || u.end_date || u.endWorkDate || u.end_work_date || u.leaveDate || u.leave_date);
      const isInactive =
        isInactiveDepartment ||
        u.activeState === 0 || u.activeState === "0" ||
        u.active === false ||
        u.isActive === false ||
        u.is_active === false ||
        u.enabled === false ||
        u.deleted === true ||
        u.isDeleted === true ||
        u.isLocked === true ||
        /inactive|disabled|terminated|deleted|left|former|archived/.test(statusStr) ||
        hasEndDate;
      return {
        meckano_employee_id: meckanoId,
        first_name: u.firstName ?? u.first_name ?? first,
        last_name: u.lastName ?? u.last_name ?? last,
        israeli_phone: u.phone ?? u.mobile ?? null,
        status: isInactive ? "inactive" : "active",
        employee_type: "permanent" as const,
        _meckano_dept_id: deptId,
      };
    }).filter((r) => r.meckano_employee_id);

    let created = 0;
    let updated = 0;
    const empByMeckId = new Map<string, string>(); // meckano_id → employee uuid
    for (const row of rows) {
      const { _meckano_dept_id, ...payload } = row;
      const { data: ex } = await admin
        .from("employees")
        .select("id")
        .eq("meckano_employee_id", row.meckano_employee_id)
        .maybeSingle();
      let empId = ex?.id;
      if (ex) {
        await admin.from("employees").update({
          first_name: payload.first_name,
          last_name: payload.last_name,
          israeli_phone: payload.israeli_phone,
          status: payload.status,
        }).eq("id", ex.id);
        updated++;
      } else {
        const { data: ins, error } = await admin
          .from("employees")
          .insert({ ...payload, hourly_wage: 0 })
          .select("id")
          .single();
        if (!error && ins) { empId = ins.id; created++; }
      }
      if (empId) empByMeckId.set(row.meckano_employee_id, empId);
    }

    // ----- Auto-link employees to clients via Meckano department -----
    // Build map: meckano dept id → client uuid
    const deptIds = Array.from(new Set(rows.map((r) => r._meckano_dept_id).filter(Boolean)));
    let linksCreated = 0;
    let linksSkipped = 0;
    let linksPromoted = 0;
    if (deptIds.length) {
      const { data: clientsByDept } = await admin
        .from("clients")
        .select("id, company_id")
        .in("company_id", deptIds);
      const deptToClient = new Map((clientsByDept ?? []).map((c: any) => [String(c.company_id), c.id]));

      for (const row of rows) {
        const empId = empByMeckId.get(row.meckano_employee_id);
        const clientId = deptToClient.get(row._meckano_dept_id);
        if (!empId || !clientId) continue;

        // Skip if assignment to this client already exists (active)
        const { data: existAssign } = await admin
          .from("employee_client_assignments")
          .select("id, is_primary")
          .eq("employee_id", empId)
          .eq("client_id", clientId)
          .is("end_date", null)
          .order("is_primary", { ascending: false })
          .limit(1)
          .maybeSingle();
        const linkAction = departmentLinkAction(existAssign);
        if (linkAction === "keep") { linksSkipped++; continue; }

        // Demote any other primary assignments for this employee
        await admin
          .from("employee_client_assignments")
          .update({ is_primary: false })
          .eq("employee_id", empId)
          .is("end_date", null);

        if (linkAction === "promote") {
          const { error: promoteErr } = await admin
            .from("employee_client_assignments")
            .update({ is_primary: true })
            .eq("id", existAssign!.id);
          if (!promoteErr) linksPromoted++;
          continue;
        }

        const { error: linkErr } = await admin.from("employee_client_assignments").insert({
          employee_id: empId,
          client_id: clientId,
          is_primary: true,
        });
        if (!linkErr) linksCreated++;
      }
    }

    const inactiveCount = rows.filter((r) => r.status === "inactive").length;
    await endLog(logId, {
      status: "success",
      records_count: created + updated,
      metadata: {
        fetched: list.length, created, updated,
        links_created: linksCreated, links_skipped: linksSkipped, links_promoted: linksPromoted,
        inactive_count: inactiveCount,
        sample_user_keys: list[0] ? Object.keys(list[0]) : [],
        sample_user: list[0] ?? null,
      },
    });
    return { ok: true, fetched: list.length, created, updated, links_created: linksCreated, links_skipped: linksSkipped, links_promoted: linksPromoted };
  } catch (e) {
    await endLog(logId, { status: "error", error_message: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) });
    return { ok: false, error: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) };
  }
}

// ---------- ATTENDANCE (real punches via GET /rest/time-entry?start=&end=) ----------
// Returns raw clock events (each entry: {id, userId, ts, isOut, dateStr, timeStr}).
// We pair them into shifts (in→out) per employee per day to get real check-in/out times.
async function syncAttendance(dFrom: string, dTo: string, isCron: boolean, userId: string | null, employeeId?: string) {
  const logId = await startLog("attendance", isCron, userId, { from: dFrom, to: dTo, employee_id: employeeId });
  try {
    if (!MECKANO_KEY) throw new Error("MECKANO_API_KEY is not configured");

    const startTs = Math.floor(new Date(`${dFrom}T00:00:00`).getTime() / 1000);
    const endTs = Math.floor(new Date(`${dTo}T23:59:59`).getTime() / 1000);

    const r = await meckanoFetch(`/time-entry?start=${startTs}&end=${endTs}`);
    if (!r.ok) throw new Error(`/time-entry returned ${r.status}: ${r.raw.slice(0, 300)}`);
    let entries: any[] = Array.isArray(r.data)
      ? r.data
      : ((r.data as any)?.data ?? []);
    let onlyMeckId: string | null = null;
    if (employeeId) {
      const { data: employee, error } = await admin.from("employees")
        .select("meckano_employee_id").eq("id", employeeId).single();
      if (error || !employee?.meckano_employee_id) throw new Error("Employee is not linked to Meckano");
      onlyMeckId = String(employee.meckano_employee_id);
      entries = entries.filter((entry) => String(entry.userId) === String(employee.meckano_employee_id));
    }

    // SAFE STRATEGY: Meckano provides `dateStr` (DD.MM.YYYY) and `timeStr` (HH:mm)
    // representing exactly what Meckano displays in Israel local time.
    // To make our stored timestamps EXACTLY match Meckano regardless of DST or
    // server location, we build the UTC instant from those strings + the actual
    // Israel offset at that wall-clock moment (DST-aware).
    const israelOffsetSecondsAt = (year: number, month: number, day: number, hour: number, minute: number) => {
      // Build a "naive" UTC date with the wall-clock components, then ask what
      // that instant looks like in Asia/Jerusalem. The diff = the offset.
      const asUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Jerusalem",
        timeZoneName: "shortOffset",
        year: "numeric",
      }).formatToParts(new Date(asUtc));
      const tz = parts.find((p) => p.type === "timeZoneName")?.value || "GMT+2";
      const m = tz.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
      if (!m) return 2 * 3600;
      const sign = m[1] === "-" ? -1 : 1;
      return sign * (Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60);
    };

    // Build UTC ms from Meckano's dateStr "DD.MM.YYYY" + timeStr "HH:mm".
    // Falls back to ts-based math only if those strings are missing.
    const meckanoToUtcMs = (e: any): number => {
      const dateStr: string = e.dateStr ?? "";
      const timeStr: string = e.timeStr ?? "";
      const dm = dateStr.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
      const tm = timeStr.match(/^(\d{1,2}):(\d{2})/);
      if (dm && tm) {
        const day = Number(dm[1]);
        const month = Number(dm[2]);
        const year = Number(dm[3]);
        const hour = Number(tm[1]);
        const minute = Number(tm[2]);
        const offsetSec = israelOffsetSecondsAt(year, month, day, hour, minute);
        const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0) - offsetSec * 1000;
        return utcMs;
      }
      // Fallback: treat ts as Israel-local-as-UTC and subtract offset
      const ts = Number(e.ts ?? 0);
      const d = new Date(ts * 1000);
      const off = israelOffsetSecondsAt(
        d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
        d.getUTCHours(), d.getUTCMinutes(),
      );
      return (ts - off) * 1000;
    };
    const tsToUtcMs = (ts: number) => {
      const d = new Date(ts * 1000);
      const off = israelOffsetSecondsAt(
        d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
        d.getUTCHours(), d.getUTCMinutes(),
      );
      return (ts - off) * 1000;
    };

    // Persist raw punches
    const rawRows = entries
      .filter((e: any) => e.id && e.userId && e.ts)
      .map((e: any) => ({
        meckano_report_id: String(e.id),
        meckano_employee_id: String(e.userId),
        event_timestamp: new Date(meckanoToUtcMs(e)).toISOString(),
        event_type: e.isOut ? "out" : "in",
        latitude: e.lat ?? null,
        longitude: e.lng ?? null,
        address: e.address ?? null,
        raw_payload: e,
      }));
    if (rawRows.length) {
      const reportIds = rawRows.map((row) => row.meckano_report_id);
      const existingRawRows: any[] = [];
      const lookupChunkSize = 300;
      for (let i = 0; i < reportIds.length; i += lookupChunkSize) {
        const { data, error } = await admin
          .from("meckano_attendance_raw")
          .select("id, meckano_report_id")
          .in("meckano_report_id", reportIds.slice(i, i + lookupChunkSize));
        if (error) throw error;
        existingRawRows.push(...(data ?? []));
      }

      const existingRawByReportId = new Map(
        existingRawRows.map((row: any) => [String(row.meckano_report_id), row.id]),
      );
      const rawRowsToInsert: any[] = [];

      for (const row of rawRows) {
        const existingId = existingRawByReportId.get(row.meckano_report_id);
        if (!existingId) {
          rawRowsToInsert.push(row);
        }
      }

      if (rawRowsToInsert.length) {
        const chunkSize = 500;
        for (let i = 0; i < rawRowsToInsert.length; i += chunkSize) {
          const { error } = await admin
            .from("meckano_attendance_raw")
            .insert(rawRowsToInsert.slice(i, i + chunkSize));
          if (error) throw error;
        }
      }
    }

    // Group punches by employee (ALL days together) so we can pair shifts that
    // cross midnight (in at 20:00, out at 01:00 next day). Then we sort all
    // punches chronologically and pair each `in` with the next `out`.
    // The shift's date is derived from the `in` punch's Israel-local date
    // (using Meckano's dateStr, which is what Meckano itself displays).
    type Punch = { ts: number; isOut: boolean; raw: any; date: string };
    const byEmp = new Map<string, Punch[]>();
    for (const e of entries) {
      const meckEmp = String(e.userId ?? "");
      const ts = Number(e.ts ?? 0);
      if (!meckEmp || !ts) continue;
      let date: string;
      if (typeof e.dateStr === "string" && e.dateStr.includes(".")) {
        const [d, m, y] = e.dateStr.split(".").map((x: string) => x.padStart(2, "0"));
        date = `${y}-${m}-${d}`;
      } else {
        date = new Date(ts * 1000).toISOString().slice(0, 10);
      }
      if (!byEmp.has(meckEmp)) byEmp.set(meckEmp, []);
      byEmp.get(meckEmp)!.push({ ts, isOut: !!e.isOut, raw: e, date });
    }

    // Max plausible shift length in hours — anything longer is treated as an
    // unpaired in (likely a forgotten clock-out) so we don't merge unrelated shifts.
    const MAX_SHIFT_HOURS = 22;

    const shifts: Array<{ meckEmp: string; date: string; checkIn: Date; checkOut: Date | null; hours: number }> = [];
    for (const [meckEmp, punches] of byEmp) {
      punches.sort((a, b) => a.ts - b.ts);
      let openIn: Punch | null = null;
      for (const p of punches) {
        if (!p.isOut) {
          if (openIn !== null) {
            // Unpaired previous in — store as missing-out shift on its own date
            shifts.push({ meckEmp, date: openIn.date, checkIn: new Date(meckanoToUtcMs(openIn.raw)), checkOut: null, hours: 0 });
          }
          openIn = p;
        } else {
          if (openIn !== null) {
            const checkIn = new Date(meckanoToUtcMs(openIn.raw));
            const checkOut = new Date(meckanoToUtcMs(p.raw));
            const hours = (checkOut.getTime() - checkIn.getTime()) / 3600000;
            if (hours > 0 && hours <= MAX_SHIFT_HOURS) {
              shifts.push({ meckEmp, date: openIn.date, checkIn, checkOut, hours });
              openIn = null;
            } else {
              // Gap too large — treat the in as unpaired and drop the stray out
              shifts.push({ meckEmp, date: openIn.date, checkIn: new Date(meckanoToUtcMs(openIn.raw)), checkOut: null, hours: 0 });
              openIn = null;
            }
          }
          // stray `out` without a prior `in` — ignore
        }
      }
      if (openIn !== null) {
        shifts.push({ meckEmp, date: openIn.date, checkIn: new Date(meckanoToUtcMs(openIn.raw)), checkOut: null, hours: 0 });
      }
    }

    // Manual reports: Meckano counts hours for them in /time-reports but the
    // punch feed (/time-entry) leaves them out. Take Meckano's daily total for
    // days that have hours and no punch. A failure here must not block punches.
    const punchDays = new Set<string>();
    for (const [meckEmp, punches] of byEmp) for (const p of punches) punchDays.add(`${meckEmp}|${p.date}`);
    const punchHours = new Map<string, number>();
    for (const s of shifts) punchHours.set(s.meckEmp, (punchHours.get(s.meckEmp) ?? 0) + s.hours);
    const fetchReportTotals = async (from: string, to: string): Promise<Map<string, number>> => {
      const fromDate = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
      const toDate = Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000) + 86399;
      let lastError = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await meckanoFetch("/time-reports", {
          method: "PUT",
          body: JSON.stringify({ fromDate, toDate, fetchInactive: true }),
        });
        const rows = (res.data as any)?.data;
        if (res.ok && Array.isArray(rows)) {
          const totals = new Map<string, number>();
          for (const row of rows) {
            const id = String(row?.userId ?? "");
            if (!id || (onlyMeckId && id !== onlyMeckId)) continue;
            totals.set(id, Number(row.total) || 0);
          }
          return totals;
        }
        lastError = `/time-reports returned ${res.status}`;
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
      throw new Error(lastError);
    };
    let manualDays: DailyTotal[] = [];
    const manualFailedDays: string[] = [];
    let manualError: string | null = null;
    try {
      const dayList = daysBetween(dFrom, dTo);
      const rangeTotals = await fetchReportTotals(dFrom, dTo);
      const candidates = manualReportCandidates(rangeTotals, punchHours);
      if (candidates.size) {
        const dailyTotals: DailyTotal[] = [];
        const collect = (date: string, totals: Map<string, number>) => {
          for (const meckEmp of candidates) dailyTotals.push({ meckEmp, date, hours: totals.get(meckEmp) ?? 0 });
        };
        if (dayList.length === 1) {
          collect(dayList[0], rangeTotals);
        } else {
          for (let i = 0; i < dayList.length; i += 4) {
            await Promise.all(dayList.slice(i, i + 4).map(async (date) => {
              try { collect(date, await fetchReportTotals(date, date)); }
              catch { manualFailedDays.push(date); }
            }));
          }
        }
        manualDays = manualReportDays(dailyTotals, punchDays);
      }
    } catch (e) {
      manualError = e instanceof Error ? e.message : String(e);
    }

    // Map Meckano employees → internal UUIDs (only employees flagged as synced with Meckano)
    const meckIds = Array.from(new Set([...byEmp.keys(), ...manualDays.map((d) => d.meckEmp)]));
    const { data: emps } = meckIds.length
      ? await admin
          .from("employees")
          .select("id, meckano_employee_id, meckano_synced")
          .in("meckano_employee_id", meckIds)
      : { data: [] };
    const empMap = new Map(
      (emps ?? [])
        .filter((e: any) => e.meckano_synced === true)
        .map((e: any) => [String(e.meckano_employee_id), e.id]),
    );
    const skippedNotSynced = (emps ?? []).filter((e: any) => e.meckano_synced !== true).length;

    const batchIns = await admin.from("attendance_import_batches").insert({
      source: "meckano",
      status: "completed",
      record_count: shifts.length,
      notes: `Punches sync ${dFrom} → ${dTo} (${entries.length} raw events, ${shifts.length} shifts)`,
    }).select("id").single();
    const batchId = batchIns.data?.id;

    // Matched employees in this Meckano response. We intentionally do NOT wipe
    // existing records before inserting replacements: if the insert/update fails,
    // deleting first can erase a whole month of hours. Instead we update/insert
    // first, and delete obsolete rows only after the new data is safely stored.
    const matchedEmpIds = Array.from(new Set(
      [...shifts, ...manualDays].map((s) => empMap.get(s.meckEmp)).filter(Boolean) as string[],
    ));

    // Resolve client_id per (employee, date) from the assignment active on that date.
    // Prefer primary, then latest start_date. Respects start_date / end_date so historical
    // punches are attributed to the workplace the employee actually had on that day.
    const assignsByEmp = new Map<string, any[]>();
    if (matchedEmpIds.length) {
      const { data: assigns } = await admin
        .from("employee_client_assignments")
        .select("employee_id, client_id, is_primary, start_date, end_date")
        .in("employee_id", matchedEmpIds)
        .not("client_id", "is", null);
      for (const a of assigns ?? []) {
        if (!assignsByEmp.has(a.employee_id)) assignsByEmp.set(a.employee_id, []);
        assignsByEmp.get(a.employee_id)!.push(a);
      }
    }
    // Only consider PRIMARY assignments active on that date. Non-primary assignments
    // (e.g. those auto-created from replacement reports) must not hijack Meckano hours
    // away from the employee's regular workplace.
    const clientForShift = (empId: string, date: string): string | null => {
      const list = (assignsByEmp.get(empId) ?? []).filter((a) => a.is_primary === true);
      if (list.length === 0) return null;
      // 1) Primary assignment active on that exact date.
      const active = list.filter(
        (a) =>
          (!a.start_date || a.start_date <= date) &&
          (!a.end_date || a.end_date >= date),
      );
      if (active.length > 0) {
        active.sort((a, b) =>
          String(b.start_date ?? "").localeCompare(String(a.start_date ?? "")),
        );
        return active[0].client_id;
      }
      // 2) Fallback: no primary active on that date (e.g. retroactive edits in
      // Meckano for dates BEFORE a workplace change). Use the nearest open-ended
      // primary assignment so historical hours still get attributed to a client
      // instead of being silently dropped.
      const openEnded = list.filter((a) => !a.end_date);
      if (openEnded.length === 0) return null;
      openEnded.sort((a, b) => {
        const da = Math.abs(new Date(a.start_date ?? date).getTime() - new Date(date).getTime());
        const db = Math.abs(new Date(b.start_date ?? date).getTime() - new Date(date).getTime());
        return da - db;
      });
      return openEnded[0].client_id;
    };


    let stored = 0;
    let updated = 0;
    let retainedMissing = 0;
    let unmatched = 0;
    const toInsert: any[] = [];
    for (const s of shifts) {
      const empId = empMap.get(s.meckEmp);
      if (!empId) { unmatched++; continue; }
      toInsert.push({
        employee_id: empId,
        client_id: clientForShift(empId, s.date),
        date: s.date,
        check_in: s.checkIn.toISOString(),
        check_out: s.checkOut ? s.checkOut.toISOString() : null,
        hours_worked: Number(s.hours.toFixed(2)),
        source: "meckano",
        batch_id: batchId,
        notes: s.checkOut ? null : "Missing check-out",
      });
    }

    // One row per employee/day with all actual intervals; gaps are not work.
    const rowKey = (r: any) => `${r.employee_id}|${r.date}`;
    const rowsToPersist: any[] = aggregateDailyShifts(toInsert);
    let manualRows = 0;
    for (const day of manualDays) {
      const empId = empMap.get(day.meckEmp);
      if (!empId) { unmatched++; continue; }
      manualRows++;
      rowsToPersist.push({
        employee_id: empId,
        client_id: clientForShift(empId, day.date),
        date: day.date,
        check_in: null,
        check_out: null,
        hours_worked: Number(day.hours.toFixed(2)),
        source: "meckano",
        batch_id: batchId,
        notes: "Meckano manual report (no clock times)",
        work_segments: null,
      });
    }

    let existingRows: any[] = [];
    if (matchedEmpIds.length) {
      const { data, error } = await admin.from("attendance_records")
        .select("id, employee_id, client_id, date, check_in, check_out, hours_worked, notes, work_segments")
        .in("employee_id", matchedEmpIds)
        .gte("date", dFrom)
        .lte("date", dTo)
        .eq("source", "meckano");
      if (error) throw error;
      existingRows = data ?? [];
    }
    const existingByKey = new Map(existingRows.map((r: any) => [rowKey(r), r]));
    const incomingKeys = new Set(rowsToPersist.map(rowKey));

    for (const row of rowsToPersist) {
      const existing = existingByKey.get(rowKey(row));
      if (!existing) continue;
      const sameClient = (existing.client_id ?? null) === (row.client_id ?? null);
      const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);
      const sameCheckIn = iso(existing.check_in) === iso(row.check_in);
      const sameCheckOut = iso(existing.check_out) === iso(row.check_out);
      const sameHours = Number(existing.hours_worked ?? 0) === Number(row.hours_worked ?? 0);
      const sameNotes = (existing.notes ?? null) === (row.notes ?? null);
      const sameSegments = JSON.stringify(existing.work_segments ?? null) === JSON.stringify(row.work_segments);
      if (sameClient && sameCheckIn && sameCheckOut && sameHours && sameNotes && sameSegments) continue;
      const { error } = await admin.from("attendance_records")
        .update({
          client_id: row.client_id,
          check_in: row.check_in,
          check_out: row.check_out,
          hours_worked: row.hours_worked,
          work_segments: row.work_segments,
          batch_id: row.batch_id,
          notes: row.notes,
        })
        .eq("id", existing.id);
      if (error) throw error;
      updated++;
    }

    const newRows = rowsToPersist.filter((row) => !existingByKey.has(rowKey(row)));
    if (newRows.length) {
      const chunkSize = 500;
      for (let i = 0; i < newRows.length; i += chunkSize) {
        const chunk = newRows.slice(i, i + chunkSize);
        const { data, error } = await admin
          .from("attendance_records")
          .insert(chunk)
          .select("id");
        if (error) throw error;
        stored += data?.length ?? 0;
      }
    }

    // Keep existing rows that are missing from the current API response. This
    // protects payroll/billing when Meckano returns a partial response or older
    // manually-edited dates are absent from a later sync.
    retainedMissing = existingRows.filter((row: any) => !incomingKeys.has(rowKey(row))).length;

    await endLog(logId, {
      status: "success",
      records_count: stored,
      metadata: {
        from: dFrom, to: dTo,
        raw_events: entries.length,
        shifts: shifts.length,
        stored, updated, retained_missing: retainedMissing, unmatched,
        skipped_not_synced: skippedNotSynced,
        manual_report_days: manualRows,
        manual_failed_days: manualFailedDays,
        manual_error: manualError,
        batch_id: batchId,
      },
    });
    return { ok: true, raw_events: entries.length, shifts: shifts.length, stored, updated, retained_missing: retainedMissing, unmatched, skipped_not_synced: skippedNotSynced, manual_report_days: manualRows, manual_failed_days: manualFailedDays, manual_error: manualError };
  } catch (e) {
    await endLog(logId, { status: "error", error_message: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) });
    return { ok: false, error: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const cronSecret = req.headers.get("x-cron-secret");
  const isCron = !!cronSecret && cronSecret === SERVICE_ROLE;

  let userId: string | null = null;
  if (!isCron) {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return jres({ error: "Unauthorized" }, 401);
    const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
    const { data, error } = await userClient.auth.getUser(authHeader.replace("Bearer ", ""));
    if (error || !data?.user) return jres({ error: "Unauthorized" }, 401);
    userId = data.user.id;
  }

  let body: any = {};
  try { body = await req.json(); } catch { /* empty ok */ }
  const action = body.action ?? "discover";
  const today = new Date().toISOString().slice(0, 10);

  if (action === "discover") {
    const fromTs = Math.floor(new Date(`${body.from ?? today}T00:00:00`).getTime() / 1000);
    const toTs = Math.floor(new Date(`${body.to ?? today}T23:59:59`).getTime() / 1000);
    const restProbes = body.paths ?? [
      "/users", "/departments",
    ];
    const restPutProbes = [
      { path: "/time-reports/detailed/full", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/time-reports/full", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true, includeDays: true, detailed: true } },
      { path: "/time-reports/by-day", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/time-reports/days", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/time-reports/events", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/employee-events", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/events", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/attendance/days", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/employee-time-reports/detailed", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/report/get", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true } },
      { path: "/time-reports/detailed", body: { fromDate: fromTs, toDate: toTs, fetchInactive: true, detailed: true, includeEvents: true, includeShifts: true, byDay: true } },
    ];
    const results: Record<string, any> = {};
    for (const p of restProbes) {
      try {
        const r = await meckanoFetch(p);
        results[`REST ${p}`] = {
          status: r.status,
          ok: r.ok,
          sample: typeof r.data === "string"
            ? r.data.slice(0, 300)
            : Array.isArray(r.data)
              ? { type: "array", length: (r.data as any[]).length, first: (r.data as any[])[0] }
              : r.data,
        };
      } catch (e) {
        results[`REST ${p}`] = { error: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) };
      }
    }
    for (const p of restPutProbes) {
      try {
        const r = await meckanoFetch(p.path, { method: "PUT", body: JSON.stringify(p.body) });
        results[`REST PUT ${p.path}`] = {
          status: r.status,
          ok: r.ok,
          sample: typeof r.data === "string"
            ? r.data.slice(0, 400)
            : Array.isArray(r.data)
              ? { type: "array", length: r.data.length, first: r.data[0] }
              : { keys: Object.keys(r.data ?? {}), first: Array.isArray((r.data as any)?.data) ? (r.data as any).data[0] : (r.data as any)?.data },
        };
      } catch (e) {
        results[`REST PUT ${p.path}`] = { error: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) };
      }
    }
    // Also probe documented API
    if (MECKANO_USERNAME && MECKANO_PASSWORD) {
      const apiProbes = [
        { path: "/attendance", method: "POST", body: { from: today, to: today } },
        { path: "/employees", method: "GET", body: null as any },
      ];
      for (const a of apiProbes) {
        try {
          const r = await meckanoApiFetch(a.path, {
            method: a.method,
            body: a.body ? JSON.stringify(a.body) : undefined,
          });
          results[`API ${a.method} ${a.path}`] = {
            status: r.status,
            ok: r.ok,
            sample: typeof r.data === "string" ? r.data.slice(0, 300) : r.data,
          };
        } catch (e) {
          results[`API ${a.method} ${a.path}`] = { error: (e instanceof Error ? e.message : (e && typeof e === "object" ? JSON.stringify(e) : String(e))) };
        }
      }
    } else {
      results["API auth"] = { error: "MECKANO_USERNAME / MECKANO_PASSWORD not configured" };
    }
    return jres({ ok: true, rest_base: MECKANO_REST_BASE, api_base: MECKANO_API_BASE, probes: results });
  }

  if (action === "probe_path") {
    const r = await meckanoFetch(body.path ?? "/users", {
      method: body.method ?? "GET",
      body: body.payload ? JSON.stringify(body.payload) : undefined,
    });
    // Optional: narrow a large list response to one Meckano user for diagnostics.
    const list = Array.isArray(r.data) ? r.data : (r.data as any)?.data;
    if (body.filter_user_id && Array.isArray(list)) {
      const rows = list.filter((x: any) => String(x?.userId ?? x?.id) === String(body.filter_user_id));
      return jres({ ok: r.ok, status: r.status, total: list.length, sample: rows.slice(0, 200) });
    }
    return jres({ ok: r.ok, status: r.status, sample: typeof r.data === "string" ? r.data.slice(0, 500) : r.data });
  }

  // Diagnostics: each Meckano user's current department, in compact form.
  if (action === "probe_user_departments") {
    const r = await meckanoFetch("/users");
    const list = Array.isArray(r.data) ? r.data : ((r.data as any)?.data ?? []);
    return jres({ ok: r.ok, users: list.map((u: any) => `${u.id}|${u.departmentId ?? u.department?.id ?? ""}|${u.activeState}`) });
  }

  // Diagnostics: Meckano's own calculated hours per day for one Meckano user.
  if (action === "probe_daily_totals") {
    const out: Array<{ date: string; total: number | null }> = [];
    const days: string[] = [];
    for (let d = new Date(`${body.from ?? today}T00:00:00Z`); d <= new Date(`${body.to ?? today}T00:00:00Z`); d = new Date(d.getTime() + 86400000)) {
      days.push(d.toISOString().slice(0, 10));
    }
    for (let i = 0; i < days.length; i += 6) {
      const part = await Promise.all(days.slice(i, i + 6).map(async (date) => {
        const fromDate = Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
        const r = await meckanoFetch("/time-reports", { method: "PUT", body: JSON.stringify({ fromDate, toDate: fromDate + 86399, fetchInactive: true }) });
        const row = ((r.data as any)?.data ?? []).find?.((x: any) => String(x.userId) === String(body.filter_user_id));
        return { date, total: row ? Number(row.total) : null };
      }));
      out.push(...part);
    }
    return jres({ ok: true, days: out, sum: out.reduce((t, d) => t + (d.total ?? 0), 0) });
  }

  // Diagnostics: compact punches and Meckano's range total for a few Meckano users.
  if (action === "probe_users_compact") {
    const ids = new Set((Array.isArray(body.user_ids) ? body.user_ids : []).slice(0, 40).map(String));
    const from = String(body.from ?? today), to = String(body.to ?? today);
    if (!ids.size || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return jres({ error: "user_ids, from and to are required" }, 400);
    const startTs = Math.floor(new Date(`${from}T00:00:00`).getTime() / 1000);
    const endTs = Math.floor(new Date(`${to}T23:59:59`).getTime() / 1000);
    const te = await meckanoFetch(`/time-entry?start=${startTs}&end=${endTs}`);
    const entries: any[] = Array.isArray(te.data) ? te.data : ((te.data as any)?.data ?? []);
    const punches = entries.filter((e) => ids.has(String(e.userId)))
      .sort((a, b) => Number(a.ts) - Number(b.ts))
      .map((e) => `${e.userId}|${e.id}|${e.dateStr}|${e.timeStr}|${e.isOut ? "out" : "in"}|${e.flag}`);
    const fromDate = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
    const toDate = Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000) + 86399;
    const tr = await meckanoFetch("/time-reports", { method: "PUT", body: JSON.stringify({ fromDate, toDate, fetchInactive: true }) });
    const totals = (((tr.data as any)?.data ?? []) as any[]).filter((r) => ids.has(String(r.userId)))
      .map((r) => `${r.userId}|${r.userName}|days=${r.numDays}|total=${r.total}`);
    return jres({ ok: te.ok && tr.ok, punches, totals });
  }

  if (action === "sync_departments") return jres(await syncDepartments(isCron, userId));
  if (action === "sync_employees")   return jres(await syncEmployees(isCron, userId));
  if (action === "sync_attendance")  return jres(await syncAttendance(body.from ?? today, body.to ?? today, isCron, userId, body.employee_id));

  if (action === "sync_all") {
    const dep = await syncDepartments(isCron, userId);
    const emp = await syncEmployees(isCron, userId);
    const att = await syncAttendance(body.from ?? today, body.to ?? today, isCron, userId);
    return jres({ ok: dep.ok && emp.ok && att.ok, departments: dep, employees: emp, attendance: att });
  }

  return jres({ error: `Unknown action: ${action}` }, 400);
});
