/* eslint-disable @next/next/no-html-link-for-pages, @next/next/no-img-element */
import { SUPPORT } from "@/lib/contact";
import styles from "./public-footer.module.css";

// The one footer for every public page (home, who we are, get the app, guide, legal pages, 404).
// Plain <a> on purpose, like the public navbar.
const COLUMNS: { title: string; links: [string, string][] }[] = [
  {
    title: "Product",
    links: [
      ["Systems", "/#systems"],
      ["Plans", "/#plans"],
      ["Get the app", "/download"],
      ["User guide", "/guide"],
    ],
  },
  {
    title: "Company",
    links: [
      ["Who we are", "/who-we-are"],
      ["Contact", "/#contact"],
      ["Log in", "/login"],
    ],
  },
  {
    title: "Legal",
    links: [
      ["Terms of Service", "/business-terms"],
      ["Privacy Notice", "/business-privacy"],
      ["Cookie Notice", "/cookies"],
      ["Customer terms (PKC NetLink)", "/terms"],
    ],
  },
];

export function PublicFooter() {
  return (
    <footer className={styles.footer} data-public-page="">
      <div className={styles.inner}>
        <div className={styles.brandCol}>
          <a href="/" className={styles.brand} aria-label="PKC BIZOFT home">
            <img src="/pkc-logo.webp" alt="" width={28} height={28} />
            <span>PKC BIZOFT</span>
          </a>
          <p>Business systems for small and medium businesses in the Philippines.</p>
          <ul className={styles.contact}>
            <li>
              <a href={SUPPORT.phoneHref}>Call or text {SUPPORT.phoneDisplay}</a>
            </li>
            <li>
              <a href={SUPPORT.messenger} target="_blank" rel="noopener noreferrer">
                Message us on Messenger
              </a>
            </li>
            <li>
              <a href={`mailto:${SUPPORT.email}`}>{SUPPORT.email}</a>
            </li>
          </ul>
        </div>
        {COLUMNS.map((column) => (
          <nav key={column.title} className={styles.col} aria-label={column.title}>
            <p className={styles.colTitle}>{column.title}</p>
            <ul>
              {column.links.map(([label, href]) => (
                <li key={href}>
                  <a href={href}>{label}</a>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className={styles.bottom}>
        <span>© 2026 PKC BIZOFT. All rights reserved.</span>
        <span>Office hours {SUPPORT.hours}</span>
      </div>
    </footer>
  );
}
