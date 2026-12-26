"use client";

/* Where customers and collectors land after signing in on the website. Both work in the app
   (customers: bills, payments, repairs; collectors: collection rounds), so instead of an error
   this page says so, in their own business's name, and hands them to the app. */
import { useEffect, useState } from "react";
import Link from "next/link";
import { createClient } from "../../lib/supabaseClient";
import { homeForUser } from "@/lib/homeForRole";
import { clearBusinessName, useBusinessName } from "../components/useBusinessName";
import s from "../login/login.module.css";

const supabase = createClient();

export default function WelcomePage() {
  const [name, setName] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [collector, setCollector] = useState(false);
  const business = useBusinessName();
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function run() {
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      const user = data.session?.user;
      if (!user) {
        window.location.replace("/login");
        return;
      }
      // Staff who end up here belong on their own page.
      const home = await homeForUser(supabase, user.id);
      if (cancelled) return;
      if (home !== "/welcome") {
        window.location.replace(home);
        return;
      }
      const [{ data: client }, { data: roles }] = await Promise.all([
        supabase.from("clients").select("customer_name").eq("user_id", user.id).limit(1).maybeSingle(),
        supabase.from("tenant_users").select("role").eq("user_id", user.id),
      ]);
      if (cancelled) return;
      setCollector((roles || []).some((row) => row.role === "collector"));
      const fullName = (client?.customer_name || (user.user_metadata?.full_name as string | undefined) || "").trim();
      setName(fullName ? fullName.split(/\s+/)[0] : null);
      setReady(true);
    }
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  async function signOut() {
    setSigningOut(true);
    clearBusinessName();
    await supabase.auth.signOut({ scope: "local" });
    window.location.replace("/");
  }

  return (
    <div className={s.page}>
      <header className={s.header}>
        <nav className={s.nav} aria-label="Primary navigation">
          <Link className={s.brand} href="/" aria-label="PKC BIZOFT home">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/pkc-logo.webp" alt="" width={32} height={32} />
            <span>PKC BIZOFT</span>
          </Link>
        </nav>
      </header>

      <main className={s.main}>
        <section className={s.card} aria-labelledby="welcome-title" aria-busy={!ready}>
          <p className={s.kicker}>{business || "Welcome"}</p>
          <h1 id="welcome-title" className={s.title}>
            {ready ? `Hi${name ? ` ${name}` : ""}, ${collector ? "you work in the app" : "your account is ready"}` : "One moment…"}
          </h1>
          {ready && (
            <>
              <p className={s.lead}>
                {collector
                  ? `Collections are recorded in the app${business ? ` for ${business}` : ""}: your route, cash you collect and receipts. Open it on your phone and sign in with the same email and password.`
                  : `Your bills, payments, repair requests and chats with ${business || "your provider"} are in the app. This website is for office staff.`}
              </p>
              <div className={s.form}>
                <a className={s.btn} href="/open-app" style={{ display: "flex", alignItems: "center", justifyContent: "center", textDecoration: "none" }}>
                  Open the app
                </a>
                <a className={s.btn} href="/download" style={{ display: "flex", alignItems: "center", justifyContent: "center", textDecoration: "none", background: "transparent", color: "inherit", border: "1px solid currentColor" }}>
                  Download the app (Android)
                </a>
                <p className={s.note}>Sign in to the app with the same email and password you just used. On iPhone, open bizoftph.com/app in Safari.</p>
                <button type="button" className={s.textButton} onClick={() => void signOut()} disabled={signingOut}>
                  {signingOut ? "Signing out…" : "Sign out of the website"}
                </button>
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
