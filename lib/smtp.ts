import nodemailer from 'nodemailer'
import { withTransientDnsRetry } from '@/lib/smtpRetry'

// Every email the site sends goes out through here.
//
// Main sender:   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (and optionally SMTP_FROM).
// Backup sender: SMTP_BACKUP_USER, SMTP_BACKUP_PASS: a Gmail address and its app password.
//                For another provider also set SMTP_BACKUP_HOST, SMTP_BACKUP_PORT, SMTP_BACKUP_FROM.
//
// When the main sender cannot take an email, the backup sends it. Sign-in codes go out this way:
// without a backup nobody can sign in while the main mail service is down (Brevo, 2026-12-24).

export type Mail = { to: string; subject: string; text: string; html: string }

type Sender = { host: string; port: number; user: string; pass: string; from: string }

// A working mail server answers well within this. The library's own limit is two minutes.
const ANSWER_WITHIN_MS = 10_000
// After the main sender fails, the backup goes first for this long. Otherwise every reminder of the
// daily run would wait for the dead server again.
const BACKUP_FIRST_MS = 5 * 60_000

let backupFirstUntil = 0

function mainSender(): Sender | null {
  const user = process.env.SMTP_USER
  const pass = process.env.SMTP_PASS
  if (!process.env.SMTP_HOST || !user || !pass) return null
  return {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 465),
    user,
    pass,
    from: process.env.SMTP_FROM || `PKC NetLink <${user}>`,
  }
}

function backupSender(): Sender | null {
  const user = process.env.SMTP_BACKUP_USER?.trim()
  const pass = process.env.SMTP_BACKUP_PASS
  if (!user || !pass) return null
  const host = process.env.SMTP_BACKUP_HOST
  return {
    host: host || 'smtp.gmail.com',
    port: Number(process.env.SMTP_BACKUP_PORT || 465),
    user,
    // Google shows an app password in groups of four; the spaces are not part of it.
    pass: host ? pass : pass.replace(/\s+/g, ''),
    from: process.env.SMTP_BACKUP_FROM || `PKC NetLink <${user}>`,
  }
}

export function smtpConfigured() {
  return Boolean(mainSender() || backupSender())
}

// The mail server is fine but refuses this one address: another server would not do better.
function addressRefused(error: unknown) {
  const { code, command, responseCode } = (error || {}) as { code?: string; command?: string; responseCode?: number }
  return code === 'EENVELOPE' && (command === 'API' || (command === 'RCPT TO' && Number(responseCode) >= 500))
}

function connect(sender: Sender) {
  return nodemailer.createTransport({
    host: sender.host,
    port: sender.port,
    secure: sender.port === 465,
    auth: { user: sender.user, pass: sender.pass },
    dnsTimeout: ANSWER_WITHIN_MS,
    connectionTimeout: ANSWER_WITHIN_MS,
    greetingTimeout: ANSWER_WITHIN_MS,
    socketTimeout: 2 * ANSWER_WITHIN_MS,
  })
}

async function sendThrough(sender: Sender, mail: Mail) {
  const transporter = connect(sender)
  await withTransientDnsRetry(() => transporter.sendMail({ from: sender.from, ...mail }))
}

// backupFirst is for a code someone asks for again: the first email did not arrive, so the new one
// goes out through the other service.
export async function sendMail(mail: Mail, { backupFirst = false } = {}) {
  const main = mainSender()
  const backup = backupSender()
  const order = backupFirst || Date.now() < backupFirstUntil ? [backup, main] : [main, backup]

  let failure: unknown = new Error('No mail sender is set up.')
  for (const sender of order) {
    if (!sender) continue
    try {
      await sendThrough(sender, mail)
      return
    } catch (error) {
      failure = error
      if (addressRefused(error)) break
      if (sender === main && backup) backupFirstUntil = Date.now() + BACKUP_FIRST_MS
      console.error(`Email through ${sender.host} failed:`, error)
    }
  }
  throw failure
}

// For the daily check: signs in to the backup without sending anything, so a missing or expired
// password is noticed before the day the backup is needed.
export async function backupProblem(): Promise<string | null> {
  const backup = backupSender()
  if (!backup) {
    return 'There is no backup email sender, so staff cannot sign in while the main one is down. Set SMTP_BACKUP_USER and SMTP_BACKUP_PASS in Vercel, then redeploy.'
  }
  try {
    await connect(backup).verify()
    return null
  } catch (error) {
    return `The backup email sender (${backup.host}) does not work: ${error instanceof Error ? error.message : 'unknown error'}`
  }
}
