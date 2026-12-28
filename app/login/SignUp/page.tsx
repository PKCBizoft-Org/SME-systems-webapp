"use client";

/* Verify email, then collect customer details and create the customer record. */
/* eslint-disable @next/next/no-html-link-for-pages */

import { FormEvent, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabaseClient";
import s from "../login.module.css";
import sx from "./signup.module.css";
import { friendlyError } from "@/lib/friendlyError";

type LocationType = "region" | "province" | "city_municipality" | "barangay";
type Location = {
  code: string;
  name: string;
  location_type: LocationType;
  parent_code: string | null;
};

type Business = { id: string; name: string; slug: string | null };

const RESEND_SECONDS = 45;

// The site's own sign-up steps, the same ones the app uses. Gives back what went wrong, or "".
// (Not supabase.auth.signUp: Supabase has no mail server here, so its email never reaches customers.)
async function callSignup(step: "signup" | "verify-signup" | "resend-signup", body: object): Promise<string> {
  try {
    const response = await fetch(`/api/auth/${step}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) return "";
    const result = await response.json().catch(() => ({}));
    return result.error || "Something went wrong. Please try again.";
  } catch {
    return "Connection lost. Please try again.";
  }
}

export default function SignupPage() {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  // Businesses on BIZOFT that take customer sign-ups. With one, it is chosen for you.
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [business, setBusiness] = useState("");
  const [referralCode, setReferralCode] = useState("");
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const ref = qs.get("ref");
    (async () => {
      const { data } = await supabase.rpc("public_businesses");
      if (ref) setReferralCode(ref.trim().toUpperCase());
      const list = ((data || []) as Business[]).filter((b) => b.slug);
      setBusinesses(list);
      const wanted = qs.get("business");
      const pick = list.find((b) => b.slug === wanted) ?? (list.length === 1 ? list[0] : undefined);
      if (pick?.slug) setBusiness(pick.slug);
    })();
  }, [supabase]);
  const businessName = businesses.find((b) => b.slug === business)?.name ?? "";
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [mobile, setMobile] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [purok, setPurok] = useState("");
  const [regionCode, setRegionCode] = useState("");
  const [provinceCode, setProvinceCode] = useState("");
  const [cityCode, setCityCode] = useState("");
  const [barangayCode, setBarangayCode] = useState("");
  const [regions, setRegions] = useState<Location[]>([]);
  const [provinces, setProvinces] = useState<Location[]>([]);
  const [cities, setCities] = useState<Location[]>([]);
  const [barangays, setBarangays] = useState<Location[]>([]);
  const [loadingLocations, setLoadingLocations] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [error, setError] = useState("");
  const [stage, setStage] = useState<"email" | "code" | "details">("email");
  const [code, setCode] = useState("");
  const [wait, setWait] = useState(0);
  const [success, setSuccess] = useState("");

  // The dropdowns are backed by the full Philippine geographic hierarchy stored in
  // public.ph_locations. The hierarchy is: Region -> Province -> City/Municipality -> Barangay.
  // Run the supplied PSGC importer once to populate the table with the complete dataset
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingLocations(true);
      setError("");
      const { data, error } = await supabase
        .from("ph_locations")
        .select("code,name,location_type,parent_code")
        .eq("location_type", "region")
        .eq("is_active", true)
        .order("name");

      if (cancelled) return;
      if (error) {
        setError(`Unable to load Philippine regions: ${friendlyError(error)}`);
        setRegions([]);
      } else {
        setRegions((data || []) as Location[]);
      }
      setLoadingLocations(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [supabase]);

  useEffect(() => {
    let cancelled = false;

    if (!regionCode) return;
    (async () => {
      const { data, error } = await supabase
        .from("ph_locations")
        .select("code,name,location_type,parent_code")
        .eq("location_type", "province")
        .eq("parent_code", regionCode)
        .eq("is_active", true)
        .order("name");

      if (cancelled) return;
      if (error)
        setError(
          `Unable to load provinces for the selected region: ${error.message}`,
        );
      else setProvinces((data || []) as Location[]);
    })();

    return () => {
      cancelled = true;
    };
  }, [regionCode, supabase]);

  useEffect(() => {
    let cancelled = false;

    if (!provinceCode) return;
    (async () => {
      const { data, error } = await supabase
        .from("ph_locations")
        .select("code,name,location_type,parent_code")
        .eq("location_type", "city_municipality")
        .eq("parent_code", provinceCode)
        .eq("is_active", true)
        .order("name");

      if (cancelled) return;
      if (error)
        setError(
          `Unable to load cities/municipalities for the selected province: ${error.message}`,
        );
      else setCities((data || []) as Location[]);
    })();

    return () => {
      cancelled = true;
    };
  }, [provinceCode, supabase]);

  useEffect(() => {
    let cancelled = false;

    if (!cityCode) return;
    (async () => {
      const { data, error } = await supabase
        .from("ph_locations")
        .select("code,name,location_type,parent_code")
        .eq("location_type", "barangay")
        .eq("parent_code", cityCode)
        .eq("is_active", true)
        .order("name");

      if (cancelled) return;
      if (error)
        setError(
          `Unable to load barangays for the selected city/municipality: ${error.message}`,
        );
      else setBarangays((data || []) as Location[]);
    })();

    return () => {
      cancelled = true;
    };
  }, [cityCode, supabase]);

  const selectedRegion = regions.find((x) => x.code === regionCode),
    selectedProvince = provinces.find((x) => x.code === provinceCode),
    selectedCity = cities.find((x) => x.code === cityCode),
    selectedBarangay = barangays.find((x) => x.code === barangayCode);
  const addressPreview = [
    purok.trim(),
    selectedBarangay?.name,
    selectedCity?.name,
    selectedProvince?.name,
    selectedRegion?.name,
  ]
    .filter(Boolean)
    .join(", ");

  useEffect(() => {
    let active = true;
    void supabase.auth.getUser().then(({ data }) => {
      if (!active || !data.user?.email_confirmed_at) return;
      setEmail(data.user.email ?? "");
      if (data.user.user_metadata?.registration_pending) {
        if (data.user.user_metadata.business) setBusiness(data.user.user_metadata.business);
        if (data.user.user_metadata.referral_code) setReferralCode(data.user.user_metadata.referral_code);
        setStage("details");
      }
    });
    return () => { active = false };
  }, [supabase]);

  // Counts down to when a new code may be asked for.
  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setWait((n) => n - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  async function handleEmailSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const mail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return setError("Enter a valid email.");
    if (password.length < 8) return setError("Password must be at least 8 characters.");
    if (password !== confirmPassword) return setError("Passwords do not match.");
    setError("");
    setSuccess("");
    setSubmitting(true);
    const problem = await callSignup("signup", {
      email: mail, password, email_only: true,
      business: business || null, referral_code: referralCode.trim() || null,
    });
    setSubmitting(false);
    if (problem) return setError(problem);
    setEmail(mail);
    setCode("");
    setWait(RESEND_SECONDS);
    setStage("code");
  }

  async function handleCodeSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (code.length !== 6) return setError("Enter the 6-digit code from your email.");
    setError("");
    setSuccess("");
    setSubmitting(true);
    const problem = await callSignup("verify-signup", { email, code });
    const signIn = problem ? null : await supabase.auth.signInWithPassword({ email, password });
    setSubmitting(false);
    if (problem) return setError(problem);
    if (signIn?.error) return setError("Your email is confirmed. Sign in to finish your details.");
    setStage("details");
  }

  async function resendCode() {
    setError("");
    setSuccess("");
    const problem = await callSignup("resend-signup", { email });
    if (problem) return setError(problem);
    setWait(RESEND_SECONDS);
    setSuccess("We sent you a new code. Use the newest one.");
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError("");
    const name = fullName.trim(), p = purok.trim();
    const cleanMobile = mobile.replace(/[\s-]/g, "");
    if (!name) return setError("Please enter your full name.");
    if (!/^(\+63|0)9\d{9}$/.test(cleanMobile)) return setError("Please enter a valid mobile number.");
    if (!regionCode || !provinceCode || !cityCode || !barangayCode)
      return setError(
        "Please complete your Region, Province, City/Municipality, and Barangay.",
      );
    if (!p) return setError("Please enter your Purok or street.");
    if (businesses.length > 1 && !business && !referralCode.trim())
      return setError("Choose the business you are a customer of.");
    if (!agreed)
      return setError("Please accept the Terms and Conditions and the Privacy Policy to continue.");
    setSubmitting(true);
    try {
      const { data: userResult, error: userError } = await supabase.auth.getUser();
      if (userError || !userResult.user?.email_confirmed_at) throw new Error("Confirm your email first.");
      const { error: updateError } = await supabase.auth.updateUser({ data: {
        full_name: name, mobile_number: cleanMobile.startsWith("+63") ? "0" + cleanMobile.slice(3) : cleanMobile,
        purok: p, barangay_code: barangayCode, city_municipality_code: cityCode,
        province_code: provinceCode, region_code: regionCode,
        terms_accepted_at: new Date().toISOString(), terms_version: "2026-10-15",
        ...(business ? { business } : {}),
        ...(referralCode.trim() ? { referral_code: referralCode.trim().toUpperCase() } : {}),
        registration_pending: true
      } });
      if (updateError) throw updateError;
      const { error: finishError } = await supabase.rpc("finish_verified_customer_signup");
      if (finishError) throw finishError;
      await supabase.auth.updateUser({ data: { registration_pending: false } });
      setSuccess("Registration complete. Continue to the app to select your plan.");
      window.setTimeout(() => router.replace("/welcome"), 1200);
    } catch (err) {
      const signedOut = err instanceof Error && err.message === "Confirm your email first.";
      setError(signedOut
        ? "You are no longer signed in. Sign in again to finish your details."
        : "We couldn't create your account right now. Please check your details and try again.");
    } finally {
      setSubmitting(false);
    }
  }


  return (
    <div className={s.page} data-public-page="">
      <header className={s.header}>
        <nav className={s.nav} aria-label="Primary navigation">
          <a className={s.brand} href="/" aria-label="PKC BIZOFT home">
            <img src="/pkc-logo.webp" alt="" width={32} height={32} />
            <span>PKC BIZOFT</span>
          </a>
          <div className={s.navLinks}>
            <a href="/">Home</a>
            <a href="/login">Sign in</a>
          </div>
        </nav>
      </header>

      <main className={`${s.main} ${sx.main}`}>
        <section className={`${s.card} ${stage === "details" ? sx.card : ""}`} aria-labelledby="signup-title">
          <div className={sx.top}>
            <div>
              <p className={s.kicker}>{businessName || "Customer account"}</p>
              <h1 id="signup-title" className={`${s.title} ${sx.title}`}>Create your account</h1>
            </div>
            <p className={sx.already}>For customers of a business on BIZOFT. Run a business? <a href="/#contact">Talk to us</a>. Already have an account? <a href="/login">Sign in</a></p>
          </div>

          {stage === "email" ? <form key="email" className={sx.form} onSubmit={handleEmailSubmit}>
            <label className={s.label}>
              Email address
              <input className={s.input} type="email" autoComplete="email" placeholder="you@example.com" value={email}
                onChange={(e) => setEmail(e.target.value)} required />
            </label>
            <label className={s.label}>
              Password
              <input className={s.input} type="password" autoComplete="new-password" placeholder="At least 8 characters" value={password}
                onChange={(e) => setPassword(e.target.value)} required minLength={8} />
            </label>
            <label className={s.label}>
              Confirm password
              <input className={s.input} type="password" autoComplete="new-password" value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)} required minLength={8} />
            </label>
            {error && <p className={s.message} role="alert">{error}</p>}
            <button className={s.btn} type="submit" disabled={submitting} aria-busy={submitting}>
              {submitting ? "Sending code…" : "Send verification code"}
            </button>
            <p className={sx.fine}>We will email you a 6-digit code. After that you add your name and address.</p>
          </form> : stage === "code" ? <form key="code" className={sx.form} onSubmit={handleCodeSubmit}>
            <p className={s.note}>
              We sent a 6-digit code to <b>{email}</b>. It works for 10 minutes. Not there? Check your Spam folder.
            </p>
            <label className={s.label}>
              Verification code
              <input className={s.input} inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={code} autoFocus
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
            </label>
            {error && <p className={s.message} role="alert">{error}</p>}
            {success && <p className={`${s.message} ${s.ok}`} role="status">{success}</p>}
            <button className={s.btn} type="submit" disabled={submitting} aria-busy={submitting}>
              {submitting ? "Checking…" : "Confirm email"}
            </button>
            <div className={`${s.row} ${sx.inline}`}>
              <button className={s.textButton} type="button" onClick={() => { setError(""); setSuccess(""); setStage("email"); }}>
                Use a different email
              </button>
              <button className={s.textButton} type="button" disabled={wait > 0} onClick={resendCode}>
                {wait > 0 ? `Resend code in ${wait}s` : "Resend code"}
              </button>
            </div>
          </form> : <form key="details" className={sx.form} onSubmit={handleSubmit} noValidate>
           <div className={sx.cols}>
            <div className={sx.section}>
              <h2 className={sx.sectionTitle}>Your details</h2>
              <label className={s.label}>
                Full name
                <input className={s.input} value={fullName} placeholder="Juan Dela Cruz" autoComplete="name"
                       onChange={(e) => { setFullName(e.target.value); setError(""); }} />
              </label>
              <label className={s.label}>
                Email
                <input className={s.input} type="email" value={email} readOnly
                       autoComplete="email" inputMode="email" spellCheck={false} />
              </label>
              <label className={s.label}>
                Mobile number (GCash)
                <input className={s.input} type="tel" inputMode="tel" autoComplete="tel" value={mobile}
                       placeholder="09123456789"
                       onChange={(e) => { setMobile(e.target.value); setError(""); }} />
              </label>
              {businesses.length > 1 && (
                <label className={s.label}>
                  Your business
                  <select className={`${s.input} ${sx.select}`} value={business}
                          onChange={(e) => { setBusiness(e.target.value); setError(""); }}>
                    <option value="">Choose who provides your service</option>
                    {businesses.map((b) => <option key={b.id} value={b.slug ?? ""}>{b.name}</option>)}
                  </select>
                </label>
              )}
              <label className={s.label}>
                Referral code (optional)
                <input className={s.input} value={referralCode} placeholder="Have a code from a friend?"
                       autoCapitalize="characters" spellCheck={false}
                       onChange={(e) => { setReferralCode(e.target.value.toUpperCase()); setError(""); }} />
              </label>
            </div>


            <div className={sx.section}>
              <h2 className={sx.sectionTitle}>Address</h2>
              <label className={s.label}>
                Purok / street
                <input className={s.input} value={purok} placeholder="Purok 5, Rizal Street" autoComplete="street-address"
                       onChange={(e) => { setPurok(e.target.value); setError(""); }} />
              </label>
              <div className={sx.two}>
                <label className={s.label}>
                  Region
                  <select className={`${s.input} ${sx.select}`} value={regionCode} disabled={loadingLocations}
                          onChange={(e) => {
                            setRegionCode(e.target.value);
                            setProvinceCode("");
                            setCityCode("");
                            setBarangayCode("");
                            setProvinces([]);
                            setCities([]);
                            setBarangays([]);
                            setError("");
                          }}>
                    <option value="">{loadingLocations ? "Loading…" : regions.length ? "Select region" : "No regions loaded"}</option>
                    {regions.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
                  </select>
                </label>
                <label className={s.label}>
                  Province
                  <select className={`${s.input} ${sx.select}`} value={provinceCode} disabled={!regionCode}
                          onChange={(e) => {
                            setProvinceCode(e.target.value);
                            setCityCode("");
                            setBarangayCode("");
                            setCities([]);
                            setBarangays([]);
                            setError("");
                          }}>
                    <option value="">{regionCode ? (provinces.length ? "Select province" : "No provinces found") : "Pick a region first"}</option>
                    {provinces.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
                  </select>
                </label>
                <label className={s.label}>
                  City / municipality
                  <select className={`${s.input} ${sx.select}`} value={cityCode} disabled={!provinceCode}
                          onChange={(e) => {
                            setCityCode(e.target.value);
                            setBarangayCode("");
                            setBarangays([]);
                            setError("");
                          }}>
                    <option value="">{provinceCode ? (cities.length ? "Select city" : "None found") : "Pick a province first"}</option>
                    {cities.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
                  </select>
                </label>
                <label className={s.label}>
                  Barangay
                  <select className={`${s.input} ${sx.select}`} value={barangayCode} disabled={!cityCode}
                          onChange={(e) => { setBarangayCode(e.target.value); setError(""); }}>
                    <option value="">{cityCode ? (barangays.length ? "Select barangay" : "None found") : "Pick a city first"}</option>
                    {barangays.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
                  </select>
                </label>
              </div>
              {addressPreview && (
                <p className={sx.preview}>Address: <b>{addressPreview}</b></p>
              )}
            </div>
           </div>

            {error && <p className={s.message} role="alert">{error}</p>}
            {success && <p className={`${s.message} ${s.ok}`} role="status">{success}</p>}

            <div className={sx.bottom}>

            <label className={sx.agree}>
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              <span>
                I am at least 18 and I agree to the{" "}
                <a href="/terms" target="_blank" rel="noreferrer">Terms and Conditions</a> and the{" "}
                <a href="/privacy" target="_blank" rel="noreferrer">Privacy Policy</a>, including how my details,
                location and photos are used to provide the service.
              </span>
            </label>

              <div className={sx.submit}>
                <button className={s.btn} type="submit" disabled={submitting || loadingLocations} aria-busy={submitting}>
                  {submitting ? "Creating account…" : "Create account"}
                </button>
                <p className={sx.fine}>
                  This creates your customer account{businessName ? ` with ${businessName}` : ""}. You will use it in the PKC NetLink app to see your bills, pay and ask for repairs.
                </p>
              </div>
            </div>
          </form>}
        </section>
      </main>

      <footer className={s.footer}>
        <span>© 2026 PKC BIZOFT</span>
        <a href="/terms">Terms</a>
        <a href="/privacy">Privacy</a>
        <a href="/cookies">Cookies</a>
      </footer>
    </div>
  );
}
