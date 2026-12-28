"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import styles from "./business-lock.module.css";
import { createClient } from "../../lib/supabaseClient";
import { formatBillAmount, lockView, type LockRow } from "../../lib/businessLock";
import { clearBusinessName } from "./useBusinessName";

const supabase = createClient();
const EVERY_MS = 5 * 60 * 1000;

// Bizoft bills each business. When this business's bill is overdue its staff see a banner;
// after the grace period they are locked out (the database refuses them) and see this pop-up.
export function BusinessLockGate() {
  const router = useRouter();
  const [row, setRow] = useState<LockRow | null>(null);
  const [checking, setChecking] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const { data, error } = await supabase.rpc("my_business_lock");
      if (!error) setRow(((Array.isArray(data) ? data[0] : data) as LockRow) ?? null);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    // First check right away (async, so no state is set synchronously in the effect).
    const first = window.setTimeout(check, 0);
    const timer = window.setInterval(check, EVERY_MS);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [check]);

  const view = lockView(row);
  if (view.kind === "none" || !row) return null;
  if (view.kind === "warning") {
    return (
      <p className={styles.banner} role="status">
        {view.text}
      </p>
    );
  }

  return (
    <div className={styles.backdrop}>
      <section className={styles.box} role="alertdialog" aria-modal="true" aria-labelledby="biz-lock-title">
        <h2 id="biz-lock-title">Pay your Bizoft bill</h2>
        <p>
          {row.business_name ? `${row.business_name}'s` : "Your business's"} access is paused because the Bizoft bill
          is past its grace period.
        </p>
        <div className={styles.amount}>{formatBillAmount(row.amount_due)}</div>
        {row.gcash_qr_url ? (
          // eslint-disable-next-line @next/next/no-img-element -- remote QR from storage, shown as-is
          <img className={styles.qr} src={row.gcash_qr_url} alt="GCash QR code for paying Bizoft" />
        ) : null}
        <dl className={styles.details}>
          {row.gcash_number ? (
            <div>
              <dt>GCash</dt>
              <dd>{row.gcash_number}</dd>
            </div>
          ) : null}
          {row.bank_name || row.bank_account_number ? (
            <div>
              <dt>Bank</dt>
              <dd>
                {[row.bank_name, row.bank_account_name, row.bank_account_number].filter(Boolean).join(" · ")}
              </dd>
            </div>
          ) : null}
        </dl>
        <p>Once Bizoft records your payment, your access comes back right away.</p>
        <div className={styles.actions}>
          <button
            type="button"
            onClick={async () => {
              clearBusinessName();
              await supabase.auth.signOut({ scope: "local" });
              router.push("/");
            }}
          >
            Sign out
          </button>
          <button type="button" className={styles.primary} disabled={checking} onClick={() => void check()}>
            {checking ? "Checking…" : "Check again"}
          </button>
        </div>
      </section>
    </div>
  );
}
