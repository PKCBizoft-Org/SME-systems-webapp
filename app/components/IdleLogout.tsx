"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabaseClient";

// Signs a user out after 15 minutes with no mouse, keyboard, touch or scroll.
// The last-activity time is kept in localStorage so every open tab shares it:
// working in one tab keeps the others signed in, and a tab left open on another
// screen does not sign out someone who is busy elsewhere.
const IDLE_MS = 15 * 60 * 1000;
const WARN_MS = 60 * 1000;
const KEY = "pkc_last_active";
const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel", "scroll", "touchstart"] as const;

// Pages anyone can open: after an idle sign-out these stay put instead of going to the sign-in page.
const PUBLIC = ["/", "/who-we-are", "/privacy", "/terms", "/cookies", "/login", "/guide", "/download", "/open-app"];

function readLast(): number {
  try {
    return Number(localStorage.getItem(KEY)) || 0;
  } catch {
    return 0;
  }
}

function writeLast(t: number) {
  try {
    localStorage.setItem(KEY, String(t));
  } catch {
    // Private mode: this tab's own timer below still works.
  }
}

export function IdleLogout() {
  const [signedIn, setSignedIn] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const lastLocal = useRef(0);
  const signingOut = useRef(false);

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getSession().then(({ data }) => setSignedIn(!!data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      // A fresh sign-in starts a fresh 15 minutes (an old timestamp from days ago must not sign them straight out).
      if (event === "SIGNED_IN") {
        lastLocal.current = Date.now();
        writeLast(lastLocal.current);
      }
      setSignedIn(!!session);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    // Signed out: nothing to watch (the warning is hidden by the render check below).
    if (!signedIn) return;
    signingOut.current = false;
    if (!readLast()) writeLast(Date.now());
    lastLocal.current = Math.max(lastLocal.current, readLast());

    let lastWrite = 0;
    const onActivity = () => {
      const now = Date.now();
      lastLocal.current = now;
      // Write at most every 5 s: mousemove fires a lot.
      if (now - lastWrite > 5000) {
        lastWrite = now;
        writeLast(now);
      }
    };
    ACTIVITY.forEach((e) => window.addEventListener(e, onActivity, { passive: true, capture: true }));

    const check = async () => {
      if (signingOut.current) return;
      const last = Math.max(lastLocal.current, readLast());
      const idle = Date.now() - last;
      if (idle >= IDLE_MS) {
        signingOut.current = true;
        // Only this browser: scope "local" keeps the user's other devices signed in.
        await createClient().auth.signOut({ scope: "local" });
        const path = window.location.pathname;
        if (!PUBLIC.includes(path)) window.location.replace("/login?idle=1");
        else setSignedIn(false);
      } else if (idle >= IDLE_MS - WARN_MS) {
        setSecondsLeft(Math.ceil((IDLE_MS - idle) / 1000));
      } else {
        setSecondsLeft(null);
      }
    };
    const timer = window.setInterval(check, 1000);
    // A laptop waking from sleep: check at once instead of waiting for the next tick.
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    void check();

    return () => {
      ACTIVITY.forEach((e) => window.removeEventListener(e, onActivity, { capture: true }));
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [signedIn]);

  if (!signedIn || secondsLeft === null) return null;

  const stay = () => {
    lastLocal.current = Date.now();
    writeLast(lastLocal.current);
    setSecondsLeft(null);
  };

  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      aria-label="You are about to be signed out"
      style={{
        position: "fixed",
        right: 12,
        bottom: 12,
        left: 12,
        marginLeft: "auto",
        zIndex: 10000,
        maxWidth: 360,
        padding: "14px 16px",
        border: "1px solid rgba(255,196,76,.45)",
        borderRadius: 12,
        background: "rgba(3,12,18,.97)",
        color: "#eaf8ff",
        fontSize: 14,
        lineHeight: 1.5,
        boxShadow: "0 10px 40px rgba(0,0,0,.5)",
      }}
    >
      <strong style={{ display: "block", marginBottom: 4 }}>Still there?</strong>
      For your account&apos;s safety you will be signed out in {secondsLeft} s because there has been no activity for 15 minutes.
      <div style={{ marginTop: 10, textAlign: "right" }}>
        <button
          onClick={stay}
          style={{
            minHeight: 38,
            padding: "0 18px",
            border: "1px solid #0e72ad",
            borderRadius: 8,
            background: "#092237",
            color: "#5ebeff",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Stay signed in
        </button>
      </div>
    </div>
  );
}
