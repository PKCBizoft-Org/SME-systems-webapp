import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { adminClient } from '@/lib/serverSecurity'
import { loadReceipt, readDocToken } from '@/lib/docLinks'
import { formatDate, formatPeso } from '@/lib/format'
import { PrintBar } from '@/app/components/docs/PrintBar'
import styles from '@/app/components/docs/doc.module.css'

// A customer's payment receipt, opened from the link in the approval SMS, Messenger
// or email. No sign-in: the signed link is the key.
export const dynamic = 'force-dynamic'
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params
  const title = readDocToken('r', token) ? 'Payment receipt' : 'Receipt link not valid'
  return { title, robots: { index: false, follow: false } }
}

export default async function ReceiptLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const id = readDocToken('r', token)
  const admin = adminClient()
  if (!id || !admin) notFound()
  const r = await loadReceipt(admin, id)
  if (!r) notFound()

  return (
    <main className={styles.page}>
      <style>{`@media print { .noPrint { display: none !important; } body { background: #fff !important; } }`}</style>
      <div className={styles.shell}>
        <PrintBar title={`Receipt ${r.receiptNumber || ''}`.trim()} />
        <article className={styles.receipt}>
          <header className={styles.head}>
            <div>
              <div className={styles.brandName}>{r.business}</div>
              <small>Payment receipt &middot; acknowledgment, not a BIR official receipt</small>
            </div>
            <div className={styles.number}>
              <small>Receipt no.</small>
              <strong>{r.receiptNumber || '—'}</strong>
            </div>
          </header>

          <dl className={styles.rows}>
            <div>
              <dt>Received from</dt>
              <dd>{r.customerName || '—'}</dd>
            </div>
            <div>
              <dt>Account ID</dt>
              <dd>{r.accountId || '—'}</dd>
            </div>
            <div>
              <dt>For</dt>
              <dd>{r.billRef ? `Internet service bill ${r.billRef}` : r.plan ? `Internet plan ${r.plan}` : 'Internet service'}</dd>
            </div>
            {r.periodStart && r.periodEnd && (
              <div>
                <dt>Billing period</dt>
                <dd>
                  {formatDate(r.periodStart)} – {formatDate(r.periodEnd)}
                </dd>
              </div>
            )}
            <div>
              <dt>Payment date</dt>
              <dd>{formatDate(r.paymentDate)}</dd>
            </div>
            <div>
              <dt>Method</dt>
              <dd>{r.method || '—'}</dd>
            </div>
            <div>
              <dt>Reference no.</dt>
              <dd>{r.reference || '—'}</dd>
            </div>
          </dl>

          <div className={styles.total}>
            <span>Amount received</span>
            <strong>{formatPeso(r.amount)}</strong>
          </div>

          <p className={styles.thanks}>
            Thank you for choosing {r.business}. This receipt was issued electronically and is valid without a signature.
            {r.hotline ? ` Questions? Call ${r.hotline}.` : ''}
          </p>
        </article>
      </div>
    </main>
  )
}
