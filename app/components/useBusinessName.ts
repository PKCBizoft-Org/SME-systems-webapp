"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { createClient } from "../../lib/supabaseClient";

// The business (tenant) the signed-in person belongs to, e.g. "PKC NetLink", so the
// staff pages carry that business's name and PKC BIZOFT stays as "Powered by Bizoft".
// Looked up once per tab (my_business()), cached in sessionStorage.
const KEY = "pkc.businessName";
const supabase = createClient();
let current: string | null = null;
let loading = false;
const listeners = new Set<() => void>();

function read(): string | null {
  if (current === null && typeof window !== "undefined") current = window.sessionStorage.getItem(KEY);
  return current;
}

function load() {
  if (loading || read()) return;
  loading = true;
  void (async () => {
    try {
      const { data } = await supabase.rpc("my_business");
      const name = String((Array.isArray(data) ? data[0] : data)?.name || "").trim();
      if (name) {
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

// Call on sign-out, so the next person on this browser sees their own business.
export function clearBusinessName() {
  current = null;
  if (typeof window !== "undefined") window.sessionStorage.removeItem(KEY);
}
