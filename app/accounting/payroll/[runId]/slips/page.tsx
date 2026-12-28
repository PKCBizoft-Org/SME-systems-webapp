"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { PkcLoader } from "../../../../components/PkcLoader";
import { hrRpc, hrSupabase, peso, periodLabel, useHrAccess } from "@/lib/hrClient";

type Slip = {
  id: string;
  user_id: string;
  business: string;
  employee: string;
  employee_number: string | null;
  period_start: string;
  period_end: string;
  pay_date: string;
  base: number;
  daily_rate: number;
  not_employed_days: number;
  not_employed_amount: number;
  absent_days: number;
  absent_dates: string[];
  absent_amount: number;
  late_minutes: number;
  late_amount: number;
  undertime_minutes: number;
  undertime_amount: number;
  correction_amount: number;
  correction_note: string | null;
  tool_deduction: number;
  advance_deduction: number;
  net: number;
  adjustments: { kind: string; label: string; amount: number; source: string }[];
  advances: { reason: string; amount: number; balance: number }[];
};

const row = (label: string, amount: number, minus = false) =>
  amount ? (
    <tr key={label}>
      <td>{label}</td>
      <td style={{ textAlign: "right" }}>{minus ? "−" : ""}{peso(amount)}</td>
    </tr>
  ) : null;

export default function PayslipsPage() {
  const access = useHrAccess(["admin", "accounting"]);
  const params = useParams();
  const runId = String(Array.isArray(params.runId) ? params.runId[0] : params.runId);
  const [slips, setSlips] = useState<Slip[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!access.tenantId) return;
    let cancelled = false;
    // ?user=<id> prints one payslip.
    const only = new URLSearchParams(window.location.search).get("user");
    void (async () => {
      try {
        let q = hrSupabase.from("payroll_lines").select("id").eq("run_id", runId);
        if (only) q = q.eq("user_id", only);
        const { data, error: e } = await q;
        if (e) throw new Error(e.message);
        const all = await Promise.all((data || []).map((l) => hrRpc<Slip>("hr_payslip", { p_line: l.id })));
        if (!cancelled) setSlips(all.sort((a, b) => a.employee.localeCompare(b.employee)));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load the payslips.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [access.tenantId, runId]);

  // The printed or saved PDF takes its file name from the page title.
  useEffect(() => {
    const first = slips?.[0];
    if (first) document.title = `Payslips ${periodLabel(first.period_start, first.period_end)} | ${first.business}`;
  }, [slips]);

  if (access.checking || (!slips && !error)) return <PkcLoader />;

  return (
    <main style={{ background: "#fff", color: "#111", minHeight: "100vh", padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <style>{`@media print { .no-print { display: none } .slip { page-break-after: always; border: none !important } }
        .slip table { width: 100%; border-collapse: collapse } .slip td { padding: 4px 0; border-bottom: 1px solid #eee }`}</style>
      <div className="no-print" style={{ marginBottom: 16, display: "flex", gap: 12 }}>
        <Link href={`/accounting/payroll/${runId}`}>← Back</Link>
        <button onClick={() => window.print()}>Print / save as PDF</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {(slips || []).map((s) => {
        const earn = s.adjustments.filter((a) => a.kind === "earning");
        const ded = s.adjustments.filter((a) => a.kind === "deduction");
        return (
          <section key={s.id} className="slip" style={{ maxWidth: 560, margin: "0 auto 32px", border: "1px solid #ddd", padding: 24 }}>
            <h2 style={{ margin: 0 }}>{s.business}</h2>
            <p style={{ margin: "4px 0 16px" }}>
              Payslip · {periodLabel(s.period_start, s.period_end)} · paid {s.pay_date}
            </p>
            <p style={{ margin: "0 0 12px" }}>
              <strong>{s.employee}</strong>
              {s.employee_number ? ` · ${s.employee_number}` : ""}
            </p>
            <table>
              <tbody>
                {row("Half-month salary", s.base)}
                {earn.map((a) => row(a.label, a.amount))}
                {row(`Not yet / no longer employed (${s.not_employed_days} days)`, s.not_employed_amount, true)}
                {row(`Absent ${s.absent_days} day(s)${s.absent_dates.length ? `: ${s.absent_dates.join(", ")}` : ""}`, s.absent_amount, true)}
                {row(`Late ${s.late_minutes} min`, s.late_amount, true)}
                {row(`Undertime ${s.undertime_minutes} min`, s.undertime_amount, true)}
                {row(s.correction_note || "Correction from the previous payroll", s.correction_amount, true)}
                {ded.map((a) => row(a.label, a.amount, true))}
                {row("Tool charge", s.tool_deduction, true)}
                {row("Cash advance", s.advance_deduction, true)}
                <tr>
                  <td><strong>Net pay</strong></td>
                  <td style={{ textAlign: "right" }}><strong>{peso(s.net)}</strong></td>
                </tr>
              </tbody>
            </table>
            {s.advances.length > 0 && (
              <p style={{ fontSize: 13, marginTop: 12 }}>
                Cash advance still owed: {s.advances.map((a) => `${peso(a.balance)} (${a.reason})`).join(", ")}
              </p>
            )}
            <p style={{ fontSize: 12, color: "#666", marginTop: 16 }}>Daily rate {peso(s.daily_rate)}. Received by: ____________________</p>
          </section>
        );
      })}
    </main>
  );
}
