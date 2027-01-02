import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hasTenantRole, isSessionVerified, verifySecondaryPassword } from '@/lib/serverSecurity'
import { smtpConfigured } from '@/lib/mailer'
import { sendApprovedEmail } from '@/lib/notifyEmail'
import { billingSmsText, sendBillingSmsOnce, smsTargetForClient } from '@/lib/billingSms'
import { tellMessengerPayment } from '@/lib/messenger/paymentNotice'
import { docUrl } from '@/lib/docLinks'

// Payments at or above this amount need the accountant's secondary password again.
const SECONDARY_THRESHOLD = Number(process.env.APPROVAL_SECONDARY_THRESHOLD || 1500)

export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!(await isSessionVerified(caller))) {
    return NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const submissionId = typeof body.submissionId === 'string' ? body.submissionId : ''
  const secondary = typeof body.secondary === 'string' ? body.secondary : ''
  if (!submissionId) return NextResponse.json({ error: 'Missing payment.' }, { status: 400 })

  const { data: sub } = await caller.admin
    .from('payment_submissions')
    .select('id, tenant_id, client_id, billing_id, amount_claimed, status, group_id, service_request_id, payment_method, collected_by, remit_proof_path')
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub) return NextResponse.json({ error: 'Payment submission not found.' }, { status: 404 })

  // One receipt split over several bills is approved as a whole, so the threshold uses its total.
  let amount = Number(sub.amount_claimed)
  if (sub.group_id) {
    const { data: parts } = await caller.admin
      .from('payment_submissions')
      .select('amount_claimed')
      .eq('group_id', sub.group_id)
      .eq('client_id', sub.client_id)
      .eq('tenant_id', sub.tenant_id)
      .eq('status', 'Pending')
    amount = (parts || []).reduce((sum, part) => sum + Number(part.amount_claimed || 0), 0)
  }

  if (!(await hasTenantRole(caller, sub.tenant_id, ['admin', 'accounting']))) {
    return NextResponse.json({ error: 'Only accounting or admin staff can verify payments.' }, { status: 403 })
  }

  let isCashInstallationFee = false
  if (sub.service_request_id || sub.billing_id) {
    // Cash paid to the technician; a collector's cash goes through the collector's remittance instead.
    const isCash = !sub.collected_by && /^cash$/i.test((sub.payment_method || '').trim())
    if (isCash) {
      if (sub.service_request_id && !sub.billing_id) {
        isCashInstallationFee = true
      } else if (sub.billing_id) {
        const { data: bill } = await caller.admin
          .from('billing')
          .select('bill_type')
          .eq('id', sub.billing_id)
          .maybeSingle()
        isCashInstallationFee = bill?.bill_type === 'Installation Fee'
      }
    }
  }

  // Cash installation fee: the technician sends a photo of the money handed in ("Remit" in the app) first.
  if (isCashInstallationFee && !sub.remit_proof_path) {
    return NextResponse.json({ error: "This cash installation fee needs the technician's remit photo (Remit in the app) before it can be verified." }, { status: 400 })
  }

  if (amount >= SECONDARY_THRESHOLD) {
    if (!secondary) {
      return NextResponse.json(
        { error: 'Enter your secondary password to approve this amount.', code: 'secondary_required', threshold: SECONDARY_THRESHOLD },
        { status: 428 },
      )
    }
    const check = await verifySecondaryPassword(caller, secondary)
    if (!check.ok) return NextResponse.json({ error: check.error, code: 'secondary_wrong' }, { status: check.status })
  }

  const { data, error } = await caller.admin.rpc('verify_payment_submission_as', {
    p_submission_id: submissionId,
    p_actor: caller.user.id,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })

  const result = data as {
    kind?: 'bill' | 'plan'
    receipt_number?: string
    amount?: number
    plan?: string
    bill_id?: string
    remaining?: number
    new_customer?: boolean
    customer_name?: string
    customer_email?: string
    reference?: string
  }

  // The receipt as a link the customer can open without the app.
  let receiptUrl: string | null = null
  let paidOn: string | null = null
  if (result.receipt_number) {
    const { data: pay } = await caller.admin
      .from('payments')
      .select('id, payment_date')
      .eq('tenant_id', sub.tenant_id)
      .eq('receipt_number', result.receipt_number)
      .limit(1)
      .maybeSingle()
    if (pay) {
      receiptUrl = docUrl('r', pay.id)
      paidOn = pay.payment_date ?? null
    }
  }

  // Paid through the Messenger bot: tell them in the same chat too.
  const messaged = await tellMessengerPayment(caller.admin, submissionId, 'verified', {
    amount: result.amount,
    receipt: result.receipt_number,
    link: receiptUrl,
  })

  // The payment is already recorded; a failed email must never undo that.
  let emailed = false
  if (result.customer_email && smtpConfigured()) {
    try {
      await sendApprovedEmail(result.customer_email, {
        name: result.customer_name,
        amount: result.amount,
        plan: result.plan,
        reference: result.reference,
        receipt: result.receipt_number,
        newCustomer: Boolean(result.new_customer),
        kind: result.kind,
        billId: result.bill_id,
        remaining: result.remaining,
        receiptUrl,
        paidOn,
      })
      emailed = true
    } catch (err) {
      console.error('Approval email failed:', err)
    }
  }

  // Text the customer too (once per submission). Like the email, it never undoes the payment.
  let texted = false
  try {
    const target = await smsTargetForClient(caller.admin, sub.client_id)
    if (target) {
      texted =
        (await sendBillingSmsOnce(caller.admin, {
          refId: sub.id,
          kind: 'paid',
          tenantId: sub.tenant_id,
          clientId: sub.client_id,
          mobile: target.mobile,
          text: billingSmsText('paid', {
            business: target.business,
            name: target.name,
            amount: result.amount ?? amount,
            receipt: result.receipt_number,
            link: receiptUrl,
          }),
        })) === 'sent'
    }
  } catch (err) {
    console.error('Approval SMS failed:', err)
  }

  return NextResponse.json({ ok: true, result, emailed, texted, messaged })
}
