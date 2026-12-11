"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate, formatPeso } from "@/lib/format";
import { recordDelete } from "@/lib/recordDelete";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";

type Remittance = {
  id: string;
  collector: string;
  amount: number;
  payments: number;
  status: "submitted" | "received" | "short";
  received_amount: number | null;
  note: string | null;
  received_by_name: string | null;
  received_at: string | null;
  created_at: string;
};
type Holding = { collector: string; payments: number; amount: number; oldest: string };
type Filter = "submitted" | "received" | "short" | "all";
const LABELS: Record<Filter, string> = { submitted: "To receive", received: "Received", short: "Short", all: "All" };

const supabase = createClient();

async function api(init?: RequestInit) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Your session expired. Please sign in again.");
  const response = await fetch("/api/accounting/remittances", {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || "The request failed.");
  return body;
}

export default function RemittancesPage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rows, setRows] = useState<Remittance[]>([]);
  const [holding, setHolding] = useState<Holding[]>([]);
  const [filter, setFilter] = useState<Filter>("submitted");
  const [busyId, setBusyId] = useState<string | null>(null);

  const [short, setShort] = useState<Remittance | null>(null);
  const [shortAmount, setShortAmount] = useState("");
  const [shortNote, setShortNote] = useState("");
  const [dialogError, setDialogError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const body = await api();
      setRows(body.remittances || []);
      setHolding(body.notRemitted || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load.");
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
    if (authorized) void load();
  }, [authorized, load]);

  const counts = useMemo(() => {
    const c = { submitted: 0, received: 0, short: 0, all: rows.length };
    for (const r of rows) c[r.status] += 1;
    return c;
  }, [rows]);
  const visible = useMemo(() => rows.filter((r) => filter === "all" || r.status === filter), [rows, filter]);

  async function review(r: Remittance, received: number, note: string) {
    setBusyId(r.id);
    setNotice(null);
    setError(null);
    try {
      await api({ method: "POST", body: JSON.stringify({ id: r.id, received, note }) });
      setNotice(
        received === Number(r.amount)
          ? `Received ${formatPeso(received)} from ${r.collector}.`
          : `Marked short: received ${formatPeso(received)} of ${formatPeso(r.amount)} from ${r.collector}.`,
      );
      setShort(null);
      await load();
    } catch (err) {
      const text = err instanceof Error ? err.message : "The request failed.";
      if (short) setDialogError(text);
      else setError(text);
    } finally {
      setBusyId(null);
    }
  }

  if (checkingAccess || (authorized && loading && rows.length === 0)) return <PkcLoader />;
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
            <h1>Remittances</h1>
            <p>
              Collectors hand in their cash and press <strong>Remit</strong> in the app. Count the cash, then press{" "}
              <strong>Cash received</strong>, or <strong>Short</strong> if it is less. Each payment is still checked on its own
              in <Link href="/accounting/verification">Payment verification</Link>.
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load()} disabled={loading}>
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

        {holding.length > 0 && (
          <div className={`${styles.notice} ${styles.error}`} role="status">
            <strong>Cash not remitted from earlier days:</strong>{" "}
            {holding
              .map((h) => `${h.collector} ${formatPeso(h.amount)} (${h.payments} payment${h.payments === 1 ? "" : "s"}, since ${h.oldest})`)
              .join(" · ")}
          </div>
        )}

        <div className={styles.tabs} role="tablist">
          {(["submitted", "received", "short", "all"] as Filter[]).map((key) => (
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
          <div className={styles.empty}>{filter === "submitted" ? "No cash waiting to be received." : "Nothing to show here."}</div>
        ) : (
          <div className={styles.list}>
            {visible.map((r) => {
              const badge = r.status === "received" ? "verified" : r.status === "short" ? "rejected" : "pending";
              return (
                <article key={r.id} className={styles.card}>
                  <header>
                    <div>
                      <strong>{r.collector}</strong>
                      <small>
                        Remitted {formatDate(r.created_at)} · {r.payments} payment{r.payments === 1 ? "" : "s"}
                      </small>
                    </div>
                    <span className={`${styles.badge} ${styles[badge]}`}>{LABELS[r.status as Filter]}</span>
                  </header>
                  <dl>
                    <div>
                      <dt>Cash to hand in</dt>
                      <dd>
                        <strong>{formatPeso(r.amount)}</strong>
                      </dd>
                    </div>
                    {r.received_amount !== null && (
                      <div>
                        <dt>Received</dt>
                        <dd>
                          {formatPeso(r.received_amount)}
                          {r.received_by_name ? ` by ${r.received_by_name}` : ""}
                        </dd>
                      </div>
                    )}
                  </dl>
                  {r.note && (
                    <p className={styles.reason}>
                      <strong>Note:</strong> {r.note}
                    </p>
                  )}
                  {staffRoles.includes("admin") && (
                    <div className={styles.actions}>
                      <button
                        className={styles.ghost}
                        title="Delete a test or wrong remittance. Its cash goes back to not remitted."
                        onClick={() =>
                          void recordDelete({ table: "collector_remittances", id: r.id, what: `this remittance (${formatPeso(r.amount)})`, isAdmin: true }).then((ok) => ok && void load())
                        }
                      >
                        Delete
                      </button>
                    </div>
                  )}
                  {r.status === "submitted" && (
                    <div className={styles.actions}>
                      <button
                        className={styles.reject}
                        disabled={busyId === r.id}
                        onClick={() => {
                          setShort(r);
                          setShortAmount("");
                          setShortNote("");
                          setDialogError("");
                        }}
                      >
                        Short
                      </button>
                      <button className={styles.verify} disabled={busyId === r.id} onClick={() => void review(r, Number(r.amount), "")}>
                        {busyId === r.id ? "Working…" : `Cash received ${formatPeso(r.amount)}`}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {short && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busyId && setShort(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Cash short" onClick={(e) => e.stopPropagation()}>
            <h2>Cash short</h2>
            <p className={styles.modalLead}>
              {short.collector} should hand in {formatPeso(short.amount)}. How much did you actually receive?
            </p>
            <input
              className={styles.noteBox}
              inputMode="decimal"
              placeholder="Cash received"
              value={shortAmount}
              onChange={(e) => setShortAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              autoFocus
            />
            <textarea
              className={styles.noteBox}
              rows={3}
              maxLength={300}
              placeholder="Why is it short? (required)"
              value={shortNote}
              onChange={(e) => setShortNote(e.target.value)}
            />
            {dialogError && <div className={styles.modalError}>{dialogError}</div>}
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={Boolean(busyId)} onClick={() => setShort(null)}>
                Cancel
              </button>
              <button
                className={styles.reject}
                disabled={Boolean(busyId) || shortAmount === "" || !shortNote.trim()}
                onClick={() => void review(short, Number(shortAmount), shortNote)}
              >
                {busyId ? "Saving…" : "Save as short"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
