import { sendMail } from '@/lib/smtp'
import { phDate, phDateTime } from '@/lib/phTime'

// Customer-facing emails: payment decisions and bill reminders. Same dark PKC
// look as the verification codes, and narrow enough for a 360px phone.

export { sendMail }

function esc(value: unknown) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function peso(value: unknown) {
  const n = Number(value || 0)
  return `₱${n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function row(label: string, value: string) {
  return `<tr>
    <td style="padding:9px 0;border-bottom:1px solid #17475c;font-size:13px;color:#8fa8b8;width:42%">${esc(label)}</td>
    <td style="padding:9px 0;border-bottom:1px solid #17475c;font-size:14px;color:#eaf7ff;font-weight:600;text-align:right">${esc(value)}</td>
  </tr>`
}

function shell(opts: { badge: string; badgeColor: string; title: string; intro: string; rows?: string[][]; note?: string; noteTone?: 'good' | 'warn' | 'bad' }) {
  const tones = {
    good: { bg: '#082a1f', border: '#115b49', text: '#9be8c8' },
    warn: { bg: '#2a1a10', border: '#6b3f1d', text: '#f3c9a0' },
    bad: { bg: '#2b101a', border: '#5e1f31', text: '#ffb4c2' },
  }
  const tone = tones[opts.noteTone || 'warn']
  const rows = (opts.rows || []).map(([l, v]) => row(l, v)).join('')

  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#030b11">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#030b11;padding:24px 10px">
  <tr><td align="center">
    <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#071a24;border:1px solid #17475c;border-radius:18px;overflow:hidden;font-family:Segoe UI,Arial,sans-serif">
      <tr><td style="height:5px;background:linear-gradient(90deg,#17c3e8,#0b86b5,#5fe5ff);font-size:0;line-height:0">&nbsp;</td></tr>
      <tr><td style="padding:26px 20px 6px">
        <div style="font-size:13px;font-weight:700;letter-spacing:3px;color:#5fe5ff">PKC <span style="color:#ffffff">NETLINK</span></div><div style="font-size:10px;letter-spacing:2px;color:#5d7684;margin-top:3px">POWERED BY BIZOFT</div>
      </td></tr>
      <tr><td style="padding:14px 20px 0">
        <span style="display:inline-block;padding:5px 12px;border-radius:999px;background:${opts.badgeColor}22;border:1px solid ${opts.badgeColor};font-size:11px;font-weight:700;letter-spacing:1px;color:${opts.badgeColor}">${esc(opts.badge)}</span>
        <h1 style="margin:12px 0 0;font-size:23px;line-height:1.3;color:#ffffff;font-weight:700">${esc(opts.title)}</h1>
        <p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#9db9c6">${opts.intro}</p>
      </td></tr>
      ${rows ? `<tr><td style="padding:18px 20px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table></td></tr>` : ''}
      ${opts.note ? `<tr><td style="padding:20px 20px 0"><div style="padding:14px 16px;border-radius:12px;background:${tone.bg};border:1px solid ${tone.border};font-size:13px;line-height:1.55;color:${tone.text}">${opts.note}</div></td></tr>` : ''}
      <tr><td style="padding:24px 20px 26px">
        <div style="border-top:1px solid #17475c;padding-top:16px;font-size:12px;color:#5d7684;line-height:1.6">
          This is an automated message from PKC NetLink. Please do not reply to this email.
        </div>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`
}

export async function sendApprovedEmail(
  to: string,
  d: {
    name?: string | null
    amount: unknown
    plan?: string | null
    reference?: string | null
    receipt?: string | null
    newCustomer: boolean
    /** A payment for a monthly bill (instead of a plan application). */
    kind?: 'bill' | 'plan'
    billId?: string | null
    /** What is still owed on the bill after this payment. */
    remaining?: number | null
    /** Accounting entered it for the customer (cash / walk-in) rather than verifying a submission. */
    recorded?: boolean
    /** Link to the receipt page (opens without signing in). */
    receiptUrl?: string | null
    /** The payment date on the receipt (YYYY-MM-DD). */
    paidOn?: string | null
    /** When Accounting verified or recorded it; defaults to now. */
    confirmedAt?: string | Date | null
  },
) {
  const first = (d.name || 'there').split(' ')[0]
  const isBill = d.kind === 'bill'
  const still = Number(d.remaining ?? 0)

  const note = isBill
    ? still > 0
      ? `${peso(still)} is still due on this bill. You can pay the rest in the app under <strong>Plan &amp; Bills</strong>.`
      : 'This bill is now fully paid. Your receipt is saved in the app under <strong>Plan &amp; Bills</strong>.'
    : d.newCustomer
      ? 'Next step: a PKC technician will be assigned to <strong>install your connection</strong>. You can follow it in the app under Repair status. We will tell you who is coming.'
      : 'Your plan is now set up. You can see it in the app under Plan &amp; Bills.'

  const subject = d.recorded ? `Payment received - ${peso(d.amount)}` : `Payment verified - ${peso(d.amount)}`
  const what = isBill ? `bill ${d.billId || ''}`.trim() : d.plan || 'your plan'
  // PKC 2027-01-02 (Rasselle): the confirmation shows the date and time, like the Telegram check.
  const paidOn = d.paidOn ? phDate(d.paidOn) : null
  const confirmed = `${phDateTime(d.confirmedAt || new Date())} (PH time)`
  const confirmedLabel = d.recorded ? 'Recorded on' : 'Verified on'

  await sendMail({
    to,
    subject,
    text: `Hi ${first}, your payment of ${peso(d.amount)} for ${what} was ${d.recorded ? 'received' : 'verified'} (receipt ${d.receipt || '-'}).${paidOn ? ` Paid on: ${paidOn}.` : ''} ${confirmedLabel}: ${confirmed}.${d.receiptUrl ? ` Receipt: ${d.receiptUrl}` : ''}`,
    html: shell({
      badge: d.recorded ? 'PAYMENT RECEIVED' : 'PAYMENT VERIFIED',
      badgeColor: '#34d399',
      title: d.recorded ? 'We received your payment' : 'Your payment is verified',
      intro: d.recorded
        ? `Hi ${esc(first)}, Accounting recorded your payment. Thank you!`
        : `Hi ${esc(first)}, Accounting checked your payment and it is confirmed. Thank you!`,
      rows: [
        ['Amount', peso(d.amount)],
        isBill ? ['Bill no.', d.billId || '-'] : ['Plan', d.plan || '-'],
        ['Reference no.', d.reference || '-'],
        ['Receipt no.', d.receipt || '-'],
        ...(paidOn ? [['Paid on', paidOn]] : []),
        [confirmedLabel, confirmed],
        ...(isBill && d.remaining != null ? [['Still due', peso(d.remaining)]] : []),
      ],
      note: d.receiptUrl ? `${note} <a href="${esc(d.receiptUrl)}">View, print or save your receipt</a>.` : note,
      noteTone: 'good',
    }),
  })
}

export async function sendRejectedEmail(
  to: string,
  d: {
    name?: string | null
    amount: unknown
    plan?: string | null
    reference?: string | null
    reason: string
    note?: string | null
    kind?: 'bill' | 'plan'
    billId?: string | null
  },
) {
  const first = (d.name || 'there').split(' ')[0]
  const isBill = d.kind === 'bill'
  await sendMail({
    to,
    subject: 'Your payment was not accepted',
    text: `Hi ${first}, we could not accept your payment of ${peso(d.amount)}. Reason: ${d.reason}${d.note ? ` - ${d.note}` : ''}. Please submit it again in the app.`,
    html: shell({
      badge: 'NOT ACCEPTED',
      badgeColor: '#fb7185',
      title: 'We could not accept your payment',
      intro: `Hi ${esc(first)}, Accounting could not verify this payment.`,
      rows: [
        ['Amount', peso(d.amount)],
        isBill ? ['Bill no.', d.billId || '-'] : ['Plan', d.plan || '-'],
        ['Reference no.', d.reference || '-'],
        ['Reason', d.reason],
      ],
      note: `${d.note ? `<strong>Note from Accounting:</strong> ${esc(d.note)}<br><br>` : ''}${
        isBill
          ? 'What to do: open the app, go to <strong>Plan &amp; Bills</strong> and tap <strong>Pay again</strong> on your bill with the correct amount, reference number and a clear receipt. Your bill is still open.'
          : 'What to do: open the app, go to <strong>Plan &amp; Bills</strong> and apply for your plan again with the correct amount, reference number and a clear receipt.'
      }`,
      noteTone: 'bad',
    }),
  })
}

/** Outcome of a referral payout request (paid or not approved). */
export async function sendWithdrawalEmail(
  to: string,
  d: {
    name?: string | null
    paid: boolean
    net: unknown
    gross: unknown
    method?: string | null
    accountNumber?: string | null
    reference?: string | null
    reason?: string | null
  },
) {
  const first = (d.name || 'there').split(' ')[0]
  await sendMail({
    to,
    subject: d.paid ? `Referral payout sent - ${peso(d.net)}` : 'Your referral withdrawal was not approved',
    text: d.paid
      ? `Hi ${first}, ${peso(d.net)} was sent to your ${d.method || 'payout'} account (ref ${d.reference || '-'}).`
      : `Hi ${first}, your referral withdrawal was not approved: ${d.reason || '-'}. Your ${peso(d.gross)} is back in your referral balance.`,
    html: shell({
      badge: d.paid ? 'PAYOUT SENT' : 'NOT APPROVED',
      badgeColor: d.paid ? '#34d399' : '#fb7185',
      title: d.paid ? 'Your referral payout was sent' : 'Your withdrawal was not approved',
      intro: d.paid
        ? `Hi ${esc(first)}, thank you for referring a friend to PKC NetLink. Your payout is on its way.`
        : `Hi ${esc(first)}, Accounting could not approve this withdrawal.`,
      rows: d.paid
        ? [
            ['Amount sent', peso(d.net)],
            ['Withdrawn', peso(d.gross)],
            ['Sent to', `${d.method || '-'} ${d.accountNumber || ''}`.trim()],
            ['Transfer ref.', d.reference || '-'],
          ]
        : [
            ['Amount', peso(d.gross)],
            ['Reason', d.reason || '-'],
          ],
      note: d.paid
        ? 'Keep this email as your record. Your referral history is in the app under <strong>Refer &amp; Earn</strong>.'
        : 'The amount is back in your available referral balance. You can request a withdrawal again in the app under <strong>Refer &amp; Earn</strong>.',
      noteTone: d.paid ? 'good' : 'bad',
    }),
  })
}

// Billing reminder emails (PKC flow, 2026-12-27): new bill, 3 days before, due day, daily until the last grace day,
// last grace day, suspension, daily while suspended, termination. due5 / late1 / late7 are no longer picked
// (pending_billing_reminders is retired) but stay here so an old row still renders.
const REMINDERS: Record<string, { badge: string; color: string; title: string; tone: 'good' | 'warn' | 'bad'; note: string }> = {
  bill_new: { badge: 'NEW BILL', color: '#38bdf8', title: 'Your new bill is ready', tone: 'good', note: 'You may pay anytime before the due date in the app under <strong>Plan &amp; Bills</strong>. Thank you for staying connected with us.' },
  due_soon: { badge: 'DUE IN 3 DAYS', color: '#fbbf24', title: 'Your bill is due in 3 days', tone: 'warn', note: 'This is a friendly reminder that your bill is due soon. Please settle it in the app under <strong>Plan &amp; Bills</strong> to avoid any interruption to your service.' },
  due0: { badge: 'DUE TODAY', color: '#fbbf24', title: 'Your bill is due today', tone: 'warn', note: 'Your bill is due today. Please settle it in the app under <strong>Plan &amp; Bills</strong>. If you have already paid, kindly disregard this message.' },
  overdue_daily: { badge: 'OVERDUE', color: '#fb7185', title: 'Your bill is overdue - please pay to avoid suspension', tone: 'bad', note: 'Your bill is now past its due date. Please settle it in the app under <strong>Plan &amp; Bills</strong> before the end of the grace period to avoid temporary suspension of your service. If you have already paid, kindly disregard this message.' },
  grace_last: { badge: 'LAST DAY', color: '#fb7185', title: 'Today is the last day to pay before suspension', tone: 'bad', note: 'Today is the last day of your grace period. To keep your internet connected, please settle your bill today in the app under <strong>Plan &amp; Bills</strong>.' },
  disconnect: { badge: 'TEMPORARILY DISCONNECTED', color: '#fb7185', title: 'Your internet is temporarily disconnected', tone: 'bad', note: 'Your internet service has been temporarily disconnected due to an unpaid bill. Please settle it in the app under <strong>Plan &amp; Bills</strong> and your service will be reconnected once your payment is approved. If you have already paid, please contact us.' },
  suspended_daily: { badge: 'SERVICE SUSPENDED', color: '#fb7185', title: 'Your service is still suspended - please pay to avoid termination', tone: 'bad', note: 'Your internet service remains temporarily disconnected due to an unpaid bill. Please settle it in the app under <strong>Plan &amp; Bills</strong> to reconnect. If the bill stays unpaid, your account will be terminated and the equipment (modem/router) will be retrieved.' },
  terminated: { badge: 'TERMINATED', color: '#fb7185', title: 'Your service has been terminated', tone: 'bad', note: 'Your account has been terminated because the bill remained unpaid after the suspension period. Please contact us to settle your balance or to restore your service.' },
  due5: { badge: 'DUE SOON', color: '#fbbf24', title: 'Your bill is due in 5 days', tone: 'warn', note: 'Pay in the app under <strong>Plan &amp; Bills</strong> to avoid any interruption.' },
  late1: { badge: 'OVERDUE', color: '#fb7185', title: 'Your bill is overdue', tone: 'bad', note: 'Your bill was due yesterday. Please pay as soon as you can in the app under <strong>Plan &amp; Bills</strong>.' },
  late7: { badge: 'FINAL NOTICE', color: '#fb7185', title: 'Your bill is 7 days overdue', tone: 'bad', note: 'Your account may be disconnected if this stays unpaid. Please pay now in the app under <strong>Plan &amp; Bills</strong>, or contact us if you already did.' },
}

export async function sendReminderEmail(to: string, kind: string, d: { name?: string | null; amount: unknown; due: string | null; ref?: string | null }) {
  const cfg = REMINDERS[kind.replace(/_\d{4}-\d{2}-\d{2}$/, '')]
  if (!cfg) return
  const first = (d.name || 'there').split(' ')[0]
  const dueText = d.due ? new Date(`${d.due}T00:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' }) : '-'
  await sendMail({
    to,
    subject: `${cfg.title} - ${peso(d.amount)}`,
    text: `Hi ${first}, ${cfg.title.toLowerCase()}. Amount ${peso(d.amount)}, due ${dueText}.`,
    html: shell({
      badge: cfg.badge,
      badgeColor: cfg.color,
      title: cfg.title,
      intro: `Hi ${esc(first)}, here is a reminder about your PKC internet bill.`,
      rows: [
        ['Amount due', peso(d.amount)],
        ['Due date', dueText],
        ['Bill no.', d.ref || '-'],
      ],
      note: cfg.note,
      noteTone: cfg.tone,
    }),
  })
}

export async function sendReconnectedEmail(to: string, d: { name?: string | null; accountId?: string | null; business?: string | null }) {
  const first = (d.name || 'there').split(' ')[0]
  const biz = (d.business || 'PKC NetLink').trim()
  await sendMail({
    to,
    subject: `Your service is reconnected - ${biz}`,
    text: `Hi ${first}, your ${biz} internet service (${d.accountId || 'account'}) has been reconnected. Thank you!`,
    html: shell({
      badge: 'RECONNECTED',
      badgeColor: '#34d399',
      title: 'Your service is reconnected',
      intro: `Hi ${esc(first)}, thank you for settling your account. Your internet connection is now active again.`,
      rows: d.accountId ? [['Account no.', d.accountId]] : undefined,
      note: 'If you still have no internet, please restart your modem/router. You can check your account status anytime in <strong>Plan &amp; Bills</strong>.',
      noteTone: 'good',
    }),
  })
}
