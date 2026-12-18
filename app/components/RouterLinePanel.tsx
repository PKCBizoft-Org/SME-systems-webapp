"use client";

import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabaseClient";
import {
  queueDeviceCommand,
  ACTION_LABELS,
  type LineAction,
} from "@/lib/routerCommands";

// Admin / network staff: suspend, reconnect, change plan or disconnect a customer line
// on its MikroTik. Each button queues a `device_commands` row; the VPS gateway applies it
// within seconds and the result shows up below. Buttons stay disabled until the line is
// linked to a router (device_id) and its plan has a profile on that router — so this does
// nothing until the production routers are onboarded.

type ServiceRow = {
  id: string;
  tenant_id: string;
  pppoe_name: string | null;
  plan_id: string | null;
  device_id: string | null;
  status: string | null;
  installation_status: string | null;
};
type DeviceRow = { id: string; name: string; status: string | null };
type MapRow = { device_id: string; plan_id: string; profile_name: string };
type PlanRow = { id: string; plan_name: string };
type CommandRow = {
  id: string;
  client_service_id: string;
  action: string;
  status: string;
  desired_profile: string | null;
  last_error: string | null;
  created_at: string;
};

type PlanOption = { plan_id: string; profile_name: string; plan_name: string };

const statusTone = (s: string | null | undefined) => {
  const v = (s || "").toLowerCase();
  if (/done|online|active/.test(v)) return "#58d6a6";
  if (/pending|running|applied/.test(v)) return "#e0c04a";
  if (/fail|needs_review|error|offline/.test(v)) return "#e86d6d";
  return "#7fa3aa";
};

export default function RouterLinePanel({
  clientId,
  tenantId,
}: {
  clientId: string;
  tenantId: string | null;
}) {
  const [lines, setLines] = useState<ServiceRow[]>([]);
  const [devices, setDevices] = useState<Record<string, DeviceRow>>({});
  const [plansByDevice, setPlansByDevice] = useState<Record<string, PlanOption[]>>({});
  const [commands, setCommands] = useState<CommandRow[]>([]);
  const [picked, setPicked] = useState<Record<string, string>>({}); // serviceId -> plan_id
  const [busy, setBusy] = useState<string | null>(null); // serviceId being acted on
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [featureBlocked, setFeatureBlocked] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    const supabase = createClient();
    let q = supabase
      .from("client_services")
      .select("id, tenant_id, pppoe_name, plan_id, device_id, status, installation_status")
      .eq("client_id", clientId);
    if (tenantId) q = q.eq("tenant_id", tenantId);
    const { data: svc, error } = await q;
    if (error) {
      if ((error.message || "").toLowerCase().includes("feature_not_in_plan")) {
        setFeatureBlocked(true);
      }
      setLoaded(true);
      return;
    }
    const services = (svc || []) as ServiceRow[];
    setLines(services);

    const deviceIds = Array.from(
      new Set(services.map((s) => s.device_id).filter(Boolean) as string[])
    );
    const serviceIds = services.map((s) => s.id);

    if (deviceIds.length) {
      const [{ data: dev }, { data: maps }] = await Promise.all([
        supabase.from("network_devices").select("id, name, status").in("id", deviceIds),
        supabase.from("plan_profile_map").select("device_id, plan_id, profile_name").in("device_id", deviceIds),
      ]);
      const devMap: Record<string, DeviceRow> = {};
      for (const d of (dev || []) as DeviceRow[]) devMap[d.id] = d;
      setDevices(devMap);

      const mapRows = (maps || []) as MapRow[];
      const planIds = Array.from(new Set(mapRows.map((m) => m.plan_id)));
      const planName: Record<string, string> = {};
      if (planIds.length) {
        const { data: plans } = await supabase
          .from("internet_plans")
          .select("id, plan_name")
          .in("id", planIds);
        for (const p of (plans || []) as PlanRow[]) planName[p.id] = p.plan_name;
      }
      const byDevice: Record<string, PlanOption[]> = {};
      for (const m of mapRows) {
        (byDevice[m.device_id] ||= []).push({
          plan_id: m.plan_id,
          profile_name: m.profile_name,
          plan_name: planName[m.plan_id] || "Plan",
        });
      }
      setPlansByDevice(byDevice);
    }

    if (serviceIds.length) {
      const { data: cmds } = await supabase
        .from("device_commands")
        .select("id, client_service_id, action, status, desired_profile, last_error, created_at")
        .in("client_service_id", serviceIds)
        .order("created_at", { ascending: false })
        .limit(30);
      setCommands((cmds || []) as CommandRow[]);
    }
    setLoaded(true);
  }, [clientId, tenantId]);

  useEffect(() => {
    load();
  }, [load]);

  const profileFor = (line: ServiceRow): PlanOption | null => {
    if (!line.device_id || !line.plan_id) return null;
    return plansByDevice[line.device_id]?.find((p) => p.plan_id === line.plan_id) || null;
  };

  const act = async (line: ServiceRow, action: LineAction) => {
    if (!line.device_id || !line.pppoe_name) return;
    let desiredProfile: string | null | undefined;
    if (action === "reconnect") desiredProfile = profileFor(line)?.profile_name;
    if (action === "change_profile") {
      const planId = picked[line.id] || line.plan_id || "";
      desiredProfile = plansByDevice[line.device_id]?.find((p) => p.plan_id === planId)?.profile_name;
    }
    setBusy(line.id);
    setMessage(null);
    const res = await queueDeviceCommand({
      tenantId: line.tenant_id,
      deviceId: line.device_id,
      clientServiceId: line.id,
      username: line.pppoe_name,
      action,
      desiredProfile,
    });
    setBusy(null);
    setMessage(
      res.ok
        ? { ok: true, text: `${ACTION_LABELS[action]} queued. The gateway applies it shortly.` }
        : { ok: false, text: res.error || "Could not queue the command." }
    );
    if (res.ok) setTimeout(load, 1500);
  };

  if (!loaded) return <p className="notice" role="status">Loading network lines…</p>;
  if (featureBlocked)
    return <p className="notice" role="status">Router control isn&apos;t included in this business&apos;s plan.</p>;
  if (!lines.length)
    return <p className="notice" role="status">This customer has no service lines on file.</p>;

  return (
    <div>
      {message && (
        <p className="notice" role="status" style={{ color: message.ok ? "#58d6a6" : "#e86d6d" }}>
          {message.text}
        </p>
      )}

      {lines.map((line) => {
        const device = line.device_id ? devices[line.device_id] : null;
        const linked = Boolean(line.device_id);
        const planProfile = profileFor(line);
        const options = line.device_id ? plansByDevice[line.device_id] || [] : [];
        const recent = commands.filter((c) => c.client_service_id === line.id).slice(0, 5);
        const working = busy === line.id;

        return (
          <div
            key={line.id}
            style={{
              border: "1px solid rgba(123,219,233,.14)",
              borderRadius: 12,
              padding: 16,
              marginBottom: 14,
              background: "rgba(3,12,16,.5)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 15 }}>{line.pppoe_name || "(no PPPoE name)"}</strong>
              <span style={{ color: statusTone(line.status), fontWeight: 700, fontSize: 12, textTransform: "uppercase", letterSpacing: ".05em" }}>
                {line.status || line.installation_status || "unknown"}
              </span>
            </div>

            <p style={{ color: "#7fa3aa", fontSize: 13, margin: "6px 0 12px" }}>
              {linked ? (
                <>
                  Router: <strong style={{ color: "#cfe9ee" }}>{device?.name || "unknown"}</strong>
                  {device?.status ? <> ({device.status})</> : null}
                  {planProfile ? <> · Plan profile: <strong style={{ color: "#cfe9ee" }}>{planProfile.profile_name}</strong></> : <> · <em>No profile mapped for this plan on this router</em></>}
                </>
              ) : (
                <em>Not linked to a router yet — set this line&apos;s router to enable controls.</em>
              )}
            </p>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button type="button" className="button secondary" disabled={!linked || working} onClick={() => act(line, "suspend")}>
                {ACTION_LABELS.suspend}
              </button>
              <button type="button" className="button secondary" disabled={!linked || !planProfile || working} onClick={() => act(line, "reconnect")}>
                {ACTION_LABELS.reconnect}
              </button>
              <button type="button" className="button secondary" disabled={!linked || working} onClick={() => act(line, "disconnect")}>
                {ACTION_LABELS.disconnect}
              </button>

              {options.length > 0 && (
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <select
                    value={picked[line.id] || line.plan_id || ""}
                    disabled={!linked || working}
                    onChange={(e) => setPicked((p) => ({ ...p, [line.id]: e.target.value }))}
                    style={{ padding: "8px 10px", borderRadius: 8, background: "rgba(3,12,16,.9)", color: "#e5fbfd", border: "1px solid rgba(123,219,233,.2)" }}
                  >
                    {options.map((o) => (
                      <option key={o.plan_id} value={o.plan_id}>
                        {o.plan_name} → {o.profile_name}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="button primary" disabled={!linked || working} onClick={() => act(line, "change_profile")}>
                    {ACTION_LABELS.change_profile}
                  </button>
                </span>
              )}
            </div>

            {recent.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <p style={{ color: "#7fa3aa", fontSize: 11, textTransform: "uppercase", letterSpacing: ".06em", margin: "0 0 6px" }}>
                  Recent commands
                </p>
                {recent.map((c) => (
                  <div key={c.id} style={{ fontSize: 12, color: "#9fc2c8", display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ color: statusTone(c.status), fontWeight: 700 }}>{c.status}</span>
                    <span>{c.action}{c.desired_profile ? ` → ${c.desired_profile}` : ""}</span>
                    <span style={{ color: "#5c7a80" }}>{new Date(c.created_at).toLocaleString()}</span>
                    {c.last_error ? <span style={{ color: "#e86d6d" }}>· {c.last_error}</span> : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
