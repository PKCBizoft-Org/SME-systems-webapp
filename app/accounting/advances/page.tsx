"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";
import { hrRpc, hrSupabase, peso, useHrAccess, type StaffRow } from "@/lib/hrClient";

type Advance = {
  id: string;
  user_id: string;
  amount: string;
  reason: string;
  installments: number;
  status: string;
  requested_at: string;
  reject_reason: string | null;
  released_at: string | null;
};
type Tab = "requested" | "approved" | "released" | "closed";
const TABS: [Tab, string][] = [["requested", "Requested"], ["approved", "Approved (to release)"], ["released", "Released (being repaid)"], ["closed", "Closed"]];
const cell = { padding: 8 } as const;

export default function AdvancesPage() {
  const access = useHrAccess(["admin", "accounting"]);
  const tenantId = access.tenantId;
  const [tab, setTab] = useState<Tab>("requested");
  const [rows, setRows] = useState<Advance[]>([]);
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newUser, setNewUser] = useState("");
  const [newAmount, setNewAmount] = useState("");
  const [newReason, setNewReason] = useState("");
  const [newPaydays, setNewPaydays] = useState("2");
  const [room, setRoom] = useState<number | null>(null);

  const load = useCallback(async () => {
    if (!tenantId) return;
    setError(null);
    try {
      const [{ data, error: e }, list] = await Promise.all([
        hrSupabase.from("cash_advances").select("*").eq("tenant_id", tenantId).order("requested_at", { ascending: false }),
        hrRpc<StaffRow[]>("hr_staff_list", { p_tenant: tenantId }),
      ]);
      if (e) throw new Error(e.message);
      const advances = (data || []) as Advance[];
      setRows(advances);
      setStaff(list || []);
      const open = advances.filter((a) => a.status === "released");
      const pairs = await Promise.all(
        open.map(async (a) => [a.id, Number(await hrRpc<number>("hr_advance_balance", { p_advance: a.id }))] as const),
      );
      setBalances(Object.fromEntries(pairs));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load.");
    }
  }, [tenantId]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tenantId) void load();
  }, [tenantId, load]);

  useEffect(() => {
    if (!tenantId || !newUser) return;
    let cancelled = false;
    void hrRpc<number>("hr_advance_room", { p_tenant: tenantId, p_user: newUser })
      .then((v) => !cancelled && setRoom(Number(v)))
      .catch(() => !cancelled && setRoom(null));
    return () => {
      cancelled = true;
    };
  }, [tenantId, newUser]);

  const names = useMemo(() => new Map(staff.map((s) => [s.user_id, s.name])), [staff]);
  const regular = staff.filter((s) => s.employment_status === "regular");
  const shown = rows.filter((r) => (tab === "closed" ? ["rejected", "cancelled", "paid_off"].includes(r.status) : r.status === tab));

  async function run(action: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(ok);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  }

  function reject(a: Advance) {
    const reason = window.prompt("Why is this cash advance not approved? (the staff member sees this)");
    if (!reason?.trim()) return;
    void run(() => hrRpc("hr_decide_advance", { p_advance: a.id, p_approve: false, p_reason: reason.trim() }), "Rejected. The staff member was told.");
  }

  function create() {
    const amount = Number(newAmount.replace(/,/g, ""));
    if (!newUser) return setError("Choose the staff member.");
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter the amount.");
    void run(async () => {
      await hrRpc("hr_create_advance", { p_tenant: tenantId, p_user: newUser, p_amount: amount, p_reason: newReason.trim(), p_installments: Number(newPaydays) });
      setNewAmount("");
      setNewReason("");
      setTab("approved");
    }, "Cash advance added. Release it when the cash is handed over.");
  }

  if (access.checking || !tenantId) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={access.roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting/staff-pay" className={styles.back}>← Staff pay</Link>
            <h1>Cash advances</h1>
            <p>
              Regular staff only. Unpaid advances can&apos;t pass the limit in HR settings (a share of the monthly salary).
              A released advance comes off the next paydays automatically.
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load()} disabled={busy}>↻ Refresh</button>
        </section>

        {error && <div className={`${styles.notice} ${styles.error}`} role="alert">{error}</div>}
        {notice && <div className={`${styles.notice} ${styles.ok}`} role="status">{notice}</div>}

        <div className={styles.tabs}>
          {TABS.map(([key, label]) => (
            <button key={key} className={styles.tab} aria-pressed={tab === key} onClick={() => setTab(key)}>
              {label} ({rows.filter((r) => (key === "closed" ? ["rejected", "cancelled", "paid_off"].includes(r.status) : r.status === key)).length})
            </button>
          ))}
        </div>

        {shown.length === 0 ? (
          <div className={styles.empty}>Nothing here.</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
              <thead>
                <tr style={{ textAlign: "left", opacity: 0.7 }}>
                  <th style={cell}>Staff</th>
                  <th style={cell}>Amount</th>
                  <th style={cell}>For</th>
                  <th style={cell}>Paydays</th>
                  <th style={cell}>Asked</th>
                  <th style={cell}>{tab === "released" ? "Still owed" : "Status"}</th>
                  <th style={cell} />
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => (
                  <tr key={a.id} style={{ borderTop: "1px solid rgba(120,220,235,.15)" }}>
                    <td style={cell}>{names.get(a.user_id) || "Staff"}</td>
                    <td style={cell}>{peso(a.amount)}</td>
                    <td style={cell}>{a.reason}</td>
                    <td style={cell}>{a.installments}</td>
                    <td style={cell}>{new Date(a.requested_at).toLocaleDateString("en-PH", { timeZone: "Asia/Manila" })}</td>
                    <td style={cell}>
                      {tab === "released" ? peso(balances[a.id] ?? a.amount) : a.status.replace("_", " ")}
                      {a.reject_reason ? <small> · {a.reject_reason}</small> : null}
                    </td>
                    <td style={cell}>
                      {a.status === "requested" && (
                        <>
                          <button className={styles.verify} disabled={busy} onClick={() => void run(() => hrRpc("hr_decide_advance", { p_advance: a.id, p_approve: true }), "Approved. Release it when the cash is handed over.")}>Approve</button>{" "}
                          <button className={styles.reject} disabled={busy} onClick={() => reject(a)}>Reject</button>
                        </>
                      )}
                      {a.status === "approved" && (
                        <button
                          className={styles.verify}
                          disabled={busy}
                          onClick={() => window.confirm(`Release ${peso(a.amount)} to ${names.get(a.user_id) || "this staff member"} now? It will be taken from the next paydays.`) &&
                            void run(() => hrRpc("hr_release_advance", { p_advance: a.id }), "Released.")}
                        >
                          Release (cash handed over)
                        </button>
                      )}{" "}
                      {["requested", "approved", "released"].includes(a.status) && (
                        <button
                          className={styles.tab}
                          disabled={busy}
                          onClick={() =>
                            window.confirm(a.status === "released" ? "Cancel this released cash advance? Only possible before any payslip took part of it (for an amount entered by mistake)." : "Cancel this cash advance?") &&
                            void run(() => hrRpc("hr_cancel_advance", { p_advance: a.id }), "Cancelled.")
                          }
                        >
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <section className={styles.card} style={{ marginTop: 24 }}>
          <header>
            <div>
              <strong>Add a cash advance</strong>
              <small>For an advance asked in person. It starts as approved.</small>
            </div>
          </header>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(200px,1fr))", gap: 12 }}>
            <label>Staff (Regular only)
              <select className={styles.noteBox} value={newUser} onChange={(e) => setNewUser(e.target.value)}>
                <option value="">Choose…</option>
                {regular.map((s) => <option key={s.user_id} value={s.user_id}>{s.name}</option>)}
              </select>
            </label>
            <label>Amount (₱){room !== null && newUser ? <small> · up to {peso(room)}</small> : null}
              <input className={styles.noteBox} inputMode="decimal" value={newAmount} onChange={(e) => setNewAmount(e.target.value)} />
            </label>
            <label>Paydays to repay
              <select className={styles.noteBox} value={newPaydays} onChange={(e) => setNewPaydays(e.target.value)}>
                {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label>What it is for
              <input className={styles.noteBox} value={newReason} maxLength={300} onChange={(e) => setNewReason(e.target.value)} />
            </label>
          </div>
          <div className={styles.actions}>
            <button className={styles.verify} disabled={busy || !newReason.trim()} onClick={create}>Add cash advance</button>
          </div>
        </section>
      </div>
    </main>
  );
}
