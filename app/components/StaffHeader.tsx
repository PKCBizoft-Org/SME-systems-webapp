"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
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
import { NotificationToggle } from "./NotificationToggle";
import { ThemeToggle } from "./ThemeToggle";
import { YesNoDialog } from "./YesNoDialog";
import { clearBusinessName, useBusinessLogo, useBusinessName } from "./useBusinessName";

const supabase = createClient();

export type StaffSection = "clients" | "inventory" | "accounting" | "ratings" | "insights" | "users" | "account";

type GroupKey = "customers" | "field" | "inventory" | "billing" | "reports" | "admin";

type Item = {
  label: string;
  href: string;
  /** One line under the label in the menu. */
  desc: string;
  /** Needs this permission (my_permissions(); admins have all). The pages check again on their own. */
  permission?: string;
  /** Only these staff roles (the page itself checks roles, not a permission). */
  roles?: string[];
  adminOnly?: boolean;
  /** Hidden from people whose only staff roles are these (e.g. Stockman). */
  notFor?: string[];
  /** Bizoft staff only (platform_admins). */
  platformOnly?: boolean;
  badge?: "payments" | "ratings" | "withdrawals";
};

// Every staff page sits in exactly one group. The top row shows the groups (each opens a menu of its
// pages); the row under it lists the pages of the group you are in, so you always know where you are.
// What shows follows Role permissions, the same rules the pages and the database use.
const GROUPS: { key: GroupKey; label: string; badge?: Item["badge"]; items: Item[] }[] = [
  {
    key: "customers",
    label: "Customers",
    badge: "ratings",
    items: [
      { label: "Customer list", href: "/clients", desc: "Accounts, plans and status", permission: "clients", roles: ["admin", "technician", "inventory", "accounting"] },
      { label: "Ratings", href: "/ratings", desc: "What customers said after a visit", permission: "ratings", roles: ["admin", "accounting"], badge: "ratings" },
    ],
  },
  {
    key: "field",
    label: "Field work",
    items: [
      { label: "Mission control", href: "/insights/map", desc: "Live map of jobs and technicians", permission: "dispatch" },
      { label: "Dispatch", href: "/insights/dispatch", desc: "Assign and schedule jobs", permission: "dispatch" },
      { label: "Tickets", href: "/insights/tickets", desc: "Repair requests from customers", permission: "tickets" },
      { label: "Outages", href: "/insights/outages", desc: "Area outages and customer notices", permission: "dispatch" },
      { label: "Truck stock", href: "/insights/trucks", desc: "Materials each technician carries", permission: "inventory", notFor: ["stockman"] },
      { label: "Backbone jobs", href: "/insights/backbone", desc: "Network work not tied to one customer", permission: "dispatch" },
      { label: "Job reports", href: "/insights/job-reports", desc: "Photos and signatures from finished jobs", permission: "dispatch" },
      { label: "Technician performance", href: "/insights/technicians", desc: "Jobs done, speed and ratings", permission: "dispatch" },
    ],
  },
  {
    key: "inventory",
    label: "Inventory",
    items: [
      { label: "Stock list", href: "/inventory", desc: "Items, stock levels and movements", permission: "inventory", roles: ["admin", "inventory", "stockman"] },
      { label: "Field tools", href: "/inventory/tools", desc: "Who holds each tool, returns and charges", roles: ["admin", "inventory", "stockman"] },
      { label: "Job materials", href: "/insights/job-materials", desc: "Materials used on each job", permission: "inventory", notFor: ["stockman"] },
      { label: "Stock audit", href: "/insights/stock-audit", desc: "Count stock and post the differences", permission: "inventory", notFor: ["stockman"] },
    ],
  },
  {
    key: "billing",
    label: "Accounting",
    badge: "payments",
    items: [
      { label: "Overview", href: "/accounting", desc: "Bills, balances and today's work", roles: ["admin", "accounting"] },
      { label: "Verify payments", href: "/accounting/verification", desc: "Check online payments before posting", roles: ["admin", "accounting"], badge: "payments" },
      { label: "Collections", href: "/accounting/collections", desc: "Who paid and who still owes", roles: ["admin", "accounting"] },
      { label: "Remittances", href: "/accounting/remittances", desc: "Cash handed in by collectors", roles: ["admin", "accounting"] },
      { label: "Money", href: "/accounting/money", desc: "Cash on hand, expenses and profit", roles: ["admin", "accounting"] },
      { label: "Plan changes", href: "/accounting/plan-changes", desc: "Upgrade and downgrade requests", roles: ["admin", "accounting"] },
      { label: "Referral payouts", href: "/accounting/referrals", desc: "Customer referral rewards to pay out", roles: ["admin", "accounting"], badge: "withdrawals" },
      { label: "Staff referral rewards", href: "/accounting/staff-referrals", desc: "Rewards for staff who bring customers", roles: ["admin", "accounting"] },
      { label: "Attendance", href: "/accounting/attendance", desc: "Staff time in and time out", roles: ["admin", "accounting"] },
      { label: "Staff pay", href: "/accounting/staff-pay", desc: "Pay profiles, rest days and holidays", roles: ["admin", "accounting"] },
      { label: "Payroll", href: "/accounting/payroll", desc: "Semi-monthly payroll and payslips", roles: ["admin", "accounting"] },
      { label: "Cash advances", href: "/accounting/advances", desc: "Requests, approvals and balances", roles: ["admin", "accounting"] },
      { label: "Messenger", href: "/accounting/messenger", desc: "Chats to answer, leads and bot replies", roles: ["admin", "accounting"] },
      { label: "Number updates", href: "/accounting/number-updates", desc: "Mobile number change requests", roles: ["admin", "accounting"] },
      { label: "Plans and prices", href: "/accounting/plans", desc: "Service plans and their prices", roles: ["admin", "accounting"] },
      { label: "Billing reports", href: "/accounting/reports", desc: "Collections, overdue accounts and statements", roles: ["admin", "accounting"] },
      { label: "Billing audit log", href: "/accounting/audit", desc: "Every payment decision and account change", adminOnly: true },
      { label: "Deleted items", href: "/accounting/deleted", desc: "Removed records you can restore", roles: ["admin", "accounting"] },
    ],
  },
  {
    key: "reports",
    label: "Insights",
    items: [
      { label: "All reports", href: "/reports", desc: "Every report in one place", roles: ["admin", "accounting"] },
      { label: "Revenue analytics", href: "/insights/analytics", desc: "Income trends and plan mix", permission: "analytics" },
      { label: "Expansion planner", href: "/insights/expansion", desc: "Where people are asking for service", adminOnly: true },
      { label: "Activity log", href: "/insights/audit", desc: "Who did what, and when", permission: "audit" },
      { label: "App errors", href: "/insights/errors", desc: "Errors reported by the apps", platformOnly: true },
    ],
  },
  {
    key: "admin",
    label: "Admin",
    items: [
      { label: "Users", href: "/users", desc: "Staff accounts and access", adminOnly: true },
      { label: "Role permissions", href: "/insights/permissions", desc: "What each role can open", permission: "users", roles: ["admin"] },
      { label: "Your plan", href: "/account/plan", desc: "Your BIZOFT subscription", adminOnly: true },
      { label: "BIZOFT businesses", href: "/platform", desc: "Every business on BIZOFT", platformOnly: true },
    ],
  },
];

// Pages that are not in the menu, for the browser tab title.
const OTHER_TITLES: [RegExp, string][] = [
  [/^\/account\/?$/, "My account"],
  [/^\/clients\/[^/]+/, "Customer details"],
  [/^\/accounting\/receipt\//, "Receipt"],
  [/^\/accounting\/signals/, "Fraud and ops signals"],
  [/^\/accounting\/[^/]+$/, "Customer account"],
];

// The section a page belongs to when its address matches no menu item.
const FALLBACK: Partial<Record<StaffSection, GroupKey>> = {
  clients: "customers",
  ratings: "customers",
  inventory: "inventory",
  accounting: "billing",
  insights: "reports",
  users: "admin",
};

// What each role may open when Role permissions has no change for it (public.permission_defaults).
// Used only until my_permissions() answers, so the menu does not jump on the first page.
const ALL_PERMISSIONS = ["clients", "inventory", "accounting", "ratings", "analytics", "tickets", "audit", "dispatch", "users", "network"];
const ROLE_DEFAULTS: Record<string, string[]> = {
  admin: ALL_PERMISSIONS,
  accounting: ["clients", "accounting", "ratings", "analytics", "tickets", "audit", "network"],
  inventory: ["clients", "inventory"],
  stockman: ["inventory"],
  technician: ["clients"],
  collector: [],
};

/** The page a staff member starts on (matches lib/homeForRole.ts). */
export function homeHref(roles: string[]) {
  if (roles.includes("admin")) return "/clients";
  if (roles.includes("accounting")) return "/accounting";
  if (roles.includes("inventory") || roles.includes("stockman")) return "/inventory";
  if (roles.includes("technician")) return "/clients";
  return "/welcome";
}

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

// Who is signed in, for the account menu.
type Me = { email: string; name: string } | null;
let me: Me | undefined;
let meRequested = false;
const meListeners = new Set<() => void>();

function subscribeMe(onChange: () => void) {
  meListeners.add(onChange);
  if (!meRequested) {
    meRequested = true;
    void supabase.auth.getSession().then(({ data }) => {
      const user = data.session?.user;
      const meta = (user?.user_metadata || {}) as { full_name?: string; name?: string };
      me = user ? { email: user.email || "", name: String(meta.full_name || meta.name || "").trim() } : null;
      meListeners.forEach((listener) => listener());
    });
  }
  return () => {
    meListeners.delete(onChange);
  };
}

const getMe = () => me ?? null;

function initials(person: Me) {
  const source = person?.name || person?.email || "";
  const words = source.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2);
  return letters.toUpperCase();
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

function Chevron() {
  return (
    <svg className={styles.chevron} viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// One header for every signed-in staff page, so the brand, navigation and account menu look and behave
// the same everywhere. A page only shows up for people allowed to open it.
export function StaffHeader({ current, roles }: { current: StaffSection; roles: string[] }) {
  const pathname = usePathname() || "";
  const loadedPerms = useSyncExternalStore(subscribePerms, getPerms, () => null);
  const isPlatform = useSyncExternalStore(subscribePlatform, getPlatform, () => false);
  const person = useSyncExternalStore(subscribeMe, getMe, () => null);
  const router = useRouter();
  const [askLogout, setAskLogout] = useState(false);
  const [openGroup, setOpenGroup] = useState<{ key: GroupKey; alignRight: boolean } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [shownPath, setShownPath] = useState(pathname);
  // The business they work for (e.g. PKC NetLink), "Powered by BIZOFT" under it.
  const business = useBusinessName();
  // Its own logo after sign-in; the Bizoft logo when it has none or the image fails.
  const businessLogo = useBusinessLogo();
  const [logoFailed, setLogoFailed] = useState(false);
  const barRef = useRef<HTMLElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const closeAskLogout = useCallback(() => setAskLogout(false), []);

  // A new page closes any open menu.
  if (shownPath !== pathname) {
    setShownPath(pathname);
    setOpenGroup(null);
    setDrawerOpen(false);
    setAccountOpen(false);
  }

  const isAdmin = roles.includes("admin");
  const staffRoles = roles.filter((role) => role && role !== "customer");
  const granted = loadedPerms ?? Array.from(new Set(staffRoles.flatMap((role) => ROLE_DEFAULTS[role] || [])));

  const visible = GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(
      (item) =>
        (!item.platformOnly || isPlatform) &&
        (!item.adminOnly || isAdmin) &&
        (!item.roles || isAdmin || item.roles.some((role) => roles.includes(role))) &&
        (!item.notFor || staffRoles.some((role) => !item.notFor!.includes(role))) &&
        (!item.permission || isAdmin || granted.includes(item.permission)),
    ),
  })).filter((group) => group.items.length > 0);

  // The longest matching address wins, so /accounting/plans is "Plans and prices", not "Overview".
  let activeHref = "";
  let activeLabel = "";
  let activeGroup: GroupKey | undefined;
  for (const group of visible) {
    for (const item of group.items) {
      if (matches(pathname, item.href) && item.href.length > activeHref.length) {
        activeHref = item.href;
        activeLabel = item.label;
        activeGroup = group.key;
      }
    }
  }
  if (!activeGroup && current !== "account") activeGroup = FALLBACK[current];
  const active = visible.find((group) => group.key === activeGroup);

  // Browser tab: "<page> | <business>", so open tabs can be told apart.
  const otherTitle = OTHER_TITLES.find(([pattern]) => pattern.test(pathname))?.[1];
  const pageTitle = (activeHref === pathname ? activeLabel : otherTitle || activeLabel) || "BIZOFT";
  const wantedTitle = `${pageTitle} | ${business || "BIZOFT"}`;
  useEffect(() => {
    const apply = () => {
      if (document.title !== wantedTitle) document.title = wantedTitle;
    };
    apply();
    const titleEl = document.querySelector("title");
    if (!titleEl) return;
    const observer = new MutationObserver(apply);
    observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [wantedTitle]);

  // Escape or a click outside closes the open menu.
  const anyOpen = Boolean(openGroup) || accountOpen || drawerOpen;
  useEffect(() => {
    if (!anyOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpenGroup(null);
      setAccountOpen(false);
      setDrawerOpen(false);
    };
    const onDown = (event: MouseEvent) => {
      if (drawerOpen) return;
      if (barRef.current && !barRef.current.contains(event.target as Node)) {
        setOpenGroup(null);
        setAccountOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [anyOpen, drawerOpen]);

  // The phone menu covers the page: keep the page from scrolling behind it.
  useEffect(() => {
    if (!drawerOpen) return;
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    drawerCloseRef.current?.focus();
    return () => {
      document.body.style.overflow = before;
    };
  }, [drawerOpen]);

  const toggleGroup = (key: GroupKey, button: HTMLElement) => {
    setAccountOpen(false);
    if (openGroup?.key === key) {
      setOpenGroup(null);
      return;
    }
    const group = visible.find((g) => g.key === key);
    const wide = (group?.items.length || 0) > 6;
    const panelWidth = wide ? 600 : 340;
    const rect = button.getBoundingClientRect();
    setOpenGroup({ key, alignRight: rect.left + panelWidth > window.innerWidth - 16 });
  };

  const home = homeHref(roles);
  const brandName = business || "PKC BIZOFT";

  const menuLinks = (onPick?: () => void) => (
    <>
      <Link href="/account" className={styles.menuLink} onClick={onPick} aria-current={pathname === "/account" ? "page" : undefined}>
        My account
        <small>Profile, password and sign-in</small>
      </Link>
      {isAdmin ? (
        <Link href="/account/plan" className={styles.menuLink} onClick={onPick} aria-current={pathname === "/account/plan" ? "page" : undefined}>
          Your plan
          <small>Your BIZOFT subscription</small>
        </Link>
      ) : null}
      <div className={styles.menuRow}>
        <NotificationToggle variant="menu" />
      </div>
      <div className={styles.menuRow}>
        <ThemeToggle variant="menu" />
      </div>
      <button
        type="button"
        className={styles.logout}
        onClick={() => {
          onPick?.();
          setAccountOpen(false);
          setAskLogout(true);
        }}
      >
        Log out
      </button>
    </>
  );

  return (
    <>
      <StaffGuard />
      <BusinessLockGate />
      <PlanGate roles={roles} />
      {/* soft ambient light behind every staff page */}
      <div className={styles.aurora} aria-hidden="true" />
      <header className={styles.bar} ref={barRef}>
        <button
          type="button"
          className={styles.menuButton}
          aria-label="Open the menu"
          aria-expanded={drawerOpen}
          aria-controls="staff-drawer"
          onClick={() => setDrawerOpen(true)}
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3 5.5h14M3 10h14M3 14.5h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </button>

        <Link href={home} className={styles.brand} title={`${brandName} home`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={businessLogo && !logoFailed ? businessLogo : "/pkc-logo.webp"}
            alt=""
            width={32}
            height={32}
            style={{ objectFit: "contain" }}
            onError={() => setLogoFailed(true)}
          />
          <span className={styles.brandText}>
            <strong>{brandName}</strong>
            <small>Powered by BIZOFT</small>
          </span>
        </Link>

        <nav className={styles.nav} aria-label="Main menu">
          {visible.map((group) => {
            const isOpen = openGroup?.key === group.key;
            return (
              <div key={group.key} className={styles.navItem}>
                <button
                  type="button"
                  className={`${styles.navButton} ${group.key === activeGroup ? styles.navActive : ""}`}
                  aria-expanded={isOpen}
                  aria-controls={`menu-${group.key}`}
                  onClick={(event) => toggleGroup(group.key, event.currentTarget)}
                >
                  {group.label}
                  <Badge kind={group.badge} />
                  <Chevron />
                </button>
                {isOpen ? (
                  <div
                    id={`menu-${group.key}`}
                    className={`${styles.panel} ${group.items.length > 6 ? styles.panelWide : ""} ${openGroup?.alignRight ? styles.panelRight : ""}`}
                  >
                    <p className={styles.panelTitle}>{group.label}</p>
                    <div className={styles.panelGrid}>
                      {group.items.map((item) => (
                        <Link
                          key={item.href}
                          href={item.href}
                          className={`${styles.panelLink} ${item.href === activeHref ? styles.panelCurrent : ""}`}
                          aria-current={item.href === activeHref ? "page" : undefined}
                          onClick={() => setOpenGroup(null)}
                        >
                          <span className={styles.panelLabel}>
                            {item.label}
                            <PlanPill href={item.href} />
                            <Badge kind={item.badge} />
                          </span>
                          <small>{item.desc}</small>
                        </Link>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>

        <div className={styles.searchSlot}>
          <GlobalSearch roles={roles} />
        </div>

        <div className={styles.account}>
          <button
            type="button"
            className={`${styles.accountButton} ${current === "account" ? styles.accountOn : ""}`}
            aria-label="Account menu"
            aria-expanded={accountOpen}
            aria-controls="account-menu"
            onClick={() => {
              setOpenGroup(null);
              setAccountOpen((open) => !open);
            }}
          >
            <span className={styles.avatar}>{initials(person)}</span>
            <i className={styles.secureDot} aria-hidden="true" />
            <Chevron />
          </button>
          {accountOpen ? (
            <div id="account-menu" className={styles.accountPanel}>
              <div className={styles.accountHead}>
                <strong>{person?.name || person?.email || "Signed in"}</strong>
                {person?.name && person.email ? <small>{person.email}</small> : null}
                <span className={styles.secure}>
                  <i aria-hidden="true" /> Secure session
                </span>
              </div>
              {menuLinks()}
            </div>
          ) : null}
        </div>
      </header>

      {active && active.items.length > 1 ? (
        <nav className={styles.subnav} aria-label={`${active.label} pages`}>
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

      {drawerOpen ? (
        <div className={styles.drawerBackdrop} onMouseDown={() => setDrawerOpen(false)}>
          <aside
            id="staff-drawer"
            className={styles.drawer}
            aria-label="Menu"
            role="dialog"
            aria-modal="true"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className={styles.drawerHead}>
              <span className={styles.brandText}>
                <strong>{brandName}</strong>
                <small>{person?.email || "Powered by BIZOFT"}</small>
              </span>
              <button
                type="button"
                ref={drawerCloseRef}
                className={styles.drawerClose}
                aria-label="Close the menu"
                onClick={() => setDrawerOpen(false)}
              >
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M5 5l10 10M15 5 5 15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className={styles.drawerSearch}>
              <GlobalSearch roles={roles} />
            </div>
            {visible.map((group) => (
              <section key={group.key} className={styles.drawerGroup}>
                <p className={styles.drawerTitle}>{group.label}</p>
                {group.items.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`${styles.drawerLink} ${item.href === activeHref ? styles.drawerCurrent : ""}`}
                    aria-current={item.href === activeHref ? "page" : undefined}
                    onClick={() => setDrawerOpen(false)}
                  >
                    <span className={styles.panelLabel}>
                      {item.label}
                      <PlanPill href={item.href} />
                      <Badge kind={item.badge} />
                    </span>
                  </Link>
                ))}
              </section>
            ))}
            <section className={styles.drawerGroup}>
              <p className={styles.drawerTitle}>Account</p>
              {menuLinks(() => setDrawerOpen(false))}
            </section>
          </aside>
        </div>
      ) : null}

      <YesNoDialog
        open={askLogout}
        title="Log out?"
        message="You will be signed out on this device and taken to the home page. Your other devices stay signed in."
        onYes={async () => {
          clearBusinessName();
          await supabase.auth.signOut({ scope: "local" });
          router.push("/");
        }}
        onNo={closeAskLogout}
      />
    </>
  );
}
