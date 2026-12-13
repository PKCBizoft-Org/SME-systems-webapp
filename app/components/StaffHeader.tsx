"use client";

import { useCallback, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import styles from "./staff-chrome.module.css";
import { createClient } from "../../lib/supabaseClient";
import { LowRatingsBadge } from "./LowRatingsBadge";
import { PendingPaymentsBadge } from "./PendingPaymentsBadge";
import { PendingWithdrawalsBadge } from "./PendingWithdrawalsBadge";
import { StaffGuard } from "./StaffGuard";
import { BusinessLockGate } from "./BusinessLockGate";
import { PlanGate, PlanPill } from "./PlanGate";
import { GlobalSearch } from "./GlobalSearch";
import { YesNoDialog } from "./YesNoDialog";
import { clearBusinessName, useBusinessLogo, useBusinessName } from "./useBusinessName";

const supabase = createClient();

// The tab rows scroll sideways with a hidden scrollbar, which a phone swipes but a mouse can't reach.
// This lets the mouse wheel move them sideways (handing back to the page at either end) and brings
// the current tab into view.
function sideScroll(el: HTMLElement | null) {
  if (!el) return;
  el.querySelector<HTMLElement>('[aria-current]')?.scrollIntoView({ block: "nearest", inline: "center" });
  el.addEventListener(
    "wheel",
    (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || el.scrollWidth <= el.clientWidth) return;
      const atStart = el.scrollLeft <= 0, atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
      if ((event.deltaY < 0 && atStart) || (event.deltaY > 0 && atEnd)) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    },
    { passive: false },
  );
}

export type StaffSection = "clients" | "inventory" | "accounting" | "ratings" | "insights" | "users" | "account";

type GroupKey = "customers" | "field" | "inventory" | "billing" | "reports" | "admin";

type Item = {
  label: string;
  href: string;
  /** Hidden unless my_permissions() includes it. The pages check again on their own. */
  permission?: string;
  adminOnly?: boolean;
  /** Hidden from people whose only staff roles are these (e.g. Stockman). */
  notFor?: string[];
  /** Bizoft staff only (platform_admins). */
  platformOnly?: boolean;
  badge?: "payments" | "ratings" | "withdrawals";
};

// Every staff page sits in exactly one group. The top row shows the groups, the
// second row shows the pages of the group you are in, so you always know where
// you are and where the neighbouring pages are. URLs are unchanged.
const GROUPS: { key: GroupKey; label: string; roles: string[]; badge?: Item["badge"]; items: Item[] }[] = [
  {
    key: "customers",
    label: "Customers",
    roles: ["admin", "technician", "inventory", "accounting"],
    badge: "ratings",
    items: [
      { label: "All clients", href: "/clients" },
      { label: "Ratings", href: "/ratings", permission: "ratings", badge: "ratings" },
    ],
  },
  {
    key: "field",
    label: "Field work",
    roles: ["admin", "accounting", "inventory"],
    items: [
      { label: "Mission control", href: "/insights/map", permission: "dispatch" },
      { label: "Dispatch", href: "/insights/dispatch", permission: "dispatch" },
      { label: "Tickets", href: "/insights/tickets", permission: "tickets" },
      { label: "Outages", href: "/insights/outages", permission: "dispatch" },
      { label: "Truck stock", href: "/insights/trucks", permission: "inventory" },
      { label: "Backbone jobs", href: "/insights/backbone", permission: "dispatch" },
      { label: "Job reports (photos + signature)", href: "/insights/job-reports", permission: "dispatch" },
      { label: "Technician performance", href: "/insights/technicians", permission: "dispatch" },
    ],
  },
  {
    key: "inventory",
    label: "Inventory",
    roles: ["admin", "inventory", "stockman"],
    items: [
      { label: "Inventory", href: "/inventory" },
      { label: "Field tools", href: "/inventory/tools" },
      { label: "Job materials", href: "/insights/job-materials", permission: "inventory", notFor: ["stockman"] },
      { label: "Stock audit", href: "/insights/stock-audit", permission: "inventory", notFor: ["stockman"] },
    ],
  },
  {
    key: "billing",
    label: "Accounting",
    roles: ["admin", "accounting"],
    badge: "payments",
    items: [
      { label: "Overview", href: "/accounting" },
      { label: "Verify payments", href: "/accounting/verification", badge: "payments" },
      { label: "Remittances (collector cash)", href: "/accounting/remittances" },
      { label: "Collections", href: "/accounting/collections" },
      { label: "Money (cash, expenses, profit)", href: "/accounting/money" },
      { label: "Referral payouts", href: "/accounting/referrals", badge: "withdrawals" },
      { label: "Staff referral rewards", href: "/accounting/staff-referrals" },
      { label: "Attendance (HR)", href: "/accounting/attendance" },
      { label: "Staff pay (HR)", href: "/accounting/staff-pay" },
      { label: "Payroll", href: "/accounting/payroll" },
      { label: "Cash advances", href: "/accounting/advances" },
      { label: "Plan changes", href: "/accounting/plan-changes" },
      { label: "Messenger (needs reply, leads, teach bot)", href: "/accounting/messenger" },
      { label: "Number updates (Messenger)", href: "/accounting/number-updates" },
      { label: "Plans & prices", href: "/accounting/plans" },
      { label: "Reports", href: "/accounting/reports" },
      { label: "Billing audit", href: "/accounting/audit", adminOnly: true },
      { label: "Deleted items", href: "/accounting/deleted" },
    ],
  },
  {
    key: "reports",
    label: "Insights",
    roles: ["admin", "accounting"],
    items: [
      { label: "All reports", href: "/reports" },
      { label: "Revenue analytics", href: "/insights/analytics", permission: "analytics" },
      { label: "Expansion planner", href: "/insights/expansion", adminOnly: true },
      { label: "App errors", href: "/insights/errors", permission: "audit" },
      { label: "Audit log", href: "/insights/audit", permission: "audit" },
    ],
  },
  {
    key: "admin",
    label: "Admin",
    roles: ["admin"],
    items: [
      { label: "Users", href: "/users" },
      { label: "Your plan", href: "/account/plan", adminOnly: true },
      { label: "Permissions", href: "/insights/permissions", permission: "users" },
      { label: "Bizoft businesses", href: "/platform", platformOnly: true },
    ],
  },
];

// Used only when the address matches no item (e.g. /account).
const FALLBACK: Partial<Record<StaffSection, GroupKey>> = {
  clients: "customers",
  ratings: "customers",
  inventory: "inventory",
  accounting: "billing",
  insights: "reports",
  users: "admin",
};

const PLATFORM_KEY = "pkc-platform-admin";
let platform: boolean | undefined;
let platformRequested = false;
const platformListeners = new Set<() => void>();

// Bizoft staff (platform admins) also see the Businesses page. Asked once per tab.
function subscribePlatform(onChange: () => void) {
  platformListeners.add(onChange);
  if (!platformRequested) {
    platformRequested = true;
    void Promise.resolve(supabase.rpc("user_is_global_admin")).then(({ data }) => {
      platform = data === true;
      try {
        sessionStorage.setItem(PLATFORM_KEY, platform ? "1" : "0");
      } catch {}
      platformListeners.forEach((listener) => listener());
    });
  }
  return () => {
    platformListeners.delete(onChange);
  };
}

function getPlatform() {
  if (platform === undefined) {
    try {
      platform = sessionStorage.getItem(PLATFORM_KEY) === "1";
    } catch {
      platform = false;
    }
  }
  return platform;
}

const PERMS_KEY = "pkc-staff-perms";
let perms: string[] | null | undefined;
let permsRequested = false;
const listeners = new Set<() => void>();

// One request per tab, remembered for the session so the menu does not flicker between pages.
function subscribePerms(onChange: () => void) {
  listeners.add(onChange);
  if (!permsRequested) {
    permsRequested = true;
    void Promise.resolve(supabase.rpc("my_permissions")).then(({ data }) => {
      if (!Array.isArray(data)) return;
      perms = data as string[];
      try {
        sessionStorage.setItem(PERMS_KEY, JSON.stringify(perms));
      } catch {}
      listeners.forEach((listener) => listener());
    });
  }
  return () => {
    listeners.delete(onChange);
  };
}

function getPerms() {
  if (perms === undefined) {
    try {
      const raw = sessionStorage.getItem(PERMS_KEY);
      perms = raw ? (JSON.parse(raw) as string[]) : null;
    } catch {
      perms = null;
    }
  }
  return perms;
}

function Badge({ kind }: { kind?: Item["badge"] }) {
  if (kind === "payments") return <PendingPaymentsBadge />;
  if (kind === "ratings") return <LowRatingsBadge />;
  if (kind === "withdrawals") return <PendingWithdrawalsBadge />;
  return null;
}

function matches(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

// One header for every signed-in staff page, so the brand, navigation and
// session indicator look and behave the same everywhere. A group only shows
// up for roles that are allowed to open it.
export function StaffHeader({ current, roles }: { current: StaffSection; roles: string[] }) {
  const pathname = usePathname() || "";
  const perms = useSyncExternalStore(subscribePerms, getPerms, () => null);
  const isPlatform = useSyncExternalStore(subscribePlatform, getPlatform, () => false);
  const router = useRouter();
  const [askHome, setAskHome] = useState(false);
  // The business they work for (e.g. PKC NetLink), "Powered by Bizoft" under it.
  const business = useBusinessName();
  // Its own logo after sign-in; the Bizoft logo when it has none or the image fails.
  const businessLogo = useBusinessLogo();
  const [logoFailed, setLogoFailed] = useState(false);
  const closeAskHome = useCallback(() => setAskHome(false), []);

  const isAdmin = roles.includes("admin");
  // Accounting only handles money, so Accounting is the only group they get.
  const accountingOnly =
    roles.includes("accounting") && !["admin", "technician", "inventory"].some((role) => roles.includes(role));

  const visible = GROUPS.filter((group) =>
    accountingOnly ? group.key === "billing" : group.roles.some((role) => roles.includes(role)),
  )
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          (!item.platformOnly || isPlatform) &&
          (!item.adminOnly || isAdmin) &&
          (!item.notFor || roles.some((role) => !item.notFor!.includes(role) && role !== "customer")) &&
          (!item.permission || isAdmin || (perms?.includes(item.permission) ?? false)),
      ),
    }))
    .filter((group) => group.items.length > 0);

  // The longest matching address wins, so /accounting/plans is "Plans", not "Overview".
  let activeHref = "";
  let activeGroup: GroupKey | undefined;
  for (const group of visible) {
    for (const item of group.items) {
      if (matches(pathname, item.href) && item.href.length > activeHref.length) {
        activeHref = item.href;
        activeGroup = group.key;
      }
    }
  }
  if (!activeGroup && current !== "account") activeGroup = FALLBACK[current];
  const active = visible.find((group) => group.key === activeGroup);

  return (
    <>
      <StaffGuard />
      <BusinessLockGate />
      <PlanGate roles={roles} />
      {/* soft ambient light behind every staff page */}
      <div className={styles.aurora} aria-hidden="true" />
      <header className={styles.bar}>
      {/* Leaving the staff pages means signing in again, so the logo logs out, after asking. */}
      <Link
        href="/"
        className={styles.brand}
        aria-label="Log out and go to the PKC BIZOFT home page"
        title="Log out and go to the home page"
        onClick={(event) => {
          event.preventDefault();
          setAskHome(true);
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={businessLogo && !logoFailed ? businessLogo : "/pkc-logo.webp"}
          alt={`${business || "PKC BIZOFT"} logo`}
          width={34}
          height={34}
          style={{ objectFit: "contain" }}
          onError={() => setLogoFailed(true)}
        />
        {business ? (
          <span className={styles.brandTenant}>
            <strong>{business}</strong>
            <small>Powered by Bizoft</small>
          </span>
        ) : (
          <span>
            PKC <strong>BIZOFT</strong>
          </span>
        )}
        <span className={styles.homeTag} aria-hidden="true">
          ⏻ Log out
        </span>
      </Link>

      <nav ref={sideScroll} className={styles.nav} aria-label="Primary">
        {visible.map((group) => (
          <Link
            key={group.key}
            href={group.items[0].href}
            className={`${styles.link} ${group.key === activeGroup ? styles.active : ""}`}
            aria-current={group.key === activeGroup ? "true" : undefined}
          >
            {group.label}
            {group.key === activeGroup && group.items.length > 1 ? null : <Badge kind={group.badge} />}
          </Link>
        ))}
      </nav>

      <div className={styles.searchSlot}>
        <GlobalSearch roles={roles} />
      </div>

      <Link
        href="/account"
        className={`${styles.session} ${current === "account" ? styles.sessionOn : ""}`}
        title="My account and password"
      >
        <i aria-hidden="true" />
        Secure session · Account
      </Link>
      </header>

      {active && active.items.length > 1 ? (
        <nav ref={sideScroll} className={styles.subnav} aria-label={active.label}>
          <span className={styles.subnavTitle}>{active.label}</span>
          {active.items.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={`${styles.subLink} ${item.href === activeHref ? styles.subActive : ""}`}
              aria-current={item.href === activeHref ? "page" : undefined}
            >
              {item.label}
              <PlanPill href={item.href} />
              <Badge kind={item.badge} />
            </Link>
          ))}
        </nav>
      ) : null}

      <YesNoDialog
        open={askHome}
        title="Log out?"
        message="You will be signed out and taken to the home page. You will need to sign in again to come back."
        onYes={async () => {
          clearBusinessName();
          await supabase.auth.signOut();
          router.push("/");
        }}
        onNo={closeAskHome}
      />
    </>
  );
}
