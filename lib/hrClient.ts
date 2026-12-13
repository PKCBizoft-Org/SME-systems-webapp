"use client";

// Shared bits for the HR pages (staff pay, cash advances, payroll, field tools).
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "./supabaseClient";
import { planErrorText } from "./features";

export const hrSupabase = createClient();

export type HrAccess = { checking: boolean; roles: string[]; tenantId: string | null; userId: string | null };

/** Signed-in staff with one of `allowed` roles in their business; others are sent away. */
export function useHrAccess(allowed: string[]): HrAccess {
  const router = useRouter();
  const [state, setState] = useState<HrAccess>({ checking: true, roles: [], tenantId: null, userId: null });
  const key = allowed.join(",");
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { data } = await hrSupabase.auth.getSession();
      if (cancelled) return;
      if (!data.session) return router.replace("/login");
      const { data: rows } = await hrSupabase.from("tenant_users").select("tenant_id, role").eq("user_id", data.session.user.id);
      if (cancelled) return;
      const mine = (rows || []).filter((r) => r.role && key.split(",").includes(r.role));
      if (mine.length === 0) return router.replace("/clients");
      setState({
        checking: false,
        roles: (rows || []).map((r) => r.role as string).filter(Boolean),
        tenantId: mine[0].tenant_id as string,
        userId: data.session.user.id,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [router, key]);
  return state;
}

/** Calls an HR database function and turns its error into readable text. */
export async function hrRpc<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await hrSupabase.rpc(fn, args);
  if (error) throw new Error(planErrorText(error.message) || error.message);
  return data as T;
}

export const peso = (v: number | string | null | undefined) =>
  `₱${Number(v || 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const phToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });

export function periodLabel(start: string, end: string) {
  const s = new Date(`${start}T00:00:00`);
  const e = new Date(`${end}T00:00:00`);
  const month = s.toLocaleDateString("en-US", { month: "short" });
  return `${month} ${s.getDate()}-${e.getDate()}, ${s.getFullYear()}`;
}

export type StaffRow = {
  user_id: string;
  name: string;
  employee_number: string | null;
  role: string;
  date_hired: string | null;
  employment_status: "regular" | "probationary" | "contractual" | null;
  monthly_rate: string | null;
  rest_day: number | null;
  payroll_included: boolean | null;
  attendance_exempt: boolean | null;
  date_left: string | null;
  sss_no: string | null;
  philhealth_no: string | null;
  pagibig_no: string | null;
  tin: string | null;
};

/** Upload a photo into the private hr-files bucket at <tenant>/<kind>/<uuid>.<ext>. */
export async function uploadHrFile(tenantId: string, kind: "returns" | "consents", file: File) {
  if (file.size > 8 * 1024 * 1024) throw new Error("That photo is too big (8 MB at most).");
  const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  const path = `${tenantId}/${kind}/${crypto.randomUUID()}.${ext}`;
  const { error } = await hrSupabase.storage.from("hr-files").upload(path, file, { upsert: false, contentType: file.type || "image/jpeg" });
  if (error) throw new Error(`Could not upload the photo: ${error.message}`);
  return path;
}
