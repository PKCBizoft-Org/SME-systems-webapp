"use client";

import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabaseClient";
import { friendlyError } from "@/lib/friendlyError";

// Lines of this customer (one customer, several connections, like PLDT). Each line is
// its own customer record with its own address, plan and bills; they share the app login.
type Line = {
  id: string;
  account_id: string | null;
  line_label: string | null;
  area: string | null;
  plan_name: string | null;
  installation_status: string | null;
  is_holder: boolean;
  balance: number;
};
type Plan = { plan_name: string; price: number; speed: string | null };
type Data = { lines: Line[]; plans: Plan[]; canAdd: boolean; canLink: boolean; holderId: string };

const peso = (n: number) => `₱${n.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const nameOf = (l: Line) => l.line_label || l.area || l.account_id || "Line";

async function api(path: string, init?: RequestInit) {
  const { data } = await createClient().auth.getSession();
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token ?? ""}` },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || "Something went wrong.");
  return json;
}

export default function LinesBox({ clientId }: { clientId: string }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"" | "add" | "link">("");
  const [form, setForm] = useState({ label: "", area: "", address: "", plan: "", billingDay: "1", other: "" });
  const [done, setDone] = useState("");

  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    let live = true;
    api(`/api/clients/lines?clientId=${encodeURIComponent(clientId)}`)
      .then((d) => live && setData(d))
      .catch((e) => live && setError(e instanceof Error ? friendlyError(e) : "Could not load the lines."));
    return () => {
      live = false;
    };
  }, [clientId, version]);

  const post = async (body: Record<string, unknown>, ok: (r: { result?: { account_id?: string } }) => string) => {
    setBusy(true);
    setError("");
    setDone("");
    try {
      const r = await api("/api/clients/lines", { method: "POST", body: JSON.stringify(body) });
      setDone(ok(r));
      setMode("");
      setForm({ label: "", area: "", address: "", plan: "", billingDay: "1", other: "" });
      load();
    } catch (e) {
      setError(e instanceof Error ? friendlyError(e) : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  if (!data) return error ? <p className="linesError">{error}</p> : null;
  const multi = data.lines.length > 1;
  // Single-line customers only see the buttons, not an empty list.
  if (!multi && !data.canAdd && !data.canLink) return null;

  return (
    <section className="linesBox">
      <div className="linesHead">
        <div>
          <span className="linesEyebrow">LINES OF THIS CUSTOMER</span>
          <h2>{multi ? `${data.lines.length} lines` : "1 line"}</h2>
          <p>Each line has its own address, plan and bills. They share one app login.</p>
        </div>
        <div className="linesActions">
          {data.canAdd && (
            <button className="linesBtn primary" disabled={busy} onClick={() => setMode(mode === "add" ? "" : "add")}>
              + Add line
            </button>
          )}
          {data.canLink && (
            <button className="linesBtn" disabled={busy} onClick={() => setMode(mode === "link" ? "" : "link")}>
              Link to another customer
            </button>
          )}
        </div>
      </div>

      {multi && (
        <div className="linesList">
          {data.lines.map((l) => (
            <div key={l.id} className={`lineRow ${l.id === clientId ? "current" : ""}`}>
              <a href={`/clients/${l.id}`}>
                <b>{nameOf(l)}</b>
                <small>
                  {l.account_id} · {l.plan_name || "no plan"} · {l.installation_status || "Pending"}
                  {l.is_holder ? " · main" : ""}
                </small>
              </a>
              <span className={l.balance > 0 ? "due" : "paid"}>{l.balance > 0 ? peso(l.balance) : "Paid up"}</span>
              {data.canLink && !l.is_holder && (
                <button
                  className="linesBtn small"
                  disabled={busy}
                  onClick={() => post({ action: "unlink", lineId: l.id }, () => `${l.account_id} is now a separate customer.`)}
                >
                  Unlink
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {mode === "add" && (
        <form
          className="linesForm"
          onSubmit={(e) => {
            e.preventDefault();
            void post(
              { action: "add", clientId, label: form.label, area: form.area, address: form.address, plan: form.plan, billingDay: form.billingDay },
              (r) => `New line ${r.result?.account_id ?? ""} added. Its installation job is now in the technicians' Open jobs; the customer pays the installation fee in the app.`,
            );
          }}
        >
          <label>
            Name of the line
            <input value={form.label} maxLength={40} placeholder="House, Store…" onChange={(e) => setForm({ ...form, label: e.target.value })} />
          </label>
          <label>
            Area / purok
            <input value={form.area} required onChange={(e) => setForm({ ...form, area: e.target.value })} />
          </label>
          <label>
            Installation address
            <input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
          </label>
          <label>
            Plan
            <select value={form.plan} required onChange={(e) => setForm({ ...form, plan: e.target.value })}>
              <option value="">Choose a plan</option>
              {data.plans.map((p) => (
                <option key={p.plan_name} value={p.plan_name}>
                  {p.plan_name} · {peso(Number(p.price))}
                  {p.speed ? ` · ${p.speed}` : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            Billing day
            <select value={form.billingDay} onChange={(e) => setForm({ ...form, billingDay: e.target.value })}>
              <option value="1">1st</option>
              <option value="15">15th</option>
              <option value="25">25th</option>
            </select>
          </label>
          <p className="linesNote">The new line pays its own installation fee. The referral reward is not given again.</p>
          <button className="linesBtn primary" disabled={busy}>Add line</button>
        </form>
      )}

      {mode === "link" && (
        <form
          className="linesForm"
          onSubmit={(e) => {
            e.preventDefault();
            void post(
              { action: "link", lineId: clientId, holderAccountId: form.other },
              () => `Linked. This record is now a line of ${form.other.toUpperCase()}.`,
            );
          }}
        >
          <label>
            Account number of the main customer
            <input value={form.other} required placeholder="Account number" onChange={(e) => setForm({ ...form, other: e.target.value })} />
          </label>
          <p className="linesNote">This record becomes one of that customer&apos;s lines and shares their app login.</p>
          <button className="linesBtn primary" disabled={busy}>Link</button>
        </form>
      )}

      {done && <p className="linesDone">{done}</p>}
      {error && <p className="linesError">{error}</p>}

      <style jsx>{`
        .linesBox{border:1px solid rgba(123,219,233,.11);background:linear-gradient(145deg,rgba(9,25,31,.86),rgba(4,12,17,.86));border-radius:16px;padding:22px 25px;margin:12px 0}
        .linesHead{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;flex-wrap:wrap}
        .linesEyebrow{font-size:9px;letter-spacing:.18em;color:#5f929b;font-weight:800}
        h2{margin:6px 0 4px;font-size:17px}
        p{margin:0;color:#6a878d;font-size:11px}
        .linesActions{display:flex;gap:8px;flex-wrap:wrap}
        .linesBtn{border:1px solid rgba(118,221,234,.15);border-radius:8px;background:#08161c;color:#c8ebef;padding:9px 13px;font-size:10px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;cursor:pointer}
        .linesBtn.primary{background:linear-gradient(135deg,#123c46,#0b232a);border-color:rgba(79,218,237,.28)}
        .linesBtn.small{padding:6px 9px;font-size:9px}
        .linesBtn:disabled{opacity:.5;cursor:not-allowed}
        .linesList{display:flex;flex-direction:column;gap:8px;margin-top:16px}
        .lineRow{display:grid;grid-template-columns:1fr auto auto;gap:12px;align-items:center;padding:12px 14px;border:1px solid rgba(116,215,229,.08);border-radius:10px;background:rgba(0,0,0,.12)}
        .lineRow.current{border-color:rgba(79,218,237,.35)}
        .lineRow a{text-decoration:none;color:inherit;min-width:0}
        .lineRow b{display:block;font-size:13px;color:#dff6f9}
        .lineRow small{display:block;color:#6a878d;font-size:10px;margin-top:3px}
        .due{color:#ffc96b;font-size:12px;font-weight:700}
        .paid{color:#59e0b4;font-size:11px}
        .linesForm{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-top:16px;padding:16px;border:1px solid rgba(118,215,230,.09);border-radius:11px;background:rgba(0,0,0,.1)}
        .linesForm label{font-size:9px;color:#61878e;letter-spacing:.1em;text-transform:uppercase;font-weight:800}
        .linesForm input,.linesForm select{display:block;width:100%;margin-top:7px;background:#071218;border:1px solid rgba(120,220,235,.13);color:#d9f3f5;border-radius:8px;padding:10px 11px;font:inherit;font-size:12px;letter-spacing:0;text-transform:none}
        .linesNote{grid-column:1/-1}
        .linesForm .linesBtn{justify-self:start}
        .linesDone{margin-top:12px;color:#59e0b4}
        .linesError{margin-top:12px;color:#ff7777}
      `}</style>
    </section>
  );
}
