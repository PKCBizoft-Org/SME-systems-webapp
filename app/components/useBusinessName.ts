"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { createClient } from "../../lib/supabaseClient";

// The business (tenant) the signed-in person belongs to, e.g. "PKC NetLink", so the
// staff pages carry that business's name and PKC BIZOFT stays as "Powered by Bizoft".
// Looked up once per tab (my_business()), cached in sessionStorage.
const KEY = "pkc.businessName";
// Its logo URL ("" = the business has none, so the Bizoft logo shows).
const LOGO_KEY = "pkc.businessLogo";
// Its Bizoft plan: name, enabled features, and (staff only) customers used / limit. JSON.
const PLAN_KEY = "pkc.businessPlan";
const supabase = createClient();
let current: string | null = null;
let logo: string | null = null;

export type BusinessPlan = {
  planName: string | null;
  /** Enabled feature keys; null while not loaded yet. A business with no plan has all of them. */
  features: string[] | null;
  limit: number | null;
  count: number | null;
};
const NO_PLAN: BusinessPlan = { planName: null, features: null, limit: null, count: null };
let plan: BusinessPlan | null = null;
let planRaw: string | null = null;
let loading = false;
const listeners = new Set<() => void>();

function read(): string | null {
  if (current === null && typeof window !== "undefined") current = window.sessionStorage.getItem(KEY);
  return current;
}

function readLogo(): string | null {
  if (logo === null && typeof window !== "undefined") logo = window.sessionStorage.getItem(LOGO_KEY);
  return logo;
}

function readPlan(): BusinessPlan {
  if (plan === null && typeof window !== "undefined") {
    planRaw = window.sessionStorage.getItem(PLAN_KEY);
    try {
      plan = planRaw ? (JSON.parse(planRaw) as BusinessPlan) : null;
    } catch {
      plan = null;
    }
  }
  return plan ?? NO_PLAN;
}

function load() {
  if (loading || (read() && readLogo() !== null && readPlan().features !== null)) return;
  loading = true;
  void (async () => {
    try {
      const { data } = await supabase.rpc("my_business");
      const row = Array.isArray(data) ? data[0] : data;
      const name = String(row?.name || "").trim();
      if (name) {
        logo = String(row?.logo_url || "").trim();
        window.sessionStorage.setItem(LOGO_KEY, logo);
        plan = {
          planName: row?.plan_name ?? null,
          features: Array.isArray(row?.features) ? (row.features as string[]) : [],
          limit: row?.customer_limit ?? null,
          count: row?.customer_count ?? null,
        };
        planRaw = JSON.stringify(plan);
        window.sessionStorage.setItem(PLAN_KEY, planRaw);
        current = name;
        window.sessionStorage.setItem(KEY, name);
        listeners.forEach((fn) => fn());
      }
    } finally {
      loading = false;
    }
  })();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  load();
  return () => listeners.delete(fn);
}

export function useBusinessName(): string | null {
  const name = useSyncExternalStore(subscribe, read, () => null);
  const pathname = usePathname();

  // Browser tab: "Accounting | PKC BIZOFT" -> "Accounting | PKC NetLink".
  useEffect(() => {
    if (!name) return;
    const swap = () => {
      if (document.title.includes("PKC BIZOFT")) document.title = document.title.replace(/PKC BIZOFT/g, name);
    };
    swap();
    const titleEl = document.querySelector("title");
    if (!titleEl) return;
    const observer = new MutationObserver(swap);
    observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [name, pathname]);

  return name;
}

/** The business's own logo URL, or null when it has none (show the Bizoft logo). */
export function useBusinessLogo(): string | null {
  const value = useSyncExternalStore(subscribe, readLogo, () => null);
  return value ? value : null;
}

/** The business's Bizoft plan (features null until loaded). */
export function useBusinessPlan(): BusinessPlan {
  return useSyncExternalStore(subscribe, readPlan, () => NO_PLAN);
}

// Call on sign-out, so the next person on this browser sees their own business.
export function clearBusinessName() {
  current = null;
  logo = null;
  plan = null;
  planRaw = null;
  if (typeof window !== "undefined") {
    window.sessionStorage.removeItem(KEY);
    window.sessionStorage.removeItem(LOGO_KEY);
    window.sessionStorage.removeItem(PLAN_KEY);
  }
}
