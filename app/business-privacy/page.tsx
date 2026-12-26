import type { Metadata } from "next";
import { LegalLayout } from "../components/LegalLayout";
import styles from "../components/legal.module.css";
import { SUPPORT } from "@/lib/contact";

export const metadata: Metadata = {
  title: "Privacy Notice",
  description: "How PKC BIZOFT handles the personal information of website visitors, the businesses it serves and their staff.",
  alternates: { canonical: "/business-privacy" },
};

// BIZOFT's own privacy notice (visitors, business contacts, staff accounts). Customers of a business
// that uses BIZOFT are covered by that business's customer privacy policy (PKC NetLink's is at /privacy).
export default function BusinessPrivacyPage() {
  return (
    <LegalLayout kicker="For businesses and visitors" title="Privacy Notice" current="/business-privacy" updated="December 26, 2026">
      <p className={styles.lead}>
        PKC BIZOFT (&ldquo;BIZOFT&rdquo;, &ldquo;we&rdquo;) follows the Data Privacy Act of 2012 (Republic Act No. 10173) and its
        rules. This notice explains what we collect from people who visit bizoftph.com or contact us, and from the businesses we
        serve and their staff. If you are a customer of a business that uses BIZOFT, that business decides how your information is
        used: see its customer privacy policy (for PKC NetLink customers, the{" "}
        <a href="/privacy" className={styles.link}>
          Customer Privacy Policy
        </a>
        ).
      </p>

      <section className={styles.sec}>
        <h2>1. What we collect</h2>
        <table>
          <tbody>
            <tr><th>Information</th><th>Why we need it</th></tr>
            <tr><td>Name, business name, phone number, email and the messages you send us</td><td>To answer you, prepare a quote and set up your business.</td></tr>
            <tr><td>Staff accounts: name, email, role, sign-in codes, passwords (stored hashed, never readable) and sign-in records</td><td>To give each person the right access and keep accounts secure.</td></tr>
            <tr><td>Your business&rsquo;s plan, bills and payments to BIZOFT</td><td>To bill you and keep accounting records.</td></tr>
            <tr><td>Attendance (time in and out, and the office network or location used), when your business uses Attendance</td><td>To record staff attendance for your business.</td></tr>
            <tr><td>Technicians: live location while the Jobs screen is open (never in the background)</td><td>To send the nearest technician and show arrival times.</td></tr>
            <tr><td>IP address, browser and device type, error reports</td><td>To deliver the site, stop abuse and fix problems.</td></tr>
            <tr><td>Cookies and similar storage</td><td>See the <a href="/cookies" className={styles.link}>Cookie Notice</a>.</td></tr>
          </tbody>
        </table>
        <p>We do not sell personal information and do not use it for advertising.</p>
      </section>

      <section className={styles.sec}>
        <h2>2. Information we handle for businesses</h2>
        <p>
          Businesses keep their customers&rsquo; records in BIZOFT (for example names, addresses, bills, payments and repair photos).
          For those records the business is the personal information controller and BIZOFT is its processor: we use them only to run
          the service for that business, on its instructions, and each business can only see its own records.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>3. Who handles the data</h2>
        <p>Only BIZOFT staff who need it for their work can see it. We use these service providers to run the system:</p>
        <ul>
          <li><b>Supabase</b> &ndash; database, sign-in and file storage.</li>
          <li><b>Vercel</b> &ndash; hosting for the website and its server functions.</li>
          <li><b>Cloudflare</b> &ndash; our web address (DNS) and protection against attacks.</li>
          <li><b>Brevo</b> &ndash; sending emails (sign-in codes, receipts and reminders).</li>
          <li><b>Semaphore</b> &ndash; SMS alerts, where a business uses them.</li>
          <li><b>Google Firebase</b> &ndash; phone push notifications.</li>
          <li><b>Meta (Facebook Messenger)</b> &ndash; when you message us or a business&rsquo;s Facebook Page.</li>
          <li><b>OpenStreetMap Nominatim and Google Maps</b> &ndash; finding and showing addresses and routes.</li>
        </ul>
        <p>
          Some providers store data outside the Philippines. We use them only to run the service. We may also share information when
          the law, a court or a government agency requires it.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>4. How long we keep it</h2>
        <p>
          We keep information while your business uses BIZOFT and afterwards only as long as needed for billing, tax and accounting
          records, disputes and legal requirements. Then we delete it or make it anonymous.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>5. How we protect it</h2>
        <ul>
          <li>Connections use HTTPS, and passwords are stored hashed.</li>
          <li>Staff sign in with a password, a code sent by email and a secondary password, and are signed out after 15 minutes without activity.</li>
          <li>Each business can only reach its own records, and access inside a business follows the roles its admin sets.</li>
          <li>Payment decisions and account changes are kept in an audit log.</li>
        </ul>
        <p>
          No system is perfectly secure. If a breach seriously affects you, we will tell you and the National Privacy Commission as the
          law requires.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>6. Your rights</h2>
        <p>
          Under the Data Privacy Act you may be informed about how your data is used, get a copy of it, correct it, object to its
          use, ask us to block or delete it where the law allows, ask for it in a portable form, claim compensation for damage caused
          by unlawful use, and complain to the National Privacy Commission (privacy.gov.ph). To use a right, email {SUPPORT.email} or
          call {SUPPORT.phoneDisplay}. We may need to confirm it is you.
        </p>
      </section>

      <section className={styles.sec}>
        <h2>7. Changes</h2>
        <p>We may update this notice. The date at the top shows the latest version.</p>
      </section>
    </LegalLayout>
  );
}
