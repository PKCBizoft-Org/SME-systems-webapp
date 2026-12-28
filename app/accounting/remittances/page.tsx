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
import { friendlyError } from "@/lib/friendlyError";

// A single collector-cash payment (per bill). "Received" means the payment was
// verified in Payment verification — that is what marks the cash as in.
type Bucket = "withCollector" | "toReceive" | "received" | "rejected";
type Entry = {
  id: string;
  bucket: Bucket;
  status: string;
  customer: string;
  account_id: string | null;
  bill_type: string;
  amount: number;
  collector: string;
  paid_by: string | null;
  remit_proof_path: string | null;
  remit_at: string | null;
  reviewed_at: string | null;
  reviewed_by_name: string | null;
  reject_reason: string | null;
  created_at: string;
};
// Legacy batch remittance (old "Remit all" flow), reviewed here until cleared.
type Batch = {
  id: string;
  collector: string;
  amount: number;
  payments: number;
  status: "submitted";
  created_at: string;
};
type Filter = "toReceive" | "received" | "withCollector" | "all";
const LABELS: Record<Filter, string> = {
  toReceive: "To receive",
  received: "Received",
  withCollector: "With collector",
  all: "All",
};
const BADGE: Record<Bucket, string> = {
  received: "verified",
  toReceive: "pending",
  withCollector: "pending",
  rejected: "rejected",
};
const BUCKET_LABEL: Record<Bucket, string> = {
  received: "Received",
  toReceive: "To receive",
  withCollector: "With collector",
  rejected: "Rejected",
};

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
  const [entries, setEntries] = useState<Entry[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [filter, setFilter] = useState<Filter>("toReceive");
  const [busyId, setBusyId] = useState<string | null>(null);

  const [proofFor, setProofFor] = useState<string | null>(null);
  const [proofUrls, setProofUrls] = useState<Record<string, string>>({});

  const [short, setShort] = useState<Batch | null>(null);
  const [shortAmount, setShortAmount] = useState("");
  const [shortNote, setShortNote] = useState("");
  const [dialogError, setDialogError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const body = await api();
      setEntries(body.entries || []);
      setBatches(body.legacyBatches || []);
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "Could not load.");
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
    const c = { toReceive: 0, received: 0, withCollector: 0, all: entries.length };
    for (const e of entries) if (e.bucket !== "rejected") c[e.bucket] += 1;
    return c;
  }, [entries]);

  const visible = useMemo(
    () => entries.filter((e) => (filter === "all" ? true : e.bucket === filter)),
    [entries, filter],
  );

  // Cash the collectors are still holding (collected, not yet remitted), per collector.
  const holding = useMemo(() => {
    const map = new Map<string, { payments: number; amount: number }>();
    for (const e of entries)
      if (e.bucket === "withCollector") {
        const h = map.get(e.collector) || { payments: 0, amount: 0 };
        h.payments += 1;
        h.amount += e.amount;
        map.set(e.collector, h);
      }
    return [...map.entries()].map(([collector, h]) => ({ collector, ...h }));
  }, [entries]);

  async function viewProof(e: Entry) {
    if (proofFor === e.id) {
      setProofFor(null);
      return;
    }
    if (!e.remit_proof_path) return;
    if (!proofUrls[e.id]) {
      const { data } = await supabase.storage.from("payment-proofs").createSignedUrl(e.remit_proof_path, 3600);
      if (data?.signedUrl) setProofUrls((m) => ({ ...m, [e.id]: data.signedUrl }));
    }
    setProofFor(e.id);
  }

  async function reviewBatch(b: Batch, received: number, note: string) {
    setBusyId(b.id);
    setNotice(null);
    setError(null);
    try {
      await api({ method: "POST", body: JSON.stringify({ id: b.id, received, note }) });
      setNotice(
        received === Number(b.amount)
          ? `Received ${formatPeso(received)} from ${b.collector}.`
          : `Marked short: received ${formatPeso(received)} of ${formatPeso(b.amount)} from ${b.collector}.`,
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

  if (checkingAccess || (authorized && loading && entries.length === 0 && batches.length === 0)) return <PkcLoader />;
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
              Each cash payment a collector takes is remitted with a photo in the app. It counts as{" "}
              <strong>received</strong> once you verify that payment in{" "}
              <Link href="/accounting/verification">Payment verification</Link> — there is no separate step here.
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
            <strong>Cash still with collectors (not yet remitted):</strong>{" "}
            {holding
              .map((h) => `${h.collector} ${formatPeso(h.amount)} (${h.payments} payment${h.payments === 1 ? "" : "s"})`)
              .join(" · ")}
          </div>
        )}

        <div className={styles.tabs} role="tablist">
          {(["toReceive", "received", "withCollector", "all"] as Filter[]).map((key) => (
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
          <div className={styles.empty}>
            {filter === "toReceive" ? "No remitted cash waiting to be verified." : "Nothing to show here."}
          </div>
        ) : (
          <div className={styles.list}>
            {visible.map((e) => (
              <article key={e.id} className={styles.card}>
                <header>
                  <div>
                    <strong>{e.customer}</strong>
                    <small>
                      {e.account_id ? `${e.account_id} · ` : ""}
                      {e.bill_type}
                    </small>
                  </div>
                  <span className={`${styles.badge} ${styles[BADGE[e.bucket]]}`}>{BUCKET_LABEL[e.bucket]}</span>
                </header>
                <dl>
                  <div>
                    <dt>Amount</dt>
                    <dd>
                      <strong>{formatPeso(e.amount)}</strong>
                    </dd>
                  </div>
                  <div>
                    <dt>Collector</dt>
                    <dd>{e.collector}</dd>
                  </div>
                  {e.bucket === "received" && e.reviewed_at && (
                    <div>
                      <dt>Received</dt>
                      <dd>
                        {formatDate(e.reviewed_at)}
                        {e.reviewed_by_name ? ` by ${e.reviewed_by_name}` : ""}
                      </dd>
                    </div>
                  )}
                  {e.bucket === "toReceive" && e.remit_at && (
                    <div>
                      <dt>Remitted</dt>
                      <dd>{formatDate(e.remit_at)}</dd>
                    </div>
                  )}
                </dl>

                {e.bucket === "toReceive" && (
                  <p className={styles.reason}>
                    Collector remitted the cash. Check it, then verify this payment in{" "}
                    <Link href="/accounting/verification">Payment verification</Link> to receive it.
                  </p>
                )}
                {e.bucket === "withCollector" && (
                  <p className={styles.reason}>Not yet remitted — the collector is still holding this cash.</p>
                )}
                {e.bucket === "rejected" && e.reject_reason && (
                  <p className={styles.reason}>
                    <strong>Rejected:</strong> {e.reject_reason}
                  </p>
                )}

                {proofFor === e.id && proofUrls[e.id] && (
                  <a href={proofUrls[e.id]} target="_blank" rel="noreferrer" className={styles.proof} style={{ display: "block" }}>
                    <small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>Collector&apos;s remit photo</small>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={proofUrls[e.id]} alt="Remit photo" />
                  </a>
                )}

                <div className={styles.actions}>
                  {e.remit_proof_path && (
                    <button className={styles.ghost} onClick={() => void viewProof(e)}>
                      {proofFor === e.id ? "Hide remit photo" : "View remit photo"}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}

        {batches.length > 0 && (
          <>
            <section className={styles.hero} style={{ marginTop: 28 }}>
              <div>
                <h2 style={{ margin: 0 }}>Older batch remittances</h2>
                <p>
                  From the previous &ldquo;Remit all&rdquo; flow. Count the cash and clear each one: press{" "}
                  <strong>Cash received</strong>, or <strong>Short</strong> if it is less. Their individual payments are
                  verified on their own in <Link href="/accounting/verification">Payment verification</Link>.
                </p>
              </div>
            </section>
            <div className={styles.list}>
              {batches.map((b) => (
                <article key={b.id} className={styles.card}>
                  <header>
                    <div>
                      <strong>{b.collector}</strong>
                      <small>
                        Remitted {formatDate(b.created_at)} · {b.payments} payment{b.payments === 1 ? "" : "s"}
                      </small>
                    </div>
                    <span className={`${styles.badge} ${styles.pending}`}>To receive</span>
                  </header>
                  <dl>
                    <div>
                      <dt>Cash to hand in</dt>
                      <dd>
                        <strong>{formatPeso(b.amount)}</strong>
                      </dd>
                    </div>
                  </dl>
                  {staffRoles.includes("admin") && (
                    <div className={styles.actions}>
                      <button
                        className={styles.ghost}
                        title="Delete a test or wrong remittance. Its cash goes back to not remitted."
                        onClick={() =>
                          void recordDelete({
                            table: "collector_remittances",
                            id: b.id,
                            what: `this remittance (${formatPeso(b.amount)})`,
                            isAdmin: true,
                          }).then((ok) => ok && void load())
                        }
                      >
                        Delete
                      </button>
                    </div>
                  )}
                  <div className={styles.actions}>
                    <button
                      className={styles.reject}
                      disabled={busyId === b.id}
                      onClick={() => {
                        setShort(b);
                        setShortAmount("");
                        setShortNote("");
                        setDialogError("");
                      }}
                    >
                      Short
                    </button>
                    <button className={styles.verify} disabled={busyId === b.id} onClick={() => void reviewBatch(b, Number(b.amount), "")}>
                      {busyId === b.id ? "Working…" : `Cash received ${formatPeso(b.amount)}`}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </>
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
                onClick={() => void reviewBatch(short, Number(shortAmount), shortNote)}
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
