"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate } from "@/lib/format";
import { DELETE_REASONS, recordRestore } from "@/lib/recordDelete";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

// Deleted items (PKC 2026-12-11): everything deleted with who, when and why.
// Admins and accounting can see it; only an admin can restore.
type Deleted = {
  id: string;
  table_name: string;
  label: string | null;
  reason: string;
  note: string | null;
  deleted_by_email: string | null;
  deleted_by_role: string | null;
  deleted_at: string;
  restored_at: string | null;
  restored_by_email: string | null;
};
type Filter = "deleted" | "restored" | "all";
const KIND: Record<string, string> = {
  payments: "Payment",
  payment_submissions: "Payment proof / collector cash",
  expenses: "Expense",
  cash_movements: "Cash on hand",
  collector_remittances: "Remittance",
  collection_visits: "Collector visit",
  staff_referral_rewards: "Staff referral reward",
  billing: "Bill",
  client_services: "Service line",
};
const REASON = Object.fromEntries(DELETE_REASONS.map((r) => [r.value, r.label.replace(" (write why)", "")]));

const supabase = createClient();

export default function DeletedItemsPage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rows, setRows] = useState<Deleted[]>([]);
  const [filter, setFilter] = useState<Filter>("deleted");
  const isAdmin = staffRoles.includes("admin");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const { data, error: loadError } = await supabase
      .from("deleted_records")
      .select("id, table_name, label, reason, note, deleted_by_email, deleted_by_role, deleted_at, restored_at, restored_by_email")
      .order("deleted_at", { ascending: false })
      .limit(500);
    if (loadError) setError(friendlyError(loadError));
    setRows((data as Deleted[]) || []);
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkAccess() {
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      if (!data.session) return router.replace("/login");
      const { data: memberships } = await supabase.from("tenant_users").select("role").eq("user_id", data.session.user.id);
      if (cancelled) return;
      const roles = (memberships || []).map((m) => m.role as string);
      if (!roles.includes("admin") && !roles.includes("accounting")) return router.replace("/clients");
      setStaffRoles(roles);
      setCheckingAccess(false);
      await load();
    }
    void checkAccess();
    return () => {
      cancelled = true;
    };
  }, [router, load]);

  const counts = useMemo(() => {
    const restored = rows.filter((r) => r.restored_at).length;
    return { deleted: rows.length - restored, restored, all: rows.length };
  }, [rows]);
  const visible = rows.filter((r) => filter === "all" || (filter === "restored" ? r.restored_at : !r.restored_at));

  async function restore(r: Deleted) {
    setNotice(null);
    const done = await recordRestore({ id: r.id, what: (KIND[r.table_name] || "record").toLowerCase() });
    if (done) {
      setNotice(`Restored: ${r.label || KIND[r.table_name]}.`);
      await load();
    }
  }

  if (checkingAccess) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={staffRoles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>
              ← Accounting
            </Link>
            <h1>Deleted items</h1>
            <p>
              Everything deleted, with who deleted it, when and why. Deleted items are out of every list and total.
              {isAdmin ? " Press Restore to put one back exactly as it was." : " Only an admin can restore."}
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
          {(["deleted", "restored", "all"] as Filter[]).map((key) => (
            <button key={key} role="tab" aria-selected={filter === key} className={filter === key ? styles.tabActive : styles.tab} onClick={() => setFilter(key)}>
              {key === "deleted" ? "Deleted" : key === "restored" ? "Restored" : "All"} <span>{counts[key]}</span>
            </button>
          ))}
        </div>

        {visible.length === 0 ? (
          <div className={styles.empty}>Nothing here.</div>
        ) : (
          <div className={styles.list}>
            {visible.map((r) => (
              <article key={r.id} className={styles.card}>
                <header>
                  <div>
                    <strong>{KIND[r.table_name] || r.table_name}</strong>
                    <small>{r.label}</small>
                  </div>
                  <span className={`${styles.badge} ${r.restored_at ? styles.verified : styles.rejected}`}>
                    {r.restored_at ? "Restored" : REASON[r.reason] || r.reason}
                  </span>
                </header>
                <dl>
                  <div>
                    <dt>Deleted by</dt>
                    <dd>
                      {r.deleted_by_email || "Unknown"}
                      {r.deleted_by_role ? ` (${r.deleted_by_role})` : ""}
                    </dd>
                  </div>
                  <div>
                    <dt>When</dt>
                    <dd>{formatDate(r.deleted_at)} {new Date(r.deleted_at).toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit" })}</dd>
                  </div>
                  {r.restored_at && (
                    <div>
                      <dt>Restored</dt>
                      <dd>
                        {formatDate(r.restored_at)} by {r.restored_by_email || "Unknown"}
                      </dd>
                    </div>
                  )}
                </dl>
                {r.note && (
                  <p className={styles.reason}>
                    <strong>Why:</strong> {r.note}
                  </p>
                )}
                {isAdmin && !r.restored_at && (
                  <div className={styles.actions}>
                    <button className={styles.verify} onClick={() => void restore(r)}>
                      Restore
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
