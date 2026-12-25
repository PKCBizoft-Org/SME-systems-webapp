/* Drawn copies of real Bizoft screens for the public home page: the customer app's
   Home screen on a phone, and the staff "Payments waiting" list on a laptop. They are
   made in code (not screenshots) so they stay sharp, follow the page language and never
   show a real customer. The names below are made up. */

import type { HomeText } from "./homeText";
import s from "./showcase.module.css";

type T = HomeText;

export function PhoneMock({ t, compact = false }: { t: T; compact?: boolean }) {
  return (
    <div className={`${s.phone} ${compact ? s.phoneCompact : ""}`} aria-hidden="true">
      <div className={s.notch} />
      <div className={s.screen}>
        <div className={s.appTop}>
          <span className={s.appLogo}>N</span>
          <span>NetLink</span>
          <span className={s.bell} />
        </div>
        <p className={s.appTitle}>{t.mockBills}</p>
        <div className={s.planCard}>
          <div>
            <small className={s.heroLabel}>{t.mockBalance}</small>
            <strong>₱999.00</strong>
            <small>{t.mockNext}</small>
            <small className={s.planName}>{t.mockPlan}</small>
          </div>
          <span className={s.pillOk}>{t.mockActive}</span>
        </div>
        <div className={s.billRow}>
          <div>
            <b>{t.mockBillJan}</b>
            <small>{t.mockDue}</small>
          </div>
          <span className={s.amount}>₱999</span>
        </div>
        <span className={s.payBtn}>{t.mockPay}</span>
        {compact ? null : (
          <div className={`${s.billRow} ${s.billPaid}`}>
            <div>
              <b>{t.mockBillDec}</b>
              <small>{t.mockPaidOn}</small>
            </div>
            <span className={s.pillOk}>{t.mockPaid}</span>
          </div>
        )}
        <div className={s.tabBar}>
          <i className={s.tabOn} />
          <i />
          <i />
          <i />
        </div>
      </div>
    </div>
  );
}

const ROWS: [string, string, string, "verify" | "check" | "done"][] = [
  ["Maria Santos", "GCash", "₱999.00", "check"],
  ["Jose Reyes", "Maya", "₱1,499.00", "verify"],
  ["Ana Cruz", "Cash", "₱999.00", "done"],
  ["Ramon Dela Paz", "BPI", "₱1,998.00", "verify"],
];

export function LaptopMock({ t }: { t: T }) {
  const label = { verify: t.mockVerify, check: t.mockCheck, done: t.mockVerified };
  return (
    <div className={s.laptop} aria-hidden="true">
      <div className={s.lid}>
        <div className={s.browserBar}>
          <i />
          <i />
          <i />
          <span>bizoftph.com/accounting</span>
        </div>
        <div className={s.dash}>
          <div className={s.stats}>
            <div>
              <small>{t.mockToday}</small>
              <strong>₱18,450</strong>
            </div>
            <div>
              <small>{t.mockOpen}</small>
              <strong>42</strong>
            </div>
            <div>
              <small>{t.mockJobs}</small>
              <strong>3</strong>
            </div>
          </div>
          <p className={s.dashTitle}>{t.mockAcc}</p>
          <ul className={s.table}>
            {ROWS.map(([name, method, amount, state]) => (
              <li key={name}>
                <span>{name}</span>
                <span>{method}</span>
                <span>{amount}</span>
                <span className={state === "done" ? s.pillOk : state === "check" ? s.pillWarn : s.pillAct}>{label[state]}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className={s.base} />
    </div>
  );
}

export function Showcase({ t }: { t: T }) {
  return (
    <div className={s.showcase} role="img" aria-label={t.showcaseLabel}>
      <LaptopMock t={t} />
      <PhoneMock t={t} />
    </div>
  );
}

/* Simple line icons, one per system, in the same order as HOME_TEXT.systems. */
const PATHS: string[] = [
  "M7 3h10v18l-2.5-1.6L12 21l-2.5-1.6L7 21z M10 8h4 M10 12h4", // billing: receipt
  "M3 7h18v10H3z M3 11h18 M7 15h3", // payments: card
  "M5 20V10 M10 20V5 M15 20v-7 M20 20V8", // accounting: bars
  "M12 3v18 M16 7.5c0-1.7-1.8-2.5-4-2.5s-4 .9-4 2.6c0 3.9 8 2 8 6.3 0 1.8-1.8 2.6-4 2.6s-4-.9-4-2.6", // collectors: peso-ish
  "M3 8l9-5 9 5v8l-9 5-9-5z M3 8l9 5 9-5 M12 13v8", // inventory: box
  "M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z M12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z", // jobs: pin
  "M4 14h16v6H4z M8 17h.01 M12 17h.01 M7 14l2-6 M17 14l-2-6 M9.5 8a3.5 3.5 0 0 1 5 0", // router
  "M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8 M10 20a2 2 0 0 0 4 0", // alerts: bell
  "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6 M17 8v6 M14 11h6", // attendance & referrals
  "M3 20h18 M6 16l4-5 3 3 5-7", // insights: line chart
];

export function SystemIcon({ index }: { index: number }) {
  return (
    <svg className={s.icon} viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[index] ?? PATHS[0]} />
    </svg>
  );
}
