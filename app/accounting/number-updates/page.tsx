"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate } from "@/lib/format";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
// Same look as Payment verification and Plan changes.
import styles from "../verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

type Match = { id: string; customer_name: string | null; mobile_number: string | null; area: string | null };
type NumberRequest = {
  id: string;
  client_id: string | null;
  full_name: string | null;
  address: string | null;
  new_mobile: string | null;
  status: "open" | "done" | "declined" | "cancelled";
  staff_note: string | null;
  handled_at: string | null;
  created_at: string;
  matches: Match[];
};

type Filter = "open" | "done" | "declined" | "all";
const LABELS: Record<Filter, string> = { open: "Waiting", done: "Updated", declined: "Declined", all: "All" };

const supabase = createClient();

async function authHeader(): Promise<Record<string, string> | null> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return token ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` } : null;
}

export default function NumberUpdatesPage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rows, setRows] = useState<NumberRequest[]>([]);
  const [filter, setFilter] = useState<Filter>("open");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [declining, setDeclining] = useState<NumberRequest | null>(null);
  const [note, setNote] = useState("");
  const [dialogError, setDialogError] = useState("");

  const load = useCallback(async (showRefresh = false) => {
    if (showRefresh) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);
    try {
      const headers = await authHeader();
      if (!headers) throw new Error("Your session expired. Please sign in again.");
      const response = await fetch("/api/messenger/number-requests", { headers });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error || "Could not load the requests.");
      setRows(body.rows || []);
    } catch (err) {
      setLoadError(err instanceof Error ? friendlyError(err) : "Could not load the requests.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkAccess() {
      const { data, error } = await supabase.auth.getSession();
      if (cancelled) return;
      if (error || !data.session) {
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
    if (authorized) void load();
  }, [authorized, load]);

  const counts = useMemo(() => {
    const c = { open: 0, done: 0, declined: 0, all: rows.length };
    for (const r of rows) if (r.status in c) c[r.status as "open" | "done" | "declined"] += 1;
    return c;
  }, [rows]);
  const visible = useMemo(() => rows.filter((r) => filter === "all" || r.status === filter), [rows, filter]);

  async function send(row: NumberRequest, action: "done" | "declined") {
    const headers = await authHeader();
    if (!headers) {
      setMessage({ kind: "error", text: "Your session expired. Please sign in again." });
      return;
    }
    setBusyId(row.id);
    try {
      const response = await fetch("/api/messenger/number-requests", {
        method: "POST",
        headers,
        body: JSON.stringify({ id: row.id, action, note: action === "declined" ? note.trim() : "" }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error || "The request failed.");
      const who = row.full_name || "The customer";
      setMessage({
        kind: "ok",
        text:
          (action === "done" ? `${who} was told the number is updated.` : `${who} was told it could not be confirmed.`) +
          (body.messaged ? "" : " Messenger did not deliver it (more than 24 hours since they last wrote), so please call them."),
      });
      setDeclining(null);
      setNote("");
      await load(true);
    } catch (err) {
      const text = err instanceof Error ? err.message : "The request failed.";
      if (action === "declined") setDialogError(text);
      else setMessage({ kind: "error", text });
    } finally {
      setBusyId(null);
    }
  }

  if (checkingAccess || (authorized && loading)) return <PkcLoader />;
  if (!authorized) return null;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={staffRoles} />

      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>
              ← Accounting
            </Link>
            <h1>Number updates</h1>
            <p>
              Customers who changed their mobile number ask here through Messenger. Check it is really them (call the new
              number), change the number on their customer page, then press <strong>Number updated</strong>. They get a
              Messenger message and can link their account again.
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load(true)} disabled={refreshing}>
            {refreshing ? "Refreshing…" : "↻ Refresh"}
          </button>
        </section>

        {loadError && (
          <div className={`${styles.notice} ${styles.error}`} role="alert">
            {loadError}
          </div>
        )}
        {message && (
          <div className={`${styles.notice} ${message.kind === "ok" ? styles.ok : styles.error}`} role="status">
            {message.text}
          </div>
        )}

        <div className={styles.tabs} role="tablist">
          {(["open", "done", "declined", "all"] as Filter[]).map((key) => (
            <button
              key={key}
              role="tab"
              aria-selected={filter === key}
              className={filter === key ? styles.tabActive : styles.tab}
              onClick={() => setFilter(key)}
            >
              {LABELS[key]} <span>{counts[key]}</span>
            </button>
          ))}
        </div>

        {visible.length === 0 ? (
          <div className={styles.empty}>{filter === "open" ? "No number updates are waiting." : "Nothing to show here."}</div>
        ) : (
          <div className={styles.list}>
            {visible.map((r) => {
              const busy = busyId === r.id;
              const badge = r.status === "done" ? "verified" : r.status === "open" ? "pending" : "rejected";
              return (
                <article key={r.id} className={styles.card}>
                  <header>
                    <div>
                      <strong>{r.full_name || "No name given"}</strong>
                      <small>{r.address || "No address given"}</small>
                    </div>
                    <span className={`${styles.badge} ${styles[badge]}`}>{LABELS[r.status as Filter] || r.status}</span>
                  </header>

                  <dl>
                    <div>
                      <dt>New number</dt>
                      <dd>
                        {r.new_mobile ? (
                          <a href={`tel:${r.new_mobile}`}>
                            <strong>{r.new_mobile}</strong>
                          </a>
                        ) : (
                          "—"
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>Asked</dt>
                      <dd>{formatDate(r.created_at)}</dd>
                    </div>
                    {r.handled_at && (
                      <div>
                        <dt>Handled</dt>
                        <dd>{formatDate(r.handled_at)}</dd>
                      </div>
                    )}
                  </dl>

                  {r.status === "open" && (
                    <p className={styles.reason}>
                      <strong>{r.client_id ? "Linked account:" : "Possible accounts:"}</strong>{" "}
                      {r.matches.length === 0
                        ? "none found by name. Search on All clients."
                        : r.matches.map((m, i) => (
                            <span key={m.id}>
                              {i > 0 ? " · " : ""}
                              <Link href={`/clients/${m.id}`}>{m.customer_name || "Unnamed"}</Link>
                              {m.area ? ` (${m.area})` : ""}
                              {m.mobile_number ? `, now ${m.mobile_number}` : ""}
                            </span>
                          ))}
                    </p>
                  )}
                  {r.staff_note && (
                    <p className={styles.reason}>
                      <strong>Reason:</strong> {r.staff_note}
                    </p>
                  )}

                  {r.status === "open" && (
                    <div className={styles.actions}>
                      <button className={styles.reject} disabled={busy} onClick={() => { setDeclining(r); setNote(""); setDialogError(""); }}>
                        Decline
                      </button>
                      <button className={styles.verify} disabled={busy} onClick={() => void send(r, "done")}>
                        {busy ? "Working…" : "Number updated"}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {declining && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busyId && setDeclining(null)}>
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-label="Decline number update"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Decline this number update?</h2>
            <p className={styles.modalLead}>
              {declining.full_name || "The customer"} is told on Messenger to call the office instead.
            </p>
            <textarea
              className={styles.noteBox}
              placeholder="Reason (optional, the customer will read this)"
              value={note}
              maxLength={300}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              autoFocus
            />
            {dialogError && <div className={styles.modalError}>{dialogError}</div>}
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={Boolean(busyId)} onClick={() => setDeclining(null)}>
                Cancel
              </button>
              <button className={styles.reject} disabled={Boolean(busyId)} onClick={() => void send(declining, "declined")}>
                {busyId ? "Working…" : "Decline"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
