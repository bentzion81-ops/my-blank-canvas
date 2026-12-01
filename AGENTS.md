# Architecture rules

- Meckano attendance retains one employee/date row with explicit work segments; sum non-overlapping intervals in both sync and the database trigger so additional shifts count without counting breaks.
- Attendance resync supports an optional internal employee ID and retains unmatched existing records; use scoped resyncs for individual corrections to avoid changing unrelated payroll data.
- Payroll payment filtering uses a shared, tested balance predicate on every employee site row before totals and selection, so outstanding employees retain their workplace breakdown.
- Payroll balance-due summaries (page, selection, print) sum positive employee balances once; retain signed balances on individual rows so credits never offset wages owed to other employees.
- Reference-month attendance comparisons use a shared pure classifier for UI and CSV, deduplicate employee/client pairs, and match Meckano events by internal or external ID within Israel calendar-day boundaries so missing reports remain distinct from missing linkage.- Meckano manual reports are absent from the punch feed, so sync takes Meckano's daily calculated total only for days with hours and no punch at all; punch-based days stay authoritative and are never overridden or double counted.

- Meckano employee sync treats the Meckano department as the primary workplace: an existing non-primary link to that client is promoted back to primary, because attendance is attributed by primary assignment and a stale primary sends hours to the wrong client.
- Meckano sync diagnosis is a read-only, admin/owner-only edge function that sends the model only compacted sync history and linkage facts (no nested Meckano payloads), so personal details stay out of prompts and the feature can never alter payroll data.
