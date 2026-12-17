"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";

// Network settings: which router profile each plan uses on each router (CCR).
// Install finish and the router buttons refuse a plan that has no profile here.
type Device = { id: string; name: string; status: string | null; last_seen_at: string | null };
type Plan = { id: string; plan_name: string; active: boolean };
type MapRow = { device_id: string; plan_id: string; profile_name: string };

const PROFILES = [
  "G1-P500", "G1-P750", "G1-P1000", "G1-P1500", "G1-P2000",
  "G2-P500", "G2-P750", "G2-P1000", "G2-P1500", "G2-P2000",
];
const supabase = createClient();

export default function NetworkPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [map, setMap] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(async (tenant: string) => {
    setError(null);
    const [d, p, m] = await Promise.all([
      supabase
        .from("network_devices")
        .select("id, name, status, last_seen_at")
        .eq("tenant_id", tenant)
        .eq("device_type", "mikrotik")
        .order("name"),
      supabase.from("internet_plans").select("id, plan_name, active").eq("tenant_id", tenant).order("price"),
      supabase.from("plan_profile_map").select("device_id, plan_id, profile_name"),
    ]);
    const err = d.error || p.error || m.error;
    if (err) setError(err.message);
    setDevices((d.data || []) as Device[]);
    setPlans((p.data || []) as Plan[]);
    const next: Record<string, string> = {};
    for (const r of (m.data || []) as MapRow[]) next[`${r.device_id}:${r.plan_id}`] = r.profile_name;
    setMap(next);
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
        .select("role, tenant_id")
        .eq("user_id", data.session.user.id);
      const admin = (memberships || []).find((m) => m.role === "admin");
      if (!admin) {
        router.replace("/clients");
        return;
      }
      setStaffRoles((memberships || []).map((m) => m.role).filter((r): r is string => Boolean(r)));
      setTenantId(admin.tenant_id as string);
      setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  useEffect(() => {
    // Loading once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tenantId) void load(tenantId);
  }, [tenantId, load]);

  const setProfile = async (deviceId: string, planId: string, profile: string) => {
    setError(null);
    setSaved(null);
    const key = `${deviceId}:${planId}`;
    const { error: e } = profile
      ? await supabase
          .from("plan_profile_map")
          .upsert({ device_id: deviceId, plan_id: planId, profile_name: profile }, { onConflict: "device_id,plan_id" })
      : await supabase.from("plan_profile_map").delete().eq("device_id", deviceId).eq("plan_id", planId);
    if (e) {
      setError(e.message);
      return;
    }
    setMap((m) => {
      const next = { ...m };
      if (profile) next[key] = profile;
      else delete next[key];
      return next;
    });
    setSaved("Saved.");
  };

  if (checking) return <PkcLoader />;

  const cell: React.CSSProperties = { padding: "8px 10px", borderBottom: "1px solid #e5e7eb", fontSize: 14 };

  return (
    <div style={{ maxWidth: 960, margin: "0 auto", padding: "0 16px 40px" }}>
      <StaffHeader current="accounting" roles={staffRoles} />
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: 8 }}>
        <h1 style={{ fontSize: 22, fontWeight: 700 }}>Network settings</h1>
        <Link href="/accounting/signals" style={{ fontSize: 14 }}>
          Ops signals →
        </Link>
      </div>
      <p style={{ color: "#6b7280", fontSize: 14, margin: "6px 0 16px" }}>
        The router profile each plan uses on each router. A new install, plan change or Reconnect needs the line&apos;s plan
        mapped on its router. Suspend always uses the Reminder profile.
      </p>

      {error && <p style={{ color: "#b91c1c" }}>{error}</p>}
      {saved && <p style={{ color: "#166534" }}>{saved}</p>}

      {devices.length === 0 ? (
        <p style={{ color: "#6b7280" }}>
          No routers are connected for this business yet. Routers are added when the gateway is set up.
        </p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={{ ...cell, textAlign: "left" }}>Plan</th>
                {devices.map((d) => (
                  <th key={d.id} style={{ ...cell, textAlign: "left" }}>
                    {d.name}
                    <div style={{ fontSize: 11, fontWeight: 400, color: d.status === "online" ? "#166534" : "#6b7280" }}>
                      {d.status ?? "unknown"}
                      {d.last_seen_at ? ` · ${new Date(d.last_seen_at).toLocaleString()}` : ""}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id} style={{ opacity: p.active ? 1 : 0.6 }}>
                  <td style={cell}>
                    {p.plan_name}
                    {!p.active && <small style={{ color: "#6b7280" }}> (inactive)</small>}
                  </td>
                  {devices.map((d) => (
                    <td key={d.id} style={cell}>
                      <select
                        value={map[`${d.id}:${p.id}`] ?? ""}
                        onChange={(e) => void setProfile(d.id, p.id, e.target.value)}
                        style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid #d1d5db" }}
                      >
                        <option value="">Not mapped</option>
                        {PROFILES.map((x) => (
                          <option key={x} value={x}>
                            {x}
                          </option>
                        ))}
                      </select>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
