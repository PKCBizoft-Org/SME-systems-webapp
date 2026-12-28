import type { Metadata } from "next";
import { LegalLayout } from "../components/LegalLayout";
import styles from "../components/legal.module.css";
import { SUPPORT } from "@/lib/contact";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "The agreement between PKC BIZOFT and the businesses that use its billing, payments, accounting, inventory and field-service systems.",
  alternates: { canonical: "/business-terms" },
};

// BIZOFT's own terms for the businesses it serves. Customers of those businesses have their
// business's customer terms instead (PKC NetLink's are at /terms).
export default function BusinessTermsPage() {
  return (
    <LegalLayout kicker="For businesses" title="Terms of Service" current="/business-terms" updated="December 26, 2026">
      <p className={styles.lead}>
        These terms are the agreement between PKC BIZOFT (&ldquo;BIZOFT&rdquo;, &ldquo;we&rdquo;) and the business that signs up
        for BIZOFT (&ldquo;you&rdquo;). They cover the BIZOFT staff pages, the customer app and the setup and support we provide
        with them. By signing up or using BIZOFT, you agree to them. If you are a customer of a business that uses BIZOFT, your
        agreement is with that business: see its customer terms (for PKC NetLink customers, the{" "}
        <a href="/terms" className={styles.link}>
          Customer Terms and Conditions
        </a>
        ).
      </p>

      <section className={styles.sec}>
        <h2>1. What BIZOFT provides</h2>
        <ul>
          <li>Business systems for running your operation: billing and online payments, accounting, inventory, technician jobs, collections and the app your customers, technicians and collectors use.</li>
          <li>The systems you can use depend on your plan (Starter, Pro or Business) and its customer limit. Admins can see the current plan and what it includes under Your plan.</li>
          <li>We keep improving BIZOFT. We may add, change or retire features; we will not remove a main system from your plan without telling you first.</li>
        </ul>
      </section>

      <section className={styles.sec}>
        <h2>2. Setup</h2>
        <p>
          Each plan has a one-time setup fee. It covers setting up your business in BIZOFT, bringing in the records you give us (for
          example your customer list and plans) and showing your staff how to use it. Your monthly plan starts on the date we agree
          with you.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>3. Fees and payment</h2>
        <ul>
          <li>The monthly fee for your plan is billed once a month. Admins can see the amount and billing day under Your plan.</li>
          <li>Pay each bill by its due date using the payment details on the bill. A payment counts once we have confirmed it.</li>
          <li>If a bill is still unpaid after its grace period, access to the staff pages and the app is paused until it is paid. Your data is kept while access is paused, and access comes back as soon as we record the payment.</li>
          <li>Prices can change. We will tell you before a new price applies to your next bill.</li>
        </ul>
      </section>

      <section className={styles.sec}>
        <h2>4. Your staff accounts</h2>
        <ul>
          <li>Your admins add staff, choose their roles and can turn accounts off. You are responsible for who you give access to and for what is done under your accounts.</li>
          <li>Staff sign in with their password, a code sent by email and a secondary password. Keep these private and do not share accounts.</li>
          <li>Tell us right away if you think someone has access who should not, so we can help you lock it down.</li>
        </ul>
      </section>

      <section className={styles.sec}>
        <h2>5. Your data and your customers&rsquo; data</h2>
        <ul>
          <li>The records you put in BIZOFT belong to your business.</li>
          <li>For the personal information of your customers and staff, your business is the personal information controller. BIZOFT processes it only to run the service for you and on your instructions, following the Data Privacy Act of 2012 (Republic Act No. 10173). We do not sell it and do not use it for advertising.</li>
          <li>You are responsible for telling your customers how their information is used (your own customer terms and privacy policy) and for having a lawful reason to use it.</li>
          <li>Each business can only see its own records. See our <a href="/business-privacy" className={styles.link}>Privacy Notice</a> for how we protect data.</li>
        </ul>
      </section>

      <section className={styles.sec}>
        <h2>6. Acceptable use</h2>
        <ul>
          <li>Use BIZOFT only for your lawful business. Do not use it to send spam or misleading messages by SMS, email or Messenger.</li>
          <li>Do not try to reach another business&rsquo;s data, break into, scan or overload the system, or copy or resell the software.</li>
          <li>We may pause an account that breaks these rules or puts other businesses at risk, and we will tell you why.</li>
        </ul>
      </section>

      <section className={styles.sec}>
        <h2>7. Availability and support</h2>
        <p>
          We work to keep BIZOFT running and to fix problems quickly, but we cannot promise it will always be available or free of
          errors: maintenance, internet problems and outages at our service providers (for example hosting, database, email and SMS
          providers) can affect it. For help, call or text {SUPPORT.phoneDisplay}, message us on Messenger or email {SUPPORT.email}.
          Office hours: {SUPPORT.hours}.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>8. Ending the service</h2>
        <ul>
          <li>You can stop using BIZOFT at any time by telling us. Bills already issued stay payable.</li>
          <li>Before you leave, you can export your records (for example customers, bills and payments) or ask us for a copy.</li>
          <li>After the service ends, we delete or anonymize your data within a reasonable time, except records the law requires us to keep.</li>
          <li>We may end the service for bills that stay unpaid or for serious or repeated breaches of these terms, after telling you.</li>
        </ul>
      </section>

      <section className={styles.sec}>
        <h2>9. Our responsibility</h2>
        <p>
          To the extent the law allows, we are not liable for indirect or consequential losses (such as lost income) caused by
          outages, delays or things outside our reasonable control. Nothing in these terms limits rights you have under Philippine
          law or liability that cannot lawfully be limited.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>10. Changes and governing law</h2>
        <p>
          We may update these terms. When we do, we change the date at the top and tell your admins about important changes before
          they apply. These terms follow the laws of the Republic of the Philippines. Please tell us about a problem first so we can
          try to fix it.
        </p>
      </section>

      <div className={styles.box}>
        Related:{" "}
        <a href="/business-privacy" className={styles.link}>
          Privacy Notice
        </a>{" "}
        ·{" "}
        <a href="/cookies" className={styles.link}>
          Cookie Notice
        </a>
      </div>
    </LegalLayout>
  );
}
