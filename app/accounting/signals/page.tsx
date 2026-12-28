"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate } from "@/lib/format";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../reports/reports.module.css";
import { friendlyError } from "@/lib/friendlyError";

type Signal = {
  id: string;
  kind: string;
  severity: string;
  entity_type: string;
  entity_id: string;
  summary: string;
  status: string;
  created_at: string;
};

const supabase = createClient();

const KIND_LABEL: Record<string, string> = {
  duplicate_reference: "Reused reference number",
  duplicate_image: "Duplicate receipt image",
  amount_mismatch: "Amount mismatch",
  ocr_mismatch: "Receipt doesn’t match its image",
  command_needs_review: "Network command needs review",
  command_failed: "Network command failed",
  gateway_quiet: "Gateway stopped responding",
  router_drift: "Router and customer records don’t match",
  router_profile_missing: "Plan changed, router speed not updated",
};

// The router check writes these codes into its message.
const ROUTER_CODES: Record<string, string> = {
  profile_mismatch: "wrong speed:",
  unlinked_secret: "router login with no customer:",
  missing_secret: "customer missing on the router:",
  disabled_secret: "login turned off on the router:",
};
const readable = (summary: string) => summary.replace(/\b[a-z]+_[a-z]+\b/g, (code) => ROUTER_CODES[code] || code);

const REVIEW_PILL = { borderColor: "rgba(251, 191, 36, 0.5)", background: "rgba(251, 191, 36, 0.12)", color: "#fde68a" };

export default function SignalsPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [signals, setSignals] = useState<Signal[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const { data, error } = await supabase
      .from("ops_signals")
      .select("id, kind, severity, entity_type, entity_id, summary, status, created_at")
      .eq("status", "open")
      .order("severity", { ascending: true }) // 'alert' sorts before 'warn'
      .order("created_at", { ascending: false });
    if (error) setError(friendlyError(error));
    else setSignals((data || []) as Signal[]);
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      if (!data.session) {
        router.replace("/login");
        return;
      }
      const { data: memberships } = await supabase
        .from("tenant_users")
        .select("role")
        .eq("user_id", data.session.user.id);
      const roles = (memberships || []).map((m) => m.role);
      if (!roles.includes("admin") && !roles.includes("accounting")) {
        router.replace("/clients");
        return;
      }
      setStaffRoles(roles.filter((r): r is string => Boolean(r)));
      setAuthorized(true);
      setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  useEffect(() => {
    // Loading once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (authorized) void load();
  }, [authorized, load]);

  if (checking) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={staffRoles} />

      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting/verification" className={styles.back}>
              ← Payment verification
            </Link>
            <h1>Fraud &amp; ops signals</h1>
            <p>
              Open flags on payments and the network. A payment flag clears once the payment is verified or rejected, a
              network flag once the problem is gone.
            </p>
          </div>
        </section>

        {error ? (
          <div className={styles.notice} role="alert">
            {error}
          </div>
        ) : loading || signals.length === 0 ? (
          <div className={styles.panel}>
            <div className={styles.empty}>{loading ? "Loading…" : "✓ Nothing flagged. All clear."}</div>
          </div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 12 }}>
            {signals.map((s) => {
              const alert = s.severity === "alert";
              return (
                <li key={s.id} className={styles.panel}>
                  <h2>
                    {KIND_LABEL[s.kind] || s.kind}{" "}
                    <span className={styles.flag} style={alert ? undefined : REVIEW_PILL}>
                      {alert ? "Urgent" : "Review"}
                    </span>
                  </h2>
                  <p style={{ fontSize: 14, lineHeight: 1.5 }}>{readable(s.summary)}</p>
                  <div className={styles.muted} style={{ display: "flex", gap: 14, flexWrap: "wrap", marginTop: 6 }}>
                    <span>Since {formatDate(s.created_at)}</span>
                    {s.entity_type === "payment_submission" && (
                      <Link href="/accounting/verification" className={styles.link}>
                        Review this payment →
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </main>
  );
}
