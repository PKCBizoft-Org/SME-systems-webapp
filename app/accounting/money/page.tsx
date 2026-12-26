"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate, formatPeso } from "@/lib/format";
import { recordDelete } from "@/lib/recordDelete";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../reports/reports.module.css";
import { friendlyError } from "@/lib/friendlyError";
import { appPrompt } from "@/app/components/AppDialog";

type Tab = "cash" | "expenses" | "profit";

type CashEntry = { type: string; on: string; at: string; change: number; text: string; id?: string };
type Cash = { cash_in: number; cash_spent: number; movements: number; balance: number; entries: CashEntry[] };

const PROOF_BUCKET = "expense-proofs";

// Phone photos are large; shrink to 1600px JPEG so uploads are quick on mobile data.
async function shrinkPhoto(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (blob) return blob;
  } catch {
    // Fall back to the original file.
  }
  return file;
}

type Expense = {
  id: string;
  expense_date: string;
  category: string;
  description: string;
  amount: number;
  paid_from: string;
  paid_from_note: string | null;
  proof_path: string | null;
  voided_at: string | null;
  void_reason: string | null;
};

type Profit = {
  collected: number;
  by_method: Record<string, number>;
  expenses: number;
  by_category: Record<string, number>;
  stock_bought: number;
  materials_used: number;
  referral_payouts?: number;
  profit: number;
};

const CATEGORIES = [
  "Fuel",
  "Salaries",
  "Rent",
  "Electricity & water",
  "Upstream internet",
  "Tools & equipment",
  "Vehicle",
  "Office",
  "Other",
];

const ENTRY_LABEL: Record<string, string> = {
  payment: "Cash payment",
  expense: "Spent",
  deposit: "Deposited",
  withdrawal: "Withdrawn",
  correction: "Correction",
};

const supabase = createClient();

// "YYYY-MM-DD" in the Philippines.
function phToday() {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
}

function monthRange(month: string) {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

export default function MoneyPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [roles, setRoles] = useState<string[]>([]);
  const [tenantId, setTenantId] = useState("");
  const [tab, setTab] = useState<Tab>("cash");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const [cash, setCash] = useState<Cash | null>(null);
  const [moveKind, setMoveKind] = useState<"deposit" | "withdrawal" | "correction">("deposit");
  const [moveAmount, setMoveAmount] = useState("");
  const [moveDate, setMoveDate] = useState(phToday());
  const [moveNote, setMoveNote] = useState("");

  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [expDate, setExpDate] = useState(phToday());
  const [expCategory, setExpCategory] = useState(CATEGORIES[0]);
  const [expDescription, setExpDescription] = useState("");
  const [expAmount, setExpAmount] = useState("");
  const [expFrom, setExpFrom] = useState<"Cash" | "GCash" | "Bank" | "Others">("Cash");
  const [expFromNote, setExpFromNote] = useState("");
  const [expProof, setExpProof] = useState<File | null>(null);
  const [proofKey, setProofKey] = useState(0);

  const [month, setMonth] = useState(phToday().slice(0, 7));
  const [profit, setProfit] = useState<Profit | null>(null);
  const [trend, setTrend] = useState<{ month: string; p: Profit }[]>([]);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      if (!data.session) return router.replace("/login");
      const { data: memberships } = await supabase
        .from("tenant_users")
        .select("role, tenant_id")
        .eq("user_id", data.session.user.id);
      if (cancelled) return;
      const rows = (memberships || []) as { role: string | null; tenant_id: string }[];
      const staff = rows.find((r) => r.role === "admin" || r.role === "accounting");
      if (!staff) return router.replace("/clients");
      setRoles(rows.map((r) => r.role).filter((r): r is string => Boolean(r)));
      setTenantId(staff.tenant_id);
      setChecking(false);
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const loadCash = useCallback(async () => {
    if (!tenantId) return;
    const { data, error: e } = await supabase.rpc("cash_on_hand", { p_tenant: tenantId, p_limit: 100 });
    if (e) return setError(friendlyError(e));
    setCash(data as Cash);
  }, [tenantId]);

  const loadExpenses = useCallback(async () => {
    if (!tenantId) return;
    const { data, error: e } = await supabase
      .from("expenses")
      .select("id, expense_date, category, description, amount, paid_from, paid_from_note, proof_path, voided_at, void_reason")
      .eq("tenant_id", tenantId)
      .order("expense_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(200);
    if (e) return setError(friendlyError(e));
    setExpenses((data || []) as Expense[]);
  }, [tenantId]);

  const loadProfit = useCallback(async () => {
    if (!tenantId) return;
    const { from, to } = monthRange(month);
    const { data, error: e } = await supabase.rpc("profit_summary", { p_tenant: tenantId, p_from: from, p_to: to });
    if (e) return setError(friendlyError(e));
    setProfit(data as Profit);
  }, [tenantId, month]);

  // The last 12 months side by side, to see whether profit is growing.
  const loadTrend = useCallback(async () => {
    if (!tenantId) return;
    const [y, m] = phToday().slice(0, 7).split("-").map(Number);
    const months = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(Date.UTC(y, m - 1 - i, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }).reverse();
    const results = await Promise.all(
      months.map(async (mo) => {
        const { from, to } = monthRange(mo);
        const { data } = await supabase.rpc("profit_summary", { p_tenant: tenantId, p_from: from, p_to: to });
        return data ? { month: mo, p: data as Profit } : null;
      }),
    );
    setTrend(results.filter((r): r is { month: string; p: Profit } => !!r));
  }, [tenantId]);

  useEffect(() => {
    async function run() {
      if (tab === "cash") await loadCash();
      if (tab === "expenses") await loadExpenses();
      if (tab === "profit") await Promise.all([loadProfit(), loadTrend()]);
    }
    void run();
  }, [tab, loadCash, loadExpenses, loadProfit, loadTrend]);

  async function saveMovement() {
    const amount = Number(moveAmount);
    if (!Number.isFinite(amount) || amount === 0) return setError("Enter an amount.");
    if (moveKind === "correction" && !moveNote.trim()) return setError("Say why the cash count is being corrected.");
    setBusy(true);
    setError("");
    const { error: e } = await supabase.rpc("record_cash_movement", {
      p_tenant: tenantId,
      p_kind: moveKind,
      p_amount: amount,
      p_date: moveDate,
      p_note: moveNote.trim() || null,
    });
    setBusy(false);
    if (e) return setError(friendlyError(e));
    setMoveAmount("");
    setMoveNote("");
    void loadCash();
  }

  async function saveExpense() {
    const amount = Number(expAmount);
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter the amount spent.");
    if (!expDescription.trim()) return setError("Write what it was for.");
    if (expFrom === "Others" && !expFromNote.trim()) return setError("Type what it was paid with (e.g. Atome, credit card).");
    if (!expProof) return setError("Add a photo of the receipt or proof.");
    setBusy(true);
    setError("");
    let proofPath: string;
    try {
      const blob = await shrinkPhoto(expProof);
      proofPath = `${tenantId}/${crypto.randomUUID()}.jpg`;
      const { error: upError } = await supabase.storage
        .from(PROOF_BUCKET)
        .upload(proofPath, blob, { upsert: false, contentType: blob.type || "image/jpeg" });
      if (upError) throw upError;
    } catch (err) {
      setBusy(false);
      return setError(`Could not upload the proof photo: ${err instanceof Error ? friendlyError(err) : "try again"}`);
    }
    const { error: e } = await supabase.rpc("add_expense", {
      p_tenant: tenantId,
      p_date: expDate,
      p_category: expCategory,
      p_description: expDescription.trim(),
      p_amount: amount,
      p_paid_from: expFrom,
      p_paid_from_note: expFrom === "Others" ? expFromNote.trim() : null,
      p_proof_path: proofPath,
    });
    setBusy(false);
    if (e) return setError(friendlyError(e));
    setExpAmount("");
    setExpDescription("");
    setExpFromNote("");
    setExpProof(null);
    setProofKey((k) => k + 1);
    void loadExpenses();
  }

  async function openProof(path: string) {
    const { data, error: e } = await supabase.storage.from(PROOF_BUCKET).createSignedUrl(path, 600);
    if (e || !data?.signedUrl) return setError(friendlyError(e, "Could not open the proof photo."));
    window.open(data.signedUrl, "_blank", "noopener");
  }

  // Delete with history: out of every list and total, a copy stays on Deleted items.
  async function deleteRecord(table: "expenses" | "cash_movements", id: string, what: string) {
    const done = await recordDelete({ table, id, what, isAdmin: roles.includes("admin") });
    if (!done) return;
    void loadExpenses();
    void loadCash();
  }

  async function removeExpense(expense: Expense) {
    const reason = await appPrompt(`${expense.description} (${formatPeso(expense.amount)}) is removed from the totals. The reason is kept in the history.`, { title: "Remove this expense?", label: "Reason", placeholder: "e.g. Entered twice", required: true, yes: "Remove" });
    if (!reason || !reason.trim()) return;
    setBusy(true);
    const { error: e } = await supabase.rpc("void_expense", { p_id: expense.id, p_reason: reason.trim() });
    setBusy(false);
    if (e) return setError(friendlyError(e));
    void loadExpenses();
  }

  if (checking) return <PkcLoader />;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={roles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>
              ← Accounting
            </Link>
            <h1>Money</h1>
            <p>Cash on hand, what the business spends, and the profit for each month.</p>
          </div>
        </section>

        <div className={styles.tabs} role="tablist">
          {(
            [
              ["cash", "Cash on hand"],
              ["expenses", "Expenses"],
              ["profit", "Profit"],
            ] as [Tab, string][]
          ).map(([key, label]) => (
            <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? styles.tabOn : styles.tab} onClick={() => { setError(""); setTab(key); }}>
              {label}
            </button>
          ))}
        </div>

        {error && <div className={styles.notice}>{error}</div>}

        {tab === "cash" && (
          <>
            <div className={styles.cards}>
              <div className={styles.card}>
                <small>Cash that should be on hand</small>
                <strong className={cash && cash.balance < 0 ? styles.bad : styles.good}>{cash ? formatPeso(cash.balance) : "—"}</strong>
              </div>
              <div className={styles.card}>
                <small>Cash payments received</small>
                <strong>{cash ? formatPeso(cash.cash_in) : "—"}</strong>
              </div>
              <div className={styles.card}>
                <small>Spent from cash</small>
                <strong>{cash ? formatPeso(cash.cash_spent) : "—"}</strong>
              </div>
              <div className={styles.card}>
                <small>Deposits, withdrawals, corrections</small>
                <strong>{cash ? formatPeso(cash.movements) : "—"}</strong>
              </div>
            </div>
            {cash && cash.balance < 0 && (
              <div className={styles.notice}>
                The balance is below zero, so some cash is missing from the records: a cash payment not entered, or a deposit or expense entered twice.
              </div>
            )}

            <div className={styles.panel}>
              <h2>Record a deposit, withdrawal or correction</h2>
              <p className={styles.muted}>
                Cash payments are added by themselves once Accounting verifies them. Cash spent goes in the Expenses tab with &quot;Paid from: Cash&quot;. If the
                real count differs from the balance above, enter a correction (for example -200 or 150) and say why.
              </p>
              <div className={styles.controls}>
                <label className={styles.field}>
                  Type
                  <select value={moveKind} onChange={(e) => setMoveKind(e.target.value as typeof moveKind)}>
                    <option value="deposit">Deposited to bank / GCash</option>
                    <option value="withdrawal">Withdrawn to cash</option>
                    <option value="correction">Correction after counting</option>
                  </select>
                </label>
                <label className={styles.field}>
                  Amount
                  <input type="number" step="0.01" value={moveAmount} onChange={(e) => setMoveAmount(e.target.value)} placeholder="0.00" />
                </label>
                <label className={styles.field}>
                  Date
                  <input type="date" value={moveDate} max={phToday()} onChange={(e) => setMoveDate(e.target.value || phToday())} />
                </label>
                <label className={styles.field}>
                  Note
                  <input value={moveNote} onChange={(e) => setMoveNote(e.target.value)} placeholder={moveKind === "correction" ? "Why (required)" : "e.g. BPI deposit slip 1234"} />
                </label>
                <button className={styles.btnPrimary} disabled={busy} onClick={() => void saveMovement()}>
                  Save
                </button>
              </div>
            </div>

            <div className={styles.panel}>
              <h2>Latest cash entries</h2>
              {!cash || cash.entries.length === 0 ? (
                <div className={styles.empty}>No cash entries yet.</div>
              ) : (
                <div className={styles.wrap}>
                  <table>
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>What</th>
                        <th>Details</th>
                        <th className={styles.right}>Cash</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {cash.entries.map((entry, i) => (
                        <tr key={`${entry.at}-${i}`}>
                          <td>{formatDate(entry.on)}</td>
                          <td>{ENTRY_LABEL[entry.type] || entry.type}</td>
                          <td>{entry.text}</td>
                          <td className={`${styles.right} ${Number(entry.change) < 0 ? styles.bad : styles.good}`}>
                            {Number(entry.change) > 0 ? "+" : ""}
                            {formatPeso(entry.change)}
                          </td>
                          <td className={styles.right}>
                            {entry.id && (
                              <button className={styles.btn} onClick={() => void deleteRecord("cash_movements", entry.id!, "this cash entry")}>
                                Delete
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {tab === "expenses" && (
          <>
            <div className={styles.panel}>
              <h2>Add an expense</h2>
              <div className={styles.controls}>
                <label className={styles.field}>
                  Date
                  <input type="date" value={expDate} max={phToday()} onChange={(e) => setExpDate(e.target.value || phToday())} />
                </label>
                <label className={styles.field}>
                  Category
                  <select value={expCategory} onChange={(e) => setExpCategory(e.target.value)}>
                    {CATEGORIES.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label className={styles.field}>
                  What for
                  <input value={expDescription} maxLength={300} onChange={(e) => setExpDescription(e.target.value)} placeholder="e.g. Gas for service van" />
                </label>
                <label className={styles.field}>
                  Amount
                  <input type="number" step="0.01" min="0" value={expAmount} onChange={(e) => setExpAmount(e.target.value)} placeholder="0.00" />
                </label>
                <label className={styles.field}>
                  Paid from
                  <select value={expFrom} onChange={(e) => setExpFrom(e.target.value as typeof expFrom)}>
                    <option>Cash</option>
                    <option>GCash</option>
                    <option>Bank</option>
                    <option>Others</option>
                  </select>
                </label>
                {expFrom === "Others" && (
                  <label className={styles.field}>
                    Paid with
                    <input value={expFromNote} maxLength={60} onChange={(e) => setExpFromNote(e.target.value)} placeholder="e.g. Atome, credit card" />
                  </label>
                )}
                <label className={styles.field}>
                  Proof (photo)
                  <input key={proofKey} type="file" accept="image/*" onChange={(e) => setExpProof(e.target.files?.[0] || null)} />
                </label>
                <button className={styles.btnPrimary} disabled={busy} onClick={() => void saveExpense()}>
                  Add
                </button>
              </div>
              <p className={styles.muted}>Stock bought is counted from Inventory (stock received), so don&apos;t enter it here too.</p>
            </div>

            <div className={styles.panel}>
              <h2>Expenses</h2>
              {expenses.length === 0 ? (
                <div className={styles.empty}>No expenses recorded yet.</div>
              ) : (
                <div className={styles.wrap}>
                  <table>
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Category</th>
                        <th>What for</th>
                        <th>Paid from</th>
                        <th className={styles.right}>Amount</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {expenses.map((x) => (
                        <tr key={x.id} style={x.voided_at ? { opacity: 0.45, textDecoration: "line-through" } : undefined}>
                          <td>{formatDate(x.expense_date)}</td>
                          <td>{x.category}</td>
                          <td>
                            {x.description}
                            {x.voided_at && <div className={styles.muted} style={{ textDecoration: "none" }}>Removed: {x.void_reason}</div>}
                          </td>
                          <td>
                            {x.paid_from}
                            {x.paid_from_note ? ` (${x.paid_from_note})` : ""}
                            {x.proof_path && (
                              <div>
                                <button className={styles.btn} onClick={() => void openProof(x.proof_path!)}>
                                  Proof
                                </button>
                              </div>
                            )}
                          </td>
                          <td className={styles.right}>{formatPeso(x.amount)}</td>
                          <td className={styles.right}>
                            {!x.voided_at && (
                              <button className={styles.btn} disabled={busy} onClick={() => void removeExpense(x)}>
                                Remove
                              </button>
                            )}{" "}
                            <button className={styles.btn} disabled={busy} onClick={() => void deleteRecord("expenses", x.id, "this expense")}>
                              Delete
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {tab === "profit" && (
          <>
            <div className={styles.controls}>
              <label className={styles.field}>
                Month
                <input type="month" value={month} max={phToday().slice(0, 7)} onChange={(e) => setMonth(e.target.value || phToday().slice(0, 7))} />
              </label>
            </div>
            <div className={styles.cards}>
              <div className={styles.card}>
                <small>Collected</small>
                <strong className={styles.good}>{profit ? formatPeso(profit.collected) : "—"}</strong>
              </div>
              <div className={styles.card}>
                <small>Expenses</small>
                <strong>{profit ? formatPeso(profit.expenses) : "—"}</strong>
              </div>
              <div className={styles.card}>
                <small>Stock bought</small>
                <strong>{profit ? formatPeso(profit.stock_bought) : "—"}</strong>
              </div>
              <div className={styles.card}>
                <small>Profit</small>
                <strong className={profit && profit.profit < 0 ? styles.bad : styles.good}>{profit ? formatPeso(profit.profit) : "—"}</strong>
              </div>
            </div>
            {profit && (
              <div className={styles.panel}>
                <h2>Breakdown</h2>
                <table>
                  <tbody>
                    {Object.entries(profit.by_method).map(([method, total]) => (
                      <tr key={`m-${method}`}>
                        <td>Collected by {method}</td>
                        <td className={`${styles.right} ${styles.good}`}>{formatPeso(total)}</td>
                      </tr>
                    ))}
                    {Object.entries(profit.by_category).map(([category, total]) => (
                      <tr key={`c-${category}`}>
                        <td>Expense: {category}</td>
                        <td className={`${styles.right} ${styles.bad}`}>-{formatPeso(total)}</td>
                      </tr>
                    ))}
                    <tr>
                      <td>Stock bought (received into Inventory)</td>
                      <td className={`${styles.right} ${styles.bad}`}>-{formatPeso(profit.stock_bought)}</td>
                    </tr>
                    <tr>
                      <td>Referral rewards paid to customers</td>
                      <td className={`${styles.right} ${styles.bad}`}>-{formatPeso(profit.referral_payouts || 0)}</td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Profit</strong>
                      </td>
                      <td className={styles.right}>
                        <strong>{formatPeso(profit.profit)}</strong>
                      </td>
                    </tr>
                  </tbody>
                </table>
                <p className={styles.muted}>
                  For information: {formatPeso(profit.materials_used)} of materials were used on jobs this month. They are not subtracted again because they were
                  already counted when the stock was bought. Stock bought uses each item&apos;s cost in Inventory, so keep item costs filled in.
                </p>
              </div>
            )}
            {trend.length > 0 && (
              <div className={styles.panel}>
                <h2>Last 12 months</h2>
                <div className={styles.wrap}>
                  <table>
                    <thead>
                      <tr>
                        <th>Month</th>
                        <th className={styles.right}>Collected</th>
                        <th className={styles.right}>Expenses</th>
                        <th className={styles.right}>Stock bought</th>
                        <th className={styles.right}>Profit</th>
                        <th style={{ width: "30%" }} />
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        const max = Math.max(...trend.map((t) => Math.abs(t.p.profit)), 1);
                        return trend.map(({ month: mo, p }) => (
                          <tr key={mo} style={mo === month ? { background: "rgba(76,232,255,.06)" } : undefined}>
                            <td>
                              <button className={styles.link} style={{ background: "none", border: 0, padding: 0, cursor: "pointer", font: "inherit" }} onClick={() => setMonth(mo)}>
                                {new Date(`${mo}-01T00:00:00`).toLocaleDateString("en-PH", { month: "short", year: "numeric" })}
                              </button>
                            </td>
                            <td className={styles.right}>{formatPeso(p.collected)}</td>
                            <td className={styles.right}>{formatPeso(p.expenses)}</td>
                            <td className={styles.right}>{formatPeso(p.stock_bought)}</td>
                            <td className={`${styles.right} ${p.profit < 0 ? styles.bad : styles.good}`}>{formatPeso(p.profit)}</td>
                            <td>
                              <div
                                title={formatPeso(p.profit)}
                                style={{
                                  height: 10,
                                  borderRadius: 5,
                                  width: `${Math.max((Math.abs(p.profit) / max) * 100, p.profit === 0 ? 0 : 3)}%`,
                                  background: p.profit < 0 ? "#ff7777" : "#3ddc97",
                                }}
                              />
                            </td>
                          </tr>
                        ));
                      })()}
                    </tbody>
                  </table>
                </div>
                <p className={styles.muted}>Click a month to see its breakdown above.</p>
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}
