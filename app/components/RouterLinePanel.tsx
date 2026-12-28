"use client";

import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabaseClient";
import {
  queueDeviceCommand,
  ACTION_LABELS,
  type LineAction,
} from "@/lib/routerCommands";
import { friendlyError } from "@/lib/friendlyError";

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
  group_code: string | null; // G1 / G2 = which upstream the line rides
  status: string | null;
  installation_status: string | null;
};
type DeviceRow = { id: string; name: string; status: string | null };
type MapRow = { device_id: string; plan_id: string; group_code: string; profile_name: string };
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

type PlanOption = { plan_id: string; profile_name: string; plan_name: string; group_code: string };

const GROUP_LABEL: Record<string, string> = { G1: "G1 (main #1)", G2: "G2 (main #2)" };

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
  const [deviceList, setDeviceList] = useState<DeviceRow[]>([]); // the business's routers, for assigning a line
  const [plansByDevice, setPlansByDevice] = useState<Record<string, PlanOption[]>>({});
  const [commands, setCommands] = useState<CommandRow[]>([]);
  const [secretKeys, setSecretKeys] = useState<Set<string>>(new Set()); // `${device_id}|${username}` that already exist on a router
  const [picked, setPicked] = useState<Record<string, string>>({}); // serviceId -> plan_id
  const [busy, setBusy] = useState<string | null>(null); // serviceId being acted on
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [featureBlocked, setFeatureBlocked] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    const supabase = createClient();
    let q = supabase
      .from("client_services")
      .select("id, tenant_id, pppoe_name, plan_id, device_id, group_code, status, installation_status")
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

    const tid = tenantId || services[0]?.tenant_id || null;
    const serviceIds = services.map((s) => s.id);

    // The business's routers (MikroTik cores) — so an unlinked line can be assigned one,
    // not just the ones already referenced by a line.
    let deviceRows: DeviceRow[] = [];
    if (tid) {
      const { data: dev } = await supabase
        .from("network_devices")
        .select("id, name, status")
        .eq("tenant_id", tid)
        .eq("device_type", "mikrotik")
        .order("name");
      deviceRows = (dev || []) as DeviceRow[];
    }
    setDeviceList(deviceRows);
    const devMap: Record<string, DeviceRow> = {};
    for (const d of deviceRows) devMap[d.id] = d;
    setDevices(devMap);

    const deviceIds = deviceRows.map((d) => d.id);
    if (deviceIds.length) {
      const { data: maps } = await supabase
        .from("plan_profile_map")
        .select("device_id, plan_id, group_code, profile_name")
        .in("device_id", deviceIds);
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
          group_code: m.group_code || "G1",
        });
      }
      setPlansByDevice(byDevice);

      // Which (device, pppoe) pairs already have a secret on the router, so we only offer
      // "Provision" for a line that doesn't have one yet.
      const { data: secs } = await supabase
        .from("router_secrets")
        .select("device_id, username")
        .in("device_id", deviceIds);
      const keys = new Set<string>();
      for (const s of (secs || []) as { device_id: string; username: string }[]) keys.add(`${s.device_id}|${s.username}`);
      setSecretKeys(keys);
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
    // load() awaits the database before it sets any state, so this cannot cascade.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  // Options for a line are the plan→profile rows for its router AND its uplink group,
  // so staff change speed within the same group and never cross G1/G2 by accident.
  const optsFor = (line: ServiceRow): PlanOption[] => {
    if (!line.device_id) return [];
    const g = line.group_code || "G1";
    return (plansByDevice[line.device_id] || []).filter((p) => p.group_code === g);
  };

  const profileFor = (line: ServiceRow): PlanOption | null => {
    if (!line.plan_id) return null;
    return optsFor(line).find((p) => p.plan_id === line.plan_id) || null;
  };

  const act = async (line: ServiceRow, action: LineAction) => {
    if (!line.device_id || !line.pppoe_name) return;
    let desiredProfile: string | null | undefined;
    if (action === "reconnect" || action === "create") desiredProfile = profileFor(line)?.profile_name;
    if (action === "change_profile") {
      // Change the line's plan itself (billing + router together); the same plan just re-sends its profile.
      const planId = picked[line.id] || line.plan_id || "";
      if (!planId) return;
      const planName = optsFor(line).find((p) => p.plan_id === planId)?.plan_name || "the new plan";
      setBusy(line.id);
      setMessage(null);
      const { data, error } = await createClient().rpc("network_change_line_plan", { p_service: line.id, p_plan: planId });
      setBusy(null);
      if (error) {
        setMessage({ ok: false, text: friendlyError(error).includes("feature_not_in_plan") ? "Router control isn't included in this business's plan." : friendlyError(error) });
        return;
      }
      setMessage({
        ok: true,
        text: data === "reapplied"
          ? "Current plan sent to the router again. The gateway applies it shortly."
          : `Plan changed to ${planName}. The router switches shortly; the next bill uses the new price.`,
      });
      setPicked((p) => { const n = { ...p }; delete n[line.id]; return n; });
      setTimeout(load, 1500);
      return;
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

  // Does this line already have a secret on its router? (If so, provision would duplicate.)
  const hasSecret = (line: ServiceRow): boolean =>
    Boolean(line.device_id && line.pppoe_name && secretKeys.has(`${line.device_id}|${line.pppoe_name}`));

  // Assign (or move) which router a line lives on. Writes client_services.device_id; the DB
  // guard requires the 'network' permission. Group/plan options load per device, so after this
  // the uplink + provisioning controls appear.
  const setDevice = async (line: ServiceRow, deviceId: string) => {
    if (!deviceId || deviceId === (line.device_id || "")) return;
    setBusy(line.id);
    setMessage(null);
    const supabase = createClient();
    const { error } = await supabase
      .from("client_services")
      .update({ device_id: deviceId })
      .eq("id", line.id);
    setBusy(null);
    if (error) {
      setMessage({ ok: false, text: friendlyError(error, "Could not set the router for this line.") });
      return;
    }
    setMessage({
      ok: true,
      text: `Router set to ${devices[deviceId]?.name || "the selected core"}. Set the uplink group, then Provision the line.`,
    });
    setTimeout(load, 300);
  };

  // Set which upstream group a line is on. This is a DB attribute; it takes effect on
  // the router the next time the line is reconnected or its plan is changed.
  const setGroup = async (line: ServiceRow, group: string) => {
    if (group === (line.group_code || "G1")) return;
    setBusy(line.id);
    setMessage(null);
    const supabase = createClient();
    const { error } = await supabase
      .from("client_services")
      .update({ group_code: group })
      .eq("id", line.id);
    setBusy(null);
    if (error) {
      setMessage({ ok: false, text: friendlyError(error, "Could not change the uplink group.") });
      return;
    }
    setMessage({
      ok: true,
      text: `Uplink group set to ${group}. Reconnect or change the plan to apply it on the router.`,
    });
    setTimeout(load, 300);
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
        const options = optsFor(line);
        const group = line.group_code || "G1";
        const recent = commands.filter((c) => c.client_service_id === line.id).slice(0, 5);
        const working = busy === line.id;
        const canAct = linked && Boolean(line.pppoe_name); // every command needs a device + a pppoe username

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
              <span style={{ color: statusTone(line.status || line.installation_status), fontWeight: 700, fontSize: 12, textTransform: "uppercase", letterSpacing: ".05em" }}>
                {line.status || line.installation_status || "unknown"}
              </span>
            </div>

            <p style={{ color: "#7fa3aa", fontSize: 13, margin: "6px 0 12px" }}>
              {linked ? (
                <>
                  Router: <strong style={{ color: "#cfe9ee" }}>{device?.name || "unknown"}</strong>
                  {device?.status ? <> ({device.status})</> : null}
                  {" · "}Uplink: <strong style={{ color: "#cfe9ee" }}>{GROUP_LABEL[group] || group}</strong>
                  {planProfile ? (
                    <> · Plan profile: <strong style={{ color: "#cfe9ee" }}>{planProfile.profile_name}</strong></>
                  ) : !line.plan_id ? (
                    <> · <em>No plan set yet — check the application or set it on the Details tab before provisioning.</em></>
                  ) : (
                    <> · <em>No profile mapped for this plan + group on this router</em></>
                  )}
                </>
              ) : (
                <em>Not linked to a router yet — pick the core below, then set the uplink and provision.</em>
              )}
            </p>

            {deviceList.length > 0 && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "0 0 12px", flexWrap: "wrap" }}>
                <span style={{ color: "#7fa3aa", fontSize: 12 }}>Router</span>
                <select
                  value={line.device_id || ""}
                  disabled={working}
                  onChange={(e) => setDevice(line, e.target.value)}
                  style={{ padding: "6px 10px", borderRadius: 8, background: "rgba(3,12,16,.9)", color: "#e5fbfd", border: "1px solid rgba(123,219,233,.2)" }}
                >
                  <option value="">— select a router —</option>
                  {deviceList.map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
                {!linked && <span style={{ color: "#5c7a80", fontSize: 11 }}>which core this line connects to</span>}
                {linked && !line.pppoe_name && <span style={{ color: "#e0c04a", fontSize: 11 }}>set a PPPoE username on the Details tab to provision</span>}
              </div>
            )}

            {linked && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "0 0 12px" }}>
                <span style={{ color: "#7fa3aa", fontSize: 12 }}>Uplink group</span>
                <select
                  value={group}
                  disabled={working}
                  onChange={(e) => setGroup(line, e.target.value)}
                  style={{ padding: "6px 10px", borderRadius: 8, background: "rgba(3,12,16,.9)", color: "#e5fbfd", border: "1px solid rgba(123,219,233,.2)" }}
                >
                  <option value="G1">G1 (main #1)</option>
                  <option value="G2">G2 (main #2)</option>
                </select>
                <span style={{ color: "#5c7a80", fontSize: 11 }}>reconnect / change plan to apply on the router</span>
              </div>
            )}

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {linked && line.pppoe_name && planProfile && !hasSecret(line) && (
                <button type="button" className="button primary" disabled={working} onClick={() => act(line, "create")}>
                  {ACTION_LABELS.create}
                </button>
              )}
              <button type="button" className="button secondary" disabled={!canAct || working} onClick={() => act(line, "suspend")}>
                {ACTION_LABELS.suspend}
              </button>
              <button type="button" className="button secondary" disabled={!canAct || !planProfile || working} onClick={() => act(line, "reconnect")}>
                {ACTION_LABELS.reconnect}
              </button>
              <button type="button" className="button secondary" disabled={!canAct || working} onClick={() => act(line, "disconnect")}>
                {ACTION_LABELS.disconnect}
              </button>

              {options.length > 0 && (
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <select
                    value={picked[line.id] || line.plan_id || ""}
                    disabled={!canAct || working}
                    onChange={(e) => setPicked((p) => ({ ...p, [line.id]: e.target.value }))}
                    style={{ padding: "8px 10px", borderRadius: 8, background: "rgba(3,12,16,.9)", color: "#e5fbfd", border: "1px solid rgba(123,219,233,.2)" }}
                  >
                    {options.map((o) => (
                      <option key={o.plan_id} value={o.plan_id}>
                        {o.plan_name} → {o.profile_name}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="button primary" disabled={!canAct || working} onClick={() => act(line, "change_profile")}>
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
