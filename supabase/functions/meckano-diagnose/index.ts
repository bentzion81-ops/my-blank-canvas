// Meckano sync diagnosis: an admin describes a sync problem, the function gathers
// sync history and linkage facts, and a model proposes likely causes and fixes.
// Auth: signed-in owner/admin only. Read-only: it never changes data.

import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3.25.76";
import { GatewayError, streamResponse } from "npm:@lovable.dev/ai-gateway@0.1.20";
import type {} from "../_shared/ai-gateway/models.d.ts";
import { type SyncLogRow, summarizeSyncLogs } from "./context.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

const BodySchema = z.object({
  description: z.string().trim().min(10).max(2000),
  employee_query: z.string().trim().max(100).optional(),
});

function jres(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const DAYS = 30;

async function employeeFacts(query: string, sinceDate: string, sinceIso: string) {
  const words = query.split(/\s+/).filter(Boolean).slice(0, 3);
  let q = admin.from("employees")
    .select("id, first_name, last_name, status, meckano_employee_id, meckano_synced, source")
    .limit(5);
  for (const w of words) {
    const safe = w.replace(/[%,()]/g, "");
    if (safe) q = q.or(`first_name.ilike.%${safe}%,last_name.ilike.%${safe}%`);
  }
  const { data: employees } = await q;
  const out = [];
  for (const e of employees ?? []) {
    const [{ data: links }, { data: records }, { count: rawCount }, { data: lastRaw }] = await Promise.all([
      admin.from("employee_client_assignments")
        .select("is_primary, start_date, end_date, clients(name, meckano_synced)")
        .eq("employee_id", e.id),
      admin.from("attendance_records")
        .select("date, hours_worked, source, check_in, check_out, clients(name)")
        .eq("employee_id", e.id).gte("date", sinceDate).order("date").limit(200),
      admin.from("meckano_attendance_raw")
        .select("id", { count: "exact", head: true })
        .eq("meckano_employee_id", e.meckano_employee_id ?? "-").gte("event_timestamp", sinceIso),
      admin.from("meckano_attendance_raw")
        .select("event_timestamp, event_type")
        .eq("meckano_employee_id", e.meckano_employee_id ?? "-")
        .order("event_timestamp", { ascending: false }).limit(1),
    ]);
    out.push({
      name: `${e.first_name ?? ""} ${e.last_name ?? ""}`.trim(),
      status: e.status,
      created_from: e.source,
      meckano_employee_id: e.meckano_employee_id,
      meckano_synced: e.meckano_synced,
      workplaces: (links ?? []).map((l: any) => ({
        client: l.clients?.name ?? null,
        client_synced_with_meckano: l.clients?.meckano_synced ?? null,
        is_primary: l.is_primary,
        start_date: l.start_date,
        end_date: l.end_date,
      })),
      meckano_punch_events_in_period: rawCount ?? 0,
      last_meckano_punch_event: lastRaw?.[0] ?? null,
      attendance_days_in_period: (records ?? []).map((r: any) => ({
        date: r.date,
        hours: r.hours_worked,
        source: r.source,
        client: r.clients?.name ?? null,
        has_check_in: !!r.check_in,
        has_check_out: !!r.check_out,
      })),
    });
  }
  return out;
}

async function gatherContext(employeeQuery: string | undefined) {
  const since = new Date(Date.now() - DAYS * 86400000);
  const sinceIso = since.toISOString();
  const sinceDate = sinceIso.slice(0, 10);

  const [logs, activeEmployees, clients, noClient, zeroHours] = await Promise.all([
    admin.from("sync_logs")
      .select("started_at, finished_at, sync_type, trigger_kind, status, records_count, error_message, metadata")
      .gte("started_at", sinceIso).order("started_at", { ascending: false }).limit(300),
    admin.from("employees").select("id, meckano_employee_id, meckano_synced").eq("status", "active").limit(1000),
    admin.from("clients").select("id, meckano_synced").limit(1000),
    admin.from("attendance_records")
      .select("hours_worked, employees(first_name, last_name)")
      .eq("source", "meckano").is("client_id", null).gte("date", sinceDate).limit(1000),
    admin.from("attendance_records")
      .select("id", { count: "exact", head: true })
      .eq("source", "meckano").eq("hours_worked", 0).gte("date", sinceDate),
  ]);

  const emps = activeEmployees.data ?? [];
  const byEmployee = new Map<string, { days: number; hours: number }>();
  for (const r of (noClient.data ?? []) as any[]) {
    const name = `${r.employees?.first_name ?? ""} ${r.employees?.last_name ?? ""}`.trim() || "unknown";
    const cur = byEmployee.get(name) ?? { days: 0, hours: 0 };
    cur.days += 1;
    cur.hours += Number(r.hours_worked ?? 0);
    byEmployee.set(name, cur);
  }

  return {
    generated_at: new Date().toISOString(),
    period_days: DAYS,
    sync_history: summarizeSyncLogs((logs.data ?? []) as SyncLogRow[]),
    linkage: {
      active_employees: emps.length,
      active_employees_without_meckano_id: emps.filter((e: any) => !e.meckano_employee_id).length,
      active_employees_with_id_but_sync_off: emps.filter((e: any) => e.meckano_employee_id && !e.meckano_synced).length,
      clients_total: (clients.data ?? []).length,
      clients_synced_with_meckano: (clients.data ?? []).filter((c: any) => c.meckano_synced).length,
    },
    meckano_hours_without_client: [...byEmployee.entries()]
      .map(([employee, v]) => ({ employee, days: v.days, hours: Math.round(v.hours * 100) / 100 }))
      .sort((a, b) => b.hours - a.hours).slice(0, 20),
    meckano_days_with_zero_hours: zeroHours.count ?? 0,
    employees_matching_search: employeeQuery ? await employeeFacts(employeeQuery, sinceDate, sinceIso) : [],
  };
}

const INSTRUCTIONS = `You diagnose problems in the sync between Meckano (an Israeli time-clock service) and a cleaning company's management app. An administrator describes a problem; you receive the app's real sync history and linkage facts as JSON.

How the sync works:
- Three steps: departments (Meckano departments become clients, create-only), employees (Meckano users are matched to app employees by Meckano employee ID), attendance (punch events become one row per employee and date).
- Hours are attributed to the employee's PRIMARY workplace on that date. Meckano does not say per punch which client it was for. A stale or missing primary workplace sends hours to the wrong client or to no client.
- The employee sync treats the Meckano department as the primary workplace and promotes it back to primary when the employee returns to it. Hours already stored do not move until those dates are synced again.
- A day with several shifts stores each shift as a segment and sums non-overlapping time. A punch-in without a punch-out gives 0 hours. Shifts are paired up to 22 hours.
- Reports entered in Meckano without punches (manual or by an automation) are absent from the punch feed. The sync takes Meckano's daily total for days that have hours and no punch at all, so those days have hours but no check-in or check-out time.
- Employees created through the replacement reporting link have no Meckano employee ID and receive nothing from Meckano until linked.
- A client with Meckano sync off, or an employee with sync off, is skipped.
- The scheduled sync is meant to run every 4 hours; runs are marked trigger_kind "cron". Manual runs are started by a user in Settings.
- Attendance resync can be scoped to one employee and a date range and keeps unmatched existing records.

Rules:
- Base every cause on the data provided or on the administrator's description. Cite the specific evidence (dates, counts, names, error messages). If the data does not show a cause, say what is unknown rather than guessing.
- Rank causes from most to least likely. Give at most 5.
- Steps must be concrete actions an administrator can take in this app or in Meckano, in order. Say when a step changes billing or payroll figures.
- List what else you would need to know in missing_info; leave it empty when nothing is missing.
- Write all text in Hebrew, in plain language for a non-technical manager. Keep employee and client names as they appear in the data.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "causes", "steps", "missing_info"],
  properties: {
    summary: { type: "string" },
    causes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "likelihood", "explanation", "evidence"],
        properties: {
          title: { type: "string" },
          likelihood: { type: "string", enum: ["high", "medium", "low"] },
          explanation: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    steps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "detail"],
        properties: { title: { type: "string" }, detail: { type: "string" } },
      },
    },
    missing_info: { type: "array", items: { type: "string" } },
  },
} as const;

function gatewayMessage(e: unknown): { message: string; status: number } {
  if (e instanceof GatewayError) {
    console.error("gateway error", JSON.stringify(e.toJSON()));
    if (e.code === "payment_required") return { message: "AI credits have run out. Add credits and try again.", status: 402 };
    if (e.code === "rate_limited") return { message: "The AI service is busy. Try again in a minute.", status: 429 };
    return { message: "The AI analysis could not be completed. Try again later.", status: 502 };
  }
  console.error("diagnose error", e);
  return { message: "The analysis failed unexpectedly.", status: 500 };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jres({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return jres({ error: "Unauthorized" }, 401);
  const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
  const { data: userData, error: userError } = await userClient.auth.getUser(authHeader.replace("Bearer ", ""));
  if (userError || !userData?.user) return jres({ error: "Unauthorized" }, 401);

  const { data: isAdmin, error: roleError } = await admin.rpc("is_admin_or_owner", { _user_id: userData.user.id });
  if (roleError || isAdmin !== true) return jres({ error: "Only administrators can run a sync diagnosis." }, 403);

  let raw: unknown;
  try { raw = await req.json(); } catch { return jres({ error: "Invalid request body" }, 400); }
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) return jres({ error: "Invalid input", fields: parsed.error.flatten().fieldErrors }, 400);

  let stream;
  try {
    const context = await gatherContext(parsed.data.employee_query || undefined);
    stream = await streamResponse({
      model: "openai/gpt-6.1-sol",
      instructions: INSTRUCTIONS,
      input: [{
        role: "user",
        content: `Administrator's description of the problem:\n${parsed.data.description}\n\nSync data (JSON):\n${JSON.stringify(context)}`,
      }],
      reasoning: { effort: "low" },
      text: { format: { type: "json_schema", name: "meckano_sync_diagnosis", schema: SCHEMA, strict: true } },
    });
  } catch (e) {
    const { message, status } = gatewayMessage(e);
    return jres({ error: message }, status);
  }

  // Newline-delimited JSON: progress lines keep the connection alive while the
  // model writes, then one result or error line closes the analysis.
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (line: unknown) => controller.enqueue(encoder.encode(JSON.stringify(line) + "\n"));
      let text = "";
      let lastSent = 0;
      try {
        send({ type: "progress", chars: 0 });
        for await (const event of stream) {
          if (event.type === "response.output_text.delta") {
            text += event.delta;
            if (text.length - lastSent >= 200) {
              lastSent = text.length;
              send({ type: "progress", chars: text.length });
            }
          }
        }
        try {
          send({ type: "result", data: JSON.parse(text) });
        } catch {
          console.error("diagnosis output was not valid JSON", text.slice(0, 300));
          send({ type: "error", message: "The AI returned an incomplete answer. Try again." });
        }
      } catch (e) {
        send({ type: "error", message: gatewayMessage(e).message });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(body, {
    headers: { ...corsHeaders, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache" },
  });
});
