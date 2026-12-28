"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabaseClient";
import { friendlyError } from "@/lib/friendlyError";

type Info = { kind: "customer" | "staff" | null; name: string | null; code: string | null; rewarded: boolean };
type Option = { code: string; name: string };

// Admin only: set the customer's referrer by hand (customer code or staff code), or clear it.
export default function AdminReferrerBox({
  clientId,
  tenantId,
}: {
  clientId: string;
  tenantId: string | null;
}) {
  const [info, setInfo] = useState<Info | null>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [hidden, setHidden] = useState(false);

  const load = useCallback(async () => {
    const supabase = createClient();
    const { data, error } = await supabase.rpc("admin_referrer_info", { p_client: clientId });
    if (error) {
      setHidden(true); // not an admin of this business
      return;
    }
    setInfo(data as Info);
    let query = supabase
      .from("clients")
      .select("customer_name, referral_code")
      .neq("id", clientId)
      .not("referral_code", "is", null)
      .order("customer_name");
    if (tenantId) query = query.eq("tenant_id", tenantId);
    const { data: rows } = await query;
    setOptions(
      (rows || []).map((r) => ({ code: String(r.referral_code), name: String(r.customer_name || "Customer") })),
    );
  }, [clientId, tenantId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const save = async (value: string) => {
    setBusy(true);
    setMessage(null);
    // "Juan Dela Cruz · ABC123" from the list → just the code
    const picked = value.includes("·") ? value.split("·").pop()!.trim() : value.trim();
    const supabase = createClient();
    const { data, error } = await supabase.rpc("admin_set_referrer", { p_client: clientId, p_code: picked });
    setBusy(false);
    if (error) {
      setMessage({ ok: false, text: friendlyError(error) });
      return;
    }
    const next = data as Info;
    setInfo(next);
    setCode("");
    setMessage({
      ok: true,
      text: !picked
        ? "Referrer removed."
        : next.rewarded
          ? `Referrer saved. The customer is already connected and paid, so ${next.name} got the reward now.`
          : `Referrer saved. ${next.name} gets the reward once this customer is installed and the first payment is verified.`,
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (code.trim()) void save(code);
  };

  if (hidden || !info) return null;

  return (
    <div className="refBox">
      <div className="refHead">
        <span>Referred by</span>
        <b>
          {info.name ? (
            <>
              {info.name} <small>({info.kind === "staff" ? "staff" : "customer"}{info.code ? ` · ${info.code}` : ""})</small>
            </>
          ) : (
            "No referrer"
          )}
        </b>
      </div>

      {info.rewarded ? (
        <p className="note">The referral reward was already given, so the referrer is locked.</p>
      ) : (
        <form onSubmit={submit}>
          <input
            list={`ref-options-${clientId}`}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Type a customer's name or a referral / staff code"
            disabled={busy}
          />
          <datalist id={`ref-options-${clientId}`}>
            {options.map((o) => (
              <option key={o.code} value={`${o.name} · ${o.code}`} />
            ))}
          </datalist>
          <div className="actions">
            <button type="submit" disabled={busy || !code.trim()}>
              {busy ? "Saving…" : info.name ? "Change referrer" : "Set referrer"}
            </button>
            {info.name && (
              <button type="button" className="ghost" disabled={busy} onClick={() => void save("")}>
                Remove
              </button>
            )}
          </div>
        </form>
      )}
      {message && <p className={message.ok ? "ok" : "err"}>{message.text}</p>}

      <style jsx>{`
        .refBox{padding:15px;border:1px solid rgba(116,210,224,.08);border-radius:10px;background:rgba(0,0,0,.12)}
        .refHead span{display:block;font-size:9px;letter-spacing:.12em;text-transform:uppercase;color:#66878d;font-weight:800;margin-bottom:6px}
        .refHead b{font-size:13px;color:#cde8eb;font-weight:600}
        .refHead small{color:#6a878d;font-weight:500}
        form{margin-top:12px;display:flex;flex-direction:column;gap:8px}
        input{width:100%;background:#071218;border:1px solid rgba(120,220,235,.13);color:#d9f3f5;border-radius:8px;padding:10px 11px;outline:none;font:inherit;font-size:12px}
        input:focus{border-color:rgba(77,222,241,.45)}
        .actions{display:flex;gap:8px}
        button{border:1px solid rgba(79,218,237,.28);border-radius:8px;background:linear-gradient(135deg,#123c46,#0b232a);color:#c8ebef;padding:9px 13px;font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;cursor:pointer}
        button.ghost{background:#08161c;border-color:rgba(118,221,234,.15)}
        button:disabled{opacity:.5;cursor:not-allowed}
        p{margin:10px 0 0;font-size:11px;line-height:1.5}
        .note{color:#6a878d}
        .ok{color:#59e0b4}
        .err{color:#ff7777}
      `}</style>
    </div>
  );
}
