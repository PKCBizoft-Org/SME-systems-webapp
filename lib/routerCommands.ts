// Queue a RouterOS lifecycle command for a customer line.
//
// The VPS gateway consumes `device_commands` through the gateway_* RPCs and applies
// each one on the line's router. Here we only INSERT a pending row; the database
// enforces the rules (the caller must have the 'network' permission, the line must
// belong to that router, the username must match the line's pppoe_name, and for
// profile actions the profile must be the one mapped to the line's plan AND uplink
// group on that router). We mirror those rules so the UI never sends something the
// DB will reject. (The panel resolves the profile from plan_profile_map keyed by
// device + plan + group_code; this helper just forwards the chosen profile string.)
//
// Command model (matches the device_commands CHECK constraints):
//   create         -> desired_profile = the line's plan profile (provision a new secret)
//   suspend        -> desired_profile = 'Reminder'  (walled-garden)
//   reconnect      -> desired_profile = the line's plan profile
//   change_profile -> desired_profile = the chosen plan's profile
//   disconnect     -> desired_profile = null        (kick the session only)

import { createClient } from "./supabaseClient";

export type LineAction = "create" | "suspend" | "reconnect" | "change_profile" | "disconnect";

export const REMINDER_PROFILE = "Reminder";

export const ACTION_LABELS: Record<LineAction, string> = {
  create: "Provision line",
  suspend: "Suspend",
  reconnect: "Reconnect",
  change_profile: "Change plan",
  disconnect: "Disconnect session",
};

export type QueueArgs = {
  tenantId: string;
  deviceId: string;
  clientServiceId: string;
  username: string; // the line's pppoe_name
  action: LineAction;
  desiredProfile?: string | null; // required for reconnect / change_profile
};

export type QueueResult = { ok: boolean; id?: string; error?: string };

function friendlyError(message: string): string {
  const m = (message || "").toLowerCase();
  if (m.includes("feature_not_in_plan"))
    return "Router control isn't included in this business's plan.";
  if (m.includes("business_locked"))
    return "The business account is locked.";
  if (m.includes("row-level security") || m.includes("violates") || m.includes("check constraint"))
    return "This line has no plan set yet, or it isn't linked to this router. The plan is set automatically when the installation is completed (or an admin can set it in the customer's Details tab); then link the router and uplink group here and try again.";
  return message || "Could not queue the command.";
}

export async function queueDeviceCommand(args: QueueArgs): Promise<QueueResult> {
  let desired_profile: string | null;
  if (args.action === "disconnect") {
    desired_profile = null;
  } else if (args.action === "suspend") {
    desired_profile = REMINDER_PROFILE;
  } else {
    if (!args.desiredProfile) {
      return { ok: false, error: "This line has no plan set yet. The plan is set automatically when the installation is completed — or an admin can set it in the customer's Details tab. Then provision the line." };
    }
    desired_profile = args.desiredProfile;
  }

  const supabase = createClient();
  const { data: userData } = await supabase.auth.getUser();
  const uid = userData?.user?.id;
  if (!uid) return { ok: false, error: "You are signed out. Please sign in again." };

  const row = {
    tenant_id: args.tenantId,
    device_id: args.deviceId,
    client_service_id: args.clientServiceId,
    username: args.username,
    action: args.action,
    desired_profile,
    status: "pending",
    request_id:
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    created_by: uid,
  };

  const { data, error } = await supabase
    .from("device_commands")
    .insert(row)
    .select("id")
    .single();

  if (error) return { ok: false, error: friendlyError(error.message) };
  return { ok: true, id: (data as { id: string } | null)?.id };
}
