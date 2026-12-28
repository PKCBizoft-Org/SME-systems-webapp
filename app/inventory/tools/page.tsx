"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../../accounting/verification/verification.module.css";
import { BarcodeScanner } from "../BarcodeScanner";
import { hrRpc, hrSupabase, peso, phToday, uploadHrFile, useHrAccess } from "@/lib/hrClient";

type Tool = { id: string; name: string; tag_code: string; serial: string | null; status: string; holder_user_id: string | null; notes: string | null };
type Checkout = {
  id: string;
  tool_id: string;
  user_id: string;
  out_at: string;
  due_at: string | null;
  returned_at: string | null;
  return_condition: string | null;
  return_note: string | null;
  return_photo_path: string | null;
  explanation: string | null;
};
type Charge = { id: string; checkout_id: string; amount: string; installments: number; cancelled_at: string | null; cancel_reason: string | null };
type Person = { user_id: string; name: string; role: string };

const cell = { padding: 8, verticalAlign: "top" } as const;
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-PH", { timeZone: "Asia/Manila", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";

export default function ToolsPage() {
  const access = useHrAccess(["admin", "accounting", "inventory", "stockman"]);
  const tenantId = access.tenantId;
  const canHandle = ["admin", "inventory", "stockman"].some((r) => access.roles.includes(r));
  const canCharge = access.roles.includes("admin") || access.roles.includes("accounting");
  const [tools, setTools] = useState<Tool[]>([]);
  const [checkouts, setCheckouts] = useState<Checkout[]>([]);
  const [charges, setCharges] = useState<Charge[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [who, setWho] = useState("");
  const [mode, setMode] = useState("today");
  const [until, setUntil] = useState(phToday());
  const [condition, setCondition] = useState("good");
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);
  const [newName, setNewName] = useState("");
  const [newTag, setNewTag] = useState("");
  const [newSerial, setNewSerial] = useState("");
  const [chargeFor, setChargeFor] = useState<string | null>(null);
  const [chargeAmount, setChargeAmount] = useState("");
  const [chargePaydays, setChargePaydays] = useState("1");
  const [consent, setConsent] = useState(false);
  const [consentPhoto, setConsentPhoto] = useState<File | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);

  const load = useCallback(async () => {
    if (!tenantId) return;
    setError(null);
    try {
      const [t, c, ch, p] = await Promise.all([
        hrSupabase.from("tools").select("*").eq("tenant_id", tenantId).order("name"),
        hrSupabase.from("tool_checkouts").select("*").eq("tenant_id", tenantId).order("out_at", { ascending: false }).limit(300),
        hrSupabase.from("tool_charges").select("id, checkout_id, amount, installments, cancelled_at, cancel_reason").eq("tenant_id", tenantId),
        hrRpc<Person[]>("hr_staff_names", { p_tenant: tenantId }),
      ]);
      if (t.error) throw new Error(t.error.message);
      setTools((t.data || []) as Tool[]);
      setCheckouts((c.data || []) as Checkout[]);
      setCharges((ch.data || []) as Charge[]);
      setPeople(p || []);
      setLoadedAt(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load.");
    }
  }, [tenantId]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tenantId) void load();
  }, [tenantId, load]);

  const names = useMemo(() => new Map(people.map((p) => [p.user_id, p.name])), [people]);
  const openBy = useMemo(() => new Map(checkouts.filter((c) => !c.returned_at).map((c) => [c.tool_id, c])), [checkouts]);
  const incidents = checkouts.filter((c) => c.return_condition === "damaged" || c.return_condition === "lost");
  const tool = tools.find((t) => t.id === selected) || null;
  const now = loadedAt; // "late" is judged at load time; Refresh to update

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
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

  function onScan(code: string) {
    setScanning(false);
    const found = tools.find((t) => t.tag_code.toLowerCase() === code.trim().toLowerCase());
    if (!found) return setError(`No tool with tag ${code}. Add it below first.`);
    setSelected(found.id);
    setNotice(null);
  }

  async function signOut() {
    if (!tool || !who) return setError("Choose who takes the tool.");
    const ok = await act(
      () => hrRpc("hr_tool_sign_out", { p_tool: tool.id, p_user: who, p_mode: mode, p_until: mode === "until" ? until : null }),
      `${tool.name} signed out to ${names.get(who) || "staff"}.`,
    );
    if (ok) setSelected(null);
  }

  async function giveBack() {
    if (!tool) return;
    const ok = await act(async () => {
      const path = photo && tenantId ? await uploadHrFile(tenantId, "returns", photo) : null;
      await hrRpc("hr_tool_return", { p_tool: tool.id, p_condition: condition, p_note: note.trim() || null, p_photo_path: path });
    }, condition === "good" ? `${tool.name} is back.` : `${tool.name} returned ${condition}. The technician was asked to explain.`);
    if (ok) {
      setSelected(null);
      setNote("");
      setPhoto(null);
      setCondition("good");
    }
  }

  async function charge(co: Checkout) {
    const amount = Number(chargeAmount.replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter the amount.");
    if (!consent || !consentPhoto) return setError("Tick that the employee agreed in writing, and attach a photo of the signed agreement.");
    const ok = await act(async () => {
      const path = await uploadHrFile(tenantId as string, "consents", consentPhoto);
      await hrRpc("hr_tool_charge", { p_checkout: co.id, p_amount: amount, p_installments: Number(chargePaydays), p_consent: true, p_consent_photo: path });
    }, "Charge saved. It comes off the next payroll(s).");
    if (ok) {
      setChargeFor(null);
      setChargeAmount("");
      setConsent(false);
      setConsentPhoto(null);
    }
  }

  async function openPhoto(path: string) {
    const tab = window.open("", "_blank");
    const { data, error: e } = await hrSupabase.storage.from("hr-files").createSignedUrl(path, 300);
    if (e || !data?.signedUrl) {
      tab?.close();
      return setError(e?.message || "Could not open the photo.");
    }
    if (tab) tab.location.href = data.signedUrl;
  }

  if (access.checking || !tenantId) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="inventory" roles={access.roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/inventory" className={styles.back}>← Inventory</Link>
            <h1>Field tools</h1>
            <p>Who has which splicer, cleaver, power meter or ladder. Scan the tool&apos;s tag to sign it out or take it back.</p>
          </div>
          {canHandle && (
            <button className={styles.refresh} onClick={() => setScanning(true)} disabled={busy}>Scan a tool</button>
          )}
        </section>

        {scanning && <BarcodeScanner title="Scan the tool tag" onDetected={onScan} onClose={() => setScanning(false)} />}
        {error && <div className={`${styles.notice} ${styles.error}`} role="alert">{error}</div>}
        {notice && <div className={`${styles.notice} ${styles.ok}`} role="status">{notice}</div>}

        {tool && canHandle && (
          <section className={styles.card}>
            <header>
              <div>
                <strong>{tool.name} · {tool.tag_code}</strong>
                <small>
                  {tool.status === "out" ? `Out with ${names.get(tool.holder_user_id || "") || "staff"}` : tool.status}
                </small>
              </div>
              <button className={styles.tab} onClick={() => setSelected(null)}>Close</button>
            </header>
            {tool.status === "available" && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <select className={styles.noteBox} style={{ width: 220, margin: 0 }} value={who} onChange={(e) => setWho(e.target.value)}>
                  <option value="">Who takes it?</option>
                  {people.map((p) => <option key={p.user_id} value={p.user_id}>{p.name} ({p.role})</option>)}
                </select>
                <select className={styles.noteBox} style={{ width: 170, margin: 0 }} value={mode} onChange={(e) => setMode(e.target.value)}>
                  <option value="today">Back today</option>
                  <option value="until">Back by a date</option>
                  <option value="keep">Keeps it</option>
                </select>
                {mode === "until" && <input type="date" className={styles.noteBox} style={{ width: 170, margin: 0 }} min={phToday()} value={until} onChange={(e) => setUntil(e.target.value)} />}
                <button className={styles.verify} onClick={() => void signOut()} disabled={busy}>Sign out</button>
              </div>
            )}
            {tool.status === "out" && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <select className={styles.noteBox} style={{ width: 160, margin: 0 }} value={condition} onChange={(e) => setCondition(e.target.value)}>
                  <option value="good">Good</option>
                  <option value="damaged">Damaged</option>
                  <option value="lost">Lost</option>
                </select>
                <input className={styles.noteBox} style={{ width: 260, margin: 0 }} placeholder={condition === "good" ? "Note (optional)" : "What is wrong?"} value={note} onChange={(e) => setNote(e.target.value)} />
                {condition !== "good" && <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setPhoto(e.target.files?.[0] || null)} />}
                <button className={styles.verify} onClick={() => void giveBack()} disabled={busy}>Take back</button>
              </div>
            )}
            {(tool.status === "damaged" || tool.status === "lost" || tool.status === "retired") && (
              <div className={styles.actions}>
                <button className={styles.tab} disabled={busy} onClick={() => void act(() => hrRpc("hr_tool_set_status", { p_tool: tool.id, p_status: "available" }), "Tool is available again.")}>Fixed / found: make available</button>
                {tool.status !== "retired" && <button className={styles.reject} disabled={busy} onClick={() => void act(() => hrRpc("hr_tool_set_status", { p_tool: tool.id, p_status: "retired" }), "Tool retired.")}>Retire</button>}
              </div>
            )}
          </section>
        )}

        <div style={{ overflowX: "auto", marginTop: 12 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: "left", opacity: 0.7 }}>
                <th style={cell}>Tool</th>
                <th style={cell}>Tag</th>
                <th style={cell}>Status</th>
                <th style={cell}>With</th>
                <th style={cell}>Due back</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {tools.length === 0 && (
                <tr>
                  <td style={{ ...cell, opacity: 0.7 }} colSpan={6}>No tools yet. Add your first one below.</td>
                </tr>
              )}
              {tools.map((t) => {
                const co = openBy.get(t.id);
                const overdue = co?.due_at && new Date(co.due_at).getTime() < now;
                return (
                  <tr key={t.id} style={{ borderTop: "1px solid rgba(120,220,235,.15)" }}>
                    <td style={cell}>{t.name}{t.serial ? <small style={{ opacity: 0.6 }}> · {t.serial}</small> : null}</td>
                    <td style={cell}>{t.tag_code}</td>
                    <td style={cell}>{t.status}</td>
                    <td style={cell}>{co ? names.get(co.user_id) || "Staff" : "—"}</td>
                    <td style={cell}>
                      {co ? (co.due_at ? <span style={{ color: overdue ? "#ff7a8f" : undefined }}>{when(co.due_at)}{overdue ? " (late)" : ""}</span> : "keeps it") : "—"}
                    </td>
                    <td style={cell}>{canHandle && <button className={styles.tab} onClick={() => setSelected(t.id)}>Open</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {canHandle && (
          <section className={styles.card} style={{ marginTop: 24 }}>
            <header>
              <div>
                <strong>Add a tool</strong>
                <small>Put a sticker with the tag on the tool (any code; a barcode lets you scan it).</small>
              </div>
            </header>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input className={styles.noteBox} style={{ width: 220, margin: 0 }} placeholder="Name (e.g. Fusion splicer)" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <input className={styles.noteBox} style={{ width: 160, margin: 0 }} placeholder="Tag (e.g. SPL-001)" value={newTag} onChange={(e) => setNewTag(e.target.value)} />
              <input className={styles.noteBox} style={{ width: 180, margin: 0 }} placeholder="Serial (optional)" value={newSerial} onChange={(e) => setNewSerial(e.target.value)} />
              <button
                className={styles.verify}
                disabled={busy || !newName.trim() || !newTag.trim()}
                onClick={() =>
                  void act(async () => {
                    const { error: e } = await hrSupabase.from("tools").insert({ tenant_id: tenantId, name: newName.trim(), tag_code: newTag.trim(), serial: newSerial.trim() || null });
                    if (e) throw new Error(e.message.includes("duplicate") ? "That tag is already used." : e.message);
                    setNewName("");
                    setNewTag("");
                    setNewSerial("");
                  }, "Tool added.")
                }
              >
                Add tool
              </button>
            </div>
          </section>
        )}

        <section className={styles.card} style={{ marginTop: 24 }}>
          <header>
            <div>
              <strong>Damaged or lost ({incidents.length})</strong>
              <small>Nothing is taken from pay unless accounting charges it, with the employee&apos;s written agreement.</small>
            </div>
          </header>
          {incidents.length === 0 ? (
            <p style={{ opacity: 0.7 }}>None.</p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0 }}>
              {incidents.map((c) => {
                const t = tools.find((x) => x.id === c.tool_id);
                const charged = charges.find((x) => x.checkout_id === c.id && !x.cancelled_at);
                const cancelled = charges.filter((x) => x.checkout_id === c.id && x.cancelled_at);
                return (
                  <li key={c.id} style={{ borderTop: "1px solid rgba(120,220,235,.15)", padding: "10px 0" }}>
                    <strong>{t?.name} {t?.tag_code}</strong> · {c.return_condition} · {names.get(c.user_id) || "Staff"} · {when(c.returned_at)}
                    {c.return_note && <div>Stockman: {c.return_note}</div>}
                    <div>Technician: {c.explanation || <em style={{ opacity: 0.7 }}>no explanation yet</em>}</div>
                    {c.return_photo_path && <button className={styles.tab} onClick={() => void openPhoto(c.return_photo_path as string)}>Photo</button>}
                    {cancelled.map((x) => (
                      <div key={x.id} style={{ opacity: 0.7 }}>Cancelled charge {peso(x.amount)}: {x.cancel_reason}</div>
                    ))}
                    {charged ? (
                      <div>
                        Charged {peso(charged.amount)} over {charged.installments} payday(s).{" "}
                        {canCharge && (
                          <button
                            className={styles.tab}
                            disabled={busy}
                            onClick={() => {
                              const reason = window.prompt("Cancel this charge? Nothing more will come off pay. Amounts on finalized payslips stay. Reason:");
                              if (reason?.trim()) void act(() => hrRpc("hr_cancel_tool_charge", { p_charge: charged.id, p_reason: reason.trim() }), "Charge cancelled.");
                            }}
                          >
                            Cancel charge
                          </button>
                        )}
                      </div>
                    ) : canCharge ? (
                      chargeFor === c.id ? (
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 6 }}>
                          <input className={styles.noteBox} style={{ width: 130, margin: 0 }} inputMode="decimal" placeholder="₱ amount" value={chargeAmount} onChange={(e) => setChargeAmount(e.target.value)} />
                          <select className={styles.noteBox} style={{ width: 130, margin: 0 }} value={chargePaydays} onChange={(e) => setChargePaydays(e.target.value)}>
                            {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n} payday(s)</option>)}
                          </select>
                          <label><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> Employee agreed in writing</label>
                          <label>Signed agreement photo <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setConsentPhoto(e.target.files?.[0] || null)} /></label>
                          <button className={styles.verify} disabled={busy} onClick={() => void charge(c)}>Charge to payroll</button>
                          <button className={styles.tab} onClick={() => setChargeFor(null)}>Cancel</button>
                        </div>
                      ) : (
                        <button className={styles.tab} onClick={() => setChargeFor(c.id)}>Charge to payroll…</button>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}
