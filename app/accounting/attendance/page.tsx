"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";
import { appConfirm } from "@/app/components/AppDialog";

type Row = {
  user_id: string;
  name: string;
  employee: string;
  role: string;
  day: string;
  first_in: string | null;
  last_out: string | null;
  minutes: number;
  late: boolean;
  open: boolean;
  methods: string[];
  in_lat: number | null;
  in_lng: number | null;
  in_distance: number | null;
};
type Settings = { business: string; lat: number | null; lng: number | null; radius: number; start: string; officeIps: string[]; currentIp: string | null };

const supabase = createClient();
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
const clock = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit" }) : "—";
const hours = (m: number) => (m > 0 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : "—");

async function api(path: string, init?: RequestInit) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Your session expired. Please sign in again.");
  const response = await fetch(path, { ...init, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || "The request failed.");
  return body;
}

export default function AttendancePage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);

  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [qrSvg, setQrSvg] = useState<string | null>(null);
  const [staffCount, setStaffCount] = useState(0);

  const [settings, setSettings] = useState<Settings | null>(null);
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [radius, setRadius] = useState("150");
  const [start, setStart] = useState("08:00");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async (f: string, t: string) => {
    setLoading(true);
    setError(null);
    try {
      const body = await api(`/api/hr/attendance?from=${f}&to=${t}`);
      setRows(body.rows || []);
      setIsAdmin(Boolean(body.isAdmin));
      setQrSvg(body.qrSvg || null);
      setStaffCount(body.staffCount || 0);
      const s = body.settings as Settings;
      setSettings(s);
      setLat(s.lat === null ? "" : String(s.lat));
      setLng(s.lng === null ? "" : String(s.lng));
      setRadius(String(s.radius));
      setStart(s.start);
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "Could not load attendance.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkAccess() {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (cancelled) return;
      if (sessionError || !data.session) {
        router.replace("/login");
        return;
      }
      const { data: memberships, error: membershipError } = await supabase
        .from("tenant_users")
        .select("role")
        .eq("user_id", data.session.user.id);
      if (cancelled) return;
      const roles = (memberships || []).map((item) => item.role);
      if (membershipError || (!roles.includes("admin") && !roles.includes("accounting"))) {
        router.replace("/clients");
        return;
      }
      setStaffRoles(roles.filter((role): role is string => Boolean(role)));
      setAuthorized(true);
      setCheckingAccess(false);
    }
    void checkAccess();
    return () => {
      cancelled = true;
    };
  }, [router]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (authorized) void load(from, to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorized, load]);

  async function save() {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      await api("/api/hr/attendance", {
        method: "POST",
        body: JSON.stringify({ action: "settings", lat: Number(lat), lng: Number(lng), radius: Number(radius), start }),
      });
      setNotice("Saved. QR time-ins now check this office location.");
      await load(from, to);
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "Could not save.");
    } finally {
      setSaving(false);
    }
  }

  async function newQr() {
    if (!(await appConfirm("The printed QR code stops working right away, so print and post the new one.", { title: "Make a new QR code?", yes: "Make new QR" }))) return;
    try {
      await api("/api/hr/attendance", { method: "POST", body: JSON.stringify({ action: "new_qr" }) });
      setNotice("New QR made. Print it and replace the old one at the office.");
      await load(from, to);
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "Could not make a new QR.");
    }
  }

  async function officeNetwork(action: "add_ip" | "clear_ips") {
    if (action === "clear_ips" && !(await appConfirm("Office staff cannot time in on a computer until a network is saved again.", { title: "Forget all saved office networks?", yes: "Forget networks", danger: true }))) return;
    try {
      await api("/api/hr/attendance", { method: "POST", body: JSON.stringify({ action }) });
      setNotice(action === "add_ip" ? "Saved. Computers on this internet connection can now time in." : "Office networks cleared.");
      await load(from, to);
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "Could not save the network.");
    }
  }

  function useHere() {
    if (!navigator.geolocation) {
      setError("This browser cannot read your location.");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLat(pos.coords.latitude.toFixed(6));
        setLng(pos.coords.longitude.toFixed(6));
        setNotice(`Location read (accurate to about ${Math.round(pos.coords.accuracy)} m). Press Save to use it.`);
      },
      () => setError("Allow location access in the browser, or type the office coordinates."),
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  // The QR as an image (never inserted as HTML).
  const qrSrc = qrSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}` : null;

  function printQr() {
    if (!qrSrc) return;
    const w = window.open("", "_blank");
    if (!w) return;
    const doc = w.document;
    doc.title = "Time in QR";
    doc.body.style.cssText = "font-family:sans-serif;text-align:center;padding:40px";
    const h1 = doc.createElement("h1");
    h1.textContent = `${settings?.business || ""} — Time in / Time out`;
    const img = doc.createElement("img");
    img.src = qrSrc;
    img.alt = "Office time-in QR";
    img.style.cssText = "width:420px;margin:24px auto;display:block";
    const p = doc.createElement("p");
    p.style.fontSize = "20px";
    p.textContent = "Open the app → Time in → Scan office QR";
    doc.body.append(h1, img, p);
    img.onload = () => {
      w.focus();
      w.print();
    };
  }

  function exportCsv() {
    const head = ["Day", "Name", "Employee ID", "Role", "Time in", "Time out", "Hours", "Late", "Method", "Still timed in"];
    const lines = rows.map((r) =>
      [r.day, r.name, r.employee, r.role, clock(r.first_in), clock(r.last_out), (r.minutes / 60).toFixed(2), r.late ? "yes" : "", r.methods.join("+"), r.open ? "yes" : ""]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(","),
    );
    const blob = new Blob([[head.join(","), ...lines].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `attendance-${from}-to-${to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (checkingAccess) return <PkcLoader />;
  if (!authorized) return null;

  const lateCount = rows.filter((r) => r.late).length;
  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={staffRoles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>
              ← Accounting
            </Link>
            <h1>Attendance</h1>
            <p>
              Technicians and collectors time in and out in the app by scanning the office QR. It only works at the office
              (the phone&apos;s GPS must be near it). Late = first time in after {settings?.start || "08:00"}.
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load(from, to)} disabled={loading}>
            {loading ? "Loading…" : "↻ Refresh"}
          </button>
        </section>

        {error && (
          <div className={`${styles.notice} ${styles.error}`} role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className={`${styles.notice} ${styles.ok}`} role="status">
            {notice}
          </div>
        )}

        <div className={styles.tabs} style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <button className={styles.tab} onClick={() => { setFrom(today()); setTo(today()); void load(today(), today()); }}>Today</button>
          <button className={styles.tab} onClick={() => { setFrom(daysAgo(6)); setTo(today()); void load(daysAgo(6), today()); }}>Last 7 days</button>
          <button className={styles.tab} onClick={() => { setFrom(daysAgo(29)); setTo(today()); void load(daysAgo(29), today()); }}>Last 30 days</button>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={styles.noteBox} style={{ width: 160, margin: 0 }} />
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={styles.noteBox} style={{ width: 160, margin: 0 }} />
          <button className={styles.tab} onClick={() => void load(from, to)}>Show</button>
          <button className={styles.tab} onClick={exportCsv} disabled={rows.length === 0}>Export CSV</button>
        </div>

        <p style={{ opacity: 0.75, margin: "6px 0 12px" }}>
          {rows.length} record{rows.length === 1 ? "" : "s"} · {lateCount} late · {staffCount} staff who use the app
        </p>

        {rows.length === 0 ? (
          <div className={styles.empty}>{loading ? "Loading…" : "Nobody timed in for these days."}</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
              <thead>
                <tr style={{ textAlign: "left", opacity: 0.7 }}>
                  <th style={{ padding: 8 }}>Day</th>
                  <th style={{ padding: 8 }}>Name</th>
                  <th style={{ padding: 8 }}>Role</th>
                  <th style={{ padding: 8 }}>In</th>
                  <th style={{ padding: 8 }}>Out</th>
                  <th style={{ padding: 8 }}>Hours</th>
                  <th style={{ padding: 8 }}>How</th>
                  <th style={{ padding: 8 }}>Where (time in)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.user_id}-${r.day}`} style={{ borderTop: "1px solid rgba(120,220,235,.15)" }}>
                    <td style={{ padding: 8 }}>{r.day}</td>
                    <td style={{ padding: 8 }}>
                      {r.name}
                      {r.employee ? <small style={{ opacity: 0.6 }}> · {r.employee}</small> : null}
                    </td>
                    <td style={{ padding: 8 }}>{r.role}</td>
                    <td style={{ padding: 8 }}>
                      {clock(r.first_in)}
                      {r.late && <span style={{ marginLeft: 6, color: "#ff7a8f", fontWeight: 700 }}>late</span>}
                    </td>
                    <td style={{ padding: 8 }}>{r.open ? <span style={{ color: "#ffc857" }}>still in</span> : clock(r.last_out)}</td>
                    <td style={{ padding: 8 }}>{hours(r.minutes)}</td>
                    <td style={{ padding: 8 }}>{r.methods.map((m) => (m === "qr" ? "Office QR" : m === "office_pc" ? "Office computer" : "Field")).join(" + ")}</td>
                    <td style={{ padding: 8 }}>
                      {r.in_lat !== null && r.in_lng !== null ? (
                        <a href={`https://www.google.com/maps?q=${r.in_lat},${r.in_lng}`} target="_blank" rel="noreferrer">
                          Map{r.in_distance !== null ? ` (${Math.round(r.in_distance)} m from office)` : ""}
                        </a>
                      ) : (
                        "—"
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
              <strong>Office QR and settings</strong>
              <small>{isAdmin ? "Only admin can change these." : "Ask an admin to change these."}</small>
            </div>
          </header>
          <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
            <div style={{ width: 220 }}>
              {qrSrc ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qrSrc} alt="Office time-in QR" style={{ width: "100%", background: "#fff", padding: 8, borderRadius: 8 }} />
              ) : (
                <p>No QR yet.</p>
              )}
              <div className={styles.actions} style={{ justifyContent: "flex-start", marginTop: 8 }}>
                <button className={styles.verify} onClick={printQr} disabled={!qrSrc}>
                  Print QR
                </button>
                {isAdmin && (
                  <button className={styles.reject} onClick={() => void newQr()}>
                    Make new QR
                  </button>
                )}
              </div>
            </div>
            <div style={{ flex: 1, minWidth: 260 }}>
              {settings && (settings.lat === null || settings.lng === null) && (
                <p style={{ color: "#ffc857" }}>Set the office location first: QR time-ins only work after it is set.</p>
              )}
              <label style={{ display: "block", marginBottom: 8 }}>
                Office latitude
                <input className={styles.noteBox} value={lat} onChange={(e) => setLat(e.target.value)} disabled={!isAdmin} />
              </label>
              <label style={{ display: "block", marginBottom: 8 }}>
                Office longitude
                <input className={styles.noteBox} value={lng} onChange={(e) => setLng(e.target.value)} disabled={!isAdmin} />
              </label>
              <label style={{ display: "block", marginBottom: 8 }}>
                Allowed distance from the office (meters)
                <input className={styles.noteBox} inputMode="numeric" value={radius} onChange={(e) => setRadius(e.target.value.replace(/\D/g, ""))} disabled={!isAdmin} />
              </label>
              <label style={{ display: "block", marginBottom: 8 }}>
                Work starts (late after this)
                <input type="time" className={styles.noteBox} value={start} onChange={(e) => setStart(e.target.value)} disabled={!isAdmin} />
              </label>
              {isAdmin && (
                <div className={styles.actions} style={{ justifyContent: "flex-start" }}>
                  <button className={styles.reject} onClick={useHere} type="button">
                    Use my current location
                  </button>
                  <button className={styles.verify} onClick={() => void save()} disabled={saving}>
                    {saving ? "Saving…" : "Save"}
                  </button>
                </div>
              )}
              <p style={{ fontSize: 12, opacity: 0.65, marginTop: 8 }}>
                Tip: open this page on a phone or laptop while at the office and press &quot;Use my current location&quot;.
              </p>

              <h3 style={{ fontSize: 14, margin: "18px 0 6px" }}>Office internet (time in on a computer)</h3>
              <p style={{ fontSize: 12, opacity: 0.75, margin: "0 0 8px" }}>
                Office staff (admin, accounting, inventory) time in on the web only from a saved office network and near the office.
                Open this page on an office computer and press &quot;Save this network&quot;.
              </p>
              <p style={{ fontSize: 13, margin: "0 0 8px" }}>
                Saved: {settings?.officeIps?.length ? settings.officeIps.join(", ") : "none yet"}
                <br />
                This computer: {settings?.currentIp || "unknown"}
                {settings?.currentIp && settings.officeIps?.includes(settings.currentIp) ? " ✓ office network" : ""}
              </p>
              {isAdmin && (
                <div className={styles.actions} style={{ justifyContent: "flex-start" }}>
                  <button className={styles.verify} type="button" onClick={() => void officeNetwork("add_ip")}>
                    Save this network
                  </button>
                  {settings?.officeIps?.length ? (
                    <button className={styles.reject} type="button" onClick={() => void officeNetwork("clear_ips")}>
                      Clear
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
