"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate, formatPeso } from "@/lib/format";
import { recordDelete } from "@/lib/recordDelete";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import { CameraCapture } from "../../components/CameraCapture";
import styles from "../verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

type Reward = {
  id: string;
  tenant_id: string | null;
  staff: string;
  customer: string;
  amount: number;
  status: "Eligible" | "Paid";
  eligible_at: string;
  paid_at: string | null;
  paid_by_name: string | null;
  note: string | null;
  payout_proof_path: string | null;
};
type Filter = "Eligible" | "Paid" | "all";
const LABELS: Record<Filter, string> = { Eligible: "To pay", Paid: "Paid", all: "All" };

const supabase = createClient();

async function api(init?: RequestInit) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Your session expired. Please sign in again.");
  const response = await fetch("/api/accounting/staff-referrals", {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || "The request failed.");
  return body;
}

export default function StaffReferralsPage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rows, setRows] = useState<Reward[]>([]);
  const [filter, setFilter] = useState<Filter>("Eligible");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Reward | null>(null);
  const [proofBlob, setProofBlob] = useState<Blob | null>(null);
  const [dialogError, setDialogError] = useState("");

  async function viewProof(path: string) {
    const { data } = await supabase.storage.from("expense-proofs").createSignedUrl(path, 600);
    if (data?.signedUrl) window.open(data.signedUrl, "_blank", "noopener");
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const body = await api();
      setRows(body.rewards || []);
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
    const c = { Eligible: 0, Paid: 0, all: rows.length };
    for (const r of rows) c[r.status] += 1;
    return c;
  }, [rows]);
  const visible = useMemo(() => rows.filter((r) => filter === "all" || r.status === filter), [rows, filter]);

  function openPay(r: Reward) {
    if (busyId) return;
    setError(null);
    setNotice(null);
    setProofBlob(null);
    setDialogError("");
    setDialog(r);
  }

  async function confirmPay() {
    const r = dialog;
    if (!r) return;
    if (!proofBlob || !r.tenant_id) {
      setDialogError("Take a photo of the cash payout as proof before marking it paid.");
      return;
    }
    setBusyId(r.id);
    setDialogError("");
    try {
      const path = `${r.tenant_id}/${crypto.randomUUID()}.jpg`;
      const up = await supabase.storage
        .from("expense-proofs")
        .upload(path, proofBlob, { upsert: false, contentType: "image/jpeg" });
      if (up.error) throw new Error(`Could not upload the proof photo: ${up.error.message}`);
      await api({ method: "POST", body: JSON.stringify({ id: r.id, proofPath: path }) });
      setDialog(null);
      setNotice(`Paid ${formatPeso(r.amount)} to ${r.staff}. They get a notification.`);
      await load();
    } catch (err) {
      setDialogError(err instanceof Error ? friendlyError(err) : "The request failed.");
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
            <h1>Staff referral rewards</h1>
            <p>
              Every staff member has a referral code in the app. When a customer they referred is installed and the
              installation payment is verified, they earn the referral reward. Pay it in cash, then press{" "}
              <strong>Paid</strong>. Customer referral withdrawals stay on <Link href="/accounting/referrals">Referral payouts</Link>.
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

        <div className={styles.tabs} role="tablist">
          {(["Eligible", "Paid", "all"] as Filter[]).map((key) => (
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
          <div className={styles.empty}>{filter === "Eligible" ? "No staff rewards to pay." : "Nothing to show here."}</div>
        ) : (
          <div className={styles.list}>
            {visible.map((r) => (
              <article key={r.id} className={styles.card}>
                <header>
                  <div>
                    <strong>{r.staff}</strong>
                    <small>Referred {r.customer}</small>
                  </div>
                  <span className={`${styles.badge} ${styles[r.status === "Paid" ? "verified" : "pending"]}`}>{LABELS[r.status]}</span>
                </header>
                <dl>
                  <div>
                    <dt>Reward</dt>
                    <dd>
                      <strong>{formatPeso(r.amount)}</strong>
                    </dd>
                  </div>
                  <div>
                    <dt>Earned</dt>
                    <dd>{formatDate(r.eligible_at)}</dd>
                  </div>
                  {r.paid_at && (
                    <div>
                      <dt>Paid</dt>
                      <dd>
                        {formatDate(r.paid_at)}
                        {r.paid_by_name ? ` by ${r.paid_by_name}` : ""}
                      </dd>
                    </div>
                  )}
                </dl>
                {staffRoles.includes("admin") && (
                  <div className={styles.actions}>
                    <button
                      className={styles.ghost}
                      onClick={() =>
                        void recordDelete({ table: "staff_referral_rewards", id: r.id, what: `this reward (${formatPeso(r.amount)})`, isAdmin: true }).then((ok) => ok && void load())
                      }
                    >
                      Delete
                    </button>
                  </div>
                )}
                {r.status === "Paid" && r.payout_proof_path && (
                  <div className={styles.actions}>
                    <button className={styles.ghost} onClick={() => void viewProof(r.payout_proof_path!)}>
                      View proof
                    </button>
                  </div>
                )}
                {r.status === "Eligible" && (
                  <div className={styles.actions}>
                    <button className={styles.verify} disabled={busyId === r.id} onClick={() => openPay(r)}>
                      {busyId === r.id ? "Working…" : `Paid ${formatPeso(r.amount)} cash`}
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>

      {dialog && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busyId && setDialog(null)}>
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-label="Mark staff reward paid"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Pay {formatPeso(dialog.amount)} cash</h2>
            <p className={styles.modalLead}>
              Hand <strong>{formatPeso(dialog.amount)}</strong> cash to <strong>{dialog.staff}</strong> (referred{" "}
              {dialog.customer}), then take a photo of the payout as proof. The photo is required.
            </p>
            <CameraCapture
              captured={Boolean(proofBlob)}
              onCapture={(blob) => setProofBlob(blob)}
              onClear={() => setProofBlob(null)}
            />

            {dialogError && <div className={styles.modalError}>{dialogError}</div>}

            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={Boolean(busyId)} onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button className={styles.verify} disabled={Boolean(busyId)} onClick={() => void confirmPay()}>
                {busyId ? "Working…" : "Mark as paid"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
