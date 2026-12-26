"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabaseClient";
import { FEATURES, type FeatureKey } from "@/lib/features";
import { formatDate, formatPeso } from "@/lib/format";
import { SUPPORT } from "@/lib/contact";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import { useBusinessName, useBusinessPlan } from "../../components/useBusinessName";
import styles from "../../components/plan-gate.module.css";

// "Your plan" for a business's admins: which Bizoft plan the business is on, what it includes,
// how many of its customers the plan allows, and what it pays BIZOFT each month. Changes go through BIZOFT.
type Billing = { fee: number | null; billDay: number | null; feeStarts: string | null; due: number; warning: boolean; lockDate: string | null };
export default function YourPlanPage() {
  const router = useRouter();
  const businessName = useBusinessName() || "PKC BIZOFT";
  const plan = useBusinessPlan();
  const [roles, setRoles] = useState<string[] | null>(null);
  const [billing, setBilling] = useState<Billing | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const supabase = createClient();
      const { data } = await supabase.auth.getSession();
      if (!data.session) {
        router.replace("/login");
        return;
      }
      const { data: rows } = await supabase.from("tenant_users").select("role, tenant_id").eq("user_id", data.session.user.id);
      if (cancelled) return;
      setRoles((rows || []).map((row) => String(row.role)));
      const tenantId = (rows || []).find((row) => row.role === "admin")?.tenant_id || rows?.[0]?.tenant_id;
      if (!tenantId) return;
      const [{ data: tenant }, { data: lock }] = await Promise.all([
        supabase.from("tenants").select("monthly_fee, bill_day, fee_starts").eq("id", tenantId).maybeSingle(),
        supabase.rpc("my_business_lock"),
      ]);
      if (cancelled) return;
      const lockRow = Array.isArray(lock) ? lock[0] : lock;
      setBilling({
        fee: tenant?.monthly_fee != null ? Number(tenant.monthly_fee) : null,
        billDay: tenant?.bill_day != null ? Number(tenant.bill_day) : null,
        feeStarts: tenant?.fee_starts || null,
        due: Number(lockRow?.amount_due || 0),
        warning: Boolean(lockRow?.warning),
        lockDate: lockRow?.lock_date || null,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  if (!roles) {
    return <PkcLoader label="Opening your plan" steps={["Checking your session", "Reading your plan"]} />;
  }

  const keys = Object.keys(FEATURES) as FeatureKey[];
  const used = plan.count ?? 0;
  const percent = plan.limit ? Math.min(100, Math.round((used / plan.limit) * 100)) : 0;

  return (
    <main>
      <StaffHeader current="account" roles={roles} />
      <section className={styles.page}>
        <div className={styles.eyebrow}>{businessName.toUpperCase()} / YOUR PLAN</div>
        <h1>{plan.planName ? `${plan.planName} plan` : "Full access"}</h1>
        <p>
          {plan.planName
            ? "This is what your BIZOFT plan includes. To change plans, contact BIZOFT support below."
            : "Your business has every feature, with no customer limit."}
        </p>

        {billing && (billing.fee != null || billing.due > 0) ? (
          <div className={styles.card}>
            <strong>Billing</strong>
            {billing.fee != null ? (
              <div>
                {formatPeso(billing.fee)} a month
                {billing.billDay ? `, billed on day ${billing.billDay} of each month` : ""}
                {billing.feeStarts && billing.feeStarts > new Date().toISOString().slice(0, 10)
                  ? ` (starts ${formatDate(billing.feeStarts)})`
                  : ""}
              </div>
            ) : null}
            {billing.due > 0 ? (
              <div>
                Amount due now: <b>{formatPeso(billing.due)}</b>
                {billing.warning && billing.lockDate ? `. If it is still unpaid on ${formatDate(billing.lockDate)}, access is paused until it is paid.` : ""}
              </div>
            ) : (
              <div>Nothing due right now.</div>
            )}
          </div>
        ) : null}

        <div className={styles.card}>
          <strong>Customers</strong>
          {plan.limit != null ? (
            <>
              <div>
                {used} of {plan.limit} used
              </div>
              <div className={styles.bar} aria-hidden="true">
                <span className={percent >= 90 ? styles.full : undefined} style={{ width: `${percent}%` }} />
              </div>
            </>
          ) : (
            <div>No limit{plan.count != null ? ` (${used} now)` : ""}</div>
          )}
        </div>

        <div className={styles.card}>
          <strong>Features</strong>
          <ul className={styles.features}>
            {keys.map((key) => {
              const on = !plan.features || plan.features.includes(key);
              return (
                <li key={key} className={on ? undefined : styles.off}>
                  {on ? "✓" : "–"} {FEATURES[key].label}
                  {on ? null : <small className={styles.pill}>{FEATURES[key].minPlan}</small>}
                </li>
              );
            })}
          </ul>
        </div>

        <div className={styles.card}>
          <strong>Questions or a plan change?</strong>
          <div>
            Call or text {SUPPORT.name} at <a href={SUPPORT.phoneHref}>{SUPPORT.phoneDisplay}</a>, message us on{" "}
            <a href={SUPPORT.messenger} target="_blank" rel="noopener noreferrer">
              Messenger
            </a>
            , or email <a href={`mailto:${SUPPORT.email}`}>{SUPPORT.email}</a>. Office hours: {SUPPORT.hours}.
          </div>
        </div>
      </section>
    </main>
  );
}
