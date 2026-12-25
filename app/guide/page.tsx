 
import type { Metadata } from "next";
import { LegalLayout } from "../components/LegalLayout";
import styles from "../components/legal.module.css";

export const metadata: Metadata = { title: "How to use PKC BIZOFT" };

type Step = [string, string];

const CUSTOMER: Step[] = [
  ["Create your account", "Open the app (on iPhone: bizoftph.com/app in Safari, then Add to Home Screen) or the website, choose Sign up, fill in your name, email, mobile number and address, then enter the 6-digit code we email you. Read and accept the Terms and Privacy Policy."],
  ["Apply for a plan", "On Home, tap Apply for a Plan, pick a speed (50, 100 or 200 Mbps) and pay the one-time installation fee. Send the reference number and a photo of your proof. Your first bill, for the days left in the billing month, is made the day the installation is done."],
  ["Wait for approval", "Accounting checks your payment. You will get a notice, and the progress card on Home shows each step: payment checked, technician assigned, technician arrived, started working, completed."],
  ["Installation day", "A technician comes to your address. If you are not home, you can sign off in the app afterwards. Billing starts after sign-off."],
  ["Pay your bills", "Open Plan & Bills. Each bill shows its due date, grace period and disconnection date. Tap Pay (or pay all open bills at once), choose GCash, Maya, GoTyme, BPI or bank, and upload your proof. You can also pay a collector in cash. Accounting confirms it, and if you were disconnected you are reconnected automatically."],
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
  ["Check payments", "On the Accounting page, the top card lists payments waiting. For GCash, Maya, GoTyme and BPI, send the payment for admin check; once the admin replies Received in Telegram, verify it. Reject with a reason if the money did not arrive."],
  ["Customers and bills", "Open a customer to see their bills, payments, billing day and service status. You can add an Installation Fee, Reconnection Fee (fixed ₱250) or Adjustment bill and send a reminder."],
  ["Grace and disconnection", "The Grace and disconnection panel lists who is late, grouped by stage, with a Remind button."],
  ["Collections and reports", "Collections shows money in by day and month. Reports and Insights show revenue and tickets."],
  ["Referral payouts", "Under More, approve or reject referral withdrawals."],
];

const ADMIN: Step[] = [
  ["Users", "Invite staff, set roles (admin, accounting, technician, inventory, stockman, collector), and approve or disable accounts. Staff sign in with an email code and a secondary password."],
  ["Clients", "Search every customer, assign jobs and review installation and repair evidence."],
  ["Insights", "Analytics, tickets, dispatch board, outages, truck stock, errors, audit log and role permissions."],
];

function Steps({ title, steps }: { title: string; steps: Step[] }) {
  return (
    <section className={styles.sec}>
      <h2>{title}</h2>
      {steps.map(([head, body], i) => (
        <div className={styles.card} key={head}>
          <b>
            {i + 1}. {head}
          </b>
          <div style={{ marginTop: 4, color: "rgba(203,230,237,.78)", lineHeight: 1.6, fontSize: 14 }}>{body}</div>
        </div>
      ))}
    </section>
  );
}

export default function GuidePage() {
  return (
    <LegalLayout kicker="Tutorial" title="How to use PKC BIZOFT" current="/guide" updated="December 25, 2026">
      <p className={styles.lead}>
        A short walk-through for each kind of user. In the mobile app the same tour opens the first time you sign in, and you can
        open it again from Profile &rarr; App tour.
      </p>
      <Steps title="Customers (mobile app)" steps={CUSTOMER} />
      <Steps title="Technicians (mobile app)" steps={TECHNICIAN} />
      <Steps title="Collectors (mobile app)" steps={COLLECTOR} />
      <Steps title="Accounting (website)" steps={ACCOUNTING} />
      <Steps title="Admins (website)" steps={ADMIN} />
      <div className={styles.box}>
        Stuck? The Help center in the app has quick fixes (Wi-Fi, slow speed, billing). Still down? Call or text{" "}
        <a href="tel:09057404840">0905 740 4840</a>, or{" "}
        <a href="https://m.me/PKCGrpofCmpny" target="_blank" rel="noopener noreferrer">message us on Messenger</a>.
      </div>
    </LegalLayout>
  );
}
