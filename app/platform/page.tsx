"use client";

import { useCallback, useEffect, useState } from "react";
import { notFound, useRouter } from "next/navigation";
import { createClient } from "../../lib/supabaseClient";
import { formatDate, formatPeso } from "@/lib/format";
import { StaffHeader } from "../components/StaffHeader";
import { PkcLoader } from "../components/PkcLoader";
import { YesNoDialog } from "../components/YesNoDialog";
import { PlansEditor } from "./PlansEditor";
import { BusinessPlan } from "./BusinessPlan";
import styles from "../accounting/verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

// Bizoft staff only (platform_admins): Bizoft bills each business a flat monthly fee.
// A bill unpaid past its grace period locks that business's staff out until it is paid.

type Business = {
  id: string;
  name: string;
  monthly_fee: number | null;
  locked: boolean;
  in_grace: boolean;
  balance: number;
  next_due: string | null;
  logo_url: string | null;
  locked_manual: boolean;
  fee_starts: string | null;
  plan_key: string | null;
  feature_overrides: Record<string, boolean> | null;
  customer_count: number;
  customer_limit: number | null;
};
type Bill = { id: string; period: string; amount: number; due_date: string; grace_until: string; paid_amount: number; status: string };
type Payment = { id: string; amount: number; method: string; reference: string | null; paid_at: string };
type Details = {
  gcash_number: string | null;
  gcash_qr_url: string | null;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_number: string | null;
};
type Settings = { fee: string; billDay: string; dueDays: string; graceDays: string };

const supabase = createClient();
const field = { display: "block", margin: "8px 0 2px", color: "#cfe0e8", fontSize: 13 } as const;

function status(b: Business) {
  if (b.locked) return { text: b.locked_manual ? "Locked (by hand)" : "Locked", cls: styles.rejected };
  if (b.in_grace) return { text: "In grace", cls: styles.pending };
  return { text: "Paid up", cls: styles.verified };
}

export default function PlatformPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [denied, setDenied] = useState(false);
  const [roles, setRoles] = useState<string[]>([]);
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [open, setOpen] = useState<Business | null>(null);
  const [bills, setBills] = useState<Bill[]>([]);
  const [payments, setPayments] = useState<Record<string, Payment[]>>({});
  const [settings, setSettings] = useState<Settings>({ fee: "", billDay: "1", dueDays: "9", graceDays: "5" });
  const [paying, setPaying] = useState<Bill | null>(null);
  const [pay, setPay] = useState({ amount: "", method: "gcash", reference: "" });
  const [askLock, setAskLock] = useState<{ business: Business; lock: boolean } | null>(null);
  const [details, setDetails] = useState<Details | null>(null);

  const loadList = useCallback(async () => {
    const { data, error } = await supabase.rpc("platform_businesses");
    if (error) setMessage({ kind: "error", text: friendlyError(error) });
    else setBusinesses((data || []) as Business[]);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function check() {
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      if (!data.session) return router.replace("/login");
      const [{ data: isPlatform }, { data: memberships }] = await Promise.all([
        supabase.rpc("user_is_global_admin"),
        supabase.from("tenant_users").select("role").eq("user_id", data.session.user.id),
      ]);
      if (cancelled) return;
      if (isPlatform !== true) return setDenied(true);
      setRoles((memberships || []).map((m) => m.role).filter((r): r is string => Boolean(r)));
      await loadList();
      if (!cancelled) setChecking(false);
    }
    void check();
    return () => {
      cancelled = true;
    };
  }, [router, loadList]);

  const loadBills = useCallback(async (business: Business) => {
    const { data, error } = await supabase.rpc("platform_business_bills", { p_tenant: business.id });
    if (error) return setMessage({ kind: "error", text: friendlyError(error) });
    const list = (data || []) as Bill[];
    setBills(list);
    const entries = await Promise.all(
      list.map(async (bill) => {
        const { data: rows } = await supabase.rpc("platform_bill_payments", { p_bill: bill.id });
        return [bill.id, (rows || []) as Payment[]] as const;
      }),
    );
    setPayments(Object.fromEntries(entries));
  }, []);

  function openBusiness(business: Business) {
    setMessage(null);
    setOpen(business);
    setSettings({
      fee: business.monthly_fee != null ? String(business.monthly_fee) : "",
      billDay: "1",
      dueDays: "9",
      graceDays: "5",
    });
    void supabase
      .from("tenants")
      .select("bill_day, due_days, grace_days")
      .eq("id", business.id)
      .single()
      .then(({ data }) => {
        if (data)
          setSettings((s) => ({ ...s, billDay: String(data.bill_day), dueDays: String(data.due_days), graceDays: String(data.grace_days) }));
      });
    void loadBills(business);
  }

  async function run(action: () => Promise<{ error: { message: string } | null }>, ok: string) {
    setBusy(true);
    setMessage(null);
    const { error } = await action();
    setBusy(false);
    if (error) {
      setMessage({ kind: "error", text: friendlyError(error) });
      return false;
    }
    setMessage({ kind: "ok", text: ok });
    await loadList();
    return true;
  }

  async function saveSettings(business: Business, logoUrl: string | null = business.logo_url) {
    const fee = settings.fee.trim() === "" ? null : Number(settings.fee);
    if (fee !== null && (!Number.isFinite(fee) || fee < 0)) return setMessage({ kind: "error", text: "Fee must be a number (or empty for no fee)." });
    const ok = await run(
      async () =>
        await supabase.rpc("platform_set_business", {
          p_tenant: business.id,
          p_fee: fee,
          p_bill_day: Number(settings.billDay),
          p_due_days: Number(settings.dueDays),
          p_grace_days: Number(settings.graceDays),
          p_logo_url: logoUrl,
        }),
      `Saved ${business.name}.`,
    );
    if (ok) setOpen({ ...business, logo_url: logoUrl, monthly_fee: fee });
  }

  async function uploadLogo(business: Business, file: File) {
    const ext = (file.name.split(".").pop() || "png").toLowerCase();
    const path = `${business.id}/logo-${Date.now()}.${ext}`;
    setBusy(true);
    const { error } = await supabase.storage.from("business-logos").upload(path, file, { contentType: file.type, upsert: true });
    setBusy(false);
    if (error) return setMessage({ kind: "error", text: friendlyError(error) });
    const url = supabase.storage.from("business-logos").getPublicUrl(path).data.publicUrl;
    await saveSettings(business, url);
  }

  async function recordPayment() {
    if (!paying || !open) return;
    const amount = Number(pay.amount);
    const ok = await run(
      async () =>
        await supabase.rpc("platform_record_payment", {
          p_bill: paying.id,
          p_amount: amount,
          p_method: pay.method,
          p_reference: pay.reference,
        }),
      `Recorded ${formatPeso(amount)}.`,
    );
    if (ok) {
      setPaying(null);
      await loadBills(open);
    }
  }

  async function openDetails() {
    setMessage(null);
    const { data } = await supabase.from("platform_settings").select("*").eq("id", 1).maybeSingle();
    setDetails({
      gcash_number: data?.gcash_number ?? "",
      gcash_qr_url: data?.gcash_qr_url ?? "",
      bank_name: data?.bank_name ?? "",
      bank_account_name: data?.bank_account_name ?? "",
      bank_account_number: data?.bank_account_number ?? "",
    });
  }

  if (denied) notFound();
  if (checking) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="users" roles={roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <h1>Bizoft businesses</h1>
            <p>
              Bizoft bills each business a monthly fee for its plan (Starter, Pro or Business). A bill is made on the business&apos;s bill day; after the due date
              and the grace period, that business&apos;s staff are locked out until it is paid. Their customers keep working.
              Only Bizoft staff see this page.
            </p>
          </div>
          <button className={styles.verify} onClick={() => void openDetails()}>
            Bizoft payment details
          </button>
        </section>

        {message && (
          <div className={`${styles.notice} ${message.kind === "ok" ? styles.ok : styles.error}`} role="status">
            {message.text}
          </div>
        )}

        <div className={styles.list}>
          {businesses.map((b) => {
            const s = status(b);
            return (
              <article key={b.id} className={styles.card}>
                <header>
                  <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                    {b.logo_url ? (
                      // eslint-disable-next-line @next/next/no-img-element -- logo from storage
                      <img src={b.logo_url} alt="" width={36} height={36} style={{ borderRadius: 8, objectFit: "contain", background: "#fff" }} />
                    ) : null}
                    <div>
                      <strong>{b.name}</strong>
                      <small>{b.monthly_fee ? `${formatPeso(b.monthly_fee)} a month` : "No fee set (never billed)"}</small>
                    </div>
                  </div>
                  <span className={`${styles.badge} ${s.cls}`}>{s.text}</span>
                </header>
                <dl>
                  <div>
                    <dt>Balance</dt>
                    <dd>{formatPeso(b.balance)}</dd>
                  </div>
                  <div>
                    <dt>Next due</dt>
                    <dd>{b.next_due ? formatDate(b.next_due) : "—"}</dd>
                  </div>
                  <div>
                    <dt>Plan</dt>
                    <dd>{b.plan_key ? b.plan_key[0].toUpperCase() + b.plan_key.slice(1) : "Legacy (everything)"}</dd>
                  </div>
                  <div>
                    <dt>Customers</dt>
                    <dd>
                      {b.customer_count}
                      {b.customer_limit != null ? ` of ${b.customer_limit}` : ""}
                    </dd>
                  </div>
                  <div>
                    <dt>First bill</dt>
                    <dd>{b.fee_starts ? formatDate(b.fee_starts) : "—"}</dd>
                  </div>
                </dl>
                <div className={styles.actions}>
                  <button className={styles.ghost} onClick={() => openBusiness(b)}>
                    Bills &amp; settings
                  </button>
                  <button className={b.locked_manual ? styles.verify : styles.reject} onClick={() => setAskLock({ business: b, lock: !b.locked_manual })}>
                    {b.locked_manual ? "Unlock" : "Lock"}
                  </button>
                </div>
              </article>
            );
          })}
          {businesses.length === 0 && <div className={styles.empty}>No businesses yet.</div>}
        </div>

        <PlansEditor
          usage={businesses.reduce<Record<string, string[]>>((acc, b) => (b.plan_key ? { ...acc, [b.plan_key]: [...(acc[b.plan_key] || []), b.name] } : acc), {})}
          onMessage={(kind, text) => setMessage({ kind, text })}
        />
      </div>

      {open && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busy && setOpen(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} style={{ maxHeight: "90vh", overflowY: "auto" }}>
            <h2>{open.name}</h2>
            <label style={field}>Monthly fee in pesos (empty = no fee, never billed)</label>
            <input className={styles.noteBox} value={settings.fee} inputMode="decimal" onChange={(e) => setSettings({ ...settings, fee: e.target.value })} />
            <BusinessPlan
              key={open.id}
              business={open}
              fee={settings.fee}
              setFee={(fee) => setSettings((s) => ({ ...s, fee }))}
              onSaved={(kind, text) => {
                setMessage({ kind, text });
                if (kind === "ok") void loadList();
              }}
            />
            <label style={field}>Bill day of the month (1–28)</label>
            <input className={styles.noteBox} value={settings.billDay} inputMode="numeric" onChange={(e) => setSettings({ ...settings, billDay: e.target.value })} />
            <label style={field}>Days until due</label>
            <input className={styles.noteBox} value={settings.dueDays} inputMode="numeric" onChange={(e) => setSettings({ ...settings, dueDays: e.target.value })} />
            <label style={field}>Grace days after due (then locked)</label>
            <input className={styles.noteBox} value={settings.graceDays} inputMode="numeric" onChange={(e) => setSettings({ ...settings, graceDays: e.target.value })} />
            <label style={field}>Logo (PNG, JPG, WebP or SVG, up to 2 MB)</label>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/svg+xml"
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void uploadLogo(open, file);
              }}
            />
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={busy} onClick={() => setOpen(null)}>
                Close
              </button>
              <button className={styles.verify} disabled={busy} onClick={() => void saveSettings(open)}>
                {busy ? "Saving…" : "Save settings"}
              </button>
            </div>

            <h2 style={{ marginTop: 18 }}>Bills</h2>
            {bills.length === 0 && <p className={styles.modalLead}>No bills yet.</p>}
            {bills.map((bill) => (
              <div key={bill.id} className={styles.card} style={{ marginBottom: 10 }}>
                <header>
                  <div>
                    <strong>{new Date(`${bill.period}T00:00:00`).toLocaleDateString("en-PH", { month: "long", year: "numeric" })}</strong>
                    <small>
                      Due {formatDate(bill.due_date)} · locked after {formatDate(bill.grace_until)}
                    </small>
                  </div>
                  <span className={`${styles.badge} ${bill.status === "paid" ? styles.verified : styles.pending}`}>
                    {bill.status === "paid" ? "Paid" : `${formatPeso(bill.paid_amount)} of ${formatPeso(bill.amount)}`}
                  </span>
                </header>
                {(payments[bill.id] || []).map((p) => (
                  <small key={p.id} style={{ display: "block" }}>
                    {formatDate(p.paid_at)} · {formatPeso(p.amount)} · {p.method}
                    {p.reference ? ` · ${p.reference}` : ""}
                  </small>
                ))}
                {bill.status !== "paid" && (
                  <div className={styles.actions}>
                    <button
                      className={styles.verify}
                      onClick={() => {
                        setPay({ amount: String(Number(bill.amount) - Number(bill.paid_amount)), method: "gcash", reference: "" });
                        setPaying(bill);
                      }}
                    >
                      Record payment
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {paying && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busy && setPaying(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h2>Record payment</h2>
            <input className={styles.noteBox} placeholder="Amount in pesos" value={pay.amount} inputMode="decimal" onChange={(e) => setPay({ ...pay, amount: e.target.value })} />
            <select className={styles.noteBox} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>
              <option value="gcash">GCash</option>
              <option value="bank">Bank</option>
              <option value="cash">Cash</option>
            </select>
            <input className={styles.noteBox} placeholder="Reference number (optional)" value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
            {message?.kind === "error" && <div className={styles.modalError}>{message.text}</div>}
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={busy} onClick={() => setPaying(null)}>
                Cancel
              </button>
              <button className={styles.verify} disabled={busy} onClick={() => void recordPayment()}>
                {busy ? "Saving…" : "Record"}
              </button>
            </div>
          </div>
        </div>
      )}

      {details && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busy && setDetails(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h2>Bizoft payment details</h2>
            <p className={styles.modalLead}>Shown to a locked business on its pay pop-up.</p>
            {(
              [
                ["gcash_number", "GCash number"],
                ["gcash_qr_url", "GCash QR image link"],
                ["bank_name", "Bank name"],
                ["bank_account_name", "Bank account name"],
                ["bank_account_number", "Bank account number"],
              ] as const
            ).map(([key, label]) => (
              <input key={key} className={styles.noteBox} placeholder={label} value={details[key] ?? ""} onChange={(e) => setDetails({ ...details, [key]: e.target.value })} />
            ))}
            {message?.kind === "error" && <div className={styles.modalError}>{message.text}</div>}
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={busy} onClick={() => setDetails(null)}>
                Cancel
              </button>
              <button
                className={styles.verify}
                disabled={busy}
                onClick={async () => {
                  const ok = await run(
                    async () =>
                      await supabase.rpc("platform_save_payment_details", {
                        p_gcash_number: details.gcash_number || null,
                        p_gcash_qr_url: details.gcash_qr_url || null,
                        p_bank_name: details.bank_name || null,
                        p_bank_account_name: details.bank_account_name || null,
                        p_bank_account_number: details.bank_account_number || null,
                      }),
                    "Payment details saved.",
                  );
                  if (ok) setDetails(null);
                }}
              >
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}

      <YesNoDialog
        open={Boolean(askLock)}
        title={askLock?.lock ? `Lock ${askLock.business.name}?` : `Unlock ${askLock?.business.name ?? ""}?`}
        message={
          askLock?.lock
            ? "Its staff will be signed out of everything until you unlock it. Its customers keep working."
            : "Its staff can use the system again right away (unless a bill is still unpaid past its grace period)."
        }
        onYes={async () => {
          const target = askLock;
          setAskLock(null);
          if (target)
            await run(
              async () => await supabase.rpc("platform_set_lock", { p_tenant: target.business.id, p_locked: target.lock }),
              target.lock ? `${target.business.name} is locked.` : `${target.business.name} is unlocked.`,
            );
        }}
        onNo={() => setAskLock(null)}
      />
    </main>
  );
}
