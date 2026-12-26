 
import type { Metadata } from "next";
import { LegalLayout } from "../components/LegalLayout";
import styles from "../components/legal.module.css";
import g from "./guide.module.css";
import { SUPPORT } from "@/lib/contact";

export const metadata: Metadata = {
  title: "User guide",
  description: "A short walk-through of the app and the staff pages for customers, technicians, collectors, accounting and admins.",
};

type Step = [string, string];

const CUSTOMER: Step[] = [
  ["Create your account", "Open the app (on iPhone: bizoftph.com/app in Safari, then Add to Home Screen) or the website, choose Sign up, fill in your name, email, mobile number and address, then enter the 6-digit code we email you. Read and accept the Terms and Privacy Policy."],
  ["Apply for a plan", "On Home, tap Apply for a Plan, pick a plan and pay the one-time installation fee. Send the reference number and a photo of your proof. Your first bill, for the days left in the billing month, is made the day the installation is done."],
  ["Wait for approval", "Accounting checks your payment. You will get a notice, and the progress card on Home shows each step: payment checked, technician assigned, technician arrived, started working, completed."],
  ["Installation day", "A technician comes to your address. If you are not home, you can sign off in the app afterwards. Billing starts after sign-off."],
  ["Pay your bills", "Open Plan & Bills. Each bill shows its due date, grace period and disconnection date. Tap Pay (or pay all open bills at once), choose one of the payment methods your provider accepts (for example GCash, Maya or a bank transfer), and upload your proof. You can also pay a collector in cash. Accounting confirms it, and if you were disconnected you are reconnected automatically."],
  ["Request a repair", "Go to Requests, choose the problem, add a photo if you can, and send. A technician is assigned and you can chat with them from the request."],
  ["Refer and earn", "Open Referrals, share your code. You earn when your friend is installed and has paid."],
  ["Stay informed", "The inbox and push notifications tell you about bills, reminders from Accounting, outages and job updates. Profile has your details, password and sign out."],
];

const TECHNICIAN: Step[] = [
  ["Dashboard", "Shows your open jobs, your performance and your stock at a glance."],
  ["Jobs", "Open jobs nearest to you come first. Tap one to see the customer, the address pin and the route. You can hold up to 3 active jobs. Accept a job, go solo or ask to team up."],
  ["Arrive and work", "Tap I have arrived when you reach the house. That starts the job. Fill in the checklist, scan the modem serial, take photos and get the customer signature."],
  ["Finish", "Mark completed (you must have arrived first). A job you cannot finish can be handed back. No signal? Your notes are saved and sent when you are online."],
  ["Materials", "Take items from the store and use them on a job. Your truck stock shows what you carry."],
  ["Profile", "Your details, rating and password. Live location is shared only while the Jobs screen is open."],
];

const COLLECTOR: Step[] = [
  ["Collect", "The Collect tab lists bills that are due or overdue. Search a name to collect one that is not due yet."],
  ["Record the cash", "Enter the amount received and take a photo of the signed receipt. The time and place are added automatically. No signal? It is saved and sent when you are back online."],
  ["Not collected", "Went to the house but did not collect? Record the visit with a reason; the time and place are saved."],
  ["Remit", "My cash shows what you still have to remit. Hand it over and send the remit photo; Accounting verifies it."],
];

const ACCOUNTING: Step[] = [
  ["Check payments", "On the Accounting page, the top card lists payments waiting. For e-wallet and bank payments, you can first send the payment for an admin check; once the admin confirms the money arrived, verify it. Reject with a reason if the money did not arrive."],
  ["Customers and bills", "Open a customer to see their bills, payments, billing day and service status. You can add an Installation Fee, Reconnection Fee or Adjustment bill and send a reminder."],
  ["Grace and disconnection", "The Grace and disconnection panel lists who is late, grouped by stage, with a Remind button."],
  ["Collections and reports", "Collections shows money in by day and month. Reports and Insights show revenue and tickets."],
  ["Referral payouts", "Under More, approve or reject referral withdrawals."],
];

const ADMIN: Step[] = [
  ["Users", "Invite staff, set roles (admin, accounting, technician, inventory, stockman, collector), and approve or disable accounts. Staff sign in with an email code and a secondary password."],
  ["Clients", "Search every customer, assign jobs and review installation and repair evidence."],
  ["Insights", "Analytics, tickets, dispatch board, outages, truck stock, errors, audit log and role permissions."],
];

function Steps({ id, title, where, steps }: { id: string; title: string; where: string; steps: Step[] }) {
  return (
    <section className={g.role} id={id} aria-labelledby={`${id}-title`}>
      <div className={g.roleHead}>
        <h2 id={`${id}-title`}>{title}</h2>
        <span className={g.where}>{where}</span>
      </div>
      <ol className={g.steps}>
        {steps.map(([head, body], i) => (
          <li className={g.step} key={head}>
            <span className={g.num} aria-hidden="true">
              {i + 1}
            </span>
            <div>
              <b>{head}</b>
              <p>{body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ROLES: { id: string; title: string; where: string; steps: Step[] }[] = [
  { id: "customers", title: "Customers", where: "Mobile app", steps: CUSTOMER },
  { id: "technicians", title: "Technicians", where: "Mobile app", steps: TECHNICIAN },
  { id: "collectors", title: "Collectors", where: "Mobile app", steps: COLLECTOR },
  { id: "accounting", title: "Accounting", where: "Website", steps: ACCOUNTING },
  { id: "admins", title: "Admins", where: "Website", steps: ADMIN },
];

export default function GuidePage() {
  return (
    <LegalLayout kicker="Tutorial" title="How to use PKC BIZOFT" current="/guide" updated="December 25, 2026">
      <p className={styles.lead}>
        A short walk-through for each kind of user. In the mobile app the same tour opens the first time you sign in, and you can
        open it again from Profile &rarr; App tour.
      </p>
      <nav aria-label="Jump to a role">
        <ul className={g.jump}>
          {ROLES.map((r) => (
            <li key={r.id}>
              <a href={`#${r.id}`}>{r.title}</a>
            </li>
          ))}
        </ul>
      </nav>
      {ROLES.map((r) => (
        <Steps key={r.id} {...r} />
      ))}
      <div className={g.help}>
        Stuck? The Help center in the app has quick fixes (Wi-Fi, slow speed, billing). Still need help? Call or text{" "}
        <a href={SUPPORT.phoneHref}>{SUPPORT.phoneDisplay}</a>, or{" "}
        <a href={SUPPORT.messenger} target="_blank" rel="noopener noreferrer">message us on Messenger</a>.
      </div>
    </LegalLayout>
  );
}
