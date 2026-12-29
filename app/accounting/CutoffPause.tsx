"use client";

import { useCallback, useEffect, useState } from "react";
import { YesNoDialog } from "../components/YesNoDialog";
import { createClient } from "@/lib/supabaseClient";
import styles from "./cutoff-pause.module.css";

// Automatic cut-off of unpaid customers (every morning at 8:10): shows whether it is on, how many
// customers the next run would cut off, and lets an admin pause it for up to 7 days.

type Business = {
  tenant_id: string;
  business: string;
  paused_until: string | null;
  due_now: number;
  can_change: boolean;
};

/** YYYY-MM-DD in the Philippines, `days` from now. */
const phDate = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });

const nice = (value: string) =>
  new Date(value.length === 10 ? `${value}T00:00:00+08:00` : value).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Manila",
  });

async function call(init?: { method: string; body: string }) {
  const { data } = await createClient().auth.getSession();
  const response = await fetch("/api/accounting/cutoffs", {
    ...init,
    cache: "no-store",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token ?? ""}` },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export function CutoffPause() {
  const [rows, setRows] = useState<Business[]>([]);
  const [resume, setResume] = useState(() => phDate(3));
  const [asking, setAsking] = useState<{ row: Business; resume: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ bad: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await call();
      setRows(body.businesses);
    } catch (error) {
      setMessage({ bad: true, text: error instanceof Error ? error.message : "Could not check the automatic cut-off." });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function save() {
    if (!asking) return;
    const { row, resume: date } = asking;
    setAsking(null);
    setBusy(true);
    setMessage(null);
    try {
      await call({ method: "POST", body: JSON.stringify({ tenantId: row.tenant_id, resume: date }) });
      setMessage({ bad: false, text: date ? `Paused. Cut-offs start again on ${nice(date)}, 8:10 AM.` : "Cut-offs are on again." });
      await load();
    } catch (error) {
      setMessage({ bad: true, text: error instanceof Error ? error.message : "Could not save. Try again." });
    } finally {
      setBusy(false);
    }
  }

  if (rows.length === 0 && !message) return null;
  const people = (n: number) => `${n} customer${Number(n) === 1 ? "" : "s"}`;

  return (
    <section className={styles.card} aria-label="Automatic cut-off">
      {rows.map((row) => (
        <div className={styles.row} key={row.tenant_id}>
          <div className={styles.text}>
            <h2>
              Automatic cut-off
              {rows.length > 1 ? ` · ${row.business}` : ""}
              <span className={row.paused_until ? styles.paused : styles.on}>{row.paused_until ? "Paused" : "On"}</span>
            </h2>
            <p>
              {row.paused_until
                ? `Nobody new is cut off until ${nice(row.paused_until)}, 8:10 AM. Bills and reminders continue, and customers who pay are still reconnected.`
                : Number(row.due_now) > 0
                  ? `${people(row.due_now)} will be cut off at the next 8:10 AM run if still unpaid.`
                  : "Nobody is due to be cut off at the next 8:10 AM run."}
            </p>
          </div>
          {row.can_change && (
            <div className={styles.actions}>
              <label>
                Start again on
                <input
                  type="date"
                  value={resume}
                  min={phDate(1)}
                  max={phDate(7)}
                  onChange={(event) => setResume(event.target.value)}
                />
              </label>
              <button type="button" disabled={busy || !resume} onClick={() => setAsking({ row, resume })}>
                {row.paused_until ? "Change date" : "Pause cut-offs"}
              </button>
              {row.paused_until && (
                <button type="button" className={styles.resume} disabled={busy} onClick={() => setAsking({ row, resume: null })}>
                  Turn on now
                </button>
              )}
            </div>
          )}
        </div>
      ))}
      {message && (
        <p className={message.bad ? styles.bad : styles.good} role="status">
          {message.text}
        </p>
      )}
      <YesNoDialog
        open={Boolean(asking)}
        title={asking?.resume ? "Pause automatic cut-offs?" : "Turn cut-offs on now?"}
        message={
          asking?.resume
            ? `Nobody new will be cut off or terminated until ${nice(asking.resume)}, 8:10 AM. Everyone still unpaid is cut off that morning.`
            : `${people(asking?.row.due_now ?? 0)} will be cut off at the next 8:10 AM run if still unpaid.`
        }
        onYes={() => void save()}
        onNo={() => setAsking(null)}
      />
    </section>
  );
}
