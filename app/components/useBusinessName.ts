"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { createClient } from "../../lib/supabaseClient";
import { planFromRow, type BusinessPlan } from "../../lib/features";

// The business (tenant) the signed-in person belongs to, e.g. "PKC NetLink", so the
// staff pages carry that business's name and PKC BIZOFT stays as "Powered by Bizoft".
// Cached in sessionStorage so pages draw at once, then re-checked with my_business() in the
// background on every page load and when the tab comes back into focus (at most once a minute),
// so a plan change by Bizoft shows without signing out or opening a new tab.
const KEY = "pkc.businessName";
// Its logo URL ("" = the business has none, so the Bizoft logo shows).
const LOGO_KEY = "pkc.businessLogo";
// Its Bizoft plan: name, enabled features, and (staff only) customers used / limit. JSON.
const PLAN_KEY = "pkc.businessPlan";
// Its referral rules (reward per referral, transfer fee taken from payouts). JSON.
const REFERRAL_KEY = "pkc.businessReferral";
const supabase = createClient();
let current: string | null = null;
let logo: string | null = null;

export type { BusinessPlan };
const NO_PLAN: BusinessPlan = { planName: null, features: null, limit: null, count: null };
let plan: BusinessPlan | null = null;
let planRaw: string | null = null;
export type BusinessReferral = { enabled: boolean; reward: number; fee: number };
let referral: BusinessReferral | null = null;
let referralRaw: string | null = null;
let loading = false;
let lastFetch = 0;
const REFRESH_MS = 60_000;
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

function readReferral(): BusinessReferral | null {
  if (referral === null && typeof window !== "undefined") {
    referralRaw = window.sessionStorage.getItem(REFERRAL_KEY);
    try {
      referral = referralRaw ? (JSON.parse(referralRaw) as BusinessReferral) : null;
    } catch {
      referral = null;
    }
  }
  return referral;
}

function load() {
  if (loading) return;
  const cached = Boolean(read() && readLogo() !== null && readPlan() !== NO_PLAN);
  if (cached && Date.now() - lastFetch < REFRESH_MS) return;
  loading = true;
  lastFetch = Date.now();
  void (async () => {
    try {
      const { data } = await supabase.rpc("my_business");
      const row = Array.isArray(data) ? data[0] : data;
      const name = String(row?.name || "").trim();
      if (name) {
        const nextLogo = String(row?.logo_url || "").trim();
        const nextPlan = planFromRow(row);
        const nextRaw = JSON.stringify(nextPlan);
        const nextReferral: BusinessReferral = {
          enabled: row?.referral_enabled !== false,
          reward: Number(row?.referral_reward ?? 0) || 0,
          fee: Number(row?.referral_fee ?? 0) || 0,
        };
        const nextReferralRaw = JSON.stringify(nextReferral);
        const changed =
          name !== current || nextLogo !== logo || nextRaw !== planRaw || nextReferralRaw !== referralRaw;
        referral = nextReferral;
        referralRaw = nextReferralRaw;
        window.sessionStorage.setItem(REFERRAL_KEY, referralRaw);
        logo = nextLogo;
        plan = nextPlan;
        planRaw = nextRaw;
        current = name;
        window.sessionStorage.setItem(LOGO_KEY, logo);
        window.sessionStorage.setItem(PLAN_KEY, planRaw);
        window.sessionStorage.setItem(KEY, name);
        if (changed) listeners.forEach((fn) => fn());
      }
    } finally {
      loading = false;
    }
  })();
}

let focusHooked = false;
function hookFocus() {
  if (focusHooked || typeof window === "undefined") return;
  focusHooked = true;
  const onVisible = () => {
    if (document.visibilityState === "visible" && listeners.size > 0) load();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  hookFocus();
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

/** The business's referral rules, or null until loaded. */
export function useBusinessReferral(): BusinessReferral | null {
  return useSyncExternalStore(subscribe, readReferral, () => null);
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
  referral = null;
  referralRaw = null;
  lastFetch = 0;
  if (typeof window !== "undefined") {
    window.sessionStorage.removeItem(KEY);
    window.sessionStorage.removeItem(LOGO_KEY);
    window.sessionStorage.removeItem(PLAN_KEY);
    window.sessionStorage.removeItem(REFERRAL_KEY);
  }
}
