"use client";

/* The public home page. Plain <a> on purpose, same as the other public pages. */
/* eslint-disable @next/next/no-img-element */

import { useEffect, useState } from "react";
import { HomeFaq } from "./HomeExtras";
import { PhoneMock, Showcase, SystemIcon } from "./HomeShowcase";
import show from "./showcase.module.css";
import { HOME_TEXT, LANG_KEY, LANGS, fill, type Lang } from "./homeText";
import styles from "./home.module.css";

const APP_DOWNLOAD_URL = "/download";
const CONTACT_PHONE = "09057404840";
const CONTACT_PHONE_LABEL = "0905 740 4840";
const FACEBOOK_URL = "https://www.facebook.com/PKCGrpofCmpny";
const MESSENGER_URL = "https://m.me/PKCGrpofCmpny";
const CONTACT_EMAIL = "pkc.netlink.biz@gmail.com";

// The lowest plan that has each system, in the order of HOME_TEXT.systems
// (matches business_plans and lib/features.ts: Starter has the core only).
const SYSTEM_PLAN: ("" | "Pro" | "Business")[] = ["", "", "Pro", "Pro", "Pro", "", "Business", "Pro", "Pro", "Pro"];

// The FAQ in the format Google and Bing read (always the English answers).
const FAQ_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: HOME_TEXT.en.faq.map(([q, a]) => ({
    "@type": "Question",
    name: q,
    acceptedAnswer: { "@type": "Answer", text: a },
  })),
};

export default function HomeView() {
  const [lang, setLang] = useState<Lang>("en");
  const [menuOpen, setMenuOpen] = useState(false);
  const t = HOME_TEXT[lang];

  // The language picked last time (EN / TL / BIS).
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(LANG_KEY);
    } catch {
      // Private mode: English.
    }
    if (saved === "tl" || saved === "bis") {
      const restore = window.setTimeout(() => setLang(saved as Lang), 0);
      return () => window.clearTimeout(restore);
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang === "en" ? "en" : lang === "tl" ? "fil" : "ceb";
  }, [lang]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenuOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  const chooseLang = (next: Lang) => {
    setLang(next);
    try {
      localStorage.setItem(LANG_KEY, next);
    } catch {
      // Private mode: it lasts for this visit.
    }
  };

  const close = () => setMenuOpen(false);
  const langSwitch = (
    <div className={styles.langs} role="group" aria-label="Language">
      {LANGS.map((l) => (
        <button key={l.id} type="button" className={lang === l.id ? styles.langOn : undefined} onClick={() => chooseLang(l.id)} aria-pressed={lang === l.id}>
          {l.label}
        </button>
      ))}
    </div>
  );

  return (
    <main className={styles.root} data-public-page="">
      <header className={styles.header}>
        <div className={`${styles.wrap} ${styles.nav}`}>
          <a className={styles.brand} href="#top" aria-label="PKC BIZOFT">
            <img src="/pkc-logo.webp" alt="" width={32} height={32} />
            <span>PKC BIZOFT</span>
          </a>
          <nav className={styles.links} aria-label="Primary">
            <a href="#systems">{t.navSystems}</a>
            <a href="#plans">{t.navPlans}</a>
            <a href="/who-we-are">{t.navWho}</a>
            <a href="#contact">{t.navContact}</a>
          </nav>
          <div className={styles.actions}>
            {langSwitch}
            <a className={styles.textLink} href={APP_DOWNLOAD_URL}>
              {t.getApp}
            </a>
            <a className={styles.textLink} href="/login">
              {t.logIn}
            </a>
            <a className={styles.btn} href="#contact">
              {t.talk}
            </a>
          </div>
          <button
            type="button"
            className={styles.burger}
            onClick={() => setMenuOpen((v) => !v)}
            aria-expanded={menuOpen}
            aria-controls="mobile-menu"
            aria-label={t.menuLabel}
          >
            <span />
            <span />
          </button>
        </div>
        {menuOpen ? (
          <div className={styles.menu} id="mobile-menu">
            <div className={styles.wrap}>
              <a href="#systems" onClick={close}>{t.navSystems}</a>
              <a href="#plans" onClick={close}>{t.navPlans}</a>
              <a href="/who-we-are">{t.navWho}</a>
              <a href="#contact" onClick={close}>{t.navContact}</a>
              <a href={APP_DOWNLOAD_URL}>{t.getApp}</a>
              <a href="/login">{t.logIn}</a>
              <div className={styles.menuLang}>{langSwitch}</div>
              <a className={styles.btn} href="#contact" onClick={close}>{t.talk}</a>
            </div>
          </div>
        ) : null}
      </header>

      <div className={styles.custStrip}>
        <div className={styles.wrap}>
          <strong>{t.custQ}</strong> <span>{t.custText}</span>{" "}
          <a href={APP_DOWNLOAD_URL}>{t.getApp}</a> · <a href="/guide">{t.custHow}</a>
        </div>
      </div>

      <section className={styles.hero} id="top">
        <div className={`${styles.wrap} ${show.heroGrid}`}>
          <div>
            <h1>{t.heroTitle}</h1>
            <p className={styles.lead}>{t.heroText}</p>
            <div className={styles.heroActions}>
              <a className={styles.btn} href="#contact">{t.talk}</a>
              <a className={styles.link} href="#systems">{t.seeSystems}</a>
            </div>
          </div>
          <Showcase t={t} />
        </div>
      </section>

      <section className={styles.section} id="systems">
        <div className={styles.wrap}>
          <h2>{t.systemsTitle}</h2>
          {(
            [
              ["", t.groupAll, t.allPlans, show.badgeAll],
              ["Pro", t.groupPro, fill(t.fromPlan, { plan: "Pro" }), show.badgePro],
              ["Business", t.groupBiz, t.bizOnly, show.badgeBiz],
            ] as const
          ).map(([plan, heading, badge, badgeClass]) => (
            <div key={heading} className={show.group}>
              <h3 className={`${show.groupTitle} ${badgeClass}`}>{heading}</h3>
              <ul className={show.grid}>
                {t.systems.map(([name, text], i) =>
                  SYSTEM_PLAN[i] === plan ? (
                    <li key={name} className={show.card}>
                      <div className={show.cardHead}>
                        <SystemIcon index={i} />
                        <span className={`${show.badge} ${badgeClass}`}>{badge}</span>
                      </div>
                      <h3>{name}</h3>
                      <p>{text}</p>
                    </li>
                  ) : null,
                )}
                {plan === "Business" ? (
                  <li className={`${show.card} ${show.usedCard}`}>
                    <h3>{t.usedTitle}</h3>
                    <p>{t.usedText}</p>
                  </li>
                ) : null}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className={styles.section}>
        <div className={styles.wrap}>
          <h2>{t.whoTitle}</h2>
          <div className={styles.trio}>
            {t.who.map(([name, text]) => (
              <div key={name}>
                <h3>{name}</h3>
                <p>{text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className={styles.section}>
        <div className={styles.wrap}>
          <h2>{t.stepsTitle}</h2>
          <ol className={show.steps}>
            {t.steps.map(([name, text]) => (
              <li key={name}>
                <h3>{name}</h3>
                <p>{text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className={styles.section} id="plans">
        <div className={styles.wrap}>
          <h2>{t.bizPlansTitle}</h2>
          <p className={show.plansLead}>{t.bizPlansText}</p>
          <div className={show.planGrid}>
            {t.bizPlans.map(([name, limit, intro, list], i) => (
              <div key={name} className={`${show.plan} ${i === 2 ? show.planTop : ""}`}>
                <h3>{name}</h3>
                <p className={show.limit}>{limit}</p>
                {i === 2 ? <span className={show.used}>{t.usedOnBusiness}</span> : null}
                <p>{intro}</p>
                <ul>
                  {list.split("|").map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
                <div className={show.planCta}>
                  <a className={i === 2 ? styles.btn : styles.link} href="#contact">{t.quote}</a>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className={styles.section} id="app">
        <div className={styles.wrap}>
          <h2>{t.appTitle}</h2>
          <p className={show.plansLead}>{t.appText}</p>
          <div className={show.appGrid}>
            <div className={show.appCard}>
              <h3>{t.appAndroid}</h3>
              <p>{t.appAndroidText}</p>
              <a className={`${styles.btn} ${show.appCta}`} href={APP_DOWNLOAD_URL}>{t.appAndroidBtn}</a>
            </div>
            <div className={show.appCard}>
              <h3>{t.appIphone}</h3>
              <p>{t.appIphoneText}</p>
              <a className={`${styles.link} ${show.appCta}`} href="/app">{t.appIphoneBtn}</a>
            </div>
            <div className={show.appPhone}>
              <PhoneMock t={t} compact />
            </div>
          </div>
        </div>
      </section>

      <section className={styles.section}>
        <div className={styles.wrap}>
          <HomeFaq t={t} />
        </div>
      </section>

      <section className={`${styles.section} ${styles.contact}`} id="contact">
        <div className={styles.wrap}>
          <h2>{t.contactTitle}</h2>
          <p className={styles.lead}>{t.contactText}</p>
          <div className={styles.heroActions}>
            <a className={styles.btn} href={`tel:${CONTACT_PHONE}`}>{t.call} {CONTACT_PHONE_LABEL}</a>
            <a className={styles.link} href={MESSENGER_URL} target="_blank" rel="noopener noreferrer">{t.messenger} ↗</a>
            <a className={styles.link} href={`mailto:${CONTACT_EMAIL}`}>{t.emailUs}: {CONTACT_EMAIL}</a>
            <a className={styles.link} href={FACEBOOK_URL} target="_blank" rel="noopener noreferrer">{t.facebook} ↗</a>
          </div>
        </div>
      </section>

      <footer className={styles.footer}>
        <div className={`${styles.wrap} ${styles.footInner}`}>
          <div>
            <strong>PKC BIZOFT</strong>
            <span>{t.footerTag}</span>
          </div>
          <nav aria-label="Footer">
            <a href="/who-we-are">{t.navWho}</a>
            <a href="/download">{t.getApp}</a>
            <a href="/login">{t.logIn}</a>
            <a href="/terms">Terms</a>
            <a href="/privacy">Privacy</a>
            <a href="/cookies">Cookies</a>
            <a href="/guide">Guide</a>
          </nav>
          <span className={styles.copy}>© 2026 PKC BIZOFT (Bizoft PH)</span>
        </div>
      </footer>

      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(FAQ_JSON_LD) }} />
    </main>
  );
}
