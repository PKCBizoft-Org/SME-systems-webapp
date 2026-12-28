"use client";

import { useSyncExternalStore, type CSSProperties } from "react";

// Light mode for the signed-in pages (PKC request, 2026-12-24). The site's colours are written for a dark
// background, so light mode turns the page's brightness around while keeping every hue (see
// "Light mode" in globals.css); photos, videos, maps and QR codes are turned back so they look normal.
// The choice is kept per browser. The head script in layout.tsx applies it before the first paint.
export const THEME_KEY = "pkc_theme";

const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function isLight() {
  return document.documentElement.dataset.theme === "light";
}

export function ThemeToggle({ variant = "pill" }: { variant?: "pill" | "menu" } = {}) {
  const light = useSyncExternalStore(subscribe, isLight, () => false);

  function toggle() {
    const next = light ? "dark" : "light";
    if (next === "light") document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // Private mode: it lasts for this visit only.
    }
    listeners.forEach((fn) => fn());
  }

  const pill: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    fontSize: 13,
    padding: "6px 10px",
    borderRadius: 999,
    border: "1px solid rgba(255,255,255,0.18)",
    background: "rgba(255,255,255,0.04)",
    color: "inherit",
    cursor: "pointer",
    whiteSpace: "nowrap",
  };
  // A row in the account menu.
  const row: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 10,
    width: "100%",
    minHeight: 44,
    padding: "8px 10px",
    borderRadius: 10,
    border: 0,
    background: "transparent",
    color: "inherit",
    font: "inherit",
    fontSize: 14,
    fontWeight: 600,
    textAlign: "left",
    cursor: "pointer",
  };
  const style = variant === "menu" ? row : pill;

  return (
    <button
      type="button"
      style={style}
      onClick={toggle}
      aria-pressed={light}
      title={light ? "Switch to the dark display" : "Switch to the light display"}
    >
      <span aria-hidden="true">{light ? "☾" : "☀"}</span>
      {light ? "Dark mode" : "Light mode"}
    </button>
  );
}
