"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate, formatPeso } from "@/lib/format";
import { planLabel, usePlanCatalog } from "@/lib/plans";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
// Same look as Payment verification, so the accounting queues feel alike.
import styles from "../verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

type PlanChange = {
  id: string;
  client_id: string;
  customer_name: string | null;
  account_id: string | null;
  mobile_number: string | null;
  current_plan: string | null;
  current_price: number | null;
  requested_plan: string | null;
  requested_amount: number | null;
  status: string | null;
  created_at: string;
  effective_at: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  paid_upfront: boolean;
};

type Filter = "waiting" | "scheduled" | "done" | "declined" | "all";

const supabase = createClient();

function bucketOf(status: string | null): Exclude<Filter, "all"> {
  const value = String(status || "").trim().toLowerCase();
  if (value === "awaiting approval") return "waiting";
  if (value === "scheduled") return "scheduled";
  if (value === "completed") return "done";
  if (/(declin|reject|cancel)/.test(value)) return "declined";
  return "waiting"; // older paid applications still in Payment verification
}

const LABELS: Record<Filter, string> = {
  waiting: "Waiting",
  scheduled: "Scheduled",
  done: "Done",
  declined: "Declined / withdrawn",
  all: "All",
};

export default function PlanChangesPage() {
  const router = useRouter();
  usePlanCatalog();

  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rows, setRows] = useState<PlanChange[]>([]);

  const [filter, setFilter] = useState<Filter>("waiting");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [declining, setDeclining] = useState<PlanChange | null>(null);
  const [note, setNote] = useState("");
  const [dialogError, setDialogError] = useState("");

  const load = useCallback(async (showRefresh = false) => {
    if (showRefresh) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);
    try {
      const { data, error } = await supabase.rpc("list_plan_change_requests");
      if (error) throw new Error(error.message);
      setRows((data || []) as PlanChange[]);
    } catch (error) {
      setLoadError(error instanceof Error ? friendlyError(error) : "Unable to load plan changes.");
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
    const c = { waiting: 0, scheduled: 0, done: 0, declined: 0, all: rows.length };
    for (const r of rows) c[bucketOf(r.status)] += 1;
    return c;
  }, [rows]);

  const visible = useMemo(() => rows.filter((r) => filter === "all" || bucketOf(r.status) === filter), [rows, filter]);

  async function send(row: PlanChange, approve: boolean) {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) {
      const text = "Your session expired. Please sign in again.";
      if (approve) setMessage({ kind: "error", text });
      else setDialogError(text);
      return;
    }
    setBusyId(row.id);
    try {
      const response = await fetch("/api/accounting/plan-change", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: row.id, approve, note: approve ? "" : note.trim() }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error || "The request failed.");
      const result = body.result as { active_now?: boolean; effective_at?: string } | undefined;
      const name = row.customer_name || "The customer";
      setDeclining(null);
      setMessage({
        kind: "ok",
        text: approve
          ? result?.active_now
            ? `${name} is now on ${planLabel(row.requested_plan)}. Their next bill uses the new price. Remember to change the plan on the router too.`
            : `Approved. ${name} moves to ${planLabel(row.requested_plan)} on ${formatDate(result?.effective_at || null)}, so the next bill uses the new price. The bill already out stays at the old price.`
          : `Declined. ${name} was told why in the app.`,
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : "The request failed.";
      if (approve) setMessage({ kind: "error", text });
      else setDialogError(text);
    } finally {
      setBusyId(null);
      void load(true);
    }
  }

  function approve(row: PlanChange) {
    if (busyId) return;
    setMessage(null);
    void send(row, true);
  }

  function openDecline(row: PlanChange) {
    if (busyId) return;
    setMessage(null);
    setNote("");
    setDialogError("");
    setDeclining(row);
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
            <h1>Plan changes</h1>
            <p>
              Customers ask for an upgrade or downgrade in the app, with nothing to pay upfront. Once you approve, the new
              plan starts at the next billing. A bill that is already out keeps the old price, paid or not.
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
          {(["waiting", "scheduled", "done", "declined", "all"] as Filter[]).map((key) => (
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
          <div className={styles.empty}>{filter === "waiting" ? "No plan changes are waiting." : "Nothing to show here."}</div>
        ) : (
          <div className={styles.list}>
            {visible.map((r) => {
              const bucket = bucketOf(r.status);
              const busy = busyId === r.id;
              const up = Number(r.requested_amount || 0) > Number(r.current_price || 0);
              const reviewable = String(r.status || "").toLowerCase() === "awaiting approval";
              const badge = bucket === "done" || bucket === "scheduled" ? "verified" : bucket === "declined" ? "rejected" : "pending";

              return (
                <article key={r.id} className={styles.card}>
                  <header>
                    <div>
                      <strong>{r.customer_name || "Unknown customer"}</strong>
                      <small>
                        {r.account_id || "No account ID"}
                        {r.mobile_number ? ` · ${r.mobile_number}` : ""}
                      </small>
                    </div>
                    <span className={`${styles.badge} ${styles[badge]}`}>{r.status || bucket}</span>
                  </header>

                  <dl>
                    <div>
                      <dt>Change</dt>
                      <dd>
                        <strong>{up ? "Upgrade" : "Downgrade"}</strong>
                      </dd>
                    </div>
                    <div>
                      <dt>Current plan</dt>
                      <dd>
                        {planLabel(r.current_plan) || "—"} <em>({formatPeso(r.current_price)}/mo)</em>
                      </dd>
                    </div>
                    <div>
                      <dt>New plan</dt>
                      <dd>
                        {planLabel(r.requested_plan) || "—"} <em>({formatPeso(r.requested_amount)}/mo)</em>
                      </dd>
                    </div>
                    <div>
                      <dt>Asked</dt>
                      <dd>{formatDate(r.created_at)}</dd>
                    </div>
                    {r.effective_at && bucket !== "declined" && (
                      <div>
                        <dt>{bucket === "done" ? "Started" : "Starts"}</dt>
                        <dd>{formatDate(r.effective_at)}</dd>
                      </div>
                    )}
                  </dl>

                  {r.paid_upfront && bucket === "waiting" && (
                    <p className={styles.reason}>
                      This is an older application that was paid upfront. Check it in{" "}
                      <Link href="/accounting/verification">Payment verification</Link>.
                    </p>
                  )}
                  {r.review_note && (
                    <p className={styles.reason}>
                      <strong>{bucket === "declined" ? "Reason:" : "Note:"}</strong> {r.review_note}
                    </p>
                  )}

                  {reviewable && (
                    <div className={styles.actions}>
                      <button className={styles.reject} disabled={busy} onClick={() => openDecline(r)}>
                        Decline
                      </button>
                      <button className={styles.verify} disabled={busy} onClick={() => approve(r)}>
                        {busy ? "Working…" : "Approve"}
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
            aria-label="Decline plan change"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Decline this plan change?</h2>
            <p className={styles.modalLead}>
              {declining.customer_name || "The customer"} stays on {planLabel(declining.current_plan)} and sees your reason in
              the app.
            </p>
            <textarea
              className={styles.noteBox}
              placeholder="Why is it declined? (required, the customer will read this)"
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
              <button
                className={styles.reject}
                disabled={Boolean(busyId)}
                onClick={() => {
                  if (!note.trim()) {
                    setDialogError("Tell the customer why the plan change is declined.");
                    return;
                  }
                  void send(declining, false);
                }}
              >
                {busyId ? "Working…" : "Decline"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
