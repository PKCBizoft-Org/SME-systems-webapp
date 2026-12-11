"use client";

import { useEffect, useState } from "react";
import { createClient } from "../../lib/supabaseClient";
import { FEATURES, type FeatureKey } from "@/lib/features";
import type { Plan } from "./PlansEditor";
import styles from "../accounting/verification/verification.module.css";

// One business's plan, fee and single-feature switches. Saving shows what the business
// loses and gains first, and needs a second click.

type Override = "inherit" | "on" | "off";
type Preview = { loses: string[]; gains: string[]; customer_count: number; new_limit: number | null };

const supabase = createClient();
const KEYS = Object.keys(FEATURES) as FeatureKey[];
const label = (keys: string[]) => (keys.length ? keys.map((k) => FEATURES[k as FeatureKey]?.label ?? k).join(", ") : "nothing");

export function BusinessPlan({
  business,
  fee,
  setFee,
  onSaved,
}: {
  business: { id: string; name: string; plan_key: string | null; feature_overrides: Record<string, boolean> | null };
  fee: string;
  setFee: (fee: string) => void;
  onSaved: (kind: "ok" | "error", text: string) => void;
}) {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [plan, setPlan] = useState(business.plan_key ?? "");
  const [overrides, setOverrides] = useState<Record<string, Override>>(() =>
    Object.fromEntries(KEYS.map((k) => [k, business.feature_overrides?.[k] === undefined ? "inherit" : business.feature_overrides[k] ? "on" : "off"])),
  );
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void supabase.rpc("platform_plans").then(({ data }) => setPlans((data || []) as Plan[]));
  }, []);

  const overridesJson = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== "inherit").map(([k, v]) => [k, v === "on"]));
  const feeValue = fee.trim() === "" ? null : Number(fee);

  async function ask() {
    if (feeValue !== null && (!Number.isFinite(feeValue) || feeValue < 0)) return onSaved("error", "Fee must be a number (or empty for no fee).");
    setBusy(true);
    const { data, error } = await supabase.rpc("platform_plan_change_preview", { p_tenant: business.id, p_plan: plan, p_overrides: overridesJson });
    setBusy(false);
    if (error) return onSaved("error", error.message);
    setPreview(((Array.isArray(data) ? data[0] : data) as Preview) ?? null);
  }

  async function save() {
    setBusy(true);
    const { error } = await supabase.rpc("platform_set_business_plan", { p_tenant: business.id, p_plan: plan, p_fee: feeValue, p_overrides: overridesJson });
    setBusy(false);
    setPreview(null);
    if (error) return onSaved("error", error.message);
    onSaved("ok", `Saved ${business.name}'s plan.`);
  }

  return (
    <div className={styles.card} style={{ margin: "10px 0" }}>
      <label style={{ display: "block", fontSize: 13 }}>Plan</label>
      <select
        className={styles.noteBox}
        value={plan}
        onChange={(e) => {
          setPlan(e.target.value);
          setPreview(null);
          const chosen = plans.find((p) => p.key === e.target.value);
          if (chosen) setFee(String(chosen.monthly_price));
        }}
      >
        <option value="">Legacy — everything, no limit</option>
        {plans.map((p) => (
          <option key={p.key} value={p.key}>
            {p.name}
          </option>
        ))}
      </select>
      <small style={{ display: "block", margin: "4px 0 8px" }}>Choosing a plan fills in its price as the fee; you can type a different fee above.</small>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 4 }}>
        {KEYS.map((k) => (
          <label key={k} style={{ fontSize: 13 }}>
            <select
              value={overrides[k]}
              onChange={(e) => {
                setOverrides({ ...overrides, [k]: e.target.value as Override });
                setPreview(null);
              }}
            >
              <option value="inherit">From plan</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>{" "}
            {FEATURES[k].label}
          </label>
        ))}
      </div>
      {preview ? (
        <div style={{ marginTop: 10, fontSize: 13 }}>
          <div>
            <strong>Fee: {feeValue == null ? "no fee (never billed)" : `₱${feeValue.toLocaleString("en-PH")} a month`}</strong>
          </div>
          <div>Loses: {label(preview.loses)}</div>
          <div>Gains: {label(preview.gains)}</div>
          <div>
            Customers: {preview.customer_count}
            {preview.new_limit != null ? ` of ${preview.new_limit}` : " (no limit)"}
            {preview.new_limit != null && preview.customer_count > preview.new_limit ? " — over the limit: no new customers until upgraded" : ""}
          </div>
          <div className={styles.actions}>
            <button className={styles.ghost} disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button className={styles.verify} disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Confirm plan"}
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.actions}>
          <button className={styles.verify} disabled={busy} onClick={() => void ask()}>
            Save plan &amp; fee
          </button>
        </div>
      )}
    </div>
  );
}
