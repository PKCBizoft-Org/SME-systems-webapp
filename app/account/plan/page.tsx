"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabaseClient";
import { FEATURES, type FeatureKey } from "@/lib/features";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import { useBusinessName, useBusinessPlan } from "../../components/useBusinessName";
import styles from "../../components/plan-gate.module.css";

// "Your plan" for a business's admins: which Bizoft plan the business is on, what it includes,
// and how many of its customers the plan allows. Changes go through Bizoft.
export default function YourPlanPage() {
  const router = useRouter();
  const businessName = useBusinessName() || "PKC BIZOFT";
  const plan = useBusinessPlan();
  const [roles, setRoles] = useState<string[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const supabase = createClient();
      const { data } = await supabase.auth.getSession();
      if (!data.session) {
        router.replace("/login");
        return;
      }
      const { data: rows } = await supabase.from("tenant_users").select("role").eq("user_id", data.session.user.id);
      if (!cancelled) setRoles((rows || []).map((row) => String(row.role)));
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  if (!roles || !plan.features) {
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
            ? "This is what your Bizoft plan includes. To change plans, contact Bizoft."
            : "Your business has every feature, with no customer limit."}
        </p>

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
              const on = plan.features?.includes(key);
              return (
                <li key={key} className={on ? undefined : styles.off}>
                  {on ? "✓" : "–"} {FEATURES[key].label}
                  {on ? null : <small className={styles.pill}>{FEATURES[key].minPlan}</small>}
                </li>
              );
            })}
          </ul>
        </div>
      </section>
    </main>
  );
}
