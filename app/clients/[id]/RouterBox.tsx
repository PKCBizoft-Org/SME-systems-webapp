"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabaseClient";

// Router (MikroTik) controls for this customer's line. Only shows for network staff of a business
// whose routers are driven from the app (network_devices is readable only with the 'network' permission).
type Device = { id: string; name: string };
type Service = {
  id: string;
  pppoe_name: string | null;
  device_id: string | null;
  plan_id: string | null;
  status: string;
  installation_status: string | null;
};
type Command = {
  id: string;
  action: string;
  desired_profile: string | null;
  status: string;
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
};
type Login = { username: string | null; password: string | null; same_as_username: boolean };
type Action = "create" | "change_profile" | "suspend" | "reconnect" | "disconnect";

const ACTIONS: { key: Action; label: string; note: string }[] = [
  { key: "suspend", label: "Suspend", note: "Moves the account to the Reminder profile (no internet)." },
  { key: "reconnect", label: "Reconnect", note: "Puts the account back on its plan profile." },
  { key: "change_profile", label: "Change profile", note: "Sets the profile of the line's current plan." },
  { key: "disconnect", label: "Disconnect", note: "Kicks the live session; the modem dials again." },
  { key: "create", label: "Create account", note: "Makes the PPPoE account on the router (if it is missing)." },
];
const ACTION_LABEL: Record<string, string> = Object.fromEntries(ACTIONS.map((a) => [a.key, a.label]));
const STATUS_LABEL: Record<string, string> = {
  pending: "Waiting for the router",
  running: "Sending…",
  done: "Done",
  applied_waiting: "Applied, confirming",
  failed: "Failed",
  needs_review: "Needs review",
};
const supabase = createClient();

export default function RouterBox({ clientId, tenantId }: { clientId: string; tenantId: string | null }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [service, setService] = useState<Service | null>(null);
  const [profile, setProfile] = useState<string | null>(null);
  const [login, setLogin] = useState<Login | null>(null);
  const [showPw, setShowPw] = useState(false);
  const [commands, setCommands] = useState<Command[]>([]);
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!tenantId) return;
    let live = true;
    (async () => {
      const { data: devs } = await supabase
        .from("network_devices")
        .select("id, name")
        .eq("tenant_id", tenantId)
        .eq("device_type", "mikrotik")
        .order("name");
      if (!live) return;
      setDevices((devs || []) as Device[]);
      if (!devs?.length) return;

      const { data: lines } = await supabase
        .from("client_services")
        .select("id, pppoe_name, device_id, plan_id, status, installation_status, created_at")
        .eq("client_id", clientId)
        .order("created_at", { ascending: false })
        .limit(1);
      const line = (lines?.[0] as Service | undefined) ?? null;
      if (!live) return;
      setService(line);
      if (!line) return;

      const [{ data: map }, { data: cmds }, { data: lg }] = await Promise.all([
        line.device_id && line.plan_id
          ? supabase
              .from("plan_profile_map")
              .select("profile_name")
              .eq("device_id", line.device_id)
              .eq("plan_id", line.plan_id)
              .maybeSingle()
          : Promise.resolve({ data: null }),
        supabase
          .from("device_commands")
          .select("id, action, desired_profile, status, last_error, created_at, finished_at")
          .eq("client_service_id", line.id)
          .order("created_at", { ascending: false })
          .limit(6),
        supabase.rpc("service_pppoe_login", { p_service: line.id }),
      ]);
      if (!live) return;
      setProfile((map as { profile_name?: string } | null)?.profile_name ?? null);
      setCommands((cmds || []) as Command[]);
      setLogin(((lg as Login[] | null) || [])[0] ?? null);
    })();
    return () => {
      live = false;
    };
  }, [clientId, tenantId, version]);

  // Follow a command until the router answers.
  const working = commands.some((c) => c.status === "pending" || c.status === "running" || c.status === "applied_waiting");
  useEffect(() => {
    if (!working) return;
    const t = setInterval(reload, 4000);
    return () => clearInterval(t);
  }, [working, reload]);

  if (!devices?.length || !service) return null;

  const deviceName = devices.find((d) => d.id === service.device_id)?.name;
  const installed = service.status === "active" && (service.installation_status || "").toLowerCase() === "installed";

  const setRouter = async (deviceId: string) => {
    if (installed && service.device_id && deviceId !== service.device_id) {
      const ok = window.confirm(
        "This line is live. Changing the router here does NOT move the account on the routers. Change it only if the line was wired to the wrong router in the records. Continue?",
      );
      if (!ok) return;
    }
    setBusy(true);
    setError("");
    setDone("");
    const { error: e } = await supabase
      .from("client_services")
      .update({ device_id: deviceId || null, updated_at: new Date().toISOString() })
      .eq("id", service.id);
    setBusy(false);
    if (e) setError(e.message);
    else {
      setDone("Router saved.");
      reload();
    }
  };

  const send = async (action: Action) => {
    setBusy(true);
    setError("");
    setDone("");
    const { error: e } = await supabase.rpc("queue_router_command", { p_service: service.id, p_action: action });
    setBusy(false);
    setConfirm(null);
    if (e) setError(e.message);
    else {
      setDone(`${ACTION_LABEL[action]} sent to the router.`);
      reload();
    }
  };

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text);
    setDone("Copied.");
  };

  const password = login?.same_as_username ? login?.username : login?.password;

  return (
    <section className="routerBox">
      <div className="routerHead">
        <div>
          <span className="routerEyebrow">ROUTER</span>
          <h2>{deviceName ?? "No router picked"}</h2>
          <p>
            {service.pppoe_name ? `PPPoE ${service.pppoe_name}` : "No PPPoE name yet"}
            {" · "}
            {profile ? (
              `profile ${profile}`
            ) : service.device_id ? (
              <Link href="/accounting/network">plan not mapped on this router: map it</Link>
            ) : (
              "pick the router first"
            )}
          </p>
        </div>
        <label className="routerPick">
          Router (CCR)
          <select value={service.device_id ?? ""} disabled={busy} onChange={(e) => void setRouter(e.target.value)}>
            <option value="">Not set</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {login?.username && (
        <div className="routerLogin">
          <span>
            Username <b>{login.username}</b>
            <button type="button" className="routerBtn small" onClick={() => copy(login.username || "")}>Copy</button>
          </span>
          <span>
            Password{" "}
            {login.same_as_username ? (
              <b>same as username</b>
            ) : (
              <>
                <b>{showPw ? password : "••••••••"}</b>
                <button type="button" className="routerBtn small" onClick={() => setShowPw((s) => !s)}>
                  {showPw ? "Hide" : "Show"}
                </button>
                <button type="button" className="routerBtn small" onClick={() => copy(password || "")}>Copy</button>
              </>
            )}
          </span>
        </div>
      )}

      <div className="routerActions">
        {ACTIONS.map((a) => (
          <button
            key={a.key}
            type="button"
            className={`routerBtn${a.key === "suspend" || a.key === "disconnect" ? " warn" : ""}`}
            disabled={busy || working || !service.device_id || !service.pppoe_name}
            title={a.note}
            onClick={() => setConfirm(a.key)}
          >
            {a.label}
          </button>
        ))}
      </div>

      {confirm && (
        <div className="routerConfirm" role="alertdialog" aria-label="Confirm router command">
          <p>
            <b>{ACTION_LABEL[confirm]}</b> {service.pppoe_name} on {deviceName}?{" "}
            {ACTIONS.find((a) => a.key === confirm)?.note}
          </p>
          <div className="routerActions">
            <button type="button" className="routerBtn primary" disabled={busy} onClick={() => void send(confirm)}>
              Yes, send
            </button>
            <button type="button" className="routerBtn" disabled={busy} onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {commands.length > 0 && (
        <ul className="routerLog">
          {commands.map((c) => (
            <li key={c.id} className={`st-${c.status}`}>
              <b>{ACTION_LABEL[c.action] ?? c.action}</b>
              {c.desired_profile ? ` → ${c.desired_profile}` : ""}
              <span>{STATUS_LABEL[c.status] ?? c.status}</span>
              <small>
                {new Date(c.created_at).toLocaleString()}
                {c.last_error ? ` · ${c.last_error}` : ""}
              </small>
            </li>
          ))}
        </ul>
      )}

      {done && <p className="routerDone">{done}</p>}
      {error && <p className="routerError">{error}</p>}

      <style jsx>{`
        .routerBox{border:1px solid rgba(123,219,233,.11);background:linear-gradient(145deg,rgba(9,25,31,.86),rgba(4,12,17,.86));border-radius:16px;padding:22px 25px;margin:12px 0}
        .routerHead{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;flex-wrap:wrap}
        .routerEyebrow{font-size:9px;letter-spacing:.18em;color:#5f929b;font-weight:800}
        h2{margin:6px 0 4px;font-size:17px}
        p{margin:0;color:#6a878d;font-size:11px}
        p :global(a){color:#ffc96b}
        .routerPick{font-size:9px;color:#61878e;letter-spacing:.1em;text-transform:uppercase;font-weight:800;min-width:200px}
        .routerPick select{display:block;width:100%;margin-top:7px;background:#071218;border:1px solid rgba(120,220,235,.13);color:#d9f3f5;border-radius:8px;padding:10px 11px;font:inherit;font-size:12px;letter-spacing:0;text-transform:none}
        .routerLogin{display:flex;gap:22px;flex-wrap:wrap;margin-top:14px;font-size:11px;color:#6a878d}
        .routerLogin span{display:flex;gap:8px;align-items:center}
        .routerLogin b{color:#dff6f9;font-family:ui-monospace,monospace;font-size:12px}
        .routerActions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
        .routerBtn{border:1px solid rgba(118,221,234,.15);border-radius:8px;background:#08161c;color:#c8ebef;padding:9px 13px;font-size:10px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;cursor:pointer}
        .routerBtn.primary{background:linear-gradient(135deg,#123c46,#0b232a);border-color:rgba(79,218,237,.28)}
        .routerBtn.warn{border-color:rgba(255,190,100,.25);color:#ffd59a}
        .routerBtn.small{padding:4px 8px;font-size:9px}
        .routerBtn:disabled{opacity:.5;cursor:not-allowed}
        .routerConfirm{margin-top:14px;padding:14px 16px;border:1px solid rgba(255,190,100,.25);border-radius:11px;background:rgba(40,25,0,.25)}
        .routerConfirm p{color:#e9d9bd;font-size:12px}
        .routerLog{list-style:none;padding:0;margin:16px 0 0;display:flex;flex-direction:column;gap:6px}
        .routerLog li{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;padding:9px 12px;border:1px solid rgba(116,215,229,.08);border-radius:9px;background:rgba(0,0,0,.12);font-size:12px;color:#dff6f9}
        .routerLog li span{justify-self:end;font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#7fb3bb}
        .routerLog li small{grid-column:1/-1;color:#6a878d;font-size:10px}
        .routerLog li.st-done span{color:#59e0b4}
        .routerLog li.st-failed span,.routerLog li.st-needs_review span{color:#ff7777}
        .routerLog li.st-pending span,.routerLog li.st-running span,.routerLog li.st-applied_waiting span{color:#ffc96b}
        .routerDone{margin-top:12px;color:#59e0b4}
        .routerError{margin-top:12px;color:#ff7777}
      `}</style>
    </section>
  );
}
