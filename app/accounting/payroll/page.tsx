"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";
import { hrRpc, hrSupabase, periodLabel, phToday, useHrAccess } from "@/lib/hrClient";

type Run = { id: string; period_start: string; period_end: string; pay_date: string; status: string; not_set_up: string[] };

/** The 1st or 16th that starts the cutoff holding `day` (YYYY-MM-DD), and the one before it. */
function cutoffStarts(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  const current = `${y}-${pad(m)}-${d <= 15 ? "01" : "16"}`;
  const previous = d <= 15 ? (m === 1 ? `${y - 1}-12-16` : `${y}-${pad(m - 1)}-16`) : `${y}-${pad(m)}-01`;
  return { current, previous };
}

export default function PayrollPage() {
  const access = useHrAccess(["admin", "accounting"]);
  const router = useRouter();
  const tenantId = access.tenantId;
  const [runs, setRuns] = useState<Run[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const starts = cutoffStarts(phToday());
  const [start, setStart] = useState(starts.current);

  const load = useCallback(async () => {
    if (!tenantId) return;
    const { data, error: e } = await hrSupabase
      .from("payroll_runs")
      .select("id, period_start, period_end, pay_date, status, not_set_up")
      .eq("tenant_id", tenantId)
      .order("period_start", { ascending: false });
    if (e) setError(e.message);
    else setRuns((data || []) as Run[]);
  }, [tenantId]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tenantId) void load();
  }, [tenantId, load]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const id = await hrRpc<string>("hr_create_run", { p_tenant: tenantId, p_period_start: start });
      router.push(`/accounting/payroll/${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not make the payroll.");
      setBusy(false);
    }
  }

  if (access.checking || !tenantId) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={access.roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting/staff-pay" className={styles.back}>← Staff pay</Link>
            <h1>Payroll</h1>
            <p>
              Cutoffs 1st-15th (paid on the 15th) and 16th-end of month (paid on the 30th). Pay is built from the monthly
              salary, attendance, released cash advances and tool charges. Check the draft, then finalize it.
            </p>
          </div>
        </section>

        {error && <div className={`${styles.notice} ${styles.error}`} role="alert">{error}</div>}

        <section className={styles.card}>
          <header>
            <div>
              <strong>New payroll</strong>
              <small>Opening a cutoff that already has a payroll opens that one.</small>
            </div>
          </header>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <select className={styles.noteBox} style={{ width: 260, margin: 0 }} value={start} onChange={(e) => setStart(e.target.value)}>
              <option value={starts.current}>This cutoff (from {starts.current})</option>
              <option value={starts.previous}>Previous cutoff (from {starts.previous})</option>
            </select>
            <input
              type="date"
              className={styles.noteBox}
              style={{ width: 170, margin: 0 }}
              value={start}
              onChange={(e) => setStart(e.target.value)}
              title="Any 1st or 16th"
            />
            <button className={styles.verify} onClick={() => void create()} disabled={busy}>
              {busy ? "Building…" : "Build payroll"}
            </button>
          </div>
        </section>

        {runs.length === 0 ? (
          <div className={styles.empty} style={{ marginTop: 16 }}>No payrolls yet.</div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, marginTop: 16 }}>
            {runs.map((r) => (
              <li key={r.id} className={styles.card} style={{ marginBottom: 8 }}>
                <header>
                  <div>
                    <strong>
                      <Link href={`/accounting/payroll/${r.id}`}>{periodLabel(r.period_start, r.period_end)}</Link>
                    </strong>
                    <small>
                      Pay day {r.pay_date} · {r.status === "draft" ? "Draft" : r.status === "finalized" ? "Finalized (not yet paid)" : "Paid"}
                      {r.status === "draft" && r.not_set_up.length > 0 ? ` · ${r.not_set_up.length} staff not set up` : ""}
                    </small>
                  </div>
                  {r.status !== "draft" && <Link href={`/accounting/payroll/${r.id}/slips`}>Payslips</Link>}
                </header>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
