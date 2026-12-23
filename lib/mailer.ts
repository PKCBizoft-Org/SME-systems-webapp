import nodemailer from 'nodemailer'
import { withTransientDnsRetry } from '@/lib/smtpRetry'

// Sends mail through any SMTP account (Gmail app password, Brevo, ...).
// Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (and optionally SMTP_FROM).
export function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)
}

export async function sendCodeEmail(to: string, code: string, purpose: 'login' | 'users' | 'signup' | 'reset') {
  const port = Number(process.env.SMTP_PORT || 465)
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  })

  const reason =
    purpose === 'reset'
      ? 'reset your PKC NetLink password'
      : purpose === 'signup'
      ? 'verify your new PKC NetLink account'
      : purpose === 'login'
        ? 'sign in to PKC NetLink'
        : 'open User Management in PKC NetLink'

  await withTransientDnsRetry(() =>
    transporter.sendMail({
      from: process.env.SMTP_FROM || `PKC NetLink <${process.env.SMTP_USER}>`,
      to,
      // Code first in the subject and the text: the shape Gmail and phones recognise
      // as a one-time code (and then offer their own "Copy code" button).
      subject: `${code} is your PKC NetLink verification code`,
      text: `${code} is your PKC NetLink verification code.\n\nUse it to ${reason}. It expires in 10 minutes. If you did not request this, change your password and tell your administrator.`,
      html: emailHtml(code, reason),
    }),
  )
}

// Table-based layout with inline styles so it renders in Gmail, Outlook and phones.
function emailHtml(code: string, reason: string) {
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#030b11">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#030b11;padding:24px 10px">
  <tr><td align="center">
    <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#071a24;border:1px solid #17475c;border-radius:18px;overflow:hidden;font-family:Segoe UI,Arial,sans-serif">
      <tr><td style="height:5px;background:linear-gradient(90deg,#17c3e8,#0b86b5,#5fe5ff);font-size:0;line-height:0">&nbsp;</td></tr>
      <tr><td style="padding:26px 20px 6px">
        <div style="font-size:13px;font-weight:700;letter-spacing:3px;color:#5fe5ff">PKC <span style="color:#ffffff">NETLINK</span></div><div style="font-size:10px;letter-spacing:2px;color:#5d7684;margin-top:3px">POWERED BY BIZOFT</div>
      </td></tr>
      <tr><td style="padding:10px 20px 0">
        <h1 style="margin:0;font-size:24px;line-height:1.3;color:#ffffff;font-weight:700">Your verification code</h1>
        <p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#9db9c6">Use this code to ${reason}.</p>
      </td></tr>
      <tr><td align="center" style="padding:24px 12px 8px">
        <!-- One block (not six boxes) so a single tap-and-hold selects the whole code. -->
        <div style="display:inline-block;padding:14px 22px;background:#0b2230;border:1px solid #1f5a73;border-radius:12px;font-size:34px;font-weight:700;letter-spacing:8px;color:#e8fbff;font-family:'Courier New',monospace;-webkit-user-select:all;user-select:all">${code}</div>
        <p style="margin:10px 0 0;font-size:13px;color:#8fd8ea">Tap and hold the code to copy it, then paste it on the sign-in page.</p>
      </td></tr>
      <tr><td align="center" style="padding:14px 20px 0">
        <span style="display:inline-block;padding:6px 14px;border-radius:999px;background:#0b2230;border:1px solid #1f5a73;font-size:12px;color:#8fd8ea">Expires in 10 minutes &middot; one use only</span>
      </td></tr>
      <tr><td style="padding:24px 20px 0">
        <div style="padding:14px 16px;border-radius:12px;background:#2a1a10;border:1px solid #6b3f1d;font-size:13px;line-height:1.55;color:#f3c9a0">
          <strong style="color:#ffd9b0">Never share this code.</strong> PKC NetLink staff will never ask you for it. If you did not try to sign in, change your password and tell your administrator.
        </div>
      </td></tr>
      <tr><td style="padding:22px 20px 26px">
        <div style="border-top:1px solid #17475c;padding-top:16px;font-size:12px;color:#5d7684;line-height:1.6">
          This is an automated security message from PKC NetLink. Please do not reply.
        </div>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`
}
