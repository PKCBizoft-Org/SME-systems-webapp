"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createClient } from "@/lib/supabaseClient";
import { SUPPORT } from "@/lib/contact";
import shared from "./components/site-pages.module.css";

// Shown when a page crashes, instead of the framework's bare error page. The error is logged to
// App errors (when someone is signed in) so it can be fixed, and the visitor can try again.
export default function PageError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  const pathname = usePathname();

  useEffect(() => {
    console.error(error);
    void Promise.resolve(
      createClient().rpc("log_app_error", {
        p_message: String(error?.message || "Page error").slice(0, 500),
        p_stack: String(error?.stack || error?.digest || "").slice(0, 4000),
        p_screen: pathname || null,
        p_platform: "web",
        p_fatal: true,
      }),
    ).catch(() => {});
  }, [error, pathname]);

  return (
    <div className={shared.page}>
      <main className={shared.main}>
        <section>
          <p className={shared.kicker}>Something went wrong</p>
          <h1 className={shared.title}>This page stopped working.</h1>
          <p className={shared.lead}>
            Nothing you saved is lost. Try again, or go back to the home page. If it keeps happening, call{" "}
            {SUPPORT.name} at <a href={SUPPORT.phoneHref}>{SUPPORT.phoneDisplay}</a>.
          </p>
          <div className={shared.actions}>
            <button type="button" className={shared.primary} onClick={() => retry()}>
              Try again
            </button>
            <Link href="/" className={shared.secondary}>
              Go to the home page
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}
