"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate, formatPeso } from "@/lib/format";
import { planLabel, usePlanCatalog } from "@/lib/plans";
import { recordDelete } from "@/lib/recordDelete";
import { StaffHeader } from "../../components/StaffHeader";
import { notifyBadgesChanged } from "../../components/LiveBadge";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "./verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

type Submission = {
  id: string;
  tenant_id: string | null;
  client_id: string | null;
  user_id: string | null;
  service_request_id: string | null;
  /** Set when the customer is paying a monthly bill instead of applying for a plan. */
  billing_id?: string | null;
  /** Parts of one receipt split over several bills share this; they are approved or rejected together. */
  group_id?: string | null;
  gcash_mobile?: string | null;
  source?: string | null;
  bank_account_name?: string | null;
  bank_account_number?: string | null;
  amount_claimed: number | null;
  payment_method: string | null;
  reference_number: string | null;
  bank_name: string | null;
  payment_date: string | null;
  proof_path: string | null;
  proof_hash?: string | null;
  status: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  payment_id: string | null;
  reject_reason: string | null;
  reject_note: string | null;
  created_at: string;
  /** Cash a collector took at the customer's house (they cannot verify it themselves). */
  collected_by?: string | null;
  collector_name?: string | null;
  paid_by?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  captured_at?: string | null;
  /** The technician's photo of the money handed in ("Remit"), shown next to the customer's receipt. */
  remit_proof_path?: string | null;
  remit_at?: string | null;
  /** Collected cash: approved by accounting (step 1), then verified after the collector remits it (step 2). */
  approved_at?: string | null;
  remittance_id?: string | null;
  /** Admin confirmation of an online payment (GCash etc.), done over Telegram. */
  admin_check_status?: string | null;
  admin_check_by?: string | null;
  admin_check_at?: string | null;
  admin_check_note?: string | null;
};

/** Cash payments need a remit photo before they can be verified. */
// Online wallet payments go through the admin's manual GCash/wallet check
// (Telegram) before they can be verified.
const ONLINE_METHODS = ["GCash", "Maya", "GoTyme", "BPI"];
function isOnline(s: Submission) {
  return ONLINE_METHODS.includes((s.payment_method || "").trim());
}

function needsRemit(s: Submission, bills: Map<string, BillInfo>) {
  if (!/^cash$/i.test((s.payment_method || "").trim())) return false;
  // A collector's collected cash is now remitted per bill with a photo, like the
  // technician's cash installation fee.
  if (s.collected_by) return true;
  if (s.service_request_id && !s.billing_id) return true;
  return s.billing_id ? bills.get(s.billing_id)?.bill_type === "Installation Fee" : false;
}

type ClientInfo = {
  id: string;
  customer_name: string | null;
  account_id: string | null;
  plan_name: string | null;
};

type RequestInfo = {
  id: string;
  requested_plan: string | null;
  requested_amount: number | null;
  status: string | null;
  installation_location_type: string | null;
  installation_area: string | null;
};

type BillInfo = {
  id: string;
  bill_id: string | null;
  bill_type?: string | null;
  due_date: string | null;
  bill_date: string | null;
  billing_period_start: string | null;
  billing_period_end: string | null;
  amount: number | null;
  paid: number | null;
  balance: number | null;
  status: string | null;
};

type OcrResult = {
  state: "loading" | "done" | "error";
  ref?: string;
  amount?: number;
  refMatch?: boolean;
  amountMatch?: boolean;
  note?: string;
};

type Filter = "pending" | "verified" | "rejected" | "all";

const supabase = createClient();

function bucketOf(status: string | null): Exclude<Filter, "all"> {
  const value = String(status || "").trim().toLowerCase();
  if (value.includes("verif") || value.includes("approv") || value === "paid") return "verified";
  if (value.includes("reject") || value.includes("declin") || value.includes("cancel")) return "rejected";
  return "pending";
}

const REJECT_REASONS = ["Wrong amount", "Reference not found", "Blurry receipt", "Reference already used", "Other"];

export default function PaymentVerificationPage() {
  usePlanCatalog();
  const router = useRouter();

  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [clients, setClients] = useState<Map<string, ClientInfo>>(new Map());
  const [requests, setRequests] = useState<Map<string, RequestInfo>>(new Map());
  const [bills, setBills] = useState<Map<string, BillInfo>>(new Map());

  const [filter, setFilter] = useState<Filter>("pending");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [rejecting, setRejecting] = useState<Submission | null>(null);
  const [rejectReason, setRejectReason] = useState(REJECT_REASONS[0]);
  const [rejectNote, setRejectNote] = useState("");
  const [rejectError, setRejectError] = useState("");

  // The "did the money arrive?" question, shown before a payment is verified.
  const [confirming, setConfirming] = useState<{
    submission: Submission;
    headline: string;
    facts: [string, string][];
    detail: string;
  } | null>(null);

  const [needsSecondary, setNeedsSecondary] = useState<Submission | null>(null);
  const [secondaryPassword, setSecondaryPassword] = useState("");
  const [secondaryError, setSecondaryError] = useState("");

  const [receiptUrls, setReceiptUrls] = useState<Record<string, string>>({});
  const [remitUrls, setRemitUrls] = useState<Record<string, string>>({});
  const [proofFor, setProofFor] = useState<string | null>(null);
  const [proofUrl, setProofUrl] = useState<string | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);
  const [ocr, setOcr] = useState<Record<string, OcrResult>>({});

  // Fraud guard: flag a pending submission when another submission (not in the same
  // split-receipt group) shares its GCash reference number or its exact receipt image.
  // Reference reuse and image reuse are both strong "paid once, claimed twice" signals;
  // a twin that was already VERIFIED is the worst case, so we surface that one.
  const duplicates = useMemo(() => {
    const norm = (v: string | null | undefined) =>
      String(v || "").trim().toLowerCase().replace(/[\s-]/g, "");
    const byRef = new Map<string, Submission[]>();
    const byHash = new Map<string, Submission[]>();
    const push = (m: Map<string, Submission[]>, k: string, s: Submission) => {
      const arr = m.get(k);
      if (arr) arr.push(s);
      else m.set(k, [s]);
    };
    for (const s of submissions) {
      const ref = norm(s.reference_number);
      if (ref) push(byRef, ref, s);
      const h = String(s.proof_hash || "").trim();
      if (h) push(byHash, h, s);
    }
    const sameGroup = (a: Submission, b: Submission) => !!a.group_id && a.group_id === b.group_id;
    const twinsOf = (s: Submission, pool: Submission[]) =>
      pool.filter((o) => o.id !== s.id && !sameGroup(s, o));

    const flags = new Map<string, { reason: "reference" | "image" | "both"; twin: Submission }>();
    for (const s of submissions) {
      if (bucketOf(s.status) !== "pending") continue;
      const refTwins = twinsOf(s, byRef.get(norm(s.reference_number)) || []);
      const imgTwins = s.proof_hash ? twinsOf(s, byHash.get(s.proof_hash) || []) : [];
      if (refTwins.length === 0 && imgTwins.length === 0) continue;
      const reason = refTwins.length && imgTwins.length ? "both" : refTwins.length ? "reference" : "image";
      const candidates = [...imgTwins, ...refTwins];
      const twin = candidates.find((o) => bucketOf(o.status) === "verified") || candidates[0];
      flags.set(s.id, { reason, twin });
    }
    return flags;
  }, [submissions]);

  const load = useCallback(async (showRefresh = false) => {
    if (showRefresh) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);

    try {
      const subs = await supabase
        .from("payment_submissions")
        .select("*")
        .order("created_at", { ascending: false });
      if (subs.error) throw new Error(subs.error.message);
      const rows = (subs.data || []) as Submission[];
      setSubmissions(rows);

      const clientIds = [...new Set(rows.map((r) => r.client_id).filter((v): v is string => !!v))];
      const requestIds = [...new Set(rows.map((r) => r.service_request_id).filter((v): v is string => !!v))];
      const billIds = [...new Set(rows.map((r) => r.billing_id).filter((v): v is string => !!v))];

      const [clientResult, requestResult, billResult] = await Promise.all([
        clientIds.length
          ? supabase.from("clients").select("id, customer_name, account_id, plan_name").in("id", clientIds)
          : Promise.resolve({ data: [], error: null }),
        requestIds.length
          ? supabase.from("service_requests").select("id, requested_plan, requested_amount, status, installation_location_type, installation_area").in("id", requestIds)
          : Promise.resolve({ data: [], error: null }),
        billIds.length
          ? supabase
              .from("billing_balances")
              .select("id, bill_id, bill_type, bill_date, due_date, billing_period_start, billing_period_end, amount, paid, balance, status")
              .in("id", billIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (clientResult.error) throw new Error(clientResult.error.message);
      if (requestResult.error) throw new Error(requestResult.error.message);
      if (billResult.error) throw new Error(billResult.error.message);

      setClients(new Map(((clientResult.data || []) as ClientInfo[]).map((c) => [c.id, c])));
      setRequests(new Map(((requestResult.data || []) as RequestInfo[]).map((r) => [r.id, r])));
      setBills(new Map(((billResult.data || []) as BillInfo[]).map((b) => [b.id, b])));
    } catch (error) {
      setLoadError(error instanceof Error ? friendlyError(error) : "Unable to load payment submissions.");
    } finally {
      setLoading(false);
      setRefreshing(false);
      notifyBadgesChanged();
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkAccess() {
      const { data, error } = await supabase.auth.getSession();
      if (cancelled) return;
      if (error || !data.session) {
        router.replace("/login");
        return;
      }
      const { data: memberships, error: membershipError } = await supabase
        .from("tenant_users")
        .select("role")
        .eq("user_id", data.session.user.id);
      if (cancelled) return;
      const roles = (memberships || []).map((item) => item.role);
      if (membershipError || (!roles.includes("admin") && !roles.includes("accounting"))) {
        router.replace("/clients");
        return;
      }
      setStaffRoles(roles.filter((role): role is string => Boolean(role)));
      setAuthorized(true);
      setCheckingAccess(false);
    }
    void checkAccess();
    return () => {
      cancelled = true;
    };
  }, [router]);

  useEffect(() => {
    // Loading data once access is confirmed is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (authorized) void load();
  }, [authorized, load]);

  // Pending payments show their receipt straight away so Accounting can
  // compare it with the details without opening anything.
  useEffect(() => {
    const wanted = submissions.filter(
      (s) => s.proof_path && bucketOf(s.status) === "pending" && !receiptUrls[s.id],
    );
    if (wanted.length === 0) return;
    let cancelled = false;
    void (async () => {
      const found: Record<string, string> = {};
      for (const s of wanted) {
        const { data } = await supabase.storage.from("payment-proofs").createSignedUrl(s.proof_path as string, 3600);
        if (data?.signedUrl) found[s.id] = data.signedUrl;
      }
      if (!cancelled && Object.keys(found).length) setReceiptUrls((prev) => ({ ...prev, ...found }));
    })();
    return () => {
      cancelled = true;
    };
  }, [submissions, receiptUrls]);

  // Remit photos (the technician's photo of the money handed in), shown next to the receipt.
  useEffect(() => {
    const wanted = submissions.filter(
      (s) => s.remit_proof_path && bucketOf(s.status) === "pending" && !remitUrls[s.id],
    );
    if (wanted.length === 0) return;
    let cancelled = false;
    void (async () => {
      const found: Record<string, string> = {};
      for (const s of wanted) {
        const { data } = await supabase.storage.from("payment-proofs").createSignedUrl(s.remit_proof_path as string, 3600);
        if (data?.signedUrl) found[s.id] = data.signedUrl;
      }
      if (!cancelled && Object.keys(found).length) setRemitUrls((prev) => ({ ...prev, ...found }));
    })();
    return () => {
      cancelled = true;
    };
  }, [submissions, remitUrls]);

  // Fingerprint pending receipts (SHA-256, server-side) so the duplicate guard can spot a
  // re-sent screenshot. Runs once per submission — only those still missing a hash.
  useEffect(() => {
    const wanted = submissions.filter(
      (s) => s.proof_path && !s.proof_hash && bucketOf(s.status) === "pending",
    );
    if (wanted.length === 0) return;
    let cancelled = false;
    void (async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session || cancelled) return;
      try {
        const response = await fetch("/api/accounting/proof-hash", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
          body: JSON.stringify({ submissionIds: wanted.map((s) => s.id) }),
        });
        const result = (await response.json().catch(() => ({}))) as { hashes?: Record<string, string> };
        const hashes = result.hashes || {};
        if (cancelled || Object.keys(hashes).length === 0) return;
        setSubmissions((prev) => prev.map((s) => (hashes[s.id] ? { ...s, proof_hash: hashes[s.id] } : s)));
      } catch {
        // A failed fingerprint just means no image-match flag; reference-number flags still work.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [submissions]);

  const counts = useMemo(() => {
    const c = { pending: 0, verified: 0, rejected: 0, all: submissions.length };
    for (const s of submissions) c[bucketOf(s.status)] += 1;
    return c;
  }, [submissions]);

  const visible = useMemo(
    () => submissions.filter((s) => filter === "all" || bucketOf(s.status) === filter),
    [submissions, filter],
  );

  // While an online payment is waiting for the admin's Telegram reply, poll so
  // the "Received"/"Not found" result shows up without a manual refresh.
  const hasAdminWaiting = useMemo(
    () => submissions.some((s) => bucketOf(s.status) === "pending" && isOnline(s) && s.admin_check_status === "Waiting"),
    [submissions],
  );
  useEffect(() => {
    if (!hasAdminWaiting) return;
    const timer = setInterval(() => void load(true), 15000);
    return () => clearInterval(timer);
  }, [hasAdminWaiting, load]);

  // Reads the Ref No. and Amount off the receipt image (OCR, in the browser) and compares
  // them with what the customer typed — catches edited amounts and re-screenshots where the
  // typed reference was changed. It confirms consistency, not that the receipt is genuine.
  async function runOcr(s: Submission) {
    if (!s.proof_path) return;
    setOcr((p) => ({ ...p, [s.id]: { state: "loading" } }));
    try {
      let url = receiptUrls[s.id];
      if (!url) {
        const { data } = await supabase.storage.from("payment-proofs").createSignedUrl(s.proof_path, 300);
        url = data?.signedUrl || "";
      }
      if (!url) throw new Error("No image");
      const blob = await (await fetch(url)).blob();
      const Tesseract = (await import("tesseract.js")).default;
      const { data } = await Tesseract.recognize(blob, "eng");
      const text = data.text || "";

      const imgRef = (text.match(/ref(?:erence)?\s*no\.?\s*[:.]?\s*([0-9][0-9 ]{8,})/i)?.[1] || "").replace(/\D/g, "");
      const amounts = [...text.matchAll(/([0-9][0-9,]*\.\d{2})/g)].map((m) => Number(m[1].replace(/,/g, "")));
      const imgAmount = amounts.length ? Math.max(...amounts) : undefined;

      const typedRef = String(s.reference_number || "").replace(/\D/g, "");
      const claimed = Number(s.amount_claimed || 0);
      const refMatch = imgRef && typedRef ? imgRef === typedRef : undefined;
      const amountMatch = imgAmount != null && claimed ? Math.abs(imgAmount - claimed) < 1 : undefined;

      setOcr((p) => ({
        ...p,
        [s.id]: { state: "done", ref: imgRef || undefined, amount: imgAmount, refMatch, amountMatch },
      }));

      // Persist the finding so a mismatch also reaches the signals inbox and the daily digest.
      const mismatch = refMatch === false || amountMatch === false;
      const decided = mismatch || refMatch === true || amountMatch === true;
      if (decided) {
        const headers = await authHeader();
        if (headers) {
          const summary = mismatch
            ? `Receipt image contradicts typed details` +
              (refMatch === false ? ` (ref ${imgRef} ≠ typed ${typedRef})` : "") +
              (amountMatch === false ? ` (amount ${imgAmount} ≠ claimed ${claimed})` : "")
            : "";
          void fetch("/api/accounting/ocr-flag", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
            body: JSON.stringify({
              submissionId: s.id,
              mismatch,
              summary,
              details: { image_ref: imgRef || null, image_amount: imgAmount ?? null },
            }),
          }).catch(() => {});
        }
      }
    } catch (e) {
      setOcr((p) => ({ ...p, [s.id]: { state: "error", note: e instanceof Error ? e.message : "OCR failed" } }));
    }
  }

  async function viewProof(submission: Submission) {
    if (proofFor === submission.id) {
      setProofFor(null);
      return;
    }
    setProofFor(submission.id);
    setProofUrl(null);
    setProofError(null);
    if (!submission.proof_path) {
      setProofError("The customer did not attach a receipt.");
      return;
    }
    const { data, error } = await supabase.storage
      .from("payment-proofs")
      .createSignedUrl(submission.proof_path, 300);
    if (error || !data?.signedUrl) {
      setProofError(friendlyError(error, "Unable to open the receipt image."));
      return;
    }
    setProofUrl(data.signedUrl);
  }

  // Flags a pending payment whose claimed amount does not match what is actually due
  // (short payment, or an overpayment that should become credit). Uses already-loaded
  // bill/request data, so it costs nothing extra.
  function amountIssue(s: Submission): string | null {
    if (bucketOf(s.status) !== "pending") return null;
    const claimed = Number(s.amount_claimed || 0);
    if (!claimed) return null;
    let expected: number | null = null;
    if (s.billing_id) {
      const b = bills.get(s.billing_id);
      expected = b ? Number(b.balance ?? b.amount ?? 0) : null;
    } else if (s.service_request_id) {
      const r = requests.get(s.service_request_id);
      expected = r && r.requested_amount != null ? Number(r.requested_amount) : null;
    }
    if (expected == null || expected <= 0) return null;
    const diff = claimed - expected;
    if (Math.abs(diff) < 1) return null;
    return diff < 0
      ? `Short by ${formatPeso(-diff)} — claims ${formatPeso(claimed)} but ${formatPeso(expected)} is due.`
      : `Over by ${formatPeso(diff)} — claims ${formatPeso(claimed)} but only ${formatPeso(expected)} is due (the extra becomes credit).`;
  }

  // Every part of the same receipt (just the submission itself when it is not split).
  function groupOf(submission: Submission) {
    if (!submission.group_id) return [submission];
    return submissions.filter((s) => s.group_id === submission.group_id);
  }

  async function authHeader() {
    const { data } = await supabase.auth.getSession();
    return data.session ? { Authorization: `Bearer ${data.session.access_token}` } : null;
  }

  // Collected cash, step 1: approve the details. The bill is paid only at "Verify payment",
  // which unlocks after the collector remits the cash.
  async function approveCollected(submission: Submission) {
    if (busyId) return;
    setMessage(null);
    const headers = await authHeader();
    if (!headers) {
      setMessage({ kind: "error", text: "Your session expired. Please sign in again." });
      return;
    }
    setBusyId(submission.id);
    try {
      const response = await fetch("/api/accounting/approve-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ submissionId: submission.id }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result?.error || "Approval failed.");
      setMessage({
        kind: "ok",
        text: result?.result?.remitted
          ? "Approved. The collector already remitted this cash, so you can verify it now."
          : "Approved. Verify it after the collector remits the cash (Remit in the app). The bill is not paid yet.",
      });
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? friendlyError(error) : "Approval failed." });
    } finally {
      setBusyId(null);
      void load(true);
    }
  }

  // Approving goes through the server, which also asks for the secondary
  // password on large amounts and emails the customer.
  // Send an online payment to the admin to check in GCash/the wallet (over Telegram).
  async function escalate(s: Submission) {
    if (busyId) return;
    setMessage(null);
    const headers = await authHeader();
    if (!headers) {
      setMessage({ kind: "error", text: "Your session expired. Please sign in again." });
      return;
    }
    setBusyId(s.id);
    try {
      const response = await fetch("/api/accounting/escalate-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ submissionId: s.id }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result?.error || "Could not send to the admin.");
      setMessage({
        kind: "ok",
        text: `Sent to the admin (code ${result.code}). Once they reply “Received” or “Not found”, you can verify.`,
      });
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? friendlyError(error) : "Could not send to the admin." });
    } finally {
      setBusyId(null);
      void load(true);
    }
  }

  async function runVerify(submission: Submission, secondary?: string) {
    const client = submission.client_id ? clients.get(submission.client_id) : undefined;
    const claimed = Number(submission.amount_claimed || 0);

    const headers = await authHeader();
    if (!headers) {
      setMessage({ kind: "error", text: "Your session expired. Please sign in again." });
      return;
    }

    setBusyId(submission.id);
    try {
      const response = await fetch("/api/accounting/verify-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ submissionId: submission.id, secondary }),
      });
      const result = await response.json().catch(() => ({}));

      if (response.status === 428 || result?.code === "secondary_wrong") {
        setSecondaryError(result?.code === "secondary_wrong" ? result.error : "");
        setNeedsSecondary(submission);
        return;
      }

      if (!response.ok) throw new Error(result?.error || "Verification failed.");

      setNeedsSecondary(null);
      setSecondaryPassword("");
      setSecondaryError("");

      const receipt = result?.result?.receipt_number as string | undefined;
      const toInstall = Boolean(result?.result?.new_customer);
      const isBill = result?.result?.kind === "bill";
      const billRef = (result?.result?.bill_id as string | undefined) || "the bill";
      const left = Number(result?.result?.remaining ?? 0);
      setMessage({
        kind: "ok",
        text:
          `Verified ${formatPeso(Number(result?.result?.amount ?? claimed))} for ${client?.customer_name || "the customer"}${receipt ? ` (${receipt})` : ""}. ` +
          (isBill
            ? left > 0
              ? `Bill ${billRef} is partly paid — ${formatPeso(left)} is still due.`
              : `Bill ${billRef} is now fully paid.`
            : toInstall
              ? "The installation job is with the technicians (it opened when the customer applied)."
              : "Their plan is now set up.") +
          (result?.emailed ? " The customer was emailed." : " (No email was sent.)"),
      });
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? friendlyError(error) : "Verification failed." });
    } finally {
      setBusyId(null);
      void load(true);
    }
  }

  function verify(submission: Submission) {
    if (busyId) return;
    setMessage(null);

    const client = submission.client_id ? clients.get(submission.client_id) : undefined;
    const request = submission.service_request_id ? requests.get(submission.service_request_id) : undefined;
    const bill = submission.billing_id ? bills.get(submission.billing_id) : undefined;
    const claimed = Number(submission.amount_claimed || 0);
    const expected = Number(request?.requested_amount || 0);

    if (!submission.client_id || !submission.tenant_id) {
      setMessage({ kind: "error", text: "This submission has no client or tenant, so it can't be posted." });
      return;
    }
    if (!submission.service_request_id && !submission.billing_id) {
      setMessage({ kind: "error", text: "This submission is not linked to a plan application or a bill." });
      return;
    }
    if (submission.billing_id) {
      if (bill && Number(bill.balance || 0) <= 0) {
        setMessage({ kind: "error", text: `Bill ${bill.bill_id || ""} is already fully paid. Reject this payment.` });
        return;
      }
      if (bill && claimed > Number(bill.balance || 0)) {
        setMessage({
          kind: "error",
          text: `The customer claims ${formatPeso(claimed)} but only ${formatPeso(bill.balance)} is left on bill ${bill.bill_id || ""}. Reject it and ask them to resubmit the right amount.`,
        });
        return;
      }
    } else if (expected > 0 && claimed !== expected) {
      setMessage({
        kind: "error",
        text: `Amount mismatch: the customer entered ${formatPeso(claimed)} but ${planLabel(request?.requested_plan) || "the plan"} costs ${formatPeso(expected)}. Reject it and ask them to pay the exact amount.`,
      });
      return;
    }

    const reference = (submission.reference_number || "").trim();
    if (reference) {
      const dup = submissions.find(
        (s) =>
          s.id !== submission.id &&
          !(submission.group_id && s.group_id === submission.group_id) &&
          bucketOf(s.status) === "verified" &&
          (s.reference_number || "").trim().toLowerCase() === reference.toLowerCase(),
      );
      if (dup) {
        setMessage({
          kind: "error",
          text: `Reference ${reference} was already verified on another submission. This looks like a reused receipt.`,
        });
        return;
      }
    }

    const group = groupOf(submission);
    if (group.length > 1) {
      const total = group.reduce((sum, part) => sum + Number(part.amount_claimed || 0), 0);
      const billRefs = group.map((part) => (part.billing_id && bills.get(part.billing_id)?.bill_id) || "a bill").join(", ");
      setConfirming({
        submission,
        headline: `Did ${formatPeso(total)} really arrive?`,
        facts: [
          ["From", client?.customer_name || "this customer"],
          ["Method", submission.payment_method || "Payment"],
          ["Reference", reference || "—"],
        ],
        detail: `One receipt for ${group.length} bills (${billRefs}). This records all of them and emails the customer once.`,
      });
      return;
    }

    setConfirming({
      submission,
      headline: `Did ${formatPeso(claimed)} really arrive?`,
      facts: [
        ["From", client?.customer_name || "this customer"],
        ["Method", submission.payment_method || "Payment"],
        ["Reference", reference || "—"],
      ],
      detail: submission.billing_id
        ? `This records the payment against bill ${bill?.bill_id || ""} and emails the customer.` +
          (bill && claimed < Number(bill.balance || 0)
            ? ` It is a partial payment: ${formatPeso(Number(bill.balance) - claimed)} will stay due.`
            : "")
        : `This records the payment and emails the customer. For a new customer the installation goes to the technicians, and they are told to get to work.`,
    });
  }

  function openReject(submission: Submission) {
    if (busyId) return;
    setMessage(null);
    setRejectReason(REJECT_REASONS[0]);
    setRejectNote("");
    setRejectError("");
    setRejecting(submission);
  }

  async function confirmReject() {
    if (!rejecting) return;
    if (rejectReason === "Other" && !rejectNote.trim()) {
      setRejectError("Add a short note explaining the reason.");
      return;
    }

    const headers = await authHeader();
    if (!headers) {
      setRejectError("Your session expired. Please sign in again.");
      return;
    }

    const target = rejecting;
    setBusyId(target.id);
    setRejectError("");
    try {
      const response = await fetch("/api/accounting/reject-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ submissionId: target.id, reason: rejectReason, note: rejectNote.trim() }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result?.error || "Rejection failed.");

      setRejecting(null);
      setMessage({
        kind: "ok",
        text:
          result?.kind === "bill"
            ? `Payment rejected (${rejectReason}). The bill stays open so the customer can pay again${result?.emailed ? "; they were emailed." : "."}`
            : `Payment rejected (${rejectReason}). The application was cancelled${result?.emailed ? " and the customer was emailed." : "."}`,
      });
    } catch (error) {
      setRejectError(error instanceof Error ? friendlyError(error) : "Rejection failed.");
    } finally {
      setBusyId(null);
      void load(true);
    }
  }

  if (checkingAccess || (authorized && loading)) return <PkcLoader />;
  if (!authorized) return null;

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={staffRoles} />

      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>
              ← Accounting
            </Link>
            <h1>Payment verification</h1>
            <Link href="/accounting/signals" style={{ fontSize: 14, display: "inline-block", marginBottom: 6 }}>
              🚩 Fraud &amp; ops signals →
            </Link>
            <p>
              Check each GCash or bank payment against your own transaction history, then verify it. Verifying records the
              payment, emails the customer, and sets up their plan (new customers go to installation).
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load(true)} disabled={refreshing}>
            {refreshing ? "Refreshing…" : "↻ Refresh"}
          </button>
        </section>

        {loadError && (
          <div className={`${styles.notice} ${styles.error}`} role="alert">
            {loadError}
          </div>
        )}
        {message && (
          <div className={`${styles.notice} ${message.kind === "ok" ? styles.ok : styles.error}`} role="status">
            {message.text}
          </div>
        )}

        <div className={styles.tabs} role="tablist">
          {(["pending", "verified", "rejected", "all"] as Filter[]).map((key) => (
            <button
              key={key}
              role="tab"
              aria-selected={filter === key}
              className={filter === key ? styles.tabActive : styles.tab}
              onClick={() => setFilter(key)}
            >
              {key[0].toUpperCase() + key.slice(1)} <span>{counts[key]}</span>
            </button>
          ))}
        </div>

        {visible.length === 0 ? (
          <div className={styles.empty}>
            {filter === "pending" ? "No payments are waiting for verification." : "Nothing to show here."}
          </div>
        ) : (
          <div className={styles.list}>
            {visible.map((s) => {
              const client = s.client_id ? clients.get(s.client_id) : undefined;
              const request = s.service_request_id ? requests.get(s.service_request_id) : undefined;
              const bill = s.billing_id ? bills.get(s.billing_id) : undefined;
              const bucket = bucketOf(s.status);
              const mismatch = bill
                ? bucket === "pending" && Number(s.amount_claimed || 0) > Number(bill.balance || 0)
                : !!request?.requested_amount && Number(s.amount_claimed || 0) !== Number(request.requested_amount);
              const busy = busyId === s.id;

              return (
                <article key={s.id} className={styles.card}>
                  <header>
                    <div>
                      <strong>{client?.customer_name || "Unknown customer"}</strong>
                      <small>{client?.account_id || "No account ID"}</small>
                    </div>
                    <span className={`${styles.badge} ${styles[bucket]}`}>{bucket}</span>
                  </header>

                  <dl>
                    {s.billing_id ? (
                      <>
                        <div>
                          <dt>Paying bill</dt>
                          <dd>
                            {bill?.bill_id || "—"}
                            {bill?.due_date && <em> (due {formatDate(bill.due_date)})</em>}
                          </dd>
                        </div>
                        {(bill?.billing_period_start && bill?.billing_period_end) || (bill?.bill_date && bill?.due_date) ? (
                          <div>
                            <dt>{bill?.billing_period_start && bill?.billing_period_end ? "Billing period" : "Bill date to due date"}</dt>
                            <dd>
                              {bill?.billing_period_start && bill?.billing_period_end
                                ? `${formatDate(bill.billing_period_start)} – ${formatDate(bill.billing_period_end)}`
                                : `${formatDate(bill!.bill_date!)} – ${formatDate(bill!.due_date!)}`}
                            </dd>
                          </div>
                        ) : null}
                        {s.group_id && groupOf(s).length > 1 && (
                          <div>
                            <dt>One receipt</dt>
                            <dd>
                              {formatPeso(groupOf(s).reduce((sum, part) => sum + Number(part.amount_claimed || 0), 0))} for{" "}
                              {groupOf(s).length} bills
                              <em> (approving or rejecting this does all of them)</em>
                            </dd>
                          </div>
                        )}
                        <div>
                          <dt>Still owed on bill</dt>
                          <dd>
                            {formatPeso(bill?.balance)}
                            {Number(bill?.paid || 0) > 0 && <em> ({formatPeso(bill?.paid)} already paid)</em>}
                          </dd>
                        </div>
                      </>
                    ) : (
                      <div>
                        <dt>Plan</dt>
                        <dd>{planLabel(request?.requested_plan) || "—"}</dd>
                      </div>
                    )}
                    <div>
                      <dt>Amount paid</dt>
                      <dd className={mismatch ? styles.bad : undefined}>
                        {formatPeso(s.amount_claimed)}
                        {mismatch && !bill && <em> (expected payment is {formatPeso(request?.requested_amount)})</em>}
                        {mismatch && bill && <em> (more than the {formatPeso(bill.balance)} owed)</em>}
                        {bill && !mismatch && bucket === "pending" && Number(s.amount_claimed || 0) < Number(bill.balance || 0) && (
                          <em> (partial payment)</em>
                        )}
                      </dd>
                    </div>
                    {s.source === "messenger" && (
                      <div>
                        <dt>Sent through</dt>
                        <dd>Facebook Messenger (no app)</dd>
                      </div>
                    )}
                    {s.gcash_mobile && (
                      <div>
                        <dt>Paid from GCash</dt>
                        <dd className={styles.mono}>{s.gcash_mobile}</dd>
                      </div>
                    )}
                    {s.bank_name && (
                      <div>
                        <dt>Bank</dt>
                        <dd>{s.bank_name}</dd>
                      </div>
                    )}
                    {request?.installation_area && (
                      <div>
                        <dt>Install at</dt>
                        <dd>
                          {request.installation_area}
                          {request.installation_location_type === "other" && <em> (different from account address)</em>}
                        </dd>
                      </div>
                    )}
                    <div>
                      <dt>Method</dt>
                      <dd>{s.collected_by ? "Cash (collector)" : s.payment_method || "—"}</dd>
                    </div>
                    {s.collected_by && (
                      <>
                        <div>
                          <dt>Collected by</dt>
                          <dd>
                            <strong>{s.collector_name || "Collector"}</strong>
                            {s.captured_at && <em> ({new Date(s.captured_at).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" })})</em>}
                          </dd>
                        </div>
                        <div>
                          <dt>Paid by</dt>
                          <dd>{s.paid_by || "—"}</dd>
                        </div>
                        <div>
                          <dt>Where</dt>
                          <dd>
                            {s.latitude != null && s.longitude != null ? (
                              <a href={`https://www.google.com/maps?q=${s.latitude},${s.longitude}`} target="_blank" rel="noreferrer">
                                Open map
                              </a>
                            ) : (
                              <em>No location (GPS was off)</em>
                            )}
                          </dd>
                        </div>
                      </>
                    )}
                    <div>
                      <dt>Reference no.</dt>
                      <dd className={styles.mono}>{s.reference_number || "—"}</dd>
                    </div>
                    <div>
                      <dt>Paid on</dt>
                      <dd>{formatDate(s.payment_date)}</dd>
                    </div>
                    <div>
                      <dt>Submitted</dt>
                      <dd>{formatDate(s.created_at)}</dd>
                    </div>
                  </dl>

                  {bucket === "pending" && duplicates.has(s.id) && (() => {
                    const dup = duplicates.get(s.id)!;
                    const already = bucketOf(dup.twin.status) === "verified";
                    const what =
                      dup.reason === "both"
                        ? "the same reference number and the same receipt image"
                        : dup.reason === "image"
                          ? "the same receipt image"
                          : "the same reference number";
                    const twinName =
                      (dup.twin.client_id && clients.get(dup.twin.client_id)?.customer_name) || "another account";
                    const whose = dup.twin.client_id === s.client_id ? "on this same account" : `on ${twinName}`;
                    return (
                      <p
                        role="alert"
                        style={{
                          background: already ? "#fee2e2" : "#fef3c7",
                          color: already ? "#991b1b" : "#92400e",
                          border: `1px solid ${already ? "#fca5a5" : "#fcd34d"}`,
                          borderRadius: 8,
                          padding: "8px 10px",
                          margin: "8px 0",
                          fontSize: 13,
                          fontWeight: 600,
                        }}
                      >
                        ⚠ Possible duplicate — {what} was {already ? "already approved" : "also submitted"} {whose} on{" "}
                        {formatDate(dup.twin.created_at)}. Check carefully before approving.
                      </p>
                    );
                  })()}
                  {bucket === "pending" && (() => {
                    const note = amountIssue(s);
                    if (!note) return null;
                    return (
                      <p
                        role="alert"
                        style={{
                          background: "#fef3c7",
                          color: "#92400e",
                          border: "1px solid #fcd34d",
                          borderRadius: 8,
                          padding: "8px 10px",
                          margin: "8px 0",
                          fontSize: 13,
                          fontWeight: 600,
                        }}
                      >
                        💳 Amount mismatch — {note}
                      </p>
                    );
                  })()}
                  {bucket === "pending" && ocr[s.id] && ocr[s.id].state !== "loading" && (() => {
                    const r = ocr[s.id];
                    if (r.state === "error") {
                      return (
                        <p style={{ color: "#6b7280", fontSize: 13, margin: "8px 0" }}>
                          🔍 Couldn&apos;t read the receipt clearly — check it by eye.
                        </p>
                      );
                    }
                    const bad = r.refMatch === false || r.amountMatch === false;
                    const typedRef = String(s.reference_number || "").replace(/\D/g, "");
                    const lines: string[] = [];
                    if (r.ref) {
                      lines.push(
                        `Ref on image ${r.ref}` +
                          (r.refMatch === false ? ` ✗ (typed ${typedRef || "—"})` : r.refMatch ? " ✓" : ""),
                      );
                    }
                    if (r.amount != null) {
                      lines.push(
                        `Amount on image ${formatPeso(r.amount)}` +
                          (r.amountMatch === false
                            ? ` ✗ (claimed ${formatPeso(Number(s.amount_claimed || 0))})`
                            : r.amountMatch
                              ? " ✓"
                              : ""),
                      );
                    }
                    if (!r.ref && r.amount == null) lines.push("no reference or amount found on the image");
                    return (
                      <p
                        role="alert"
                        style={{
                          background: bad ? "#fef3c7" : "#dcfce7",
                          color: bad ? "#92400e" : "#166534",
                          border: `1px solid ${bad ? "#fcd34d" : "#86efac"}`,
                          borderRadius: 8,
                          padding: "8px 10px",
                          margin: "8px 0",
                          fontSize: 13,
                          fontWeight: 600,
                        }}
                      >
                        🔍 {bad ? "Receipt doesn’t match — " : "Receipt reads: "}
                        {lines.join(" · ")}
                      </p>
                    );
                  })()}
                  {bucket === "pending" && (receiptUrls[s.id] || remitUrls[s.id]) && proofFor !== s.id && (
                    // Side by side: what the customer sent, and the technician's remit photo.
                    <div style={{ display: "grid", gridTemplateColumns: remitUrls[s.id] && receiptUrls[s.id] ? "1fr 1fr" : "1fr", gap: 10 }}>
                      {receiptUrls[s.id] && (
                        <a href={receiptUrls[s.id]} target="_blank" rel="noreferrer" className={styles.proof} style={{ display: "block" }}>
                          <small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>Customer&apos;s receipt</small>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={receiptUrls[s.id]} alt="Customer payment receipt" />
                        </a>
                      )}
                      {remitUrls[s.id] && (
                        <a href={remitUrls[s.id]} target="_blank" rel="noreferrer" className={styles.proof} style={{ display: "block" }}>
                          <small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>{s.collected_by ? "Collector&apos;s remit (money handed in)" : "Technician&apos;s remit (money handed in)"}</small>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={remitUrls[s.id]} alt="Remit photo" />
                        </a>
                      )}
                    </div>
                  )}
                  {bucket === "pending" && needsRemit(s, bills) && !s.collected_by && !s.remit_proof_path && (
                    <p className={styles.reason}>Cash installation fee: waiting for the technician to finish the job, hand in the cash, and press Remit in the app with a photo of it.</p>
                  )}
                  {bucket === "pending" && s.collected_by && !s.approved_at && (
                    <p className={styles.reason}>Collected cash: approve the details first. The bill is paid only when you verify it after the collector remits the cash.</p>
                  )}
                  {bucket === "pending" && s.collected_by && s.approved_at && !s.remit_proof_path && !s.remittance_id && (
                    <p className={styles.reason}>Approved. Waiting for the collector to press Remit on this bill in the app and send a photo of the cash, then verify it.</p>
                  )}
                  {bucket === "pending" && !s.proof_path && (
                    <p className={styles.reason}>No receipt was attached to this payment.</p>
                  )}

                  {bucket === "pending" && isOnline(s) && (
                    <p className={styles.reason}>
                      {s.admin_check_status === "Received" ? (
                        <>
                          <strong>Admin confirmed ✓</strong> this {s.payment_method} payment
                          {s.admin_check_by ? ` (by ${s.admin_check_by})` : ""}. You can verify it now.
                        </>
                      ) : s.admin_check_status === "NotFound" ? (
                        <>
                          <strong>Admin could not find</strong> this {s.payment_method} payment
                          {s.admin_check_by ? ` (by ${s.admin_check_by})` : ""} — reject it.
                          {s.admin_check_note ? ` “${s.admin_check_note}”` : ""}
                        </>
                      ) : s.admin_check_status === "Waiting" ? (
                        <>Sent to the admin. Waiting for their “Received” or “Not found” reply…</>
                      ) : (
                        <>
                          Online payment: send it to the admin to confirm the money arrived in {s.payment_method}, then
                          verify.
                        </>
                      )}
                    </p>
                  )}

                  {bucket === "rejected" && s.reject_reason && (
                    <p className={styles.reason}>
                      <strong>Reason:</strong> {s.reject_reason}
                      {s.reject_note ? ` - ${s.reject_note}` : ""}
                    </p>
                  )}

                  <div className={styles.actions}>
                    {bucket !== "verified" && (
                      <button
                        className={styles.ghost}
                        title="Delete a test or wrong entry. Staff can delete only their own cash entries from the last day; remitted cash is admin only."
                        onClick={() =>
                          void recordDelete({ table: "payment_submissions", id: s.id, what: `this payment proof (${formatPeso(Number(s.amount_claimed || 0))})`, isAdmin: staffRoles.includes("admin") }).then(
                            (ok) => ok && void load(true),
                          )
                        }
                      >
                        Delete
                      </button>
                    )}
                    <button className={styles.ghost} onClick={() => void viewProof(s)}>
                      {proofFor === s.id ? "Hide receipt" : "View receipt"}
                    </button>
                    {bucket === "pending" && s.proof_path && (
                      <button
                        className={styles.ghost}
                        disabled={ocr[s.id]?.state === "loading"}
                        onClick={() => void runOcr(s)}
                      >
                        {ocr[s.id]?.state === "loading" ? "Reading…" : "Read and check receipt"}
                      </button>
                    )}
                    {bucket === "pending" && isOnline(s) && s.admin_check_status !== "Received" && (
                      <button
                        className={styles.ghost}
                        disabled={busy || s.admin_check_status === "Waiting"}
                        title="Ask the admin to check that this payment arrived"
                        onClick={() => void escalate(s)}
                      >
                        {s.admin_check_status === "Waiting"
                          ? "Waiting for admin…"
                          : s.admin_check_status === "NotFound"
                            ? "Re-send to admin"
                            : "📨 Send to admin"}
                      </button>
                    )}
                    {bucket === "pending" && (
                      <>
                        <button className={styles.reject} disabled={busy} onClick={() => openReject(s)}>
                          Reject
                        </button>
                        {s.collected_by && !s.approved_at ? (
                          <button className={styles.verify} disabled={busy} onClick={() => void approveCollected(s)}>
                            {busy ? "Working..." : "Approve payment"}
                          </button>
                        ) : (
                          <button
                            className={styles.verify}
                            disabled={
                              busy ||
                              (needsRemit(s, bills) && !s.remit_proof_path && !s.remittance_id) ||
                              (isOnline(s) && s.admin_check_status !== "Received")
                            }
                            title={
                              isOnline(s) && s.admin_check_status !== "Received"
                                ? s.admin_check_status === "Waiting"
                                  ? "Waiting for the admin to confirm this payment"
                                  : s.admin_check_status === "NotFound"
                                    ? "The admin did not find this payment — reject it"
                                    : "Send it to the admin to confirm the money arrived first"
                                : needsRemit(s, bills) && !s.remit_proof_path && !s.remittance_id
                                  ? s.collected_by
                                    ? "Waiting for the collector to remit this cash (photo)"
                                    : "Waiting for the technician's remit photo"
                                  : undefined
                            }
                            onClick={() => verify(s)}
                          >
                            {busy ? "Working..." : "Verify payment"}
                          </button>
                        )}
                      </>
                    )}
                  </div>

                  {proofFor === s.id && (
                    <div className={styles.proof}>
                      {proofError ? (
                        <p>{proofError}</p>
                      ) : proofUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={proofUrl} alt="Customer payment receipt" />
                      ) : (
                        <p>Loading receipt…</p>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {rejecting && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => setRejecting(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Reject payment" onClick={(e) => e.stopPropagation()}>
            <h2>Reject this payment?</h2>
            <p className={styles.modalLead}>
              {clients.get(rejecting.client_id || "")?.customer_name || "The customer"} will see the reason and can{" "}
              {rejecting.billing_id ? "pay the bill again (it stays open)" : "apply again"}.
            </p>

            <div className={styles.reasons}>
              {REJECT_REASONS.map((reason) => (
                <label key={reason} className={rejectReason === reason ? styles.reasonOn : styles.reasonOff}>
                  <input type="radio" name="reason" checked={rejectReason === reason} onChange={() => setRejectReason(reason)} />
                  {reason}
                </label>
              ))}
            </div>

            <textarea
              className={styles.noteBox}
              placeholder={rejectReason === "Other" ? "Explain the reason (required)" : "Optional note for the customer"}
              value={rejectNote}
              maxLength={300}
              onChange={(e) => setRejectNote(e.target.value)}
              rows={3}
            />

            {rejectError && <div className={styles.modalError}>{rejectError}</div>}

            <div className={styles.modalActions}>
              <button className={styles.ghost} onClick={() => setRejecting(null)}>
                Cancel
              </button>
              <button className={styles.reject} disabled={busyId === rejecting.id} onClick={() => void confirmReject()}>
                {busyId === rejecting.id ? "Rejecting…" : "Reject payment"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirming && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => setConfirming(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Verify payment" onClick={(e) => e.stopPropagation()}>
            <h2>{confirming.headline}</h2>
            <p className={styles.modalLead}>Check your own GCash or bank history before you confirm.</p>

            <dl className={styles.confirmFacts}>
              {confirming.facts.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd className={label === "Reference" ? styles.mono : undefined}>{value}</dd>
                </div>
              ))}
            </dl>

            <p className={styles.modalLead}>{confirming.detail}</p>

            <div className={styles.modalActions}>
              <button className={styles.ghost} onClick={() => setConfirming(null)}>
                Not yet
              </button>
              <button
                className={styles.verify}
                onClick={() => {
                  const target = confirming.submission;
                  setConfirming(null);
                  void runVerify(target);
                }}
              >
                Yes, it arrived
              </button>
            </div>
          </div>
        </div>
      )}

      {needsSecondary && (
        <div className={styles.modalBackdrop} role="presentation">
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Secondary password">
            <h2>Confirm with your secondary password</h2>
            <p className={styles.modalLead}>
              This payment is {formatPeso(groupOf(needsSecondary).reduce((sum, part) => sum + Number(part.amount_claimed || 0), 0))}. Large amounts need your secondary password before they are approved.
            </p>

            <input
              className={styles.noteBox}
              type="password"
              autoComplete="current-password"
              placeholder="Secondary password"
              value={secondaryPassword}
              onChange={(e) => setSecondaryPassword(e.target.value)}
              autoFocus
            />

            {secondaryError && <div className={styles.modalError}>{secondaryError}</div>}

            <div className={styles.modalActions}>
              <button
                className={styles.ghost}
                onClick={() => {
                  setNeedsSecondary(null);
                  setSecondaryPassword("");
                  setSecondaryError("");
                }}
              >
                Cancel
              </button>
              <button
                className={styles.verify}
                disabled={!secondaryPassword || busyId === needsSecondary.id}
                onClick={() => void runVerify(needsSecondary, secondaryPassword)}
              >
                {busyId === needsSecondary.id ? "Checking…" : "Approve payment"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
