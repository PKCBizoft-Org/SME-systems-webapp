/* Plain <a> on purpose, same as the other public pages. */
import type { ReactNode } from "react";
import styles from "./legal.module.css";
import { SiteNav } from "./SiteNav";
import { PublicFooter } from "./PublicFooter";
import { SUPPORT } from "@/lib/contact";

export const LEGAL_UPDATED = "November 3, 2026";
export const CONTACT_EMAIL = SUPPORT.email;

// BIZOFT's own terms first, then PKC NetLink's customer terms (the app opens those).
const LINKS = [
  { href: "/business-terms", label: "Terms of Service" },
  { href: "/business-privacy", label: "Privacy Notice" },
  { href: "/cookies", label: "Cookies" },
  { href: "/terms", label: "Customer terms" },
  { href: "/privacy", label: "Customer privacy" },
  { href: "/guide", label: "User guide" },
];

export function LegalLayout({
  kicker,
  title,
  current,
  updated = LEGAL_UPDATED,
  children,
}: {
  kicker: string;
  title: string;
  current: string;
  /** The page's own "Last updated" date; the legal pages share LEGAL_UPDATED. */
  updated?: string;
  children: ReactNode;
}) {
  return (
    <main className={styles.page}>
      <SiteNav />
      <div className={styles.shell}>
        <nav className={styles.nav} aria-label="Legal pages">
          {LINKS.map((l) => (
            <a key={l.href} href={l.href} className={l.href === current ? styles.on : undefined}>
              {l.label}
            </a>
          ))}
        </nav>
        <div className={styles.kicker}>{kicker}</div>
        <h1 className={styles.title}>{title}</h1>
        <div className={styles.updated}>Last updated {updated}</div>
        {children}
        <div className={styles.foot}>
          Questions? Write to{" "}
          <a href={`mailto:${CONTACT_EMAIL}`} className={styles.link}>
            {CONTACT_EMAIL}
          </a>
          .
        </div>
      </div>
      <PublicFooter />
    </main>
  );
}
