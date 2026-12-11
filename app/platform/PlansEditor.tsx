"use client";

import { useEffect, useState } from "react";
import { createClient } from "../../lib/supabaseClient";
import { formatPeso } from "@/lib/format";
import { FEATURES, type FeatureKey } from "@/lib/features";
import styles from "../accounting/verification/verification.module.css";

// Bizoft plans: price, customer limit and features of each plan. Saving changes the plan for
// every business on it right away, so it asks first.

export type Plan = { key: string; name: string; monthly_price: number; customer_limit: number | null; features: string[]; sort: number };
type Draft = { name: string; price: string; limit: string; features: string[] };

const supabase = createClient();
const KEYS = Object.keys(FEATURES) as FeatureKey[];

export function PlansEditor({ usage, onMessage }: { usage: Record<string, string[]>; onMessage: (kind: "ok" | "error", text: string) => void }) {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    const { data, error } = await supabase.rpc("platform_plans");
    if (error) return onMessage("error", error.message);
    const list = (data || []) as Plan[];
    setPlans(list);
    setDrafts(
      Object.fromEntries(
        list.map((p) => [p.key, { name: p.name, price: String(p.monthly_price), limit: p.customer_limit == null ? "" : String(p.customer_limit), features: [...p.features] }]),
      ),
    );
  }

  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save(key: string) {
    const d = drafts[key];
    const price = Number(d.price);
    const limit = d.limit.trim() === "" ? null : Number(d.limit);
    if (!Number.isFinite(price) || price < 0) return onMessage("error", "Price must be a number.");
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) return onMessage("error", "Customer limit must be a whole number, or empty for no limit.");
    setBusy(true);
    const { error } = await supabase.rpc("platform_save_plan", { p_key: key, p_name: d.name, p_price: price, p_limit: limit, p_features: d.features });
    setBusy(false);
    setConfirm(null);
    if (error) return onMessage("error", error.message);
    onMessage("ok", `Saved the ${d.name} plan.`);
    await load();
  }

  return (
    <section style={{ marginTop: 22 }}>
      <h2>Plans</h2>
      <div className={styles.list}>
        {plans.map((p) => {
          const d = drafts[p.key];
          if (!d) return null;
          const names = usage[p.key] || [];
          const n = names.length;
          const removed = p.features.filter((k) => !d.features.includes(k));
          const newLimit = d.limit.trim() !== "" ? Number(d.limit) : null;
          const limitDown = newLimit !== null && (p.customer_limit == null || newLimit < p.customer_limit);
          return (
            <article key={p.key} className={styles.card}>
              <header>
                <div>
                  <strong>{p.name}</strong>
                  <small>
                    {formatPeso(p.monthly_price)} a month · {p.customer_limit == null ? "no customer limit" : `up to ${p.customer_limit} customers`} · {n}{" "}
                    business{n === 1 ? "" : "es"}
                  </small>
                </div>
              </header>
              <label style={{ display: "block", fontSize: 13, marginTop: 6 }}>Name</label>
              <input className={styles.noteBox} value={d.name} onChange={(e) => setDrafts({ ...drafts, [p.key]: { ...d, name: e.target.value } })} />
              <label style={{ display: "block", fontSize: 13, marginTop: 6 }}>Price a month (pesos)</label>
              <input className={styles.noteBox} value={d.price} inputMode="decimal" onChange={(e) => setDrafts({ ...drafts, [p.key]: { ...d, price: e.target.value } })} />
              <label style={{ display: "block", fontSize: 13, marginTop: 6 }}>Customer limit (empty = no limit)</label>
              <input className={styles.noteBox} value={d.limit} inputMode="numeric" onChange={(e) => setDrafts({ ...drafts, [p.key]: { ...d, limit: e.target.value } })} />
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 4, marginTop: 8 }}>
                {KEYS.map((k) => (
                  <label key={k} style={{ fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={d.features.includes(k)}
                      onChange={(e) =>
                        setDrafts({
                          ...drafts,
                          [p.key]: { ...d, features: e.target.checked ? [...d.features, k] : d.features.filter((f) => f !== k) },
                        })
                      }
                    />{" "}
                    {FEATURES[k].label}
                  </label>
                ))}
              </div>
              <div className={styles.actions}>
                {confirm === p.key ? (
                  <>
                    <span style={{ fontSize: 13 }}>
                      {n === 0
                        ? "No business is on this plan yet. Save?"
                        : `This changes it right away for ${names.join(", ")}.`}
                      {n > 0 && removed.length > 0 && ` They lose: ${removed.map((k) => FEATURES[k as FeatureKey]?.label ?? k).join(", ")}.`}
                      {n > 0 && limitDown && ` New customer limit: ${newLimit}.`}
                      {n > 0 && " Save?"}
                    </span>
                    <button className={styles.ghost} disabled={busy} onClick={() => setConfirm(null)}>
                      No
                    </button>
                    <button className={styles.verify} disabled={busy} onClick={() => void save(p.key)}>
                      {busy ? "Saving…" : "Yes, save"}
                    </button>
                  </>
                ) : (
                  <button className={styles.verify} onClick={() => setConfirm(p.key)}>
                    Save plan
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
