"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabaseClient";
import { friendlyError } from "@/lib/friendlyError";

// Web staff (admin, accounting, inventory) refer customers with their own code,
// same as technicians and collectors in the app (my_staff_referral()).
type Summary = {
  code: string;
  enabled: boolean;
  reward: number;
  earned: number;
  paid: number;
  customers: { name: string | null; status: string; amount: number | null }[];
};

const supabase = createClient();
const peso = (n: unknown) => `₱${Number(n || 0).toLocaleString("en-PH", { maximumFractionDigits: 2 })}`;

export function StaffReferralBox() {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void supabase.rpc("my_staff_referral").then(({ data: result, error: rpcError }) => {
      if (cancelled) return;
      if (rpcError) setError(friendlyError(rpcError));
      else setData(result as Summary);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error || !data || !data.enabled) return null;

  const link = `https://bizoftph.com/download?ref=${encodeURIComponent(data.code)}`;
  return (
    <div
      style={{
        border: "1px solid rgba(76,232,255,.22)",
        borderRadius: 16,
        padding: 20,
        margin: "18px 0",
        background: "rgba(11,23,40,.6)",
      }}
    >
      <h2 style={{ margin: 0, fontSize: 18 }}>Refer & earn</h2>
      <p style={{ color: "rgba(234,247,255,.65)", fontSize: 14, margin: "6px 0 14px" }}>
        Give customers your code. You earn {peso(data.reward)} once they are installed and their installation payment is
        verified. Accounting pays it in cash.
      </p>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <code style={{ fontSize: 26, fontWeight: 800, letterSpacing: 3, color: "#4ce8ff" }}>{data.code}</code>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(`Get fiber internet! Download the app: ${link} and enter my referral code ${data.code} when you sign up.`);
            setCopied(true);
          }}
          style={{
            border: "1px solid rgba(76,232,255,.5)",
            background: "transparent",
            color: "#4ce8ff",
            borderRadius: 999,
            padding: "6px 14px",
            cursor: "pointer",
            fontWeight: 700,
          }}
        >
          {copied ? "Copied ✓" : "Copy invite message"}
        </button>
      </div>
      <p style={{ fontSize: 13, margin: "12px 0 0", color: "rgba(234,247,255,.8)" }}>
        Referred {data.customers.length} · Earned {peso(data.earned)} · Paid {peso(data.paid)}
      </p>
      {data.customers.length > 0 && (
        <ul style={{ margin: "10px 0 0", paddingLeft: 18, fontSize: 13, color: "rgba(234,247,255,.75)" }}>
          {data.customers.map((c, i) => (
            <li key={i}>
              {c.name || "Customer"}: {c.status}
              {c.amount ? ` (${peso(c.amount)})` : ""}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
