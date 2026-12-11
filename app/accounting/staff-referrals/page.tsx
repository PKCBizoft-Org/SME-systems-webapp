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

type Reward = {
  id: string;
  staff: string;
  customer: string;
  amount: number;
  status: "Eligible" | "Paid";
  eligible_at: string;
  paid_at: string | null;
  paid_by_name: string | null;
  note: string | null;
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

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const body = await api();
      setRows(body.rewards || []);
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
    const c = { Eligible: 0, Paid: 0, all: rows.length };
    for (const r of rows) c[r.status] += 1;
    return c;
  }, [rows]);
  const visible = useMemo(() => rows.filter((r) => filter === "all" || r.status === filter), [rows, filter]);

  async function pay(r: Reward) {
    if (!window.confirm(`Pay ${formatPeso(r.amount)} cash to ${r.staff} now?`)) return;
    setBusyId(r.id);
    setNotice(null);
    setError(null);
    try {
      await api({ method: "POST", body: JSON.stringify({ id: r.id }) });
      setNotice(`Paid ${formatPeso(r.amount)} to ${r.staff}. They get a notification.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed.");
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
                {r.status === "Eligible" && (
                  <div className={styles.actions}>
                    <button className={styles.verify} disabled={busyId === r.id} onClick={() => void pay(r)}>
                      {busyId === r.id ? "Working…" : `Paid ${formatPeso(r.amount)} cash`}
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
