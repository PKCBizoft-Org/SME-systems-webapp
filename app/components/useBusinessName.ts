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
const supabase = createClient();
let current: string | null = null;
let logo: string | null = null;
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

function load() {
  if (loading || (read() && readLogo() !== null)) return;
  loading = true;
  void (async () => {
    try {
      const { data } = await supabase.rpc("my_business");
      const row = Array.isArray(data) ? data[0] : data;
      const name = String(row?.name || "").trim();
      if (name) {
        logo = String(row?.logo_url || "").trim();
        window.sessionStorage.setItem(LOGO_KEY, logo);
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

// Call on sign-out, so the next person on this browser sees their own business.
export function clearBusinessName() {
  current = null;
  logo = null;
  if (typeof window !== "undefined") {
    window.sessionStorage.removeItem(KEY);
    window.sessionStorage.removeItem(LOGO_KEY);
  }
}
