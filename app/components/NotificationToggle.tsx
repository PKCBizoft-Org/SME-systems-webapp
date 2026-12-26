"use client";

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { createClient } from "../../lib/supabaseClient";
import { friendlyError } from "@/lib/friendlyError";

const supabase = createClient();

function urlBase64ToUint8Array(base64: string) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

type State = "loading" | "unsupported" | "needs-install" | "off" | "on" | "busy" | "blocked";

export function NotificationToggle({ variant = "pill" }: { variant?: "pill" | "menu" } = {}) {
  const [state, setState] = useState<State>("loading");
  const [msg, setMsg] = useState<string>("");

  const refresh = useCallback(async () => {
    if (typeof window === "undefined") return;
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const standalone =
      window.matchMedia?.("(display-mode: standalone)")?.matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true;
    const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!supported) {
      // On iPhone/iPad, push only works once the site is added to the Home Screen.
      setState(isIOS && !standalone ? "needs-install" : "unsupported");
      return;
    }
    if (Notification.permission === "denied") {
      setState("blocked");
      return;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration("/push-sw.js");
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      setState(sub ? "on" : "off");
    } catch {
      setState("off");
    }
  }, []);

  useEffect(() => {
    // Reads the browser's push state once on mount; the early returns only set a final label.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const enable = useCallback(async () => {
    setState("busy");
    setMsg("");
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "blocked" : "off");
        return;
      }
      const reg = await navigator.serviceWorker.register("/push-sw.js");
      await navigator.serviceWorker.ready;

      const keyRes = await fetch("/api/push/public-key");
      const { key } = await keyRes.json();
      if (!key) throw new Error("Notifications are not configured yet.");

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key),
      });
      const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };

      const { data: sess } = await supabase.auth.getSession();
      const uid = sess.session?.user.id;
      const token = sess.session?.access_token;
      if (!uid || !token) throw new Error("Please sign in again.");

      const { error } = await supabase.from("web_push_subscriptions").upsert(
        {
          user_id: uid,
          endpoint: json.endpoint,
          p256dh: json.keys.p256dh,
          auth: json.keys.auth,
          surface: "portal",
          label: navigator.platform || "Browser",
        },
        { onConflict: "endpoint" },
      );
      if (error) throw new Error(error.message);

      setState("on");
      setMsg("Sending a test…");
      // A test notification so they can see it works right away.
      await fetch("/api/push/test", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
      setMsg("Alerts on. You should see a test notification.");
    } catch (e) {
      setMsg(e instanceof Error ? friendlyError(e) : "Could not turn on alerts.");
      await refresh();
    }
  }, [refresh]);

  const disable = useCallback(async () => {
    setState("busy");
    setMsg("");
    try {
      const reg = await navigator.serviceWorker.getRegistration("/push-sw.js");
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (sub) {
        await supabase.from("web_push_subscriptions").delete().eq("endpoint", sub.endpoint);
        await sub.unsubscribe();
      }
      setState("off");
      setMsg("Alerts turned off on this device.");
    } catch (e) {
      setMsg(e instanceof Error ? friendlyError(e) : "Could not turn off alerts.");
      await refresh();
    }
  }, [refresh]);

  if (state === "loading" || state === "unsupported") return null;

  const base: CSSProperties = {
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

  let label: string;
  let onClick: (() => void) | undefined;
  let title = "";
  if (state === "needs-install") {
    label = "Add to Home Screen for alerts";
    title = "On iPhone/iPad: Share → Add to Home Screen, open it from there, then turn on alerts.";
    onClick = () => setMsg(title);
  } else if (state === "blocked") {
    label = "Alerts are blocked";
    title = "Notifications are blocked for this site in your browser settings. Allow them there, then reload.";
    onClick = () => setMsg(title);
  } else if (state === "busy") {
    label = "Working…";
    onClick = undefined;
  } else if (state === "on") {
    label = variant === "menu" ? "Alerts are on (turn off)" : "Alerts on";
    title = "Notifications are on for this device. Click to turn off.";
    onClick = () => void disable();
  } else {
    label = "Turn on alerts";
    title = "Get notified on this device about payments, withdrawals and other alerts.";
    onClick = () => void enable();
  }

  return (
    <span
      style={{
        display: "inline-flex",
        flexDirection: "column",
        alignItems: variant === "menu" ? "stretch" : "flex-end",
        gap: 2,
        width: variant === "menu" ? "100%" : undefined,
      }}
    >
      <button type="button" style={variant === "menu" ? row : base} title={title} onClick={onClick} disabled={state === "busy"}>
        <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" style={{ flex: "0 0 auto", opacity: 0.8 }}>
          <path
            d="M10 2.5a5 5 0 0 0-5 5v2.8l-1.4 2.8a.8.8 0 0 0 .7 1.2h11.4a.8.8 0 0 0 .7-1.2L15 10.3V7.5a5 5 0 0 0-5-5Zm-2 13.5a2 2 0 0 0 4 0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          {state === "blocked" ? <path d="M3 3l14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /> : null}
        </svg>
        {label}
      </button>
      {msg && (
        <small
          style={{
            fontSize: 12,
            opacity: 0.75,
            maxWidth: variant === "menu" ? undefined : 240,
            padding: variant === "menu" ? "0 10px 4px 36px" : undefined,
            textAlign: variant === "menu" ? "left" : "right",
            lineHeight: 1.35,
          }}
        >
          {msg}
        </small>
      )}
    </span>
  );
}
