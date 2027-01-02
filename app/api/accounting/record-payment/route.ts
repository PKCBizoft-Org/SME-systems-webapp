import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getCaller, hasTenantRole, isSessionVerified, tenantHasFeature, verifySecondaryPassword } from '@/lib/serverSecurity'
import { smtpConfigured } from '@/lib/mailer'
import { sendApprovedEmail } from '@/lib/notifyEmail'
import { docUrl } from '@/lib/docLinks'
import { textCustomer } from '@/lib/billingSms'

// Same rule as verifying a payment: large amounts need the secondary password again.
const SECONDARY_THRESHOLD = Number(process.env.APPROVAL_SECONDARY_THRESHOLD || 1500)

const METHODS = ['Cash', 'GCash', 'Maya', 'GoTyme', 'BPI', 'Bank Transfer']

// Accounting records a payment the customer made in person (cash at the office,
// a collector, a transfer sent straight to Accounting). Customers' own app
// payments go through Payment verification instead.
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!(await isSessionVerified(caller))) {
    return NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const billingId = typeof body.billingId === 'string' ? body.billingId : ''
  const amount = Number(body.amount)
  const method = typeof body.method === 'string' ? body.method : ''
  const reference = typeof body.reference === 'string' ? body.reference.trim().slice(0, 80) : ''
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''
  const paidOn = typeof body.paidOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.paidOn) ? body.paidOn : null
  const secondary = typeof body.secondary === 'string' ? body.secondary : ''
  const proofPath = typeof body.proofPath === 'string' ? body.proofPath.trim() : ''
  const allowSameImage = body.allowSameImage === true
  // PKC 2026-12-15: which collector took the money, when the admin records it for them (label only).
  const collectedBy = typeof body.collectedBy === 'string' && /^[0-9a-f-]{36}$/i.test(body.collectedBy) ? body.collectedBy : null

  if (!billingId) return NextResponse.json({ error: 'Choose the bill this payment is for.' }, { status: 400 })
  if (!METHODS.includes(method)) return NextResponse.json({ error: 'Choose how the customer paid.' }, { status: 400 })
  if (!Number.isFinite(amount) || amount <= 0) return NextResponse.json({ error: 'Enter the amount received.' }, { status: 400 })
  if (method !== 'Cash' && !reference) {
    return NextResponse.json({ error: 'Enter the transaction reference number.' }, { status: 400 })
  }
  // Same as a customer's app payment: a GCash or bank payment needs its screenshot.
  if (method !== 'Cash' && !proofPath) {
    return NextResponse.json({ error: 'Attach the photo or screenshot of the payment.' }, { status: 400 })
  }

  const { data: bill } = await caller.admin.from('billing').select('id, tenant_id, client_id').eq('id', billingId).maybeSingle()
  if (!bill) return NextResponse.json({ error: 'Bill not found.' }, { status: 404 })

  if (!(await hasTenantRole(caller, bill.tenant_id, ['admin', 'accounting']))) {
    return NextResponse.json({ error: 'Only accounting or admin staff can record payments.' }, { status: 403 })
  }
  if (collectedBy) {
    const { data: collector } = await caller.admin.from('tenant_users').select('user_id')
      .eq('tenant_id', bill.tenant_id).eq('user_id', collectedBy).eq('role', 'collector').maybeSingle()
    if (!collector) return NextResponse.json({ error: 'Pick a collector of this business.' }, { status: 400 })
  }

  // The photo must be one this staff member just uploaded for this customer.
  let proofHash: string | null = null
  if (proofPath) {
    if (!proofPath.startsWith(`${caller.user.id}/${bill.client_id}/recorded-`) || proofPath.includes('..')) {
      return NextResponse.json({ error: 'That payment photo is not valid. Attach it again.' }, { status: 400 })
    }
    const { data: file, error: fileError } = await caller.admin.storage.from('payment-proofs').download(proofPath)
    if (fileError || !file) {
      return NextResponse.json({ error: 'The payment photo did not upload. Attach it again.' }, { status: 400 })
    }
    proofHash = crypto.createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex')

    // Fraud guard: the exact same image already used on another payment in this business.
    if (!allowSameImage && (await tenantHasFeature(bill.tenant_id, 'fraud_guard', caller.admin))) {
      const [{ data: samePay }, { data: sameSub }] = await Promise.all([
        caller.admin
          .from('payments')
          .select('receipt_number, payment_date')
          .eq('tenant_id', bill.tenant_id)
          .eq('proof_hash', proofHash)
          .limit(1)
          .maybeSingle(),
        caller.admin
          .from('payment_submissions')
          .select('reference_number, created_at, status')
          .eq('tenant_id', bill.tenant_id)
          .eq('proof_hash', proofHash)
          .limit(1)
          .maybeSingle(),
      ])
      if (samePay || sameSub) {
        const where = samePay
          ? `payment ${samePay.receipt_number || ''} (${samePay.payment_date || ''})`
          : `a customer's app payment${sameSub?.reference_number ? ` with reference ${sameSub.reference_number}` : ''} (${String(sameSub?.status || 'pending').toLowerCase()})`
        return NextResponse.json(
          { error: `This exact photo was already used on ${where}. Check it is not the same payment.`, code: 'same_image' },
          { status: 409 },
        )
      }
    }
  }

  if (amount >= SECONDARY_THRESHOLD) {
    if (!secondary) {
      return NextResponse.json(
        { error: 'Enter your secondary password to record this amount.', code: 'secondary_required', threshold: SECONDARY_THRESHOLD },
        { status: 428 },
      )
    }
    const check = await verifySecondaryPassword(caller, secondary)
    if (!check.ok) return NextResponse.json({ error: check.error, code: 'secondary_wrong' }, { status: check.status })
  }

  const { data, error } = await caller.admin.rpc('record_payment_as', {
    p_actor: caller.user.id,
    p_billing_id: billingId,
    p_amount: Math.round(amount * 100) / 100,
    p_method: method,
    p_reference: reference || null,
    p_paid_on: paidOn,
    p_note: note || null,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })

  const result = data as {
    payment_uuid?: string
    receipt_number?: string
    amount?: number
    bill_id?: string
    remaining?: number
    customer_name?: string
    customer_email?: string
    reference?: string
  }

  // The collector who took the money (label only; the payment is already counted).
  if (collectedBy && result.payment_uuid) {
    const { data: label } = await caller.admin.rpc('trusted_staff_label', { p_user: collectedBy })
    const { error: collectorError } = await caller.admin
      .from('payments')
      .update({ collected_by: collectedBy, collector_name: (label as string | null) ?? null })
      .eq('id', result.payment_uuid)
    if (collectorError) console.error('Saving the collector on the payment failed:', collectorError)
    else
      await caller.admin.from('audit_log').insert({
        tenant_id: bill.tenant_id, client_id: bill.client_id, changed_by_email: caller.user.email || 'Unknown',
        field_name: 'payment_collected_by', old_value: result.receipt_number ?? '', new_value: (label as string | null) ?? collectedBy,
      })
  }

  // Keep the photo with the payment. The payment is already recorded; a failure here is logged, not undone.
  if (proofPath && result.payment_uuid) {
    const { error: proofError } = await caller.admin
      .from('payments')
      .update({ proof_path: proofPath, proof_hash: proofHash })
      .eq('id', result.payment_uuid)
    if (proofError) console.error('Saving the recorded payment photo failed:', proofError)
  }

  const receiptUrl = result.payment_uuid ? docUrl('r', result.payment_uuid) : null
  // The date actually saved on the payment (the database fills it in when Accounting left it blank).
  let recordedOn: string | null = paidOn
  if (result.payment_uuid) {
    const { data: saved } = await caller.admin.from('payments').select('payment_date').eq('id', result.payment_uuid).maybeSingle()
    recordedOn = saved?.payment_date ?? paidOn
  }

  // The payment is already recorded; a failed email must never undo that.
  let emailed = false
  if (result.customer_email && smtpConfigured()) {
    try {
      await sendApprovedEmail(result.customer_email, {
        name: result.customer_name,
        amount: result.amount,
        reference: result.reference,
        receipt: result.receipt_number,
        newCustomer: false,
        kind: 'bill',
        billId: result.bill_id,
        remaining: result.remaining,
        recorded: true,
        receiptUrl,
        paidOn: recordedOn,
      })
      emailed = true
    } catch (err) {
      console.error('Payment-recorded email failed:', err)
    }
  }

  // Text too (once per payment); never undoes the payment.
  const texted = result.payment_uuid
    ? (await textCustomer(caller.admin, {
        refId: result.payment_uuid,
        kind: 'paid',
        clientId: (await caller.admin.from('billing').select('client_id').eq('id', billingId).maybeSingle()).data?.client_id,
        amount: result.amount,
        receipt: result.receipt_number,
        link: receiptUrl,
      })) === 'sent'
    : false

  return NextResponse.json({ ok: true, result, emailed, texted })
}

// The collectors of the customer's business, for the "Collected by" choice on Record payment.
export async function GET(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  const clientId = request.nextUrl.searchParams.get('clientId') || ''
  const { data: client } = await caller.admin.from('clients').select('tenant_id').eq('id', clientId).maybeSingle()
  if (!client || !(await hasTenantRole(caller, client.tenant_id, ['admin', 'accounting']))) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 403 })
  }
  const { data: rows } = await caller.admin.from('tenant_users').select('user_id')
    .eq('tenant_id', client.tenant_id).eq('role', 'collector')
  const collectors = await Promise.all(
    (rows ?? []).map(async (r) => {
      const { data: label } = await caller.admin.rpc('trusted_staff_label', { p_user: r.user_id })
      return { id: r.user_id as string, label: (label as string | null) ?? 'Collector' }
    }),
  )
  collectors.sort((a, b) => a.label.localeCompare(b.label))
  return NextResponse.json({ collectors })
}
