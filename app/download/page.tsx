import type { Metadata } from "next";
import Link from "next/link";
import { SiteFooter, SiteHeader } from "../components/SiteHeader";
import shared from "../components/site-pages.module.css";
import styles from "./download.module.css";
import { PhoneDemo } from "./PhoneDemo";

export const metadata: Metadata = {
  title: "Get the app",
  description: "Get the PKC NetLink app, powered by BIZOFT, for Android or iPhone: customers pay bills, follow requests and chat with technicians. Technicians and collectors run their work in it too.",
};

const REPO = "pkcbizoft26gh/pkc-bizoft-mobile";
// The file name must match the release asset; the same link the website used
// to start the download directly.
const APK_URL = `https://github.com/${REPO}/releases/latest/download/app-release.apk`;
const RELEASES_URL = `https://github.com/${REPO}/releases`;

type Business = {
  id: string;
  name: string;
  slug: string | null;
  referral_enabled: boolean;
  referral_reward: number | string;
  referral_fee: number | string;
};

// Businesses on BIZOFT that take customer sign-ups, with their own referral rules.
// Public data (an anon-callable function). If it fails the page still works.
async function getBusinesses(): Promise<Business[]> {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return [];
    const res = await fetch(`${url}/rest/v1/rpc/public_businesses`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: "{}",
      next: { revalidate: 300 },
    });
    if (!res.ok) return [];
    return (await res.json()) as Business[];
  } catch {
    return [];
  }
}

const peso = (v: number | string) => `₱${Number(v).toLocaleString("en-PH", { maximumFractionDigits: 2 })}`;

type ReleaseInfo = {
  version: string;
  size: string | null;
};

// Reads what the download button will fetch, so the page always matches the
// newest release. This deliberately avoids the GitHub REST API, whose
// anonymous rate limit is shared per server IP and runs out quickly. The
// public "latest release" redirect gives the version, and the response
// headers of the file itself give the size. If either fails the page still
// works: the details are simply omitted, and the download button does not
// depend on them.
async function getReleaseInfo(): Promise<ReleaseInfo | null> {
  try {
    const latest = await fetch(RELEASES_URL + "/latest", {
      redirect: "manual",
      next: { revalidate: 1800 },
    });
    const location = latest.headers.get("location") ?? "";
    const tag = decodeURIComponent(location.split("/releases/tag/")[1] ?? "").trim();
    if (!tag) return null;

    let size: string | null = null;
    try {
      const file = await fetch(APK_URL, { method: "HEAD", next: { revalidate: 1800 } });
      const bytes = Number(file.headers.get("content-length"));
      if (file.ok && Number.isFinite(bytes) && bytes > 0) {
        size = `${Math.round(bytes / 1024 / 1024)} MB`;
      }
    } catch {
      // Size is optional.
    }

    // Release tags look like "v1.3.7(LIVE)": show them as "v1.3.7 (LIVE)".
    return { version: tag.replace(/\s*\(([^)]*)\)\s*$/, " ($1)"), size };
  } catch {
    return null;
  }
}

const STEPS = [
  {
    title: "Download the file",
    text: "Tap Download APK. Your browser saves app-release.apk to your phone.",
  },
  {
    title: "Allow the install",
    text: "If Android asks, allow your browser to install unknown apps. This is normal for apps installed outside the Play Store.",
  },
  {
    title: "Open it and tap Install",
    text: "Open the downloaded file and confirm. Then sign in, or create the customer account for your business.",
  },
];

const FEATURES = [
  { icon: "₱", title: "Pay your bill", text: "Pay with GCash, Maya, GoTyme, BPI, bank transfer or cash, upload your receipt, and pay every open bill at once if you like." },
  { icon: "◈", title: "Track requests", text: "Request a plan change or help, and follow its status from start to finish." },
  { icon: "✦", title: "Refer and earn", text: "If your business runs a referral program, share your code and earn when friends become customers." },
  { icon: "⚙", title: "For staff too", text: "Technicians get their jobs, route and materials; collectors record cash payments, even with no signal." },
];

// These are the same rules shown inside the app's Refer & Earn screen.
const REFERRAL_STEPS = [
  "Open **Refer & Earn** in the app to find your personal referral code, then share it.",
  "Your friend installs the app and enters your code when they sign up. The code also signs them up with **the same business**.",
  "Once they are a **first-time customer, installed, and accounting confirms their qualifying payment**, the reward is added to your balance.",
];

function referralTerms(b: Business) {
  return [
  {
    value: peso(b.referral_reward),
    title: "For every person you refer",
    text: "Added once your referral is installed and their payment is confirmed. Signing up alone does not count.",
  },
  {
    value: peso(b.referral_fee),
    title: "Transfer fee",
    text: "Deducted from each withdrawal of your referral balance.",
  },
  {
    value: "∞",
    title: "No limit",
    text: "Being referred yourself doesn't stop you from referring others. Keep earning.",
  },
  ];
}

// Renders **bold** segments without needing a markdown library.
function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split("**").map((part, index) =>
        index % 2 === 1 ? <strong key={index}>{part}</strong> : part,
      )}
    </>
  );
}

export default async function DownloadPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // A shared referral link lands here as /download?ref=CODE: show the code and carry it to sign-up.
  const rawRef = (await searchParams).ref;
  const ref = typeof rawRef === "string" ? rawRef.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 32) : "";
  const refQuery = ref ? `ref=${encodeURIComponent(ref)}` : "";
  const [release, businesses] = await Promise.all([getReleaseInfo(), getBusinesses()]);
  const referring = businesses.filter((b) => b.referral_enabled && Number(b.referral_reward) > 0);

  const facts = [
    { label: "Platform", value: "Android 7.0+" },
    ...(release ? [{ label: "Version", value: release.version }] : []),
    ...(release?.size ? [{ label: "Size", value: release.size }] : []),
  ];

  return (
    <div className={shared.page}>
      <SiteHeader current="/download" />

      <main className={styles.main}>
        {/* ---------- hero ---------- */}
        <section className={`${styles.section} ${styles.hero}`}>
          <div>
            <p className={shared.kicker}>Android and iPhone</p>
            <h1 className={shared.title}>The PKC NetLink app.</h1>
            <p className={shared.lead}>
              Customers check their account, pay bills, follow requests and chat with their technician.
              Technicians run their jobs from it, and collectors record cash payments. Powered by BIZOFT.
            </p>

            <ul className={styles.facts} aria-label="App details">
              {facts.map((fact) => (
                <li key={fact.label} className={styles.fact}>
                  <span className={styles.factLabel}>{fact.label}</span>
                  <span className={styles.factValue}>{fact.value}</span>
                </li>
              ))}
            </ul>

            {ref && (
              <p className={styles.invite}>
                A friend invited you. Their referral code is <strong>{ref}</strong>. Download the app and enter
                it when you sign up, or <a href={`/login/SignUp?${refQuery}`}>sign up on the web</a> with the
                code already filled in. Already have the app?{" "}
                <a href={`/open-app?${refQuery}`}>Open it on sign-up</a> with the code filled in.
              </p>
            )}

            <div className={shared.actions}>
              {/* Plain link on purpose: this is a file download, not a page
                  navigation, and it only starts when the user clicks. */}
              <a href={APK_URL} download className={shared.primary}>
                Download APK
              </a>
              <a href="/app" className={shared.secondary}>
                Open on iPhone
              </a>
            </div>

            <p className={styles.note}>
              The APK is for Android phones. On an iPhone, open <a href="/app">bizoftph.com/app</a> in
              Safari, tap Share, then Add to Home Screen. See <a href="#businesses">businesses on the app</a>. The file is hosted on GitHub and is the official PKC
              NetLink build.
            </p>
          </div>

          <PhoneDemo />
        </section>

        {/* ---------- install ---------- */}
        <section className={styles.section} data-reveal id="install">
          <header className={styles.sectionHead}>
            <p className={styles.sectionKicker}>Install</p>
            <h2 className={styles.sectionTitle}>Up and running in three steps</h2>
            <p className={styles.sectionLead}>
              No Play Store needed. It takes about a minute.
            </p>
          </header>
          <ol className={styles.stepGrid}>
            {STEPS.map((step, index) => (
              <li key={step.title} className={styles.step} data-reveal>
                <span className={styles.stepNumber}>{index + 1}</span>
                <h3 className={styles.stepTitle}>{step.title}</h3>
                <p className={styles.stepText}>{step.text}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* ---------- features ---------- */}
        <section className={styles.section} data-reveal>
          <header className={styles.sectionHead}>
            <p className={styles.sectionKicker}>Inside the app</p>
            <h2 className={styles.sectionTitle}>What is in the app</h2>
          </header>
          <ul className={styles.featureGrid}>
            {FEATURES.map((feature) => (
              <li key={feature.title} className={styles.feature} data-reveal>
                <span className={styles.featureIcon} aria-hidden="true">
                  {feature.icon}
                </span>
                <h3 className={styles.featureTitle}>{feature.title}</h3>
                <p className={styles.featureText}>{feature.text}</p>
              </li>
            ))}
          </ul>
        </section>

        {/* ---------- businesses ---------- */}
        <section className={styles.section} data-reveal id="businesses">
          <header className={styles.sectionHead}>
            <p className={styles.sectionKicker}>Businesses on the app</p>
            <h2 className={styles.sectionTitle}>Who you can sign up with</h2>
            <p className={styles.sectionLead}>
              The app works for customers of these businesses. Pick yours when you create your account, or use a
              friend&apos;s referral code and you join their business. Run a business?{" "}
              <Link href="/#contact">Talk to us</Link> about putting it on BIZOFT.
            </p>
          </header>
          <ul className={styles.featureGrid}>
            {businesses.map((b) => (
              <li key={b.id} className={styles.feature}>
                <h3 className={styles.featureTitle}>{b.name}</h3>
                <p className={styles.featureText}>
                  {b.referral_enabled && Number(b.referral_reward) > 0
                    ? `Refer & Earn: ${peso(b.referral_reward)} per referral.`
                    : "No referral program right now."}
                </p>
                <a className={styles.businessLink} href={`/login/SignUp?business=${encodeURIComponent(b.slug ?? "")}${refQuery ? `&${refQuery}` : ""}`}>
                  Create a customer account →
                </a>
              </li>
            ))}
          </ul>
        </section>

        {/* ---------- referrals: one block per business that runs a program ---------- */}
        {referring.map((b, i) => (
        <section key={b.id} className={styles.section} data-reveal id={i === 0 ? "referrals" : undefined}>
          <div className={styles.referral}>
            <div className={styles.referralTop}>
              <div>
                <p className={styles.sectionKicker}>Refer &amp; Earn · {b.name}</p>
                <div className={styles.bigReward}>
                  <span className={styles.bigAmount}>{peso(b.referral_reward)}</span>
                  <span className={styles.bigLabel}>for every person you refer</span>
                </div>
                <p className={styles.sectionLead}>
                  For {b.name} customers: share your code with friends and neighbors. When they become{" "}
                  {b.name} customers, you get rewarded.
                </p>
                <ol className={styles.referralSteps}>
                  {REFERRAL_STEPS.map((step, index) => (
                    <li key={step} className={styles.referralStep}>
                      <b>{index + 1}</b>
                      <span>
                        <Rich text={step} />
                      </span>
                    </li>
                  ))}
                </ol>
              </div>

              <div className={styles.terms}>
                {referralTerms(b).map((term) => (
                  <div key={term.title} className={styles.term}>
                    <span className={styles.termValue}>{term.value}</span>
                    <span className={styles.termTitle}>{term.title}</span>
                    <p className={styles.termText}>{term.text}</p>
                  </div>
                ))}
              </div>
            </div>

            <p className={styles.fineprint}>
              This program is run and paid by {b.name}, not by BIZOFT. Rewards are confirmed by {b.name}{" "}
              accounting. Your referral code and balance are inside the app under Refer &amp; Earn.
            </p>
          </div>
        </section>
        ))}

        {/* ---------- closing ---------- */}
        <section className={`${styles.section} ${styles.closing}`} data-reveal>
          <h2 className={styles.closingTitle}>Ready when you are.</h2>
          <p className={styles.closingLead}>
            Download the app and sign in with the account from your business.
          </p>
          <div className={styles.closingActions}>
            <a href={APK_URL} download className={shared.primary}>
              Download APK
            </a>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
