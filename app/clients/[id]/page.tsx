"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type InputHTMLAttributes,
} from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabaseClient";
import AdminReferrerBox from "@/app/components/AdminReferrerBox";
import RouterLinePanel from "@/app/components/RouterLinePanel";
import LinesBox from "./LinesBox";
import { adminDelete } from "@/lib/adminDelete";
import { ClientMaterials } from "../../components/ClientMaterials";
import { formatDate, formatPeso } from "@/lib/format";
import { planLabel, usePlanCatalog } from "@/lib/plans";
import { openJobReport, type ReportCostLine } from "@/lib/jobReport";
import { signatureImage } from "@/lib/signatureImage";
import { useBusinessName } from "@/app/components/useBusinessName";

// Leaflet is loaded from a CDN at runtime and ships no bundled types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LeafletRuntime = any;

type Client = {
  removed_at?: string | null;
  removed_by?: string | null;
  id: string;
  tenant_id?: string | null;
  customer_name: string;
  install_date: string;
  plan_name: string;
  area: string;
  installation_status: string;
  account_status: string;
  disconnection_flag?: boolean | null;
  account_id: string;
  mobile_number: string;
  email?: string | null;
  pppoe_name: string;
  map_location: string;
  technicians: string;
  latitude?: number | null;
  longitude?: number | null;
};

type Billing = {
  id: string;
  bill_id: string;
  status: string;
  bill_type: string;
  bill_date: string;
  due_date: string;
  amount_due: number;
};
type Payment = {
  id: string;
  payment_id: string;
  receipt_number: string;
  amount_paid: number;
  payment_date: string;
  payment_method: string;
  billing: { bill_id: string; bill_type: string } | null;
};
type AuditLog = {
  id: number;
  tenant_id: string | null;
  client_id: string | null;
  changed_by_email: string | null;
  field_name: string | null;
  old_value: string | null;
  new_value: string | null;
  changed_at: string | null;
};
type SitePhoto = {
  id: string;
  client_id: string;
  photo_type: "house" | "post" | "installation";
  storage_path: string;
  caption: string | null;
  uploaded_by: string | null;
  created_at: string;
  url?: string;
};
type Repair = {
  id: string;
  client_id: string;
  technician: string | null;
  repair_date: string;
  problem_description: string;
  resolution: string | null;
  status: string;
  created_at: string;
  job_type?: string | null;
  checklist?: unknown;
  accepted_at?: string | null;
  arrived_at?: string | null;
  completed_at?: string | null;
  customer_signed_at?: string | null;
  hold_reason?: string | null;
  held_at?: string | null;
  photos: RepairPhoto[];
};
type RepairPhoto = {
  id: string;
  repair_id: string;
  photo_type: "before" | "after" | "signature";
  storage_path: string;
  created_at: string;
  url?: string;
};
type SaveStatus = "idle" | "saving" | "saved" | "error";

type PendingChange = {
  field: keyof Client;
  oldValue: string | number | null;
  newValue: string | number | null;
  label: string;
};

const BUCKET = "client-media";
// Service status is never edited by hand. Installation moves on its own:
// Pending (signed up) -> For installation (fee verified) -> Installed
// (technician finished) -> Terminated (unpaid 10 days after disconnection).
// Billing standing is read from the bills.
type Readout = { value: string; tone: "good" | "warn" | "bad"; note: string };

function installationReadout(status: string | null | undefined): Readout {
  const s = (status || "").toLowerCase();
  if (["installed", "completed", "done"].includes(s)) return { value: "Installed", tone: "good", note: "Set when the technician finished the installation job" };
  if (s === "for installation") return { value: "For installation", tone: "warn", note: "Set when Accounting verified the installation fee" };
  if (s === "terminated") return { value: "Terminated", tone: "bad", note: "Set by billing: still unpaid 10 days after disconnection" };
  return { value: status || "Pending", tone: "warn", note: "Waiting for the customer's plan application and installation fee" };
}

function standingReadout(client: { installation_status: string; disconnection_flag?: boolean | null }, bills: Billing[]): Readout {
  const install = (client.installation_status || "").toLowerCase();
  if (install === "terminated") return { value: "Terminated", tone: "bad", note: "Service ended for non-payment" };
  if (!["installed", "completed", "done"].includes(install)) return { value: "Not billed yet", tone: "warn", note: "Monthly billing starts after installation" };
  if (client.disconnection_flag) return { value: "For disconnection", tone: "bad", note: "A bill is still unpaid after the grace period" };
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  const open = bills.filter((b) => !/^(paid|cancelled|void|waived)/i.test(b.status || ""));
  if (open.some((b) => /overdue/i.test(b.status) || (b.due_date && b.due_date < today))) return { value: "Overdue", tone: "bad", note: "A bill is past its due date" };
  if (open.length > 0) return { value: "Bill due", tone: "warn", note: `${open.length} unpaid bill${open.length === 1 ? "" : "s"}, not yet past due` };
  return { value: "Paid up", tone: "good", note: "No unpaid bills" };
}
const PHOTO_TYPES = [
  {
    key: "house" as const,
    title: "House / Service Location",
    description: "Customer premises or building exterior.",
  },
  {
    key: "post" as const,
    title: "Post / Pole",
    description: "Pole, post, cable route or mounting point.",
  },
  {
    key: "installation" as const,
    title: "Installation",
    description: "Installed equipment, drop cable or final setup.",
  },
];

const safeFileName = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9.\-_]/g, "-");
const statusClass = (value?: string | null) => {
  const v = (value || "").toLowerCase();
  if (["paid", "completed", "active"].includes(v)) return "good";
  if (["overdue", "terminated", "cancelled", "inactive"].includes(v)) return "bad";
  return "warn";
};

type ClientTab = "details" | "location" | "field" | "materials" | "billing" | "activity" | "network";

const SECTION_TAB: Record<string, ClientTab> = {
  "location-section": "location",
  "photos-section": "field",
  "repairs-section": "field",
};

export default function ClientDetailPage() {
  // The business this page is for (e.g. PKC NetLink), not the platform name.
  const businessName = useBusinessName() || "PKC BIZOFT";
  usePlanCatalog();
  const router = useRouter();
  const params = useParams();
  const id = params.id as string;

  const [client, setClient] = useState<Client | null>(null);
  // A technician (without admin) sees the record, not the money, and cannot edit details.
  const [techOnly, setTechOnly] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [billing, setBilling] = useState<Billing[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [sitePhotos, setSitePhotos] = useState<SitePhoto[]>([]);
  const [repairs, setRepairs] = useState<Repair[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<ClientTab>("details");
  const [locatingServiceArea, setLocatingServiceArea] = useState(false);
  const [locatedServiceArea, setServiceAreaLocation] = useState<{
    latitude: number;
    longitude: number;
    formattedAddress: string;
  } | null>(null);
  // Derived (not reset in an effect): a cleared Service Area has no location.
  const serviceAreaLocation = client?.area?.trim() ? locatedServiceArea : null;
  const [uploadingType, setUploadingType] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [showRepairForm, setShowRepairForm] = useState(false);
  const [repairSaving, setRepairSaving] = useState(false);
  const [repairForm, setRepairForm] = useState({
    technician: "",
    repair_date: new Date().toISOString().slice(0, 10),
    problem_description: "",
    resolution: "",
    status: "Completed",
  });
  const [repairBefore, setRepairBefore] = useState<File[]>([]);
  const [repairAfter, setRepairAfter] = useState<File[]>([]);
  const [locationForm, setLocationForm] = useState({
    map_location: "",
    latitude: "",
    longitude: "",
  });
  const saveTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [fieldSaveStatus, setFieldSaveStatus] = useState<Record<string, SaveStatus>>({});
  // Show the selected application plan while installation is pending.
  const [appliedPlan, setAppliedPlan] = useState<string | null>(null);
  const [planNames, setPlanNames] = useState<string[]>([]);
  const [lightboxPhoto, setLightboxPhoto] = useState<{
    url: string;
    alt: string;
    title: string;
    date: string;
  } | null>(null);
  const [lightboxZoom, setLightboxZoom] = useState(1);
  const [pendingChange, setPendingChange] = useState<PendingChange | null>(null);
  const [pendingLocation, setPendingLocation] = useState<{
    latitude: number;
    longitude: number;
    oldLatitude: number | null;
    oldLongitude: number | null;
  } | null>(null);

  // Tracks the true last-saved (or edit-sequence-start) value per field,
  // separate from the optimistically-displayed `client[field]`. Without
  // this, editing a field twice within the 5-second confirm window would
  // show (and restore, on Cancel) an intermediate unsaved value instead
  // of what's actually in the database.
  const fieldBaselines = useRef<Record<string, string | number | null>>({});

  const openLightbox = useCallback((photo: {
    url?: string;
    alt: string;
    title: string;
    date: string;
  }) => {
    if (!photo.url) return;
    setLightboxPhoto({
      url: photo.url,
      alt: photo.alt,
      title: photo.title,
      date: photo.date,
    });
    setLightboxZoom(1);
  }, []);

  const changeLightboxZoom = useCallback((delta: number) => {
    setLightboxZoom((current) =>
      Math.min(4, Math.max(1, Number((current + delta).toFixed(2)))),
    );
  }, []);

  const loadMedia = useCallback(async () => {
    const supabase = createClient();
    const { data: photoData } = await supabase
      .from("client_site_photos")
      .select("*")
      .eq("client_id", id)
      .order("created_at", { ascending: false });
    const photos = (photoData || []) as SitePhoto[];
    const withUrls = await Promise.all(
      photos.map(async (photo) => {
        const { data } = await supabase.storage
          .from(BUCKET)
          .createSignedUrl(photo.storage_path, 60 * 60);
        return { ...photo, url: data?.signedUrl };
      }),
    );
    setSitePhotos(withUrls);

    const { data: repairData } = await supabase
      .from("repair_records")
      .select("*")
      .eq("client_id", id)
      .order("repair_date", { ascending: false });
    const repairRows = (repairData || []) as Omit<Repair, "photos">[];
    if (!repairRows.length) {
      setRepairs([]);
      return;
    }
    const repairIds = repairRows.map((r) => r.id);
    const { data: repairPhotoData } = await supabase
      .from("repair_photos")
      .select("*")
      .in("repair_id", repairIds)
      .order("created_at", { ascending: false });
    const repairPhotos = (repairPhotoData || []) as RepairPhoto[];
    const signedRepairPhotos = await Promise.all(
      repairPhotos.map(async (photo) => {
        const { data } = await supabase.storage
          .from(BUCKET)
          .createSignedUrl(photo.storage_path, 60 * 60);
        if (photo.photo_type === "signature") {
          // Signatures are saved as drawn strokes (JSON), so draw them as an image.
          return { ...photo, url: await signatureImage(data?.signedUrl) };
        }
        return { ...photo, url: data?.signedUrl };
      }),
    );
    setRepairs(
      repairRows.map((repair) => ({
        ...repair,
        photos: signedRepairPhotos.filter((p) => p.repair_id === repair.id),
      })),
    );
  }, [id]);

  useEffect(() => {
    let mounted = true;
    const fetchAll = async () => {
      const supabase = createClient();
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        router.push("/login");
        return;
      }

      // Accounting only handles money: their customer page is the accounting one.
      const { data: roleRows } = await supabase
        .from("tenant_users")
        .select("role")
        .eq("user_id", sessionData.session.user.id);
      const roles = (roleRows || []).map((row) => row.role);
      if (roles.includes("accounting") && !roles.includes("admin") && !roles.includes("technician")) {
        router.replace(`/accounting/${id}`);
        return;
      }
      setTechOnly(roles.includes("technician") && !roles.includes("admin"));
      setIsAdmin(roles.includes("admin"));

      const { data: clientData, error: clientError } = await supabase
        .from("clients")
        .select("*")
        .eq("id", id)
        .single();
      if (clientError) {
        if (mounted) {
          setError(clientError.message);
          setLoading(false);
        }
        return;
      }
      if (!mounted) return;
      setClient(clientData as Client);
      // Plan catalog for the admin override, and the plan the customer applied for
      // (shown read-only until the install completes and it applies automatically).
      const tenantId = (clientData as { tenant_id?: string }).tenant_id;
      void (async () => {
        const [{ data: planRows }, { data: srRows }] = await Promise.all([
          supabase
            .from("internet_plans")
            .select("plan_name")
            .eq("tenant_id", tenantId ?? "")
            .eq("active", true)
            .order("plan_name"),
          supabase
            .from("service_requests")
            .select("requested_plan, status, created_at")
            .eq("client_id", id)
            .eq("request_type", "plan_change")
            .order("created_at", { ascending: false })
            .limit(5),
        ]);
        if (!mounted) return;
        setPlanNames(
          Array.from(
            new Set(
              ((planRows ?? []) as { plan_name: string | null }[])
                .map((r) => r.plan_name)
                .filter((n): n is string => !!n),
            ),
          ),
        );
        const applied = ((srRows ?? []) as { requested_plan: string | null; status: string | null }[])
          .filter((r) => !['cancelled', 'canceled', 'rejected', 'withdrawn'].includes((r.status ?? '').toLowerCase()))
          .map((r) => r.requested_plan)
          .find((p): p is string => !!p && p.trim() !== "");
        setAppliedPlan(applied ?? null);
      })();
      setLocationForm({
        map_location: clientData.map_location || "",
        latitude:
          clientData.latitude != null ? String(clientData.latitude) : "",
        longitude:
          clientData.longitude != null ? String(clientData.longitude) : "",
      });

      const [
        { data: billingData },
        { data: paymentData },
        { data: auditData },
      ] = await Promise.all([
        supabase
          .from("billing")
          .select("*")
          .eq("client_id", id)
          .order("bill_date", { ascending: false }),
        supabase
          .from("payments")
          .select("*, billing(bill_id, bill_type)")
          .eq("client_id", id)
          .order("payment_date", { ascending: false }),
        supabase
          .from("audit_log")
          .select("*")
          .eq("client_id", id)
          .order("changed_at", { ascending: false }),
      ]);
      setBilling((billingData || []) as Billing[]);
      setPayments((paymentData || []) as unknown as Payment[]);
      setAuditLogs((auditData || []) as AuditLog[]);
      await loadMedia();
      if (mounted) setLoading(false);
    };
    fetchAll();
    return () => {
      mounted = false;
    };
  }, [id, router, loadMedia]);

  const performClientFieldSave = useCallback(
    async (
      field: keyof Client,
      value: string | number | null,
      previousValue: string | number | null,
    ) => {
      if (!client) return;

      setFieldSaveStatus((current) => ({ ...current, [field]: "saving" }));

      const supabase = createClient();
      const { data: userData } = await supabase.auth.getUser();
      const actorEmail = userData.user?.email || null;
      const changedAtStarted = new Date().toISOString();

      // Email goes through the server: it is also the customer's app sign-in.
      let saveError: { message: string } | null = null;
      if (field === "email") {
        const { data: sessionData } = await supabase.auth.getSession();
        const response = await fetch("/api/admin/customer-email", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sessionData.session?.access_token ?? ""}`,
          },
          body: JSON.stringify({ clientId: id, email: value ?? "" }),
        }).catch(() => null);
        const result = response ? await response.json().catch(() => ({})) : {};
        if (!response) saveError = { message: "No connection. Try again." };
        else if (!response.ok) saveError = { message: result?.error || "Could not save the email." };
      } else {
        const { error } = await supabase
          .from("clients")
          .update({ [field]: value })
          .eq("id", id);
        saveError = error;
      }

      if (saveError) {
        setClient((current) =>
          current ? { ...current, [field]: previousValue } : current,
        );
        setFieldSaveStatus((current) => ({ ...current, [field]: "error" }));
        setNotice(
          `Could not save ${String(field).replaceAll("_", " ")}: ${saveError.message}`,
        );
        return;
      }

      // The save succeeded, so this is now the true baseline for this
      // field — clear the tracked baseline so the next edit sequence
      // starts fresh from the just-saved value.
      delete fieldBaselines.current[String(field)];

      setFieldSaveStatus((current) => ({ ...current, [field]: "saved" }));
      window.setTimeout(() => {
        setFieldSaveStatus((current) => ({ ...current, [field]: "idle" }));
      }, 1800);

      // Prefer the database audit trigger. If the project does not have one,
      // create a client-side fallback record with the currently signed-in email.
      if (actorEmail) {
        const { data: recentAudit } = await supabase
          .from("audit_log")
          .select("*")
          .eq("client_id", id)
          .eq("field_name", String(field))
          .gte("changed_at", changedAtStarted)
          .limit(1);

        if (!recentAudit?.length) {
          await supabase.from("audit_log").insert({
            client_id: id,
            changed_by_email: actorEmail,
            field_name: String(field),
            old_value:
              previousValue == null ? null : String(previousValue),
            new_value: value == null ? null : String(value),
            changed_at: new Date().toISOString(),
          });
        }
      }

      const { data: freshAudit } = await supabase
        .from("audit_log")
        .select("*")
        .eq("client_id", id)
        .order("changed_at", { ascending: false });

      if (freshAudit) setAuditLogs(freshAudit as AuditLog[]);
    },
    [client, id],
  );

  const requestClientFieldSave = useCallback(
    (
      field: keyof Client,
      value: string | number | null,
      label?: string,
    ) => {
      if (!client) return;

      const key = String(field);
      const currentDisplayedValue = client[field] as
        | string
        | number
        | null
        | undefined;

      if (Object.is(currentDisplayedValue ?? null, value ?? null)) return;

      // Only capture a baseline the FIRST time in an edit sequence —
      // i.e. when there's no pending timer already running for this
      // field. If the user edits again before the confirm dialog
      // fires, we keep the original baseline rather than the
      // intermediate (still-unsaved) value.
      const hasPendingEdit = Boolean(saveTimers.current[key]);
      if (!hasPendingEdit) {
        fieldBaselines.current[key] = currentDisplayedValue ?? null;
      }
      const baselineValue = fieldBaselines.current[key] ?? null;

      const existingTimer = saveTimers.current[key];
      if (existingTimer) clearTimeout(existingTimer);

      setClient((current) =>
        current ? { ...current, [field]: value } : current,
      );

      saveTimers.current[key] = setTimeout(() => {
        delete saveTimers.current[key];
        setPendingChange({
          field,
          oldValue: baselineValue,
          newValue: value,
          label: label || String(field).replaceAll("_", " "),
        });
      }, 5000);
    },
    [client],
  );

  const saveClientField = requestClientFieldSave;

  const confirmPendingChange = useCallback(async () => {
    if (!pendingChange) return;
    const change = pendingChange;
    setPendingChange(null);
    await performClientFieldSave(
      change.field,
      change.newValue,
      change.oldValue,
    );
  }, [pendingChange, performClientFieldSave]);

  const cancelPendingChange = useCallback(() => {
    if (!pendingChange) return;
    const change = pendingChange;
    const key = String(change.field);
    const existingTimer = saveTimers.current[key];
    if (existingTimer) clearTimeout(existingTimer);
    delete saveTimers.current[key];
    delete fieldBaselines.current[key];

    setClient((current) =>
      current ? { ...current, [change.field]: change.oldValue } : current,
    );
    setPendingChange(null);
  }, [pendingChange]);

  const saveLocationPair = useCallback(
    async (
      latitude: number,
      longitude: number,
      oldLatitude: number | null,
      oldLongitude: number | null,
    ) => {
      if (!client) return;
      setFieldSaveStatus((current) => ({
        ...current,
        latitude: "saving",
        longitude: "saving",
      }));

      const supabase = createClient();
      const { data: userData } = await supabase.auth.getUser();
      const actorEmail = userData.user?.email || null;
      const changedAtStarted = new Date().toISOString();

      const { error: saveError } = await supabase
        .from("clients")
        .update({ latitude, longitude })
        .eq("id", id);

      if (saveError) {
        setClient((current) =>
          current
            ? { ...current, latitude: oldLatitude, longitude: oldLongitude }
            : current,
        );
        setLocationForm((current) => ({
          ...current,
          latitude: oldLatitude == null ? "" : String(oldLatitude),
          longitude: oldLongitude == null ? "" : String(oldLongitude),
        }));
        setFieldSaveStatus((current) => ({
          ...current,
          latitude: "error",
          longitude: "error",
        }));
        setNotice(`Could not save map pin: ${saveError.message}`);
        return;
      }

      setFieldSaveStatus((current) => ({
        ...current,
        latitude: "saved",
        longitude: "saved",
      }));
      window.setTimeout(() => {
        setFieldSaveStatus((current) => ({
          ...current,
          latitude: "idle",
          longitude: "idle",
        }));
      }, 1800);

      if (actorEmail) {
        const { data: recentAudit } = await supabase
          .from("audit_log")
          .select("*")
          .eq("client_id", id)
          .gte("changed_at", changedAtStarted)
          .limit(1);

        if (!recentAudit?.length) {
          await supabase.from("audit_log").insert({
            client_id: id,
            changed_by_email: actorEmail,
            field_name: "latitude / longitude",
            old_value: `${oldLatitude ?? "—"}, ${oldLongitude ?? "—"}`,
            new_value: `${latitude}, ${longitude}`,
            changed_at: new Date().toISOString(),
          });
        }
      }

      const { data: freshAudit } = await supabase
        .from("audit_log")
        .select("*")
        .eq("client_id", id)
        .order("changed_at", { ascending: false });
      if (freshAudit) setAuditLogs(freshAudit as AuditLog[]);
    },
    [client, id],
  );

  const requestLocationPinSave = useCallback(
    (latitude: number, longitude: number) => {
      if (!client) return;
      const oldLatitude = client.latitude ?? null;
      const oldLongitude = client.longitude ?? null;

      setClient((current) =>
        current
          ? { ...current, latitude, longitude }
          : current,
      );
      setLocationForm((current) => ({
        ...current,
        latitude: String(latitude),
        longitude: String(longitude),
      }));
      setPendingLocation({
        latitude,
        longitude,
        oldLatitude,
        oldLongitude,
      });
    },
    [client],
  );

  const confirmPendingLocation = useCallback(async () => {
    if (!pendingLocation) return;
    const change = pendingLocation;
    setPendingLocation(null);
    await saveLocationPair(
      change.latitude,
      change.longitude,
      change.oldLatitude,
      change.oldLongitude,
    );
  }, [pendingLocation, saveLocationPair]);

  const cancelPendingLocation = useCallback(() => {
    if (!pendingLocation) return;
    setClient((current) =>
      current
        ? {
            ...current,
            latitude: pendingLocation.oldLatitude,
            longitude: pendingLocation.oldLongitude,
          }
        : current,
    );
    setLocationForm((current) => ({
      ...current,
      latitude:
        pendingLocation.oldLatitude == null
          ? ""
          : String(pendingLocation.oldLatitude),
      longitude:
        pendingLocation.oldLongitude == null
          ? ""
          : String(pendingLocation.oldLongitude),
    }));
    setPendingLocation(null);
  }, [pendingLocation]);

  useEffect(() => {
    // The ref's object is only ever mutated, never replaced, so this
    // reference stays current for the cleanup below.
    const timers = saveTimers.current;
    return () => {
      Object.values(timers).forEach((timer) => clearTimeout(timer));
    };
  }, []);

  const locateServiceArea = useCallback(async () => {
    const area = client?.area?.trim();
    if (!area) {
      setNotice("No service area is recorded for this customer.");
      return;
    }

    setLocatingServiceArea(true);
    setNotice("");

    try {
      const params = new URLSearchParams({ q: area });

      const { data: sessionData } = await createClient().auth.getSession();
      const response = await fetch(`/api/geocode?${params.toString()}`, {
        headers: {
          Authorization: `Bearer ${sessionData.session?.access_token ?? ""}`,
        },
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Unable to locate the service area.");
      }

      setServiceAreaLocation({
        latitude: Number(data.latitude),
        longitude: Number(data.longitude),
        formattedAddress: data.formattedAddress || area,
      });

      setLocationForm((current) => ({
        ...current,
        map_location: data.formattedAddress || current.map_location || area,
      }));

      setNotice(
        data.formattedAddress
          ? `Service area found: ${data.formattedAddress}. Review it, then save the location.`
          : "Service area coordinates found. Review them, then save the location.",
      );
    } catch (err) {
      setNotice(
        `Service area lookup failed: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    } finally {
      setLocatingServiceArea(false);
    }
  }, [client?.area]);

  useEffect(() => {
    if (!client?.area?.trim()) return;

    // Debounced on purpose: `area` is updated optimistically on every
    // keystroke while typing (see EditableField -> saveClientField),
    // and this effect depends on it. Without a debounce, typing a
    // service area would fire one geocoding request per keystroke —
    // hammering the rate-limited /api/geocode route (and the Nominatim
    // service behind it) far beyond what it was built to handle.
    const timer = window.setTimeout(() => {
      void locateServiceArea();
    }, 900);

    return () => window.clearTimeout(timer);
  }, [client?.area, locateServiceArea]);

  const updateLocationField = (
    field: "map_location" | "latitude" | "longitude",
    rawValue: string,
  ) => {
    setLocationForm((current) => ({ ...current, [field]: rawValue }));

    if (field === "map_location") {
      saveClientField("map_location", rawValue.trim());
      return;
    }

    if (rawValue.trim() === "") {
      saveClientField(field, null);
      return;
    }

    const value = Number(rawValue);
    if (!Number.isFinite(value)) return;
    if (field === "latitude" && (value < -90 || value > 90)) return;
    if (field === "longitude" && (value < -180 || value > 180)) return;
    saveClientField(field, value);
  };

  const uploadSitePhotos = async (
    type: SitePhoto["photo_type"],
    files: FileList | null,
  ) => {
    if (!files?.length) return;
    setUploadingType(type);
    setNotice("");
    const supabase = createClient();
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("image/")) continue;
        const path = `clients/${id}/site/${type}/${crypto.randomUUID()}-${safeFileName(file.name)}`;
        const { error: uploadError } = await supabase.storage
          .from(BUCKET)
          .upload(path, file, { upsert: false, contentType: file.type });
        if (uploadError) throw uploadError;
        const { data: userData } = await supabase.auth.getUser();
        const { error: insertError } = await supabase
          .from("client_site_photos")
          .insert({
            client_id: id,
            photo_type: type,
            storage_path: path,
            caption: null,
            uploaded_by: userData.user?.email || null,
          });
        if (insertError) {
          await supabase.storage.from(BUCKET).remove([path]);
          throw insertError;
        }
      }
      await loadMedia();
      setNotice("Photo upload complete.");
    } catch (err) {
      setNotice(
        `Photo upload failed: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    } finally {
      setUploadingType(null);
    }
  };

  const deleteSitePhoto = async (photo: SitePhoto) => {
    setDeletingId(photo.id);
    const done = await adminDelete({
      kind: "site_photo",
      id: photo.id,
      title: "Delete this site photo?",
      message: "The photo is deleted for good.",
    });
    if (done) setSitePhotos((p) => p.filter((x) => x.id !== photo.id));
    setDeletingId(null);
  };

  const createRepair = async (e: FormEvent) => {
    e.preventDefault();
    if (!repairForm.problem_description.trim()) return;
    setRepairSaving(true);
    setNotice("");
    const supabase = createClient();
    try {
      const { data: repair, error: repairError } = await supabase
        .from("repair_records")
        .insert({
          client_id: id,
          technician: repairForm.technician.trim() || null,
          repair_date: repairForm.repair_date,
          problem_description: repairForm.problem_description.trim(),
          resolution: repairForm.resolution.trim() || null,
          status: repairForm.status,
        })
        .select("*")
        .single();
      if (repairError) throw repairError;
      const repairId = (repair as Repair).id;
      const { data: userData } = await supabase.auth.getUser();
      const uploadRepairPhotos = async (
        files: File[],
        type: "before" | "after",
      ) => {
        for (const file of files) {
          if (!file.type.startsWith("image/")) continue;
          const path = `clients/${id}/repairs/${repairId}/${type}/${crypto.randomUUID()}-${safeFileName(file.name)}`;
          const { error: uploadError } = await supabase.storage
            .from(BUCKET)
            .upload(path, file, { upsert: false, contentType: file.type });
          if (uploadError) throw uploadError;
          const { error: photoError } = await supabase
            .from("repair_photos")
            .insert({
              repair_id: repairId,
              photo_type: type,
              storage_path: path,
            });
          if (photoError) {
            await supabase.storage.from(BUCKET).remove([path]);
            throw photoError;
          }
        }
      };
      await uploadRepairPhotos(repairBefore, "before");
      await uploadRepairPhotos(repairAfter, "after");
      void userData;
      await loadMedia();
      setRepairForm({
        technician: "",
        repair_date: new Date().toISOString().slice(0, 10),
        problem_description: "",
        resolution: "",
        status: "Completed",
      });
      setRepairBefore([]);
      setRepairAfter([]);
      setShowRepairForm(false);
      setNotice("Repair record saved.");
    } catch (err) {
      setNotice(
        `Repair could not be saved: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    } finally {
      setRepairSaving(false);
    }
  };

  // A printable one-page report (the browser's print dialog can save it as PDF).
  const printJobReport = async (repair: Repair) => {
    if (!client) return;
    const supabase = createClient();
    // Costs are for staff who handle money; for everyone else this simply fails and is left out.
    const { data: costData, error: costError } = await supabase.rpc("account_repair_costs", {
      p_client: client.id,
    });
    const costs = costError
      ? null
      : ((costData || []) as (ReportCostLine & { repair_id: string | null })[]).filter(
          (line) => line.repair_id === repair.id,
        );
    const opened = openJobReport({
      customerName: client.customer_name || "Customer",
      accountId: client.account_id,
      address: client.area,
      jobType: repair.job_type ?? null,
      status: repair.status,
      technician: repair.technician,
      jobDate: formatDate(repair.repair_date),
      problem: repair.problem_description,
      resolution: repair.resolution,
      checklist: repair.checklist,
      acceptedAt: repair.accepted_at ?? null,
      arrivedAt: repair.arrived_at ?? null,
      completedAt: repair.completed_at ?? null,
      signedAt: repair.customer_signed_at ?? null,
      photos: repair.photos,
      costs,
    });
    if (!opened) setError("Allow pop-ups for this site to open the report.");
  };

  // A technician reported "Cannot be installed"; once it is possible, the admin reopens it.
  const reopenHeld = async (repair: Repair) => {
    if (!window.confirm("Reopen this installation? It goes back to the technicians' Open jobs and they get a notice.")) return;
    setDeletingId(repair.id);
    const { error: reopenError } = await createClient().rpc("reopen_held_job", { p_repair: repair.id });
    setDeletingId(null);
    if (reopenError) {
      setError(reopenError.message);
      return;
    }
    setRepairs((p) => p.map((x) => (x.id === repair.id ? { ...x, status: "Pending" } : x)));
  };

  const deleteRepair = async (repair: Repair) => {
    setDeletingId(repair.id);
    const done = await adminDelete({
      kind: "repair",
      id: repair.id,
      title: "Delete this repair record?",
      message: "The repair record and its photos are deleted for good.",
    });
    if (done) setRepairs((p) => p.filter((x) => x.id !== repair.id));
    setDeletingId(null);
  };

  // Remove this customer (admin, with the admin password). No bills or payments: deleted
  // for good. Otherwise hidden from lists with billing stopped, history kept, restorable.
  const removeCustomer = async () => {
    if (!client) return;
    const done = await adminDelete({
      kind: "customer",
      id: client.id,
      title: `Remove ${client.account_id ?? "this customer"}?`,
      message:
        "If this record has no bills or payments (for example a duplicate), it is deleted for good. Otherwise it is removed: hidden from lists, billing stops, and its history is kept so an admin can restore it. The registered email is freed so it can be used to sign up again (unless the same login has another active line).",
      confirmLabel: "Remove",
    });
    if (!done) return;
    if (done.emailFreed) window.alert(`${done.emailFreed} is free again. It can be used to sign up.`);
    if (done.result === "deleted") router.push("/clients");
    else window.location.reload();
  };
  const restoreCustomer = async () => {
    if (!client) return;
    const done = await adminDelete({
      kind: "restore_customer",
      id: client.id,
      title: `Restore ${client.account_id ?? "this customer"}?`,
      message: "The customer shows in lists again. Their status stays Terminated / Inactive until you change it. If their email was freed, it is given back unless someone signed up with it since.",
      confirmLabel: "Restore",
    });
    if (done?.loginBack === "email_taken")
      window.alert("Restored, but their old email is now used by another account. Set a new email for this customer under Email.");
    if (done) window.location.reload();
  };

  const totals = useMemo(
    () => ({
      billed: billing.reduce((s, b) => s + Number(b.amount_due || 0), 0),
      paid: payments.reduce((s, p) => s + Number(p.amount_paid || 0), 0),
    }),
    [billing, payments],
  );

  // Keep this memoized value before every conditional return.
  // Hooks must execute in the exact same order on every render, including
  // loading, error, and not-found renders.
  const technicianOptions = useMemo(() => {
    const values = new Set<string>();

    const addNames = (value?: string | null) => {
      if (!value) return;
      value
        .split(/[,;]+/)
        .map((name) => name.trim())
        .filter(Boolean)
        .forEach((name) => values.add(name));
    };

    addNames(client?.technicians);
    repairs.forEach((repair) => addNames(repair.technician));

    return Array.from(values).sort((a, b) => a.localeCompare(b));
  }, [client?.technicians, repairs]);

  if (loading)
    return (
      <main className="clientPage" aria-busy="true">
        <div className="pageShell" role="status" aria-label="Loading customer record">
          <div className="topbar">
            <span className="sk skLine" style={{ width: 120, margin: 0 }} />
            <span className="topbarMeta">
              <span className="pulseDot" />
              LOADING CUSTOMER RECORD
            </span>
          </div>

          <section className="heroCard">
            <div style={{ flex: 1, minWidth: 0 }}>
              <span className="sk skLine" style={{ width: 130, height: 9 }} />
              <span className="sk skLine skTitle" />
              <span className="sk skLine" style={{ width: "46%" }} />
            </div>
            <div className="heroStatus">
              <span className="sk skLine" style={{ width: 110, marginLeft: "auto" }} />
              <span className="sk skLine" style={{ width: 70, height: 8, marginLeft: "auto" }} />
            </div>
          </section>

          <section className="statsGrid">
            {[0, 1, 2, 3].map((item) => (
              <div className="stat" key={item}>
                <span className="sk skLine" style={{ width: 80, height: 8 }} />
                <span className="sk skLine skValue" />
                <span className="sk skLine" style={{ width: "55%", height: 8 }} />
              </div>
            ))}
          </section>

          <section className="contentGrid">
            {[0, 1].map((panel) => (
              <div className="panel" key={panel}>
                <div className="panelHeader">
                  <span className="sk skLine" style={{ width: 27, height: 27, margin: 0 }} />
                  <div style={{ flex: 1 }}>
                    <span className="sk skLine" style={{ width: "40%", height: 15 }} />
                    <span className="sk skLine" style={{ width: "62%", height: 9 }} />
                  </div>
                </div>
                <div className="skRow">
                  {[0, 1, 2, 3, 4, 5].map((cell) => (
                    <div className="skCell" key={cell}>
                      <span className="sk skLine" style={{ width: "38%", height: 8 }} />
                      <span className="sk skLine" style={{ width: "72%", height: 13 }} />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </section>
        </div>
        <style jsx>{styles}</style>
      </main>
    );

  if (error)
    return (
      <main className="statePage">
        <div className="stateCard">
          <b>Unable to load customer</b>
          <p>{error}</p>
          <Link href="/clients" className="button">
            Back to Customers
          </Link>
        </div>
        <style jsx>{styles}</style>
      </main>
    );

  // Hooks must run on every render in the exact same order.
  // Keep totals above the conditional return so loading/error/empty states
  // do not change the hook order.
  if (!client)
    return (
      <main className="statePage">
        <div className="stateCard">
          <b>Customer record not found</b>
          <p>The customer record is unavailable or no longer exists.</p>
          <Link href="/clients" className="button">
            Back to Customers
          </Link>
        </div>
        <style jsx>{styles}</style>
      </main>
    );
  const outstanding = Math.max(totals.billed - totals.paid, 0);

  const hasSavedCustomerCoordinates =
    client?.latitude != null && client?.longitude != null;
  const hasServiceAreaCoordinates =
    serviceAreaLocation != null &&
    Number.isFinite(serviceAreaLocation.latitude) &&
    Number.isFinite(serviceAreaLocation.longitude);
  const openStreetMapLink = hasSavedCustomerCoordinates
    ? `https://www.openstreetmap.org/?mlat=${client.latitude}&mlon=${client.longitude}#map=18/${client.latitude}/${client.longitude}`
    : hasServiceAreaCoordinates
      ? `https://www.openstreetmap.org/?mlat=${serviceAreaLocation.latitude}&mlon=${serviceAreaLocation.longitude}#map=16/${serviceAreaLocation.latitude}/${serviceAreaLocation.longitude}`
      : "";

  const customerDistanceKm =
    hasSavedCustomerCoordinates && hasServiceAreaCoordinates
      ? calculateDistanceKm(
          serviceAreaLocation!.latitude,
          serviceAreaLocation!.longitude,
          client.latitude!,
          client.longitude!,
        )
      : null;

  const health = getCustomerHealth({
    accountStatus: client.account_status,
    installationStatus: client.installation_status,
    outstanding,
    hasExactLocation: hasSavedCustomerCoordinates,
    repairCount: repairs.length,
  });

  const scrollToSection = (id: string) => {
    const target = SECTION_TAB[id];
    if (target) setTab(target);
    // wait one frame so the tab's content is on the page before scrolling to it
    requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  const copyCoordinates = async () => {
    if (!hasSavedCustomerCoordinates) return;
    try {
      await navigator.clipboard.writeText(
        `${client.latitude!.toFixed(6)}, ${client.longitude!.toFixed(6)}`,
      );
      setNotice("Customer coordinates copied to clipboard.");
    } catch {
      setNotice("Could not copy coordinates. Please copy them manually.");
    }
  };

  return (
    <ReadOnlyFields.Provider value={techOnly}>
    <main className="clientPage">
      <div className="ambient ambientOne" />
      <div className="ambient ambientTwo" />
      <div className="pageShell">
        <header className="topbar">
          <Link href="/clients" className="backLink">
            ← <span>Customers</span>
          </Link>
          <div className="topbarMeta">
            <span className="pulseDot" /> CUSTOMER RECORD{" "}
            <b>/{client.account_id || client.id.slice(0, 8)}</b>
          </div>
        </header>

        {notice && (
          <div className="notice" role="status">
            {notice}
            <button onClick={() => setNotice("")} aria-label="Dismiss">
              ×
            </button>
          </div>
        )}

        <section className="heroCard">
          <div>
            <div className="eyebrow">CUSTOMER OVERVIEW / SERVICE ACCOUNT</div>
            <h1>{client.customer_name}</h1>
            <p className="heroSub">
              Service account{" "}
              <strong>{client.account_id || "Unassigned"}</strong> ·{" "}
              {client.area || "Area not specified"}
            </p>
            <div className="quickActions">
              {client.mobile_number && (
                <>
                  <a className="quickAction" href={`tel:${client.mobile_number}`}>
                    <span>☎</span> Call
                  </a>
                  <a className="quickAction" href={`sms:${client.mobile_number}`}>
                    <span>✉</span> SMS
                  </a>
                </>
              )}
              <button className="quickAction" type="button" onClick={() => scrollToSection("location-section")}>
                <span>⌖</span> Location
              </button>
              <button className="quickAction" type="button" onClick={() => scrollToSection("photos-section")}>
                <span>▣</span> Photos
              </button>
              <button className="quickAction" type="button" onClick={() => scrollToSection("repairs-section")}>
                <span>⚒</span> Repair
              </button>
            </div>
          </div>
          <div className="heroStatus">
            <span
              className={`statusDot ${statusClass(client.account_status)}`}
            />
            <span>{client.account_status || "Unknown"}</span>
            <small>ACCOUNT STANDING</small>
            <div className={`healthBadge ${health.tone}`}>
              <i />
              {health.label}
            </div>
            <small className="healthReason">{health.reason}</small>
          </div>
        </section>

        <section className="statsGrid">
          <div className="stat">
            <span>SERVICE PLAN</span>
            <strong>{planLabel(client.plan_name) || "—"}</strong>
            <small>{client.plan_name ? `${planLabel(client.plan_name)} · ` : ""}Current subscription</small>
          </div>
          <div className="stat">
            <span>INSTALLATION</span>
            <strong className={statusClass(client.installation_status)}>
              {client.installation_status || "—"}
            </strong>
            <small>{formatDate(client.install_date)}</small>
          </div>
          {!techOnly && (<>
          <div className="stat">
            <span>TOTAL BILLED</span>
            <strong>{formatPeso(totals.billed)}</strong>
            <small>{billing.length} billing record{billing.length === 1 ? "" : "s"}</small>
          </div>
          <div className="stat">
            <span>OUTSTANDING</span>
            <strong className={outstanding > 0 ? "warnText" : "goodText"}>
              {formatPeso(outstanding)}
            </strong>
            <small>{outstanding > 0 ? "Balance requiring attention" : "Account is settled"}</small>
          </div>
          </>)}
          <div className="stat">
            <span>SITE PHOTOS</span>
            <strong>{sitePhotos.length}</strong>
            <small>{sitePhotos.length ? "Visual records available" : "Installation proof missing"}</small>
          </div>
          <div className="stat">
            <span>REPAIRS</span>
            <strong>{repairs.length}</strong>
            <small>{repairs.length ? "Service visits recorded" : "No repairs recorded"}</small>
          </div>
        </section>

        {client.removed_at && (
          <div className="notice" role="status">
            <span>
              Removed on {new Date(client.removed_at).toLocaleDateString()} by {client.removed_by ?? "an admin"}. Hidden from lists; billing stopped.
            </span>
            {isAdmin && (
              <button type="button" className="button" onClick={restoreCustomer}>
                Restore
              </button>
            )}
          </div>
        )}

        <LinesBox clientId={client.id} />

        <nav className="recordTabs" role="tablist" aria-label="Customer record sections">
          {(
            [
              ["details", "Details", 0],
              ["location", "Location", 0],
              ["field", "Photos & repairs", sitePhotos.length + repairs.length],
              ["materials", "Materials", 0],
              ["billing", "Billing", billing.length + payments.length],
              ["activity", "Activity", auditLogs.length],
              ["network", "Network", 0],
            ] as [ClientTab, string, number][]
          ).filter(([key]) => (!techOnly || key !== "billing") && (key !== "network" || isAdmin)).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`recordTab${tab === key ? " active" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
              {count > 0 && <i>{count}</i>}
            </button>
          ))}
        </nav>

        {tab === "network" && isAdmin && (
        <section className="panel tabPane">
          <div className="sectionHeader">
            <h2>Network line</h2>
          </div>
          <RouterLinePanel clientId={client.id} tenantId={client.tenant_id ?? null} />
        </section>
        )}

        {tab === "details" && (
        <section className="contentGrid tabPane">
          <article className="panel">
            <PanelHeader
              index="01"
              title="Customer Details"
              subtitle="Contact and service information"
            />
            <div className="detailGrid editableDetailGrid">
              <EditableField
                label="Customer Name"
                value={client.customer_name}
                saveStatus={fieldSaveStatus.customer_name}
                onChange={(value) => saveClientField("customer_name", value)}
              />
              <EditableField
                label="Account Reference"
                value={client.account_id}
                saveStatus={fieldSaveStatus.account_id}
                onChange={(value) => saveClientField("account_id", value)}
              />
              <EditableField
                label="Contact Number"
                value={client.mobile_number}
                inputMode="tel"
                saveStatus={fieldSaveStatus.mobile_number}
                onChange={(value) => saveClientField("mobile_number", value)}
              />
              {isAdmin ? (
                <EditableField
                  label="Email"
                  value={client.email ?? ""}
                  inputMode="email"
                  saveStatus={fieldSaveStatus.email}
                  onChange={(value) => saveClientField("email", value.trim().toLowerCase() || null)}
                />
              ) : (
                <ReadOnlyFields.Provider value={true}>
                  <EditableField label="Email" value={client.email ?? ""} onChange={() => {}} />
                </ReadOnlyFields.Provider>
              )}
              <EditableField
                label="Service Area"
                value={client.area}
                saveStatus={fieldSaveStatus.area}
                onChange={(value) => saveClientField("area", value)}
              />
              <PlanField
                current={client.plan_name}
                applied={appliedPlan}
                isAdmin={isAdmin}
                plans={planNames}
                saveStatus={fieldSaveStatus.plan_name}
                onSet={(value) => saveClientField("plan_name", value)}
              />
              <EditableField
                label="PPPoE Username"
                value={client.pppoe_name}
                saveStatus={fieldSaveStatus.pppoe_name}
                onChange={(value) => saveClientField("pppoe_name", value)}
              />
              <EditableField
                label="Installation Date"
                value={client.install_date}
                type="date"
                saveStatus={fieldSaveStatus.install_date}
                onChange={(value) => saveClientField("install_date", value || null)}
              />
              <EditableSelect
                label="Assigned Technicians"
                value={client.technicians}
                options={technicianOptions}
                saveStatus={fieldSaveStatus.technicians}
                onChange={(value) => saveClientField("technicians", value, "Assigned Technicians")}
              />
            </div>
          </article>

          <article className="panel">
            <PanelHeader
              index="02"
              title="Service Status"
              subtitle="Updated automatically from jobs, payments and bills"
            />
            <div className="controlStack">
              <StatusReadout label="Installation" readout={installationReadout(client.installation_status)} />
              <StatusReadout label="Billing standing" readout={standingReadout(client, billing)} />
              {!techOnly && <AdminReferrerBox clientId={client.id} tenantId={client.tenant_id ?? null} />}
              {isAdmin && !client.removed_at && (
                <div className="statusControl">
                  <div>
                    <span>Remove customer</span>
                    <small>For duplicates or customers who left. Needs the admin password.</small>
                  </div>
                  <button type="button" className="button" onClick={removeCustomer}>
                    Remove
                  </button>
                </div>
              )}
            </div>
          </article>
        </section>
        )}

        {tab === "location" && (
        <section id="location-section" className="panel locationPanel tabPane">
          <PanelHeader
            index="03"
            title="Service Location"
            subtitle="Click anywhere on the map to place the customer pin and update latitude / longitude"
          />

          <div className="locationTools">
            <div className="locationToolCard">
              <div className="toolIcon">◎</div>
              <div className="toolCopy">
                <b>Customer Service Area</b>
                <small>
                  Automatically geocoded from this customer&apos;s Service Area.
                  The admin&apos;s browser location is never used.
                </small>
                {serviceAreaLocation && (
                  <span className="locationDetected">
                    AREA FOUND · {serviceAreaLocation.formattedAddress}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="button secondary"
                onClick={() => void locateServiceArea()}
                disabled={locatingServiceArea || !client.area?.trim()}
              >
                {locatingServiceArea ? "Searching…" : "Refresh Area"}
              </button>
            </div>

            <div className="locationToolCard">
              <div className="toolIcon">⌖</div>
              <div className="toolCopy">
                <b>Exact Customer Coordinates</b>
                <small>
                  The map marker uses the latitude and longitude saved on this
                  customer&apos;s record, not the admin&apos;s current location.
                </small>
                {hasSavedCustomerCoordinates ? (
                  <>
                    <span className="locationDetected">
                      CUSTOMER PIN · {client.latitude?.toFixed(6)}, {client.longitude?.toFixed(6)}
                    </span>
                    {customerDistanceKm !== null && (
                      <span className="locationMetric">
                        {customerDistanceKm < 1
                          ? `${Math.round(customerDistanceKm * 1000)} m from service-area pin`
                          : `${customerDistanceKm.toFixed(2)} km from service-area pin`}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="locationPending">EXACT CUSTOMER PIN NOT SET</span>
                )}
              </div>
              {hasSavedCustomerCoordinates && (
                <button type="button" className="miniButton" onClick={() => void copyCoordinates()}>
                  Copy
                </button>
              )}
            </div>
          </div>

          <div className="locationLayout">
            <div className="mapFrame">
              {hasServiceAreaCoordinates || hasSavedCustomerCoordinates ? (
                <LeafletCustomerMap
                  serviceArea={serviceAreaLocation}
                  customerCoordinates={
                    hasSavedCustomerCoordinates
                      ? {
                          latitude: client.latitude!,
                          longitude: client.longitude!,
                        }
                      : null
                  }
                  customerName={client.customer_name}
                  onPinChange={requestLocationPinSave}
                />
              ) : (
                <div className="mapEmpty">
                  <span>⌖</span>
                  <b>{locatingServiceArea ? "Finding service area…" : "No location found"}</b>
                  <small>
                    The customer&apos;s Service Area is being used to locate the map.
                  </small>
                </div>
              )}
              {(hasServiceAreaCoordinates || hasSavedCustomerCoordinates) && (
                <div className="mapLegend">
                  <span><i className="legendArea" /> Service area</span>
                  {hasSavedCustomerCoordinates && <span><i className="legendCustomer" /> Exact customer</span>}
                </div>
              )}
              <div className="mapStatus">
                <span className="mapStatusDot" />
                {hasSavedCustomerCoordinates
                  ? "CUSTOMER AREA • EXACT CUSTOMER PIN"
                  : hasServiceAreaCoordinates
                    ? "CUSTOMER AREA • SERVICE AREA PIN"
                    : "CUSTOMER AREA • LOOKING UP"}
              </div>
              {openStreetMapLink && (
                <a
                  className="mapOpen"
                  href={openStreetMapLink}
                  target="_blank"
                  rel="noreferrer"
                >
                  OPEN IN OPENSTREETMAP ↗
                </a>
              )}
            </div>

            <form className="locationForm" onSubmit={(e) => e.preventDefault()}>
              <label>
                Service Area
                <input
                  value={client.area || ""}
                  onChange={(e) => saveClientField("area", e.target.value)}
                  placeholder="Barangay, town (e.g. Tagnanan, Mabini)"
                />
                <small className="fieldHint">
                  Barangay and town only: the map cannot find a purok. Keep the purok in the
                  customer&apos;s address, and click the map for the exact pin.
                </small>
              </label>

              <label>
                Map Location Reference
                <input
                  value={locationForm.map_location}
                  onChange={(e) => updateLocationField("map_location", e.target.value)}
                  placeholder="Address or map reference"
                />
              </label>

              <div className="coordGrid">
                <label>
                  Latitude
                  <input
                    inputMode="decimal"
                    value={locationForm.latitude}
                    onChange={(e) => updateLocationField("latitude", e.target.value)}
                    placeholder="e.g. 7.1907"
                  />
                </label>
                <label>
                  Longitude
                  <input
                    inputMode="decimal"
                    value={locationForm.longitude}
                    onChange={(e) => updateLocationField("longitude", e.target.value)}
                    placeholder="e.g. 125.4553"
                  />
                </label>
              </div>

              <div className="locationHint">
                <span>✓</span>
                <div>
                  <b>Location privacy</b>
                  <small>
                    No browser location permission is required. Click the map to place
                    the exact customer pin; latitude and longitude are saved together.
                  </small>
                </div>
              </div>
              <div className="autosaveNote">
                <span>●</span> Changes are prepared automatically, then confirmed before Supabase saves them.
              </div>
            </form>
          </div>
        </section>
        )}

        {tab === "field" && (
        <div className="tabPane">
        <section id="photos-section" className="panel">
          <PanelHeader
            index="04"
            title="Installation & Site Photos"
            subtitle="Keep visual proof of the customer premises and network installation"
          />
          <div className="photoTypeGrid">
            {PHOTO_TYPES.map((type) => {
              const photos = sitePhotos.filter(
                (p) => p.photo_type === type.key,
              );
              return (
                <div className="photoGroup" key={type.key}>
                  <div className="photoGroupHead">
                    <div>
                      <b>{type.title}</b>
                      <small>{type.description}</small>
                    </div>
                    <span>{photos.length}</span>
                  </div>
                  <div className="photoGrid">
                    {photos.map((photo) => (
                      <figure className="photoCard" key={photo.id}>
                        <button
                          type="button"
                          className="photoOpen"
                          onClick={() =>
                            openLightbox({
                              url: photo.url,
                              alt: photo.caption || type.title,
                              title: type.title,
                              date: formatDate(photo.created_at),
                            })
                          }
                          aria-label={`Open ${type.title} photo`}
                        >
                          {photo.url ? (
                            <img
                              src={photo.url}
                              alt={photo.caption || type.title}
                            />
                          ) : (
                            <div className="photoBroken">No preview</div>
                          )}
                        </button>
                        <button
                          className="photoDelete"
                          onClick={() => deleteSitePhoto(photo)}
                          disabled={deletingId === photo.id}
                          aria-label="Delete photo"
                        >
                          {deletingId === photo.id ? "…" : "×"}
                        </button>
                        <figcaption>{formatDate(photo.created_at)}</figcaption>
                      </figure>
                    ))}
                    <label className="uploadTile">
                      <input
                        type="file"
                        accept="image/*"
                        multiple
                        onChange={(e) =>
                          uploadSitePhotos(type.key, e.target.files)
                        }
                        disabled={uploadingType === type.key}
                      />
                      <span>＋</span>
                      <b>
                        {uploadingType === type.key
                          ? "Uploading…"
                          : "Add photos"}
                      </b>
                      <small>JPG, PNG, WEBP</small>
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section id="repairs-section" className="panel">
          <div className="sectionHeader">
            <PanelHeader
              index="05"
              title="Repair & Maintenance"
              subtitle="Document service visits, issues and before/after evidence"
            />
            <button
              className="button primary"
              onClick={() => setShowRepairForm((v) => !v)}
            >
              {showRepairForm ? "Close Form" : "+ Record Repair"}
            </button>
          </div>
          {showRepairForm && (
            <form className="repairForm" onSubmit={createRepair}>
              <div className="repairFormGrid">
                <label>
                  Technician
                  <select
                    value={repairForm.technician}
                    onChange={(e) =>
                      setRepairForm({
                        ...repairForm,
                        technician: e.target.value,
                      })
                    }
                  >
                    <option value="">Select technician</option>
                    {technicianOptions.map((technician) => (
                      <option key={technician} value={technician}>
                        {technician}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Service Date
                  <input
                    type="date"
                    value={repairForm.repair_date}
                    onChange={(e) =>
                      setRepairForm({
                        ...repairForm,
                        repair_date: e.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Status
                  <select
                    value={repairForm.status}
                    onChange={(e) =>
                      setRepairForm({ ...repairForm, status: e.target.value })
                    }
                  >
                    <option>Completed</option>
                    <option>In Progress</option>
                    <option>Pending</option>
                    <option>Cancelled</option>
                  </select>
                </label>
              </div>
              <label>
                Issue / Problem
                <textarea
                  required
                  value={repairForm.problem_description}
                  onChange={(e) =>
                    setRepairForm({
                      ...repairForm,
                      problem_description: e.target.value,
                    })
                  }
                  placeholder="What problem was reported or found?"
                />
              </label>
              <label>
                Resolution / Work Performed
                <textarea
                  value={repairForm.resolution}
                  onChange={(e) =>
                    setRepairForm({ ...repairForm, resolution: e.target.value })
                  }
                  placeholder="What was repaired, replaced or adjusted?"
                />
              </label>
              <div className="repairUploads">
                <FilePicker
                  title="Before photos"
                  files={repairBefore}
                  setFiles={setRepairBefore}
                />
                <FilePicker
                  title="After photos"
                  files={repairAfter}
                  setFiles={setRepairAfter}
                />
              </div>
              <button className="button primary" disabled={repairSaving}>
                {repairSaving ? "Saving repair…" : "Save Repair Record"}
              </button>
            </form>
          )}
          <div className="repairList">
            {!repairs.length && !showRepairForm && (
              <EmptyState
                icon="✓"
                title="No repair records yet"
                text="Use Record Repair to document the next service visit."
              />
            )}
            {repairs.map((repair) => (
              <article className="repairCard" key={repair.id}>
                <div className="repairHead">
                  <div>
                    <span className={`tag ${statusClass(repair.status)}`}>
                      {repair.status}
                    </span>
                    <h3>{repair.problem_description}</h3>
                    <small>
                      {formatDate(repair.repair_date)} ·{" "}
                      {repair.technician || "Technician not recorded"}
                    </small>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    {/^on hold$/i.test(repair.status) && (
                      <button
                        className="iconButton"
                        title="Installing is possible now: send this job back to the technicians' Open jobs"
                        disabled={deletingId === repair.id}
                        onClick={() => void reopenHeld(repair)}
                      >
                        Reopen
                      </button>
                    )}
                    <button className="iconButton" onClick={() => void printJobReport(repair)}>
                      Job report (PDF)
                    </button>
                    <button
                      className="iconButton"
                      onClick={() => deleteRepair(repair)}
                      disabled={deletingId === repair.id}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                {/^on hold$/i.test(repair.status) && repair.hold_reason && (
                  <div className="resolution">
                    <span>CANNOT BE INSTALLED YET{repair.held_at ? ` · ${formatDate(repair.held_at)}` : ""}</span>
                    <p>{repair.hold_reason}</p>
                  </div>
                )}
                {repair.resolution && (
                  <div className="resolution">
                    <span>RESOLUTION</span>
                    <p>{repair.resolution}</p>
                  </div>
                )}
                <div className="evidenceGrid">
                  {(["before", "after", "signature"] as const).map((kind) => {
                    const shots = repair.photos.filter((p) => p.photo_type === kind);
                    const label = kind === "before" ? "Before" : kind === "after" ? "After" : "Customer signature";
                    return (
                      <div className="evidenceCol" key={kind}>
                        <span className="evidenceLabel">{label}</span>
                        {shots.length ? (
                          <div className="repairPhotoStrip">
                            {shots.map((photo) => (
                              <button
                                type="button"
                                key={photo.id}
                                className={kind === "signature" ? "repairPhoto signatureShot" : "repairPhoto"}
                                onClick={() =>
                                  openLightbox({
                                    url: photo.url,
                                    alt: `${label} for this job`,
                                    title: label,
                                    date: formatDate(photo.created_at),
                                  })
                                }
                                aria-label={`Open the ${label.toLowerCase()}`}
                              >
                                <img src={photo.url} alt={`${label} for this job`} />
                              </button>
                            ))}
                          </div>
                        ) : (
                          <small className={/(complete|resolved|done|fixed)/i.test(repair.status) ? "evidenceMissing" : "evidenceWaiting"}>
                            {/(complete|resolved|done|fixed)/i.test(repair.status) ? "Missing" : "Not yet"}
                          </small>
                        )}
                        {kind === "signature" && shots.length > 0 && (
                          <small className="evidenceNote">
                            {repair.customer_signed_at
                              ? `Signed in the customer's app, ${formatDate(repair.customer_signed_at)}`
                              : `Signed on the technician's phone, ${formatDate(shots[0].created_at)}`}
                          </small>
                        )}
                      </div>
                    );
                  })}
                </div>
                {(repair.arrived_at || repair.completed_at) && (
                  <small className="evidenceNote">
                    {repair.arrived_at ? `Arrived ${new Date(repair.arrived_at).toLocaleString()}` : ""}
                    {repair.arrived_at && repair.completed_at ? " · " : ""}
                    {repair.completed_at ? `Finished ${new Date(repair.completed_at).toLocaleString()}` : ""}
                  </small>
                )}
              </article>
            ))}
          </div>
        </section>
        </div>
        )}

        {tab === "materials" && (
          <div className="tabPane">
            <ClientMaterials clientId={id} />
          </div>
        )}

        {tab === "billing" && !techOnly && (
        <section className="contentGrid lowerGrid tabPane">
          <article className="panel tablePanel">
            <PanelHeader
              index="06"
              title="Billing & Charges"
              subtitle="Account billing history"
            />
            <DataTable
              headers={[
                "Bill ID",
                "Type",
                "Bill Date",
                "Due Date",
                "Amount",
                "Status",
              ]}
              rows={billing.map((b) => [
                b.bill_id,
                b.bill_type,
                formatDate(b.bill_date),
                formatDate(b.due_date),
                formatPeso(b.amount_due),
                b.status,
              ])}
              empty="No billing records yet."
            />
          </article>
          <article className="panel tablePanel">
            <PanelHeader
              index="07"
              title="Payments"
              subtitle="Recorded payments"
            />
            <DataTable
              headers={["Receipt", "Bill", "Date", "Method", "Paid"]}
              rows={payments.map((p) => [
                p.receipt_number,
                p.billing?.bill_id || "—",
                formatDate(p.payment_date),
                p.payment_method,
                formatPeso(p.amount_paid),
              ])}
              empty="No payment records yet."
            />
          </article>
        </section>
        )}

        {tab === "activity" && (
        <section className="panel auditPanel tabPane">
          <PanelHeader
            index="08"
            title="Activity Log"
            subtitle="Recent changes to this customer record"
          />
          {!auditLogs.length ? (
            <EmptyState
              icon="◌"
              title="No activity recorded"
              text="Changes will appear here when audit records are created."
            />
          ) : (
            <div className="auditList">
              {auditLogs.map((log) => (
                <div className="auditRow" key={log.id}>
                  <span className="auditLine" />
                  <div>
                    <b>{log.field_name || "Record updated"}</b>
                    <p>
                      {log.old_value || "—"} <span>→</span>{" "}
                      {log.new_value || "—"}
                    </p>
                  </div>
                  <time>
                    {formatDate(log.changed_at)}
                    <small>
                      Changed by: {log.changed_by_email || "System"}
                    </small>
                  </time>
                </div>
              ))}
            </div>
          )}
        </section>
        )}
        {pendingChange && (
          <div className="confirmOverlay" role="presentation">
            <div
              className="confirmModal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="confirm-save-title"
            >
              <div className="confirmIcon">✓</div>
              <span className="confirmEyebrow">CONFIRM CHANGE</span>
              <h2 id="confirm-save-title">Are you sure you want to save?</h2>
              <p>
                You changed <strong>{pendingChange.label}</strong>. The new value
                will be saved to this customer&apos;s Database record.
              </p>
              <div className="confirmValues">
                <div>
                  <small>BEFORE</small>
                  <span>{String(pendingChange.oldValue ?? "—")}</span>
                </div>
                <div className="confirmArrow">→</div>
                <div>
                  <small>NEW VALUE</small>
                  <span>{String(pendingChange.newValue ?? "—")}</span>
                </div>
              </div>
              <div className="confirmActions">
                <button
                  type="button"
                  className="button secondary"
                  onClick={cancelPendingChange}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => void confirmPendingChange()}
                >
                  Yes, Save Change
                </button>
              </div>
            </div>
          </div>
        )}

        {pendingLocation && (
          <div className="confirmOverlay" role="presentation">
            <div
              className="confirmModal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="confirm-location-title"
            >
              <div className="confirmIcon">⌖</div>
              <span className="confirmEyebrow">CONFIRM MAP PIN</span>
              <h2 id="confirm-location-title">Save this customer location?</h2>
              <p>
                The customer pin will move to the selected point and both
                latitude and longitude will be updated together.
              </p>
              <div className="confirmValues">
                <div>
                  <small>LATITUDE</small>
                  <span>{pendingLocation.latitude.toFixed(6)}</span>
                </div>
                <div>
                  <small>LONGITUDE</small>
                  <span>{pendingLocation.longitude.toFixed(6)}</span>
                </div>
              </div>
              <div className="confirmActions">
                <button
                  type="button"
                  className="button secondary"
                  onClick={cancelPendingLocation}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => void confirmPendingLocation()}
                >
                  Yes, Save Location
                </button>
              </div>
            </div>
          </div>
        )}

        {lightboxPhoto && (
          <div
            className="lightbox"
            role="dialog"
            aria-modal="true"
            aria-label="Photo preview"
            onClick={() => {
              setLightboxPhoto(null);
              setLightboxZoom(1);
            }}
          >
            <div className="lightboxPanel" onClick={(e) => e.stopPropagation()}>
              <div className="lightboxToolbar">
                <div className="lightboxTitle">
                  <b>{lightboxPhoto.title}</b>
                  <span>{lightboxPhoto.date}</span>
                </div>
                <div className="lightboxControls" aria-label="Photo zoom controls">
                  <button
                    type="button"
                    onClick={() => changeLightboxZoom(-0.25)}
                    disabled={lightboxZoom <= 1}
                    aria-label="Zoom out"
                  >−</button>
                  <span>{Math.round(lightboxZoom * 100)}%</span>
                  <button
                    type="button"
                    onClick={() => changeLightboxZoom(0.25)}
                    disabled={lightboxZoom >= 4}
                    aria-label="Zoom in"
                  >+</button>
                  <button
                    type="button"
                    onClick={() => setLightboxZoom(1)}
                    disabled={lightboxZoom === 1}
                    aria-label="Reset zoom"
                  >Reset</button>
                  <button
                    type="button"
                    className="lightboxClose"
                    onClick={() => {
                      setLightboxPhoto(null);
                      setLightboxZoom(1);
                    }}
                    aria-label="Close photo preview"
                  >×</button>
                </div>
              </div>
              <div
                className="lightboxViewport"
                onWheel={(e) => {
                  e.preventDefault();
                  changeLightboxZoom(e.deltaY < 0 ? 0.2 : -0.2);
                }}
              >
                <img
                  src={lightboxPhoto.url}
                  alt={lightboxPhoto.alt}
                  style={{ transform: `scale(${lightboxZoom})` }}
                />
              </div>
            </div>
          </div>
        )}

        <footer className="footer">
          <span>{businessName.toUpperCase()} / CUSTOMER OPERATIONS</span>
          <span>PRIVATE SERVICE RECORD</span>
        </footer>
      </div>
      <style jsx>{styles}</style>
    </main>
    </ReadOnlyFields.Provider>
  );
}


function LeafletCustomerMap({
  serviceArea,
  customerCoordinates,
  customerName,
  onPinChange,
}: {
  serviceArea: {
    latitude: number;
    longitude: number;
    formattedAddress: string;
  } | null;
  customerCoordinates: { latitude: number; longitude: number } | null;
  customerName: string;
  onPinChange: (latitude: number, longitude: number) => void;
}) {
  const mapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    let map: LeafletRuntime = null;
    let leaflet: LeafletRuntime = null;

    const loadLeaflet = async () => {
      if (!mapRef.current || (!serviceArea && !customerCoordinates)) return;

      try {
        if (!document.querySelector('link[data-leaflet-css="customer-map"]')) {
          const css = document.createElement("link");
          css.rel = "stylesheet";
          css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
          css.dataset.leafletCss = "customer-map";
          document.head.appendChild(css);
        }

        const existing = (window as unknown as { L?: LeafletRuntime }).L;
        if (existing) {
          leaflet = existing;
        } else {
          await new Promise<void>((resolve, reject) => {
            const existingScript = document.querySelector<HTMLScriptElement>(
              'script[data-leaflet="customer-map"]',
            );

            if (existingScript) {
              existingScript.addEventListener("load", () => resolve(), { once: true });
              existingScript.addEventListener("error", () => reject(new Error("Leaflet failed to load.")), { once: true });
              return;
            }

            const script = document.createElement("script");
            script.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
            script.async = true;
            script.dataset.leaflet = "customer-map";
            script.onload = () => resolve();
            script.onerror = () => reject(new Error("Leaflet failed to load."));
            document.body.appendChild(script);
          });

          leaflet = (window as unknown as { L?: LeafletRuntime }).L;
        }

        if (cancelled || !mapRef.current || !leaflet) return;

        const servicePoint = serviceArea
          ? leaflet.latLng(serviceArea.latitude, serviceArea.longitude)
          : null;
        const customerPoint = customerCoordinates
          ? leaflet.latLng(customerCoordinates.latitude, customerCoordinates.longitude)
          : null;
        const center = servicePoint || customerPoint;

        map = leaflet.map(mapRef.current, {
          zoomControl: true,
          attributionControl: true,
          scrollWheelZoom: true,
        });

        map.setView(center, customerPoint ? 16 : 14);

        leaflet
          .tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap contributors</a>',
          })
          .addTo(map);

        map.on("click", (event: { latlng: { lat: number; lng: number } }) => {
          const latitude = Number(event.latlng.lat.toFixed(6));
          const longitude = Number(event.latlng.lng.toFixed(6));
          onPinChange(latitude, longitude);
        });

        const areaIcon = leaflet.divIcon({
          className: "customerMapMarkerWrap",
          html: '<div class="customerMapMarker areaMarker"><span class="markerText">A</span></div>',
          iconSize: [34, 34],
          iconAnchor: [17, 17],
        });
        const customerIcon = leaflet.divIcon({
          className: "customerMapMarkerWrap",
          html: '<div class="customerMapMarker customerMarker"><span class="markerText">C</span></div>',
          iconSize: [38, 38],
          iconAnchor: [19, 19],
        });

        const points: LeafletRuntime[] = [];

        if (servicePoint) {
          points.push(servicePoint);
          leaflet
            .marker(servicePoint, { icon: areaIcon, title: "Customer Service Area" })
            .addTo(map)
            .bindPopup(
              `<strong>Customer Service Area</strong><br/><span>${escapeHtml(serviceArea?.formattedAddress || "Service area")}</span>`,
            );
        }

        if (customerPoint) {
          points.push(customerPoint);
          leaflet
            .marker(customerPoint, { icon: customerIcon, title: `Exact location: ${customerName}` })
            .addTo(map)
            .bindPopup(
              `<strong>${escapeHtml(customerName)}</strong><br/><span>Exact saved customer coordinates</span><br/><small>${customerCoordinates?.latitude.toFixed(6)}, ${customerCoordinates?.longitude.toFixed(6)}</small>`,
            );
        }

        if (points.length > 1) {
          map.fitBounds(leaflet.latLngBounds(points), { padding: [45, 45], maxZoom: 16 });
        }

        setTimeout(() => map?.invalidateSize(), 50);
      } catch (err) {
        console.error("Leaflet map failed to load:", err);
      }
    };

    void loadLeaflet();

    return () => {
      cancelled = true;
      if (map) {
        map.remove();
        map = null;
      }
    };
  }, [serviceArea, customerCoordinates, customerName, onPinChange]);

  return (
    <div
      ref={mapRef}
      className="customerLeafletMap"
      aria-label={`OpenStreetMap map for ${customerName}`}
    />
  );
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function PanelHeader({
  index,
  title,
  subtitle,
}: {
  index: string;
  title: string;
  subtitle: string;
}) {
  return (
    <div className="panelHeader">
      <div className="panelIndex">{index}</div>
      <div>
        <h2>{title}</h2>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}
// Technicians may only change installation status and location (the database
// enforces this), so for them the detail fields are shown read-only.
const ReadOnlyFields = createContext(false);

// Service Plan is read-only: it is set automatically from the customer's application
// when the installation is completed (installation_job_done). Show the selected
// application plan while it is pending; an admin can override it.
function PlanField({
  current,
  applied,
  isAdmin,
  plans,
  saveStatus,
  onSet,
}: {
  current?: string | null;
  applied?: string | null;
  isAdmin: boolean;
  plans: string[];
  saveStatus?: SaveStatus;
  onSet: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const options = Array.from(new Set([...(current ? [current] : []), ...(applied ? [applied] : []), ...plans]));
  return (
    <label className="editableField">
      <span>Service Plan</span>
      <div className="editableInputWrap">
        {editing ? (
          <select
            autoFocus
            value={current || applied || ""}
            onChange={(e) => {
              if (e.target.value) onSet(e.target.value);
              setEditing(false);
            }}
            onBlur={() => setEditing(false)}
            aria-label="Service Plan"
          >
            <option value="">Select plan…</option>
            {options.map((p) => (
              <option key={p} value={p}>
                {planLabel(p)}
              </option>
            ))}
          </select>
        ) : (
          <input
            value={current ? planLabel(current) : applied ? `Applied for ${planLabel(applied)}` : ""}
            placeholder="No plan selected in the app yet"
            aria-label="Service Plan"
            readOnly
          />
        )}
        {saveStatus && saveStatus !== "idle" && (
          <em className={saveStatus}>
            {saveStatus === "saving" ? "Saving…" : saveStatus === "saved" ? "Saved" : "Failed"}
          </em>
        )}
      </div>
      <small>
        {current
          ? "Set automatically from the customer’s application when the installation was completed."
          : applied
            ? `Applies ${planLabel(applied)} automatically when the installation is completed.`
            : "The customer selects this in the app; it applies when the installation is completed."}
        {isAdmin && !editing && (
          <>
            {" · "}
            <button
              type="button"
              onClick={() => setEditing(true)}
              style={{
                background: "none",
                border: 0,
                padding: 0,
                font: "inherit",
                color: "inherit",
                textDecoration: "underline",
                cursor: "pointer",
              }}
            >
              {current ? "Change plan (admin)" : "Set plan (admin)"}
            </button>
          </>
        )}
      </small>
    </label>
  );
}

function EditableField({
  label,
  value,
  type = "text",
  inputMode,
  saveStatus,
  onChange,
}: {
  label: string;
  value?: string | null;
  type?: "text" | "date";
  inputMode?: InputHTMLAttributes<HTMLInputElement>["inputMode"];
  saveStatus?: SaveStatus;
  onChange: (value: string) => void;
}) {
  const readOnly = useContext(ReadOnlyFields);
  return (
    <label className="editableField">
      <span>{label}</span>
      <div className="editableInputWrap">
        <input
          type={type}
          inputMode={inputMode}
          value={value || ""}
          onChange={(e) => onChange(e.target.value)}
          placeholder={readOnly ? "—" : `Enter ${label.toLowerCase()}`}
          aria-label={label}
          readOnly={readOnly}
        />
        {saveStatus && saveStatus !== "idle" && (
          <em className={saveStatus}>
            {saveStatus === "saving"
              ? "Saving…"
              : saveStatus === "saved"
                ? "Saved"
                : "Failed"}
          </em>
        )}
      </div>
      <small>{readOnly ? "Only an admin can change this" : "Autosaves after confirmation"}</small>
    </label>
  );
}

function EditableSelect({
  label,
  value,
  options,
  saveStatus,
  onChange,
}: {
  label: string;
  value?: string | null;
  options: string[];
  saveStatus?: SaveStatus;
  onChange: (value: string) => void;
}) {
  const readOnly = useContext(ReadOnlyFields);
  return (
    <label className="editableField">
      <span>{label}</span>
      <div className="editableInputWrap">
        <select
          value={value || ""}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          disabled={readOnly}
        >
          <option value="">Select {label.toLowerCase()}</option>
          {value && !options.includes(value) && (
            <option value={value}>{value}</option>
          )}
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
        {saveStatus && saveStatus !== "idle" && (
          <em className={saveStatus}>
            {saveStatus === "saving"
              ? "Saving…"
              : saveStatus === "saved"
                ? "Saved"
                : "Failed"}
          </em>
        )}
      </div>
      <small>{readOnly ? "Only an admin can change this" : "Autosaves after confirmation"}</small>
    </label>
  );
}

function StatusReadout({ label, readout }: { label: string; readout: Readout }) {
  return (
    <div className="statusControl">
      <div>
        <span>{label}</span>
        <small>{readout.note}</small>
      </div>
      <div className="statusRight">
        <strong className={readout.tone}>{readout.value}</strong>
      </div>
    </div>
  );
}
function EmptyState({
  icon,
  title,
  text,
}: {
  icon: string;
  title: string;
  text: string;
}) {
  return (
    <div className="empty">
      <span>{icon}</span>
      <div>
        <b>{title}</b>
        <small>{text}</small>
      </div>
    </div>
  );
}
function FilePicker({
  title,
  files,
  setFiles,
}: {
  title: string;
  files: File[];
  setFiles: (files: File[]) => void;
}) {
  const onChange = (e: ChangeEvent<HTMLInputElement>) =>
    setFiles(Array.from(e.target.files || []));
  return (
    <label className="filePicker">
      <input type="file" accept="image/*" multiple onChange={onChange} />
      <span>＋</span>
      <div>
        <b>{title}</b>
        <small>
          {files.length ? `${files.length} selected` : "Select images"}
        </small>
      </div>
    </label>
  );
}
function DataTable({
  headers,
  rows,
  empty,
}: {
  headers: string[];
  rows: string[][];
  empty: string;
}) {
  return (
    <div className="tableWrap">
      <table>
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {!rows.length ? (
            <tr>
              <td colSpan={headers.length} className="tableEmpty">
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

function calculateDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
) {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) ** 2;
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getCustomerHealth({
  accountStatus,
  installationStatus,
  outstanding,
  hasExactLocation,
  repairCount,
}: {
  accountStatus?: string | null;
  installationStatus?: string | null;
  outstanding: number;
  hasExactLocation: boolean;
  repairCount: number;
}) {
  const account = (accountStatus || "").toLowerCase();
  const installation = (installationStatus || "").toLowerCase();

  if (account === "overdue" || installation === "terminated") {
    return {
      label: "ACTION REQUIRED",
      tone: "bad",
      reason: "Account or service status needs attention",
    };
  }

  if (outstanding > 0 || !hasExactLocation) {
    return {
      label: "ATTENTION",
      tone: "warn",
      reason: outstanding > 0
        ? "Outstanding balance is present"
        : "Exact customer location is not saved",
    };
  }

  if (installation === "completed" && account === "paid") {
    return {
      label: "HEALTHY",
      tone: "good",
      reason: repairCount ? `${repairCount} service visit${repairCount === 1 ? "" : "s"} recorded` : "Account and installation are in good standing",
    };
  }

  return {
    label: "MONITOR",
    tone: "warn",
    reason: "Review the customer record when convenient",
  };
}

const styles = `
:global(*){box-sizing:border-box}:global(body){margin:0;background:#02070b;color:#e9f7fa;font-family:var(--font-geist-sans),ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}:global(a){color:inherit}.clientPage{min-height:100vh;position:relative;overflow:hidden;background:radial-gradient(circle at 80% 8%,rgba(45,210,235,.08),transparent 26%),radial-gradient(circle at 10% 45%,rgba(104,76,220,.06),transparent 25%),#02070b}.pageShell{position:relative;z-index:2;width:min(1440px,calc(100% - 48px));margin:auto;padding:24px 0 70px}.ambient{position:fixed;width:480px;height:480px;border-radius:50%;filter:blur(100px);pointer-events:none;opacity:.16}.ambientOne{right:-250px;top:180px;background:#1ecfe8}.ambientTwo{left:-280px;bottom:-160px;background:#725cff}.topbar{height:52px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(130,220,235,.09);margin-bottom:20px}.backLink{font-size:12px;text-decoration:none;color:#9bc0c8;letter-spacing:.08em;text-transform:uppercase}.backLink:hover{color:#fff}.topbarMeta{font-size:9px;letter-spacing:.18em;color: #66868f}.topbarMeta b{color:#a7dbe2}.pulseDot,.statusDot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#50e2bb;box-shadow:0 0 14px rgba(80,226,187,.6);margin-right:8px}.heroCard,.panel,.stat{border:1px solid rgba(123,219,233,.11);background:linear-gradient(145deg,rgba(9,25,31,.86),rgba(4,12,17,.86));box-shadow:0 18px 60px rgba(0,0,0,.18);backdrop-filter:blur(12px)}.heroCard{padding:34px 38px;display:flex;justify-content:space-between;gap:24px;align-items:flex-end;border-radius:18px;position:relative;overflow:hidden}.heroCard:after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 35%,rgba(62,224,245,.055),transparent 75%);pointer-events:none}.eyebrow,.panelIndex,.stat span,.photoGroupHead span,.resolution>span{font-size:9px;letter-spacing:.18em;color:#5f929b;font-weight:800}.heroCard h1{font-size:clamp(38px,5vw,68px);letter-spacing:-.055em;line-height:.95;margin:12px 0 10px}.heroSub{margin:0;color:#71949c;font-size:13px}.heroSub strong{color:#c4edf2}.heroStatus{text-align:right;min-width:130px;position:relative;z-index:1}.heroStatus span:not(.statusDot){font-weight:700;font-size:14px}.heroStatus small{display:block;color: #64868d;font-size: 9px;letter-spacing:.14em;margin-top:6px}.good{color:#59e0b4!important}.bad{color:#ff7777!important}.warn{color:#ffc96b!important}.statsGrid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:12px 0}.stat{border-radius:13px;padding:20px}.stat strong{display:block;font-size:21px;margin:8px 0 4px;color:#eafcff}.stat small{color: #6a878d;font-size:10px}.warnText{color:#ffc96b!important}.goodText{color:#59e0b4!important}.contentGrid{display:grid;grid-template-columns:1.1fr .9fr;gap:12px;margin:12px 0}.panel{border-radius:16px;padding:25px;margin:12px 0}.contentGrid>.panel,.lowerGrid>.panel{margin:0}.panelHeader{display:flex;gap:13px;align-items:flex-start;margin-bottom:22px}.panelIndex{width:27px;height:27px;display:grid;place-items:center;border:1px solid rgba(83,220,237,.16);border-radius:7px;color:#63c5d2}.panelHeader h2{margin:1px 0 4px;font-size:17px;letter-spacing:-.02em}.panelHeader p{margin:0;color: #6a878d;font-size:11px}.detailGrid{display:grid;grid-template-columns:1fr 1fr;gap:0 28px}.detail{padding:13px 0;border-bottom:1px solid rgba(120,210,225,.07)}.detail span{display:block;color: #66878d;font-size:9px;text-transform:uppercase;letter-spacing:.12em;margin-bottom:6px}.detail b{font-size:13px;color:#cde8eb;font-weight:600;word-break:break-word}.editableDetailGrid{gap:12px 16px}.editableField{display:block;padding:0 0 12px;border-bottom:1px solid rgba(120,210,225,.07);color: #66878d;font-size:9px;text-transform:uppercase;letter-spacing:.12em;font-weight:800}.editableField>span{display:block;margin-bottom:7px}.editableInputWrap{position:relative}.editableField input,.editableField select{width:100%;background:#071218;border:1px solid rgba(120,220,235,.13);color:#d9f3f5;border-radius:8px;padding:11px 72px 11px 11px;outline:none;font:inherit;font-size:12px;letter-spacing:0;text-transform:none}.editableField input:focus,.editableField select:focus{border-color:rgba(77,222,241,.45);box-shadow:0 0 0 3px rgba(77,222,241,.05)}.editableField small{display:block;margin-top:5px;color: #69868c;font-size: 9px;text-transform:none;letter-spacing:.03em;font-weight:500}.editableField em{position:absolute;right:9px;top:50%;transform:translateY(-50%);font-style:normal;font-size: 9px;letter-spacing:.04em;text-transform:uppercase}.editableField em.saving{color:#ffc96b}.editableField em.saved{color:#59e0b4}.editableField em.error{color:#ff7777}.autosaveNote{padding:10px 12px;border:1px solid rgba(89,224,180,.1);border-radius:9px;background:rgba(89,224,180,.025);color: #67868b;font-size:9px}.autosaveNote span{color:#59e0b4;margin-right:6px}.controlStack{display:flex;flex-direction:column;gap:12px}.statusControl{display:flex;justify-content:space-between;gap:15px;align-items:center;padding:15px;border:1px solid rgba(116,210,224,.08);border-radius:10px;background:rgba(0,0,0,.12)}.statusControl span{display:block;font-size:12px;font-weight:700}.statusControl small{display:block;color: #66868c;font-size:9px;margin-top:4px}.statusRight{display:flex;align-items:center;gap:9px}.statusControl select,.locationForm input,.repairForm input,.repairForm textarea,.repairForm select,.editableField select{background:#071218;border:1px solid rgba(120,220,235,.13);color:#d9f3f5;border-radius:8px;padding:10px 11px;outline:none}.statusControl select:focus,.locationForm input:focus,.repairForm input:focus,.repairForm textarea:focus,.repairForm select:focus{border-color:rgba(77,222,241,.45)}.statusControl em{font-style:normal;font-size:9px}.statusControl em.saved{color:#59e0b4}.statusControl em.error{color:#ff7777}.statusControl em.saving{color:#ffc96b}.locationPanel{padding-bottom:28px}.locationTools{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:16px}.locationToolCard{display:flex;align-items:center;gap:12px;padding:14px;border:1px solid var(--line);background:rgba(255,255,255,.025);border-radius:16px}.toolIcon{width:36px;height:36px;flex:0 0 36px;display:grid;place-items:center;border:1px solid var(--line);border-radius:11px;color:var(--accent)}.toolCopy{min-width:0;flex:1;display:grid;gap:3px}.toolCopy b{font-size:12px;letter-spacing:.04em;text-transform:uppercase}.toolCopy small{color:var(--muted);line-height:1.45}.locationDetected{color:var(--good);font-size:10px;letter-spacing:.08em;text-transform:uppercase}.locationError{color:var(--bad);font-size:10px;line-height:1.4}.fieldHint{display:block;margin-top:6px;color:var(--muted);font-size:10px;line-height:1.4}.locationLayout{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(310px,.75fr);gap:18px}.mapFrame{min-height:330px;position:relative;border-radius:12px;overflow:hidden;border:1px solid rgba(120,220,235,.12);background:#061016;box-shadow:inset 0 0 0 1px rgba(255,255,255,.015),0 14px 40px rgba(0,0,0,.22)}.customerLeafletMap{width:100%;height:330px}.customerMapMarkerWrap{background:transparent!important;border:0!important}.customerMapMarker{width:34px;height:34px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);display:grid;place-items:center;font-size:11px;font-weight:900;color:#fff;border:2px solid rgba(255,255,255,.9);box-shadow:0 5px 18px rgba(0,0,0,.38)}.customerMapMarker .markerText{transform:rotate(45deg);display:block}.customerMapMarker.areaMarker{background:#246f82}.customerMapMarker.customerMarker{width:38px;height:38px;background:#d34f5b;box-shadow:0 0 0 5px rgba(211,79,91,.18),0 6px 20px rgba(0,0,0,.42)}.leaflet-container{font-family:var(--font-geist-sans),ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#071116}.leaflet-popup-content-wrapper,.leaflet-popup-tip{background:#071116;color:#d9f1f3;border:1px solid rgba(120,220,235,.14)}.leaflet-popup-content{font-size:11px;line-height:1.5}.leaflet-popup-content strong{font-size:12px}.leaflet-popup-content span,.leaflet-popup-content small{color:#70939a}.mapFrame iframe{width:100%;height:330px;border:0;display:block;filter:saturate(.75) contrast(1.05)}.mapEmpty{height:330px;display:grid;place-items:center;align-content:center;color: #607f86;gap:7px;text-align:center;padding:24px}.mapEmpty span{font-size:36px;color:#65d8e7}.mapEmpty b{color:#a7cdd2}.mapEmpty small{font-size:10px}.mapStatus{position:absolute;left:10px;top:10px;padding:8px 10px;border-radius:8px;background:rgba(2,9,13,.88);border:1px solid rgba(117,224,238,.17);font-size: 9px;letter-spacing:.12em;color:#b9e8ed;backdrop-filter:blur(8px);z-index:2}.mapStatusDot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#59e0b4;box-shadow:0 0 10px rgba(89,224,180,.7);margin-right:6px}.mapOpen{position:absolute;right:10px;bottom:10px;padding:8px 10px;border-radius:7px;background:rgba(2,9,13,.9);border:1px solid rgba(117,224,238,.17);font-size: 9px;letter-spacing:.13em;text-decoration:none}.locationForm{display:flex;flex-direction:column;gap:12px}.locationForm label,.repairForm label{font-size:9px;color: #61878e;letter-spacing:.1em;text-transform:uppercase;font-weight:800}.locationForm input,.repairForm input,.repairForm textarea,.repairForm select{width:100%;margin-top:7px;font:inherit;font-size:12px;letter-spacing:0;text-transform:none}.coordGrid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.locationHint{display:flex;gap:10px;padding:12px;border-radius:9px;background:rgba(53,204,222,.035);border:1px solid rgba(82,214,232,.08)}.locationHint>span{color:#65d8e7}.locationHint b,.locationHint small{display:block}.locationHint b{font-size:10px;color:#9fc8cd}.locationHint small{font-size:9px;color: #69868c;line-height:1.5;margin-top:3px}.button{display:inline-flex;align-items:center;justify-content:center;border:1px solid rgba(118,221,234,.15);border-radius:8px;background:#08161c;color:#c8ebef;padding:10px 14px;font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;text-decoration:none;cursor:pointer}.button:hover{border-color:rgba(118,221,234,.4);background:#0a1b22}.button:disabled{opacity:.5;cursor:not-allowed}.button.primary{background:linear-gradient(135deg,#123c46,#0b232a);border-color:rgba(79,218,237,.28)}.photoTypeGrid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.photoGroup{border:1px solid rgba(116,215,229,.08);border-radius:11px;padding:12px;background:rgba(0,0,0,.1)}.photoGroupHead{display:flex;justify-content:space-between;gap:10px;align-items:center;margin-bottom:11px}.photoGroupHead b{display:block;font-size:11px}.photoGroupHead small{display:block;color: #68878d;font-size:9px;margin-top:4px}.photoGroupHead span{width:24px;height:24px;border-radius:50%;display:grid;place-items:center;background:rgba(70,215,232,.07);color:#70d9e7}.photoGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;align-items:stretch;max-height:390px;overflow-y:auto;overflow-x:hidden;padding:2px 6px 4px 2px;scrollbar-width:thin;scrollbar-color:#155968 rgba(5,18,23,.9)}.photoGrid::-webkit-scrollbar{width:8px}.photoGrid::-webkit-scrollbar-track{background:rgba(5,18,23,.9);border:1px solid rgba(89,220,235,.06);border-radius:999px}.photoGrid::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#1b7180,#0d4552);border:2px solid rgba(5,18,23,.9);border-radius:999px}.photoGrid::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,#2790a0,#145c6a)}.photoGrid .photoCard,.photoGrid .uploadTile{width:100%}.photoCard{margin:0;aspect-ratio:4/3;border-radius:8px;overflow:hidden;position:relative;background:#071116;border:1px solid rgba(130,220,230,.08);min-width:0}.photoCard a,.photoCard img{width:100%;height:100%;display:block}.photoCard .photoOpen{position:absolute;inset:0;width:100%;height:100%;padding:0;border:0;border-radius:0;background:transparent;color:inherit;cursor:pointer;display:block;overflow:hidden}.photoCard .photoOpen img{width:100%;height:100%;object-fit:cover}.photoCard .photoOpen:focus-visible{outline:2px solid #59dceb;outline-offset:-2px}.photoCard .photoDelete{position:absolute;right:5px;top:5px;width:24px;height:24px;padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.78);color:#fff;cursor:pointer;z-index:3;display:grid;place-items:center;font-size:15px;line-height:1}.photoCard .photoDelete:hover{background:rgba(8,26,32,.96);box-shadow:0 0 0 1px rgba(89,220,235,.35)}.photoCard figcaption{position:absolute;left:0;right:0;bottom:0;padding:12px 7px 6px;background:linear-gradient(transparent,rgba(0,0,0,.82));font-size: 9px;color:#b7dce0;z-index:2;pointer-events:none}.photoBroken{display:grid;place-items:center;height:100%;font-size: 9px;color: #69868d}.uploadTile{aspect-ratio:1;border:1px dashed rgba(108,213,228,.18);border-radius:7px;display:grid;place-items:center;align-content:center;cursor:pointer;color:#608b93;text-align:center;position:relative}.uploadTile input,.filePicker input{position:absolute;inset:0;opacity:0;cursor:pointer}.uploadTile span{font-size:24px;color:#65d8e7}.uploadTile b{font-size:9px;margin-top:5px}.uploadTile small{font-size: 9px;margin-top:3px}.sectionHeader{display:flex;justify-content:space-between;gap:18px}.repairForm{padding:16px;border:1px solid rgba(118,215,230,.09);background:rgba(0,0,0,.1);border-radius:11px;margin-bottom:18px}.repairFormGrid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:12px}.repairForm textarea{min-height:85px;resize:vertical}.repairForm label+label{display:block;margin-top:12px}.repairUploads{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:12px 0}.filePicker{position:relative;display:flex;align-items:center;gap:10px;padding:12px;border:1px dashed rgba(108,213,228,.16);border-radius:8px;cursor:pointer}.filePicker>span{font-size:22px;color:#62d7e5}.filePicker b,.filePicker small{display:block}.filePicker b{font-size:10px;color:#a8d0d5}.filePicker small{font-size:9px;color: #69878d;margin-top:3px}.repairList{display:flex;flex-direction:column;gap:10px}.repairCard{border:1px solid rgba(116,215,229,.08);border-radius:11px;padding:17px;background:rgba(0,0,0,.1)}.repairHead{display:flex;justify-content:space-between;gap:15px}.repairHead h3{font-size:14px;margin:8px 0 4px}.repairHead small{font-size:9px;color: #69868d}.tag{font-size: 9px;font-weight:800;letter-spacing:.1em;text-transform:uppercase}.iconButton{border:0;background:none;color: #67868d;font-size:9px;cursor:pointer}.iconButton:hover{color:#ff7d7d}.resolution{margin-top:13px;padding:12px;border-left:2px solid rgba(78,214,232,.25);background:rgba(70,210,230,.025)}.resolution p{font-size:11px;line-height:1.6;color:#9bbec3;margin:5px 0 0}.repairPhotoStrip{display:flex;gap:7px;margin-top:6px;overflow:auto}.evidenceGrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:13px}.evidenceCol{min-width:0}.evidenceLabel{font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:#5f929b;font-weight:800}.evidenceMissing{display:block;margin-top:8px;color:#ff7777;font-size:10px}.evidenceWaiting{display:block;margin-top:8px;color:#69868d;font-size:10px}.evidenceNote{display:block;margin-top:6px;color:#69868d;font-size:9px}.signatureShot img{object-fit:contain!important}@media(max-width:640px){.evidenceGrid{grid-template-columns:1fr}}.repairPhoto{position:relative;flex:0 0 90px;height:72px;border-radius:6px;overflow:hidden;border:1px solid rgba(120,220,235,.1);padding:0;background:#071116;cursor:zoom-in}.repairPhoto:hover{border-color:rgba(89,220,235,.35);box-shadow:0 0 0 1px rgba(89,220,235,.08)}.repairPhoto img{width:100%;height:100%;object-fit:cover}.repairPhoto span{position:absolute;left:4px;bottom:4px;background:rgba(0,0,0,.75);font-size: 9px;padding:3px 5px;border-radius:4px;text-transform:uppercase}.lowerGrid{margin-top:12px}.tablePanel{min-width:0}.tableWrap{overflow:auto;max-height:330px;padding-right:6px;scrollbar-width:thin;scrollbar-color:#155968 rgba(5,18,23,.9)}.tableWrap::-webkit-scrollbar{width:8px;height:8px}.tableWrap::-webkit-scrollbar-track{background:rgba(5,18,23,.9);border:1px solid rgba(89,220,235,.06);border-radius:999px}.tableWrap::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#1b7180,#0d4552);border:2px solid rgba(5,18,23,.9);border-radius:999px}.tableWrap::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,#2790a0,#145c6a)}.tableWrap table{border-collapse:collapse;width:100%;min-width:560px}.tableWrap th{text-align:left;padding:10px 9px;color: #64878d;font-size: 9px;letter-spacing:.12em;text-transform:uppercase;border-bottom:1px solid rgba(120,215,230,.1)}.tableWrap td{padding:12px 9px;color:#a9cbd0;font-size:10px;border-bottom:1px solid rgba(120,215,230,.055);white-space:nowrap}.tableWrap tr:hover td{background:rgba(77,214,233,.025)}.tableEmpty{text-align:center!important;color: #607e85!important;padding:28px!important}.empty{display:flex;align-items:center;justify-content:center;gap:13px;padding:30px;color: #607f86}.empty>span{font-size:24px;color:#63cbd9}.empty b,.empty small{display:block}.empty b{font-size:11px;color:#89adb3}.empty small{font-size:9px;margin-top:4px}.auditList{display:flex;flex-direction:column;max-height:420px;overflow-y:auto;overflow-x:hidden;padding-right:8px;scrollbar-width:thin;scrollbar-color:#155968 rgba(5,18,23,.9)}.auditList::-webkit-scrollbar{width:8px}.auditList::-webkit-scrollbar-track{background:rgba(5,18,23,.9);border:1px solid rgba(89,220,235,.06);border-radius:999px}.auditList::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#1b7180,#0d4552);border:2px solid rgba(5,18,23,.9);border-radius:999px}.auditList::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,#2790a0,#145c6a)}.auditRow{display:grid;grid-template-columns:10px 1fr auto;gap:12px;align-items:start;padding:13px 0;border-bottom:1px solid rgba(120,215,230,.06)}.auditLine{width:5px;height:5px;border-radius:50%;background:#5ed9e8;box-shadow:0 0 9px rgba(94,217,232,.5);margin-top:5px}.auditRow b{font-size:10px;color:#c7edf1}.auditRow p{margin:4px 0 0;font-size:9px;color:#668d95}.auditRow p span{color:#72dbe7;padding:0 4px}.auditRow time{font-size: 9px;color:#82b2ba;text-align:right;white-space:nowrap}.auditRow time small{display:block;margin-top:4px;color:#72a4ad;font-size: 9px;letter-spacing:.01em}.auditRow time small::first-line{color:#72a4ad}.notice{position:sticky;top:12px;z-index:10;margin:0 0 12px;padding:11px 14px;border:1px solid rgba(86,216,232,.18);background:rgba(5,24,30,.94);border-radius:9px;color:#a8d9de;font-size:10px;display:flex;justify-content:space-between;gap:10px}.notice button{background:none;border:0;color:#73a0a7;font-size:15px;cursor:pointer}.statePage{min-height:100vh;display:grid;place-items:center;background:#02070b;color:#b9dce1}.stateCard{width:min(450px,calc(100% - 40px));padding:30px;border:1px solid rgba(110,215,230,.12);border-radius:14px;background:#061117}.stateCard b,.stateCard p{display:block}.stateCard p{color:#6b8d94;font-size:12px;line-height:1.5}.stateCard .button{margin-top:10px}.loader{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color: #62878e}.loader span{display:inline-block;width:8px;height:8px;border-radius:50%;background:#5ddbe8;box-shadow:0 0 18px #5ddbe8;margin-right:9px;animation:pulse 1s infinite alternate}@keyframes pulse{to{opacity:.25;transform:scale(.7)}}.footer{display:flex;justify-content:space-between;padding-top:24px;color: #6f868b;font-size: 9px;letter-spacing:.16em}.footer span:last-child{color: #697d81}
/* ---- loading skeleton ---- */
.sk{position:relative;overflow:hidden;background:rgba(120,220,235,.07);border-radius:8px}
.sk::after{content:"";position:absolute;inset:0;transform:translateX(-100%);background:linear-gradient(90deg,transparent,rgba(110,230,245,.15),transparent);animation:skSweep 1.6s ease-in-out infinite}
.skLine{display:block;height:11px;margin:8px 0}
.skTitle{height:46px;width:min(440px,72%);margin:14px 0 12px;border-radius:12px}
.skValue{height:24px;width:60%;margin:10px 0 8px}
.skRow{display:grid;grid-template-columns:1fr 1fr;gap:0 28px}
.skCell{padding:13px 0;border-bottom:1px solid rgba(120,210,225,.07)}
@keyframes skSweep{to{transform:translateX(100%)}}

/* ---- error / not-found card: the Link needs a global selector because
   styled-jsx does not scope components ---- */
.stateCard{animation:cardIn .6s cubic-bezier(.2,.8,.2,1) both}
:global(a.button){display:inline-flex;align-items:center;justify-content:center;border:1px solid rgba(118,221,234,.15);border-radius:8px;background:#08161c;color:#c8ebef;padding:10px 14px;font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;text-decoration:none;cursor:pointer;transition:border-color .25s ease,background .25s ease,transform .25s ease}
:global(a.button):hover{border-color:rgba(118,221,234,.4);background:#0a1b22;transform:translateY(-2px)}

/* ---- entrance choreography for the loaded record ---- */
.heroCard,.stat,.panel{animation:cardIn .65s cubic-bezier(.2,.8,.2,1) both}
.stat:nth-child(1){animation-delay:.08s}.stat:nth-child(2){animation-delay:.14s}.stat:nth-child(3){animation-delay:.2s}.stat:nth-child(4){animation-delay:.26s}
.contentGrid>.panel:nth-child(1){animation-delay:.18s}.contentGrid>.panel:nth-child(2){animation-delay:.26s}
.stat,.panel{transition:transform .3s ease,border-color .3s ease,box-shadow .3s ease}
.stat:hover{transform:translateY(-4px);border-color:rgba(123,219,233,.32);box-shadow:0 18px 50px rgba(0,0,0,.28),0 0 34px rgba(60,220,240,.06)}
.panel:hover{border-color:rgba(123,219,233,.2)}
.heroCard h1{background:linear-gradient(100deg,#fff 30%,#9be9f4 55%,#fff 80%);background-size:220% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:titleSheen 7s ease-in-out 1s infinite}
@keyframes cardIn{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:translateY(0)}}
@keyframes titleSheen{0%,60%,100%{background-position:100% 0}30%{background-position:0 0}}

.locationTools{grid-template-columns:1fr}.locationToolCard{align-items:flex-start}\n@media(max-width:1000px){.statsGrid{grid-template-columns:repeat(3,1fr)}.contentGrid,.locationLayout{grid-template-columns:1fr}.photoTypeGrid{grid-template-columns:1fr}.lowerGrid{grid-template-columns:1fr}.mapFrame,.mapFrame iframe,.customerLeafletMap{min-height:300px;height:300px}}@media(max-width:600px){.photoGrid{grid-template-columns:repeat(2,minmax(0,1fr));max-height:330px}.auditList{max-height:360px}.auditRow{grid-template-columns:8px 1fr}.auditRow time{grid-column:2;text-align:left;margin-top:2px}.auditRow time small{display:inline;margin-left:8px}}
.quickActions{display:flex;flex-wrap:wrap;gap:7px;margin-top:18px;position:relative;z-index:1}.quickAction{display:inline-flex;align-items:center;gap:6px;padding:8px 10px;border:1px solid rgba(118,221,234,.13);border-radius:8px;background:rgba(3,14,19,.6);color:#9fcbd0;font-size: 9px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;text-decoration:none;cursor:pointer}.quickAction:hover{border-color:rgba(118,221,234,.38);color:#e5fbfd;background:rgba(12,35,42,.8)}.quickAction span{color:#65d8e7;font-size:11px}.healthBadge{display:inline-flex;align-items:center;gap:6px;margin-top:13px;padding:6px 9px;border-radius:999px;border:1px solid rgba(255,255,255,.08);font-size: 9px;font-weight:900;letter-spacing:.1em}.healthBadge i{width:6px;height:6px;border-radius:50%;display:inline-block}.healthBadge.good{color:#59e0b4!important;background:rgba(89,224,180,.06);border-color:rgba(89,224,180,.16)}.healthBadge.good i{background:#59e0b4;box-shadow:0 0 8px #59e0b4}.healthBadge.warn{color:#ffc96b!important;background:rgba(255,201,107,.06);border-color:rgba(255,201,107,.16)}.healthBadge.warn i{background:#ffc96b;box-shadow:0 0 8px #ffc96b}.healthBadge.bad{color:#ff7777!important;background:rgba(255,119,119,.06);border-color:rgba(255,119,119,.16)}.healthBadge.bad i{background:#ff7777;box-shadow:0 0 8px #ff7777}.healthReason{display:block!important;max-width:190px;margin-top:5px!important;color: #69878d!important;font-size: 9px!important;line-height:1.35}.statsGrid{grid-template-columns:repeat(6,1fr)}.stat{min-width:0}.stat strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.locationMetric{display:inline-flex;width:max-content;max-width:100%;color:#9dcdd2;font-size:9px;letter-spacing:.04em}.locationPending{color:#ffc96b;font-size:9px;letter-spacing:.08em}.miniButton{border:1px solid rgba(118,221,234,.15);background:#08161c;color:#9ed0d5;border-radius:7px;padding:7px 8px;font-size: 9px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;cursor:pointer}.miniButton:hover{border-color:rgba(118,221,234,.4);color:#fff}.mapLegend{position:absolute;right:10px;top:10px;z-index:2;display:flex;gap:8px;padding:7px 9px;border:1px solid rgba(117,224,238,.13);border-radius:8px;background:rgba(2,9,13,.88);backdrop-filter:blur(8px);font-size: 9px;color:#9cc8ce}.mapLegend span{display:flex;align-items:center;gap:5px}.mapLegend i{width:7px;height:7px;border-radius:50%;display:inline-block}.legendArea{background:#4eafc0}.legendCustomer{background:#d34f5b;box-shadow:0 0 7px rgba(211,79,91,.7)}.photoOpen{position:absolute;inset:0;border:0;padding:0;background:none;cursor:zoom-in}.photoOpen img{transition:transform .22s ease}.photoCard:hover .photoOpen img{transform:scale(1.045)}.confirmOverlay{position:fixed;inset:0;z-index:1200;display:grid;place-items:center;padding:20px;background:rgba(0,4,7,.78);backdrop-filter:blur(14px)}.confirmModal{width:min(520px,calc(100% - 24px));padding:26px;border:1px solid rgba(92,220,235,.2);border-radius:18px;background:linear-gradient(145deg,#091a21,#061116);box-shadow:0 30px 100px rgba(0,0,0,.65)}.confirmIcon{width:42px;height:42px;display:grid;place-items:center;border-radius:12px;border:1px solid rgba(89,224,180,.18);background:rgba(89,224,180,.06);color:#59e0b4;font-size:18px;margin-bottom:15px}.confirmEyebrow{font-size: 9px;letter-spacing:.18em;color:#5f929b;font-weight:900}.confirmModal h2{margin:8px 0 8px;font-size:20px;color:#e7fbfd}.confirmModal>p{margin:0;color:#6f969e;font-size:11px;line-height:1.6}.confirmValues{display:grid;grid-template-columns:1fr auto 1fr;gap:10px;align-items:center;margin:18px 0;padding:12px;border:1px solid rgba(120,220,235,.08);border-radius:11px;background:rgba(0,0,0,.14)}.confirmValues div:not(.confirmArrow){min-width:0}.confirmValues small{display:block;color: #67888f;font-size: 9px;letter-spacing:.12em;margin-bottom:5px}.confirmValues span{display:block;color:#c9e7eb;font-size:11px;word-break:break-word}.confirmArrow{color:#65d8e7;font-size:16px}.confirmActions{display:flex;justify-content:flex-end;gap:8px}.mapFrame .customerLeafletMap{cursor:crosshair}.lightbox{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;padding:22px;background:rgba(0,4,7,.88);backdrop-filter:blur(12px)}.lightboxPanel{position:relative;width:min(1180px,95vw);height:min(92vh,900px);display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid rgba(123,219,233,.18);border-radius:16px;background:#061116;box-shadow:0 30px 100px rgba(0,0,0,.55);overflow:hidden}.lightboxToolbar{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:42px;padding:2px 4px}.lightboxTitle{display:flex;flex-direction:column;gap:4px;min-width:0}.lightboxTitle b{color:#c4e8ec;font-size:12px}.lightboxTitle span{color:#78a5ad;font-size:9px}.lightboxControls{display:flex;align-items:center;gap:6px;flex-shrink:0}.lightboxControls button{height:30px;min-width:30px;padding:0 9px;border:1px solid rgba(118,221,234,.16);border-radius:7px;background:#08161c;color:#a9dbe0;font-size:13px;font-weight:800;cursor:pointer}.lightboxControls button:hover:not(:disabled){border-color:rgba(89,220,235,.45);color:#e8fdff;background:#0a2028}.lightboxControls button:disabled{opacity:.35;cursor:not-allowed}.lightboxControls span{min-width:48px;text-align:center;color:#70d9e7;font-size:9px;font-weight:800;letter-spacing:.08em}.lightboxClose{margin-left:3px;font-size:20px!important;border-radius:50%!important}.lightboxViewport{flex:1;min-height:0;overflow:auto;display:flex;align-items:center;justify-content:center;border:1px solid rgba(120,220,235,.07);border-radius:10px;background:#02070b;scrollbar-width:thin;scrollbar-color:#155968 rgba(5,18,23,.9);cursor:zoom-in}.lightboxViewport::-webkit-scrollbar{width:8px;height:8px}.lightboxViewport::-webkit-scrollbar-track{background:rgba(5,18,23,.9);border:1px solid rgba(89,220,235,.06);border-radius:999px}.lightboxViewport::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#1b7180,#0d4552);border:2px solid rgba(5,18,23,.9);border-radius:999px}.lightboxViewport::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,#2790a0,#145c6a)}.lightboxViewport img{display:block;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;border-radius:8px;transform-origin:center center;transition:transform .16s ease;will-change:transform;user-select:none}.lightboxViewport:active{cursor:grabbing}
@media(max-width:650px){.pageShell{width:min(100% - 24px,1440px);padding-top:12px}.topbarMeta{display:none}.heroCard{padding:24px 20px;align-items:flex-start;flex-direction:column}.heroStatus{text-align:left}.statsGrid{grid-template-columns:1fr 1fr;gap:8px}.stat{padding:15px}.stat strong{font-size:16px}.panel{padding:18px}.detailGrid{grid-template-columns:1fr}.repairFormGrid,.repairUploads{grid-template-columns:1fr}.sectionHeader{align-items:flex-start;flex-direction:column}.photoGrid{grid-template-columns:repeat(3,1fr)}.coordGrid{grid-template-columns:1fr}.footer{flex-direction:column;gap:8px}.auditRow{grid-template-columns:8px 1fr}.auditRow time{grid-column:2;text-align:left}.statusControl{align-items:flex-start;flex-direction:column}.quickActions{width:100%}.heroStatus{min-width:0}.mapLegend{left:10px;right:auto;top:auto;bottom:10px}.mapStatus{top:10px}.statusRight{width:100%}.statusControl select{flex:1}.statusRight{justify-content:space-between}}

@media(max-width:650px){.lightbox{padding:10px}.lightboxPanel{width:100%;height:94vh;padding:8px}.lightboxToolbar{align-items:flex-start;flex-direction:column}.lightboxControls{width:100%;justify-content:flex-end}.tableWrap{max-height:300px}}

/* Tablet + phone: fewer columns, more air, readable small text. Must stay last so it beats the 6-column stats rule above. */
/* ---- record tabs ---- */
.recordTabs{position:sticky;top:0;z-index:9;display:flex;gap:4px;margin:12px 0;padding:5px;border:1px solid rgba(123,219,233,.11);border-radius:12px;background:rgba(3,12,16,.92);backdrop-filter:blur(12px);overflow-x:auto;scrollbar-width:none}.recordTabs::-webkit-scrollbar{display:none}.recordTab{flex:0 0 auto;display:inline-flex;align-items:center;gap:7px;padding:10px 14px;border:0;border-radius:8px;background:transparent;color:#7fa3aa;font:inherit;font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;cursor:pointer;transition:background .15s ease,color .15s ease}.recordTab:hover{color:#e5fbfd;background:rgba(77,214,233,.05)}.recordTab.active{color:#e9fdff;background:linear-gradient(135deg,#123c46,#0b232a);box-shadow:inset 0 0 0 1px rgba(79,218,237,.28)}.recordTab:focus-visible{outline:2px solid #59dceb;outline-offset:1px}.recordTab i{font-style:normal;min-width:18px;padding:2px 6px;border-radius:999px;background:rgba(77,214,233,.1);color:#70d9e7;font-size:9px;text-align:center}.tabPane{animation:tabIn .22s ease both}@keyframes tabIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}@media(prefers-reduced-motion:reduce){.tabPane{animation:none}.recordTab{transition:none}}
@media(max-width:1000px){.pageShell{width:min(100% - 32px,1440px)}.statsGrid{grid-template-columns:repeat(3,1fr)}.repairFormGrid{grid-template-columns:1fr 1fr}.detailGrid{gap:0 20px}.heroCard{padding:26px 24px}.panel{padding:20px}.quickAction{padding:10px 12px;font-size:11px}.healthBadge,.healthReason,.locationMetric,.locationPending{font-size:11px}}
@media(max-width:650px){.statsGrid{grid-template-columns:1fr 1fr}.repairFormGrid{grid-template-columns:1fr}.quickAction{flex:1 1 calc(50% - 7px);justify-content:center}.stat strong{white-space:normal}}`;
