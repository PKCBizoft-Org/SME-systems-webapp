"use client";

import { usePathname, useRouter } from "next/navigation";
import styles from "./plan-gate.module.css";
import { FEATURES, featureForPath } from "../../lib/features";
import { useBusinessPlan } from "./useBusinessName";

// Bizoft plans: a page whose feature is not in the business's plan shows "Available on the
// Pro plan" instead (the database refuses its data anyway). Admins also see a banner when
// the business has used 90% of its plan's customer limit.
export function PlanGate({ roles }: { roles: string[] }) {
  const pathname = usePathname() || "";
  const router = useRouter();
  const plan = useBusinessPlan();
  if (!plan.features) return null;

  const feature = featureForPath(pathname);
  const blocked = feature && !plan.features.includes(feature) ? FEATURES[feature] : null;
  const isAdmin = roles.includes("admin");
  const nearLimit = isAdmin && plan.limit != null && plan.count != null && plan.count >= 0.9 * plan.limit;

  return (
    <>
      {nearLimit ? (
        <p className={styles.banner} role="status">
          {plan.count} of {plan.limit} customers used on your {plan.planName} plan.
        </p>
      ) : null}
      {blocked ? (
        <div className={styles.backdrop} role="dialog" aria-modal="true" aria-labelledby="plan-gate-title">
          <div className={styles.box}>
            <h2 id="plan-gate-title">Available on the {blocked.minPlan} plan</h2>
            <p>
              {blocked.label} isn&apos;t in your business&apos;s {plan.planName || "current"} plan. Contact Bizoft
              to upgrade.
            </p>
            <div className={styles.actions}>
              <button type="button" onClick={() => router.push(isAdmin ? "/account/plan" : "/account")}>
                {isAdmin ? "See your plan" : "Go back"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** Small "Pro" / "Business" tag on a menu item whose feature is not in the plan. */
export function PlanPill({ href }: { href: string }) {
  const plan = useBusinessPlan();
  const feature = featureForPath(href);
  if (!plan.features || !feature || plan.features.includes(feature)) return null;
  return <small className={styles.pill}>{FEATURES[feature].minPlan}</small>;
}
