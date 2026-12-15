import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { siteUrl } from './userAdmin'

// Links to a receipt (r) or a billing statement (i) that open without signing in, so
// they can be sent by SMS, Messenger or email. The link carries the record id and a
// signature made with a server-only key, so nobody can guess another customer's link.
export type DocKind = 'r' | 'i'

function key() {
  const secret = process.env.DOC_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('DOC_LINK_SECRET is not set.')
  return `pkc-doc-link:${secret}`
}

const idToB64 = (id: string) => Buffer.from(id.replace(/-/g, ''), 'hex').toString('base64url')
function b64ToId(b: string) {
  const hex = Buffer.from(b, 'base64url').toString('hex')
  if (hex.length !== 32) return null
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
const sign = (kind: DocKind, id: string) => createHmac('sha256', key()).update(`${kind}:${id}`).digest('base64url').slice(0, 12)

export function docToken(kind: DocKind, id: string) {
  return `${idToB64(id)}${sign(kind, id)}`
}

export function docUrl(kind: DocKind, id: string) {
  return `${siteUrl()}/${kind}/${docToken(kind, id)}`
}

// The record id, or null when the link was changed or made up.
export function readDocToken(kind: DocKind, token: string): string | null {
  if (!/^[A-Za-z0-9_-]{34}$/.test(token)) return null
  const id = b64ToId(token.slice(0, 22))
  if (!id) return null
  const want = Buffer.from(sign(kind, id))
  const got = Buffer.from(token.slice(22))
  return want.length === got.length && timingSafeEqual(want, got) ? id : null
}

export type ReceiptDoc = {
  business: string
  hotline: string | null
  receiptNumber: string | null
  amount: number
  method: string | null
  paymentDate: string | null
  customerName: string | null
  accountId: string | null
  plan: string | null
  reference: string | null
  billRef: string | null
  periodStart: string | null
  periodEnd: string | null
}

export async function loadReceipt(admin: SupabaseClient, paymentId: string): Promise<ReceiptDoc | null> {
  const { data: pay } = await admin
    .from('payments')
    .select('id, tenant_id, client_id, billing_id, payment_id, receipt_number, amount_paid, payment_date, payment_method, reference_number, service_request_id')
    .eq('id', paymentId)
    .maybeSingle()
  if (!pay) return null
  const [{ data: client }, { data: tenant }, { data: bill }, { data: sub }, { data: req }] = await Promise.all([
    admin.from('clients').select('customer_name, account_id, plan_name').eq('id', pay.client_id).maybeSingle(),
    admin.from('tenants').select('name, hotline').eq('id', pay.tenant_id).maybeSingle(),
    pay.billing_id
      ? admin.from('billing').select('bill_id, bill_date, due_date, billing_period_start, billing_period_end').eq('id', pay.billing_id).maybeSingle()
      : Promise.resolve({ data: null }),
    admin.from('payment_submissions').select('reference_number').eq('payment_id', pay.id).limit(1).maybeSingle(),
    pay.service_request_id
      ? admin.from('service_requests').select('requested_plan').eq('id', pay.service_request_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ])
  return {
    business: tenant?.name || 'PKC NetLink',
    hotline: tenant?.hotline || null,
    receiptNumber: pay.receipt_number || pay.payment_id || null,
    amount: Number(pay.amount_paid || 0),
    method: pay.payment_method,
    paymentDate: pay.payment_date,
    customerName: client?.customer_name || null,
    accountId: client?.account_id || null,
    plan: req?.requested_plan || client?.plan_name || null,
    reference: pay.reference_number || sub?.reference_number || null,
    billRef: bill?.bill_id || null,
    periodStart: bill?.bill_date || bill?.billing_period_start || null,
    periodEnd: bill?.due_date || bill?.billing_period_end || null,
  }
}

export type StatementDoc = {
  business: string
  hotline: string | null
  gcashQr: string | null
  billRef: string | null
  billType: string | null
  status: string | null
  billDate: string | null
  dueDate: string | null
  periodStart: string | null
  periodEnd: string | null
  customerName: string | null
  accountId: string | null
  address: string | null
  plan: string | null
  original: number
  discount: number
  discountReason: string | null
  total: number
  paid: number
  pending: number
  balance: number
  payments: { date: string | null; method: string | null; receipt: string | null; amount: number }[]
}

export async function loadStatement(admin: SupabaseClient, billingId: string): Promise<StatementDoc | null> {
  const { data: bill } = await admin
    .from('billing')
    .select('id, tenant_id, client_id, bill_id, bill_type, status, bill_date, due_date, billing_period_start, billing_period_end, amount_due, original_amount, discount_amount, final_amount, discount_reason')
    .eq('id', billingId)
    .maybeSingle()
  if (!bill) return null
  const [{ data: client }, { data: tenant }, { data: bal }, { data: pays }] = await Promise.all([
    admin.from('clients').select('customer_name, account_id, address, plan_name').eq('id', bill.client_id).maybeSingle(),
    admin.from('tenants').select('name, hotline, gcash_qr_url').eq('id', bill.tenant_id).maybeSingle(),
    admin.from('billing_balances').select('paid, balance, pending_review').eq('id', bill.id).maybeSingle(),
    admin
      .from('payments')
      .select('payment_date, payment_method, receipt_number, amount_paid')
      .eq('billing_id', bill.id)
      .gt('amount_paid', 0)
      .order('payment_date', { ascending: true }),
  ])
  const total = Number(bill.final_amount ?? bill.amount_due ?? bill.original_amount ?? 0)
  const original = Number(bill.original_amount ?? total)
  return {
    business: tenant?.name || 'PKC NetLink',
    hotline: tenant?.hotline || null,
    gcashQr: tenant?.gcash_qr_url || null,
    billRef: bill.bill_id,
    billType: bill.bill_type,
    status: bill.status,
    billDate: bill.bill_date,
    dueDate: bill.due_date,
    periodStart: bill.bill_date || bill.billing_period_start,
    periodEnd: bill.due_date || bill.billing_period_end,
    customerName: client?.customer_name || null,
    accountId: client?.account_id || null,
    address: client?.address || null,
    plan: client?.plan_name || null,
    original,
    discount: Number(bill.discount_amount || 0),
    discountReason: bill.discount_reason,
    total,
    paid: Number(bal?.paid || 0),
    pending: Number(bal?.pending_review || 0),
    balance: Number(bal?.balance ?? total),
    payments: (pays || []).map((p) => ({
      date: p.payment_date,
      method: p.payment_method,
      receipt: p.receipt_number,
      amount: Number(p.amount_paid || 0),
    })),
  }
}
