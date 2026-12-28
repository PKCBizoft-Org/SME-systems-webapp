import { listAllAuthUsers } from '@/lib/allAuthUsers'
import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { smtpConfigured } from '@/lib/mailer'
import { backupProblem } from '@/lib/smtp'
import { sendMail, sendReminderEmail } from '@/lib/notifyEmail'
import { buildMorningEmail, type MorningReport } from '@/lib/morningEmail'
import { smsConfigured, smsCredits, type BillingSmsKind } from '@/lib/sms'
import { sendSmsBatch } from '@/lib/smsBatch'
import { billingSmsText, sendBillingSmsOnce } from '@/lib/billingSms'

// Called once a day by Vercel Cron (see vercel.json). Vercel sends
// "Authorization: Bearer <CRON_SECRET>" when the CRON_SECRET variable is set.
// Without that secret the endpoint refuses to run, so nobody can trigger it.
// Month-end is the big day: 200+ texts at the provider's speed limit plus the emails take about 3 minutes.
export const maxDuration = 300

const MAX_EMAILS_PER_RUN = 100
const MAX_SMS_PER_RUN = Number(process.env.SMS_MAX_PER_RUN || 500)
// Texts stop here so the health check and the morning email below always run.
const SMS_STOP_AFTER_MS = 240_000
const LOW_SMS_CREDITS = 500

export async function GET(request: NextRequest) {
  const startedAt = Date.now()
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 })
  }

  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  // Bills, overdue marks, disconnection flags, stale jobs.
  const { data: billing, error: billingError } = await admin.rpc('run_billing_automation')
  if (billingError) console.error('run_billing_automation failed:', billingError.message)

  // Fraud guard: recompute the payment signals (duplicate receipt / reference, amount
  // mismatch) so today's digest can report anything still open for review.
  const { data: signals, error: signalsError } = await admin.rpc('refresh_payment_signals')
  if (signalsError) console.error('refresh_payment_signals failed:', signalsError.message)

  let sent = 0
  let failed = 0

  if (smtpConfigured()) {
    const { data: reminders, error } = await admin.rpc('pending_billing_reminders')
    if (error) {
      console.error('pending_billing_reminders failed:', error.message)
    } else {
      const rows = (reminders || []) as {
        billing_id: string
        kind: string
        customer_name: string | null
        customer_email: string
        amount: number
        due_date: string | null
        bill_ref: string | null
      }[]

      for (const row of rows.slice(0, MAX_EMAILS_PER_RUN)) {
        try {
          await sendReminderEmail(row.customer_email, row.kind, {
            name: row.customer_name,
            amount: row.amount,
            due: row.due_date,
            ref: row.bill_ref,
          })
          await admin.from('billing_reminders_sent').insert({ billing_id: row.billing_id, kind: row.kind })
          sent += 1
        } catch (err) {
          failed += 1
          console.error('Reminder email failed:', err)
        }
      }
    }
  }

  // The same billing alerts by email (new bill, last grace day, disconnection), so
  // customers with an email still hear about them if SMS credits run out.
  if (smtpConfigured()) {
    const { data: eventRows, error: eventError } = await admin.rpc('pending_billing_event_emails')
    if (eventError) {
      console.error('pending_billing_event_emails failed:', eventError.message)
    } else {
      const rows = (eventRows || []) as {
        billing_id: string
        kind: string
        customer_name: string | null
        customer_email: string
        amount: number
        due_date: string | null
        bill_ref: string | null
      }[]
      for (const row of rows.slice(0, Math.max(MAX_EMAILS_PER_RUN - sent - failed, 0))) {
        try {
          await sendReminderEmail(row.customer_email, row.kind, {
            name: row.customer_name,
            amount: row.amount,
            due: row.due_date,
            ref: row.bill_ref,
          })
          await admin.from('billing_reminders_sent').insert({ billing_id: row.billing_id, kind: row.kind })
          sent += 1
        } catch (err) {
          failed += 1
          console.error('Billing alert email failed:', err)
        }
      }
    }
  }

  // Billing texts (Semaphore): bill out, last grace day, disconnection notice.
  // Paced to the provider's limit and capped per run (lib/smsBatch.ts); stops early
  // when the provider keeps failing (e.g. out of credits).
  let smsSent = 0
  let smsFailed = 0
  let smsNotTried = 0
  let smsWaiting = 0
  let credits: number | null = null
  if (smsConfigured()) {
    const { data: smsRows, error: smsError } = await admin.rpc('pending_billing_sms')
    if (smsError) {
      console.error('pending_billing_sms failed:', smsError.message)
    } else {
      const rows = (smsRows || []) as {
        billing_id: string
        kind: BillingSmsKind
        tenant_id: string
        client_id: string
        business: string | null
        customer_name: string | null
        mobile: string
        amount: number
        bill_ref: string | null
        due_date: string | null
        bill_type: string | null
      }[]
      smsWaiting = rows.length
      credits = await smsCredits()
      const batch = await sendSmsBatch(
        rows,
        (row) =>
          sendBillingSmsOnce(admin, {
            refId: row.billing_id,
            kind: row.kind,
            tenantId: row.tenant_id,
            clientId: row.client_id,
            mobile: row.mobile,
            text: billingSmsText(row.kind, {
              business: row.business,
              name: row.customer_name,
              amount: row.amount,
              billRef: row.bill_ref,
              due: row.due_date,
              billType: row.bill_type,
            }),
          }),
        { deadline: startedAt + SMS_STOP_AFTER_MS, maxTexts: MAX_SMS_PER_RUN },
      )
      smsSent = batch.sent
      smsFailed = batch.failed
      smsNotTried = batch.notTried
    }
  }

  // Temporary passwords nobody used within 24 hours stop working: block those
  // accounts until an admin re-issues a password (that also unblocks them).
  let expiredBlocked = 0
  try {
    const { users: allUsers, error: listError } = await listAllAuthUsers(admin)
    if (listError) throw listError
    for (const user of allUsers) {
      const meta = user.app_metadata as { must_change_password?: boolean; temp_expires_at?: string } | undefined
      if (!meta?.must_change_password || !meta.temp_expires_at) continue
      if (new Date(meta.temp_expires_at) >= new Date()) continue
      const bannedUntil = (user as { banned_until?: string | null }).banned_until
      if (bannedUntil && new Date(bannedUntil) > new Date()) continue
      const { error } = await admin.auth.admin.updateUserById(user.id, { ban_duration: '876000h' })
      if (error) console.error('Blocking expired temporary password failed:', error.message)
      else expiredBlocked += 1
    }
  } catch (err) {
    console.error('Temporary password sweep failed:', err)
  }

  // Health check: tell an admin by email when something needs a human, so a
  // quiet failure (no bills, stuck payments) is never discovered by a customer.
  const problems: string[] = []
  if (billingError) problems.push(`The nightly billing run failed: ${billingError.message}`)
  if (failed > 0) problems.push(`${failed} reminder email(s) could not be sent.`)
  if (smsFailed > 0) problems.push(`${smsFailed} billing text(s) could not be sent. Check the Semaphore credits and sender name.`)
  if (smsNotTried > 0) problems.push(`${smsNotTried} of ${smsWaiting} billing text(s) did not go out today (provider problem, time limit or SMS_MAX_PER_RUN). "Due today" texts are not sent again tomorrow, so contact those customers another way.`)
  if (credits !== null && credits - smsSent < LOW_SMS_CREDITS) problems.push(`SMS credits are low: about ${Math.max(Math.floor(credits - smsSent), 0)} left. Month-end and cut-off day each need 200 or more. Top up Semaphore.`)
  if (!smtpConfigured()) problems.push('Email (SMTP) is not configured, so customers get no reminders or receipts.')
  const noBackup = await backupProblem()
  if (noBackup) problems.push(noBackup)

  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const { count: stuck } = await admin
    .from('payment_submissions')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'Pending')
    .lt('created_at', twoDaysAgo)
  if (stuck) problems.push(`${stuck} customer payment(s) have waited over 2 days in Payment verification.`)

  // Collectors remit the cash the same day (My cash > Remit); anything older is still in someone's pocket.
  const { data: notHandedIn } = await admin.rpc('collector_cash_not_handed_in')
  for (const row of (notHandedIn || []) as { collector: string; payments: number; amount: number; oldest: string }[]) {
    problems.push(
      `${row.collector} still has PHP ${Number(row.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })} cash ` +
        `(${row.payments} payment${row.payments === 1 ? '' : 's'}, since ${row.oldest}) not remitted yet. Ask them to remit it in the app, then receive it in Accounting > Remittances.`,
    )
  }

  const sig = signals as {
    open?: number; duplicate_reference?: number; duplicate_image?: number
    amount_mismatch?: number; ocr_mismatch?: number; alert?: number
  } | null
  if (sig && (sig.open || 0) > 0) {
    const parts: string[] = []
    if (sig.duplicate_image) parts.push(`${sig.duplicate_image} duplicate receipt image(s)`)
    if (sig.duplicate_reference) parts.push(`${sig.duplicate_reference} reused reference number(s)`)
    if (sig.amount_mismatch) parts.push(`${sig.amount_mismatch} amount mismatch(es)`)
    if (sig.ocr_mismatch) parts.push(`${sig.ocr_mismatch} receipt(s) that don't match their image`)
    problems.push(
      `Fraud guard: ${sig.open} pending payment(s) flagged${parts.length ? ' — ' + parts.join(', ') : ''}` +
        `${sig.alert ? ` (${sig.alert} already-approved match${sig.alert === 1 ? '' : 'es'} — urgent)` : ''}. ` +
        `Review in Payment verification.`,
    )
  }

  // Deletes from the last day (PKC 2026-12-11): admins see every one, with who and why.
  {
    const since = new Date(Date.now() - 86_400_000).toISOString()
    const { data: deleted } = await admin
      .from('deleted_records')
      .select('label, reason, note, deleted_by_email, deleted_by_role')
      .gte('deleted_at', since)
      .order('deleted_at', { ascending: true })
      .limit(30)
    if (deleted && deleted.length > 0) {
      const why: Record<string, string> = { test: 'test data', mistake: 'staff mistake', duplicate: 'duplicate', other: 'other' }
      problems.push(
        `Deleted in the last day (${deleted.length}${deleted.length === 30 ? '+' : ''}): ` +
          deleted
            .map((d) => `${d.label} — by ${d.deleted_by_email} (${d.deleted_by_role}), ${why[d.reason] || d.reason}${d.note ? ': ' + d.note : ''}`)
            .join('; ') +
          '. See Accounting > Deleted items to restore one.',
      )
    }
  }

  // Field tools not returned on time (businesses with HR in their plan).
  {
    const { data: hrTenants } = await admin.from('tenants').select('id, name')
    for (const t of hrTenants || []) {
      const { data: has } = await admin.rpc('tenant_has_feature', { p_tenant: t.id, p_key: 'hr' })
      if (!has) continue
      const { data: late, error: lateError } = await admin.rpc('hr_overdue_tools', { p_tenant: t.id })
      if (lateError) {
        console.error('hr_overdue_tools failed:', lateError.message)
        continue
      }
      if (late && late.length > 0) {
        const when = (iso: string) =>
          new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
        problems.push(
          `Tools not returned (${t.name}): ` +
            (late as { name: string; tag_code: string; holder_name: string; due_at: string }[])
              .map((x) => `${x.name} ${x.tag_code} — ${x.holder_name}, due ${when(x.due_at)}`)
              .join('; ') +
            '. See Inventory > Field tools.',
        )
      }
    }
  }

  // Every morning: one designed email with yesterday's numbers and anything that
  // needs a human (the health-check problems above are listed first).
  let alerted = false
  let summarySent = false
  const alertTo = process.env.ALERT_EMAIL || process.env.SMTP_USER
  if (alertTo && smtpConfigured()) {
    const yesterday = new Date(Date.now() + 8 * 3_600_000 - 86_400_000).toISOString().slice(0, 10) // the job runs at 9am PH
    const { data: report, error: reportError } = await admin.rpc('morning_report', { p_day: yesterday })
    if (reportError) console.error('morning_report failed:', reportError.message)
    try {
      if (report) {
        const siteUrl = (process.env.PUBLIC_SITE_URL || 'https://bizoftph.com').replace(/\/$/, '')
        const email = buildMorningEmail(report as MorningReport, problems, siteUrl)
        await sendMail({ to: alertTo, ...email })
        summarySent = true
        alerted = problems.length > 0
      } else if (problems.length > 0) {
        // The summary could not be built; still send the problems.
        await sendMail({
          to: alertTo,
          subject: `PKC BIZOFT daily check: ${problems.length} thing${problems.length === 1 ? '' : 's'} need attention`,
          text: problems.map((p) => `- ${p}`).join('\n'),
          html: `<p>The daily check found:</p><ul>${problems.map((p) => `<li>${p.replace(/</g, '&lt;')}</li>`).join('')}</ul>`,
        })
        alerted = true
      }
    } catch (err) {
      console.error('Morning email failed:', err)
    }
  }

  return NextResponse.json({ ok: problems.length === 0, problems, alerted, summarySent, billing, remindersSent: sent, remindersFailed: failed, smsSent, smsFailed, smsNotTried, expiredBlocked })
}
