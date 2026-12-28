"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";
import { DAYS, hrRpc, hrSupabase, peso, useHrAccess, type StaffRow } from "@/lib/hrClient";

type Settings = {
  workdays: number[];
  work_end: string;
  annual_workdays: number;
  late_grace_minutes: number;
  deduct_late: boolean;
  deduct_undertime: boolean;
  advance_max_pct: number;
  advance_default_installments: number;
  contributions_enabled: boolean;
};
type Holiday = { day: string; name: string; kind: string };
type Draft = {
  employment_status: string;
  monthly_rate: string;
  rest_day: string;
  payroll_included: boolean;
  attendance_exempt: boolean;
  date_left: string;
  sss_no: string;
  philhealth_no: string;
  pagibig_no: string;
  tin: string;
};

const cell = { padding: 8 } as const;

export default function StaffPayPage() {
  const access = useHrAccess(["admin", "accounting"]);
  const tenantId = access.tenantId;
  const isAdmin = access.roles.includes("admin");
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [hDay, setHDay] = useState("");
  const [hName, setHName] = useState("");
  const [hKind, setHKind] = useState("regular");
  const [workStart, setWorkStart] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId) return;
    setLoading(true);
    setError(null);
    try {
      const [list, s, h, t] = await Promise.all([
        hrRpc<StaffRow[]>("hr_staff_list", { p_tenant: tenantId }),
        hrRpc<Settings>("hr_get_settings", { p_tenant: tenantId }),
        hrSupabase.from("hr_holidays").select("day, name, kind").eq("tenant_id", tenantId).order("day"),
        hrSupabase.from("tenants").select("work_start").eq("id", tenantId).maybeSingle(),
      ]);
      setStaff(list || []);
      setSettings(s);
      setHolidays((h.data || []) as Holiday[]);
      setWorkStart(String((t.data as { work_start?: string } | null)?.work_start || "08:00").slice(0, 5));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load.");
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tenantId) void load();
  }, [tenantId, load]);

  async function run(action: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(ok);
      await load();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function startEdit(row: StaffRow) {
    setEditing(row.user_id);
    setDraft({
      employment_status: row.employment_status || "probationary",
      monthly_rate: row.monthly_rate ? String(Number(row.monthly_rate)) : "",
      rest_day: row.rest_day === null ? "0" : String(row.rest_day),
      payroll_included: row.payroll_included ?? true,
      attendance_exempt: row.attendance_exempt ?? false,
      date_left: row.date_left || "",
      sss_no: row.sss_no || "",
      philhealth_no: row.philhealth_no || "",
      pagibig_no: row.pagibig_no || "",
      tin: row.tin || "",
    });
  }

  async function saveStaff() {
    if (!editing || !draft || !tenantId) return;
    const rate = Number(draft.monthly_rate.replace(/,/g, ""));
    if (!Number.isFinite(rate) || rate < 0) return setError("Enter the monthly salary.");
    const ok = await run(
      () =>
        hrRpc("hr_save_staff_pay", {
          p_tenant: tenantId,
          p_user: editing,
          p_data: { ...draft, monthly_rate: rate, rest_day: Number(draft.rest_day) },
        }),
      "Pay details saved.",
    );
    if (ok) setEditing(null);
  }

  async function saveSettings() {
    if (!settings || !tenantId) return;
    await run(() => hrRpc("hr_save_settings", { p_tenant: tenantId, p_settings: settings }), "HR settings saved.");
  }

  if (access.checking || !tenantId) return <PkcLoader />;
  const notSetUp = staff.filter((s) => s.monthly_rate === null).length;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => settings && setSettings({ ...settings, [k]: v });

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={access.roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>← Accounting</Link>
            <h1>Staff pay (HR)</h1>
            <p>
              Each person&apos;s status, monthly salary and rest day. Payroll on the 15th and 30th uses these with
              attendance. <Link href="/accounting/payroll">Payroll</Link> · <Link href="/accounting/advances">Cash advances</Link> ·{" "}
              <Link href="/inventory/tools">Field tools</Link>
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load()} disabled={loading}>
            {loading ? "Loading…" : "↻ Refresh"}
          </button>
        </section>

        {error && <div className={`${styles.notice} ${styles.error}`} role="alert">{error}</div>}
        {notice && <div className={`${styles.notice} ${styles.ok}`} role="status">{notice}</div>}
        {notSetUp > 0 && (
          <div className={styles.notice} role="status">
            {notSetUp} staff {notSetUp === 1 ? "has" : "have"} no pay details yet and will not be in payroll.
          </div>
        )}

        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: "left", opacity: 0.7 }}>
                <th style={cell}>Name</th>
                <th style={cell}>Role</th>
                <th style={cell}>Status</th>
                <th style={cell}>Monthly</th>
                <th style={cell}>Rest day</th>
                <th style={cell}>In payroll</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {staff.map((s) => (
                <tr key={s.user_id} style={{ borderTop: "1px solid rgba(120,220,235,.15)" }}>
                  <td style={cell}>
                    {s.name}
                    {s.employee_number ? <small style={{ opacity: 0.6 }}> · {s.employee_number}</small> : null}
                  </td>
                  <td style={cell}>{s.role}</td>
                  <td style={cell}>{s.employment_status || <em style={{ opacity: 0.6 }}>not set up</em>}</td>
                  <td style={cell}>{s.monthly_rate === null ? "—" : peso(s.monthly_rate)}</td>
                  <td style={cell}>{s.rest_day === null ? "—" : DAYS[s.rest_day]}</td>
                  <td style={cell}>
                    {s.monthly_rate === null ? "—" : s.payroll_included ? (s.attendance_exempt ? "Yes (no time-in)" : "Yes") : "No"}
                    {s.date_left ? <small> · left {s.date_left}</small> : null}
                  </td>
                  <td style={cell}>
                    <button className={styles.tab} onClick={() => startEdit(s)} disabled={busy}>Edit</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {editing && draft && (
          <section className={styles.card} style={{ marginTop: 16 }}>
            <header>
              <div>
                <strong>Pay details: {staff.find((s) => s.user_id === editing)?.name}</strong>
                <small>Cash advances are for Regular staff only.</small>
              </div>
            </header>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(200px,1fr))", gap: 12 }}>
              <label>Status
                <select className={styles.noteBox} value={draft.employment_status} onChange={(e) => setDraft({ ...draft, employment_status: e.target.value })}>
                  <option value="regular">Regular</option>
                  <option value="probationary">Probationary</option>
                  <option value="contractual">Contractual</option>
                </select>
              </label>
              <label>Monthly salary (₱)
                <input className={styles.noteBox} inputMode="decimal" value={draft.monthly_rate} onChange={(e) => setDraft({ ...draft, monthly_rate: e.target.value })} />
              </label>
              <label>Rest day
                <select className={styles.noteBox} value={draft.rest_day} onChange={(e) => setDraft({ ...draft, rest_day: e.target.value })}>
                  {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                </select>
              </label>
              <label>Last day (if leaving)
                <input type="date" className={styles.noteBox} value={draft.date_left} onChange={(e) => setDraft({ ...draft, date_left: e.target.value })} />
              </label>
              <label>SSS no.<input className={styles.noteBox} value={draft.sss_no} onChange={(e) => setDraft({ ...draft, sss_no: e.target.value })} /></label>
              <label>PhilHealth no.<input className={styles.noteBox} value={draft.philhealth_no} onChange={(e) => setDraft({ ...draft, philhealth_no: e.target.value })} /></label>
              <label>Pag-IBIG no.<input className={styles.noteBox} value={draft.pagibig_no} onChange={(e) => setDraft({ ...draft, pagibig_no: e.target.value })} /></label>
              <label>TIN<input className={styles.noteBox} value={draft.tin} onChange={(e) => setDraft({ ...draft, tin: e.target.value })} /></label>
            </div>
            <p>
              <label><input type="checkbox" checked={draft.payroll_included} onChange={(e) => setDraft({ ...draft, payroll_included: e.target.checked })} /> Include in payroll</label>{" "}
              <label><input type="checkbox" checked={draft.attendance_exempt} onChange={(e) => setDraft({ ...draft, attendance_exempt: e.target.checked })} /> Does not time in (never marked absent or late)</label>
            </p>
            <div className={styles.actions}>
              <button className={styles.reject} onClick={() => setEditing(null)} disabled={busy}>Cancel</button>
              <button className={styles.verify} onClick={() => void saveStaff()} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
            </div>
          </section>
        )}

        {settings && (
          <section className={styles.card} style={{ marginTop: 24 }}>
            <header>
              <div>
                <strong>HR settings</strong>
                <small>{isAdmin ? "Only admin can change these." : "Ask an admin to change these."}</small>
              </div>
            </header>
            <p style={{ margin: "0 0 12px" }}>
              Open days:{" "}
              {DAYS.map((d, i) => (
                <label key={d} style={{ marginRight: 10 }}>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={settings.workdays.includes(i)}
                    onChange={(e) => set("workdays", e.target.checked ? [...settings.workdays, i].sort() : settings.workdays.filter((x) => x !== i))}
                  />{" "}
                  {d.slice(0, 3)}
                </label>
              ))}
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(220px,1fr))", gap: 12 }}>
              <label>Work starts (lates count from this)
                <input type="time" className={styles.noteBox} disabled value={workStart || "08:00"} readOnly />
                <small>Change it on <Link href="/accounting/attendance">Attendance</Link>, with the office location.</small>
              </label>
              <label>Work ends
                <input type="time" className={styles.noteBox} disabled={!isAdmin} value={settings.work_end.slice(0, 5)} onChange={(e) => set("work_end", e.target.value)} />
              </label>
              <label>Working days a year (daily rate = monthly × 12 ÷ this)
                <input className={styles.noteBox} disabled={!isAdmin} inputMode="numeric" value={settings.annual_workdays} onChange={(e) => set("annual_workdays", Number(e.target.value))} />
              </label>
              <label>Late grace (minutes)
                <input className={styles.noteBox} disabled={!isAdmin} inputMode="numeric" value={settings.late_grace_minutes} onChange={(e) => set("late_grace_minutes", Number(e.target.value))} />
              </label>
              <label>Cash advance limit (% of monthly salary)
                <input className={styles.noteBox} disabled={!isAdmin} inputMode="decimal" value={settings.advance_max_pct} onChange={(e) => set("advance_max_pct", Number(e.target.value))} />
              </label>
              <label>Paydays to repay an advance (default)
                <input className={styles.noteBox} disabled={!isAdmin} inputMode="numeric" value={settings.advance_default_installments} onChange={(e) => set("advance_default_installments", Number(e.target.value))} />
              </label>
            </div>
            <p>
              <label><input type="checkbox" disabled={!isAdmin} checked={settings.deduct_late} onChange={(e) => set("deduct_late", e.target.checked)} /> Deduct lates</label>{" "}
              <label><input type="checkbox" disabled={!isAdmin} checked={settings.deduct_undertime} onChange={(e) => set("deduct_undertime", e.target.checked)} /> Deduct undertime (leaving before work ends)</label>
            </p>
            {!settings.contributions_enabled && (
              <p style={{ opacity: 0.8 }}>
                SSS, PhilHealth and Pag-IBIG are required by law for employers. Bizoft does not compute them yet.
              </p>
            )}
            {isAdmin && (
              <div className={styles.actions}>
                <button className={styles.verify} onClick={() => void saveSettings()} disabled={busy}>Save settings</button>
              </div>
            )}
          </section>
        )}

        <section className={styles.card} style={{ marginTop: 24 }}>
          <header>
            <div>
              <strong>Holidays</strong>
              <small>A holiday is a day off for everyone: nobody is marked absent. No holiday pay is added.</small>
            </div>
          </header>
          {holidays.length === 0 ? (
            <p style={{ opacity: 0.7 }}>No holidays listed.</p>
          ) : (
            <ul>
              {holidays.map((h) => (
                <li key={h.day}>
                  {h.day} · {h.name} ({h.kind}){" "}
                  <button
                    className={styles.tab}
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const { error: e } = await hrSupabase.from("hr_holidays").delete().eq("tenant_id", tenantId).eq("day", h.day);
                        if (e) throw new Error(e.message);
                      }, "Holiday removed.")
                    }
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input type="date" className={styles.noteBox} style={{ width: 170, margin: 0 }} value={hDay} onChange={(e) => setHDay(e.target.value)} />
            <input className={styles.noteBox} style={{ width: 220, margin: 0 }} placeholder="Name" value={hName} onChange={(e) => setHName(e.target.value)} />
            <select className={styles.noteBox} style={{ width: 140, margin: 0 }} value={hKind} onChange={(e) => setHKind(e.target.value)}>
              <option value="regular">Regular</option>
              <option value="special">Special</option>
            </select>
            <button
              className={styles.tab}
              disabled={busy || !hDay || !hName.trim()}
              onClick={() =>
                void run(async () => {
                  const { error: e } = await hrSupabase.from("hr_holidays").insert({ tenant_id: tenantId, day: hDay, name: hName.trim(), kind: hKind });
                  if (e) throw new Error(e.message);
                  setHDay("");
                  setHName("");
                }, "Holiday added.")
              }
            >
              Add holiday
            </button>
          </div>
        </section>
      </div>
    </main>
  );
}
