"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { StaffHeader } from "../../../components/StaffHeader";
import { PkcLoader } from "../../../components/PkcLoader";
import styles from "../../verification/verification.module.css";
import { hrRpc, hrSupabase, peso, periodLabel, useHrAccess, type StaffRow } from "@/lib/hrClient";

type Run = { id: string; tenant_id: string; period_start: string; period_end: string; pay_date: string; status: string; not_set_up: string[]; built_at: string | null };
type Line = {
  id: string;
  user_id: string;
  base: string;
  daily_rate: string;
  not_employed_days: number;
  not_employed_amount: string;
  absent_days: string;
  absent_dates: string[];
  absent_override: string | null;
  absent_override_note: string | null;
  absent_amount: string;
  late_minutes: number;
  late_amount: string;
  undertime_minutes: number;
  undertime_amount: string;
  no_timeout_dates: string[];
  correction_amount: string;
  correction_note: string | null;
  advance_deduction: string;
  tool_deduction: string;
  earnings: string;
  other_deductions: string;
  net: string;
  flags: string[];
};
type Adjustment = { id: string; line_id: string; kind: string; label: string; amount: string; note: string | null; source: string };

const cell = { padding: 8, verticalAlign: "top" } as const;
const n = (v: string | number) => Number(v || 0);

export default function PayrollRunPage() {
  const access = useHrAccess(["admin", "accounting"]);
  const router = useRouter();
  const params = useParams();
  const runId = String(Array.isArray(params.runId) ? params.runId[0] : params.runId);
  const [run, setRun] = useState<Run | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [adjustments, setAdjustments] = useState<Adjustment[]>([]);
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [adjKind, setAdjKind] = useState("earning");
  const [adjLabel, setAdjLabel] = useState("");
  const [adjAmount, setAdjAmount] = useState("");

  const load = useCallback(async () => {
    setError(null);
    const { data: r, error: e } = await hrSupabase.from("payroll_runs").select("*").eq("id", runId).maybeSingle();
    if (e || !r) {
      setError(e?.message || "Payroll not found.");
      return;
    }
    setRun(r as Run);
    const [l, a, s] = await Promise.all([
      hrSupabase.from("payroll_lines").select("*").eq("run_id", runId),
      hrSupabase.from("payroll_adjustments").select("*").eq("run_id", runId).order("created_at"),
      hrRpc<StaffRow[]>("hr_staff_list", { p_tenant: (r as Run).tenant_id }).catch(() => [] as StaffRow[]),
    ]);
    setLines((l.data || []) as Line[]);
    setAdjustments((a.data || []) as Adjustment[]);
    setStaff(s || []);
  }, [runId]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (access.tenantId) void load();
  }, [access.tenantId, load]);

  const names = useMemo(() => new Map(staff.map((s) => [s.user_id, s.name])), [staff]);
  const sorted = [...lines].sort((a, b) => (names.get(a.user_id) || "").localeCompare(names.get(b.user_id) || ""));
  const draft = run?.status === "draft";
  const total = lines.reduce((sum, l) => sum + n(l.net), 0);

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(ok);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  }

  function changeAbsences(l: Line) {
    const days = window.prompt(
      `Absent days for ${names.get(l.user_id) || "this person"} (computed: ${l.absent_dates.length}). Whole or half days. Leave empty to go back to the computed number.`,
      l.absent_override ?? "",
    );
    if (days === null) return;
    if (days.trim() === "") {
      void act(() => hrRpc("hr_set_absent_override", { p_line: l.id, p_days: null, p_note: null }), "Back to the computed absences.");
      return;
    }
    const note = window.prompt("Why? (kept with the payroll)", l.absent_override_note || "");
    if (!note?.trim()) return;
    void act(() => hrRpc("hr_set_absent_override", { p_line: l.id, p_days: Number(days), p_note: note.trim() }), "Absences changed.");
  }

  function addAdjustment(l: Line) {
    const amount = Number(adjAmount.replace(/,/g, ""));
    if (!adjLabel.trim() || !Number.isFinite(amount) || amount <= 0) return setError("Enter what it is for and the amount.");
    void act(async () => {
      await hrRpc("hr_add_adjustment", { p_line: l.id, p_kind: adjKind, p_label: adjLabel.trim(), p_amount: amount });
      setAdjLabel("");
      setAdjAmount("");
    }, "Added.");
  }

  function finalize() {
    if (!window.confirm("Finalize this payroll? Finalized payslips cannot be changed. Corrections go in the next payroll. Staff get their payslips in the app.")) return;
    void act(() => hrRpc("hr_finalize_run", { p_run: runId }), "Finalized. Staff can now see their payslips.");
  }

  function remove() {
    const reason = window.prompt("Delete this draft payroll? Give a reason (kept in the audit log).");
    if (!reason?.trim()) return;
    void act(async () => {
      await hrRpc("hr_delete_draft", { p_run: runId, p_reason: reason.trim() });
      router.push("/accounting/payroll");
    }, "Draft deleted.");
  }

  if (access.checking || !access.tenantId) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={access.roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting/payroll" className={styles.back}>← Payroll</Link>
            <h1>{run ? periodLabel(run.period_start, run.period_end) : "Payroll"}</h1>
            <p>
              {run ? `Pay day ${run.pay_date} · ${draft ? "Draft" : run.status === "finalized" ? "Finalized" : "Paid"}` : ""} · {lines.length} staff · total {peso(total)}
            </p>
          </div>
          <div className={styles.actions}>
            {draft && <button className={styles.tab} disabled={busy} onClick={() => void act(() => hrRpc("hr_build_run", { p_run: runId }), "Rebuilt from the latest attendance.")}>Rebuild</button>}
            {draft && <button className={styles.verify} disabled={busy} onClick={finalize}>Finalize</button>}
            {draft && <button className={styles.reject} disabled={busy} onClick={remove}>Delete draft</button>}
            {run?.status === "finalized" && (
              <button className={styles.verify} disabled={busy} onClick={() => window.confirm("Mark this payroll as paid out?") && void act(() => hrRpc("hr_mark_paid", { p_run: runId }), "Marked paid.")}>Mark paid</button>
            )}
            {run && !draft && <Link href={`/accounting/payroll/${runId}/slips`} className={styles.tab}>Payslips</Link>}
          </div>
        </section>

        {error && <div className={`${styles.notice} ${styles.error}`} role="alert">{error}</div>}
        {notice && <div className={`${styles.notice} ${styles.ok}`} role="status">{notice}</div>}
        {draft && run && run.not_set_up.length > 0 && (
          <div className={styles.notice} role="status">
            Not in this payroll (no pay details): {run.not_set_up.map((u) => names.get(u) || "Staff").join(", ")}.{" "}
            <Link href="/accounting/staff-pay">Set them up</Link> or untick &quot;Include in payroll&quot;, then Rebuild.
          </div>
        )}

        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: "left", opacity: 0.7 }}>
                <th style={cell}>Staff</th>
                <th style={cell}>Half month</th>
                <th style={cell}>Absent</th>
                <th style={cell}>Late / undertime</th>
                <th style={cell}>Other</th>
                <th style={cell}>Advance / tools</th>
                <th style={cell}>Net</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((l) => {
                const lineAdj = adjustments.filter((a) => a.line_id === l.id);
                const shortfall = l.flags.find((f) => f.startsWith("shortfall:"));
                return (
                  <Fragment key={l.id}>
                    <tr style={{ borderTop: "1px solid rgba(120,220,235,.15)" }}>
                      <td style={cell}>
                        <button className={styles.tab} onClick={() => setOpen(open === l.id ? null : l.id)}>{names.get(l.user_id) || "Staff"}</button>
                      </td>
                      <td style={cell}>
                        {peso(l.base)}
                        {l.not_employed_days > 0 && <div><small>−{peso(l.not_employed_amount)} ({l.not_employed_days} days not yet / no longer employed)</small></div>}
                      </td>
                      <td style={cell}>
                        {n(l.absent_days) > 0 ? `${n(l.absent_days)} day(s) −${peso(l.absent_amount)}` : "—"}
                        {l.absent_override !== null && <div><small>changed: {l.absent_override_note}</small></div>}
                      </td>
                      <td style={cell}>
                        {l.late_minutes > 0 ? `${l.late_minutes} min −${peso(l.late_amount)}` : "—"}
                        {l.undertime_minutes > 0 && <div><small>undertime {l.undertime_minutes} min −{peso(l.undertime_amount)}</small></div>}
                        {l.no_timeout_dates.length > 0 && <div><small style={{ color: "#ffc857" }}>no time-out: {l.no_timeout_dates.join(", ")}</small></div>}
                      </td>
                      <td style={cell}>
                        {n(l.earnings) > 0 && <div>+{peso(l.earnings)}</div>}
                        {n(l.other_deductions) > 0 && <div>−{peso(l.other_deductions)}</div>}
                        {n(l.correction_amount) > 0 && <div><small>−{peso(l.correction_amount)} {l.correction_note}</small></div>}
                        {n(l.earnings) === 0 && n(l.other_deductions) === 0 && n(l.correction_amount) === 0 && "—"}
                      </td>
                      <td style={cell}>
                        {n(l.advance_deduction) > 0 && <div>advance −{peso(l.advance_deduction)}</div>}
                        {n(l.tool_deduction) > 0 && <div>tools −{peso(l.tool_deduction)}</div>}
                        {n(l.advance_deduction) === 0 && n(l.tool_deduction) === 0 && "—"}
                      </td>
                      <td style={cell}>
                        <strong>{peso(l.net)}</strong>
                        {shortfall && <div><small style={{ color: "#ff7a8f" }}>short {peso(shortfall.split(":")[1])}, taken next payroll</small></div>}
                      </td>
                    </tr>
                    {open === l.id && (
                      <tr>
                        <td colSpan={7} style={{ padding: "8px 8px 16px" }}>
                          {l.absent_dates.length > 0 && <p style={{ margin: "0 0 6px" }}>Absent on: {l.absent_dates.join(", ")}</p>}
                          <p style={{ margin: "0 0 6px" }}>Daily rate {peso(l.daily_rate)}</p>
                          {lineAdj.length > 0 && (
                            <ul>
                              {lineAdj.map((a) => (
                                <li key={a.id}>
                                  {a.kind === "earning" ? "+" : "−"}{peso(a.amount)} {a.label}
                                  {a.source === "carry" ? " (from the previous payroll)" : ""}
                                  {draft && a.source === "manual" && (
                                    <button className={styles.tab} style={{ marginLeft: 8 }} disabled={busy} onClick={() => void act(() => hrRpc("hr_remove_adjustment", { p_adjustment: a.id }), "Removed.")}>Remove</button>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {draft && (
                            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                              <button className={styles.tab} disabled={busy} onClick={() => changeAbsences(l)}>Change absences</button>
                              <select className={styles.noteBox} style={{ width: 140, margin: 0 }} value={adjKind} onChange={(e) => setAdjKind(e.target.value)}>
                                <option value="earning">Add pay</option>
                                <option value="deduction">Deduct</option>
                              </select>
                              <input className={styles.noteBox} style={{ width: 220, margin: 0 }} placeholder="For (e.g. field day, bonus)" value={adjLabel} onChange={(e) => setAdjLabel(e.target.value)} />
                              <input className={styles.noteBox} style={{ width: 120, margin: 0 }} inputMode="decimal" placeholder="₱" value={adjAmount} onChange={(e) => setAdjAmount(e.target.value)} />
                              <button className={styles.verify} disabled={busy} onClick={() => addAdjustment(l)}>Add</button>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </main>
  );
}
