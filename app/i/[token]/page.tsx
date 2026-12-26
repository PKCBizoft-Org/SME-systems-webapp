import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { adminClient } from '@/lib/serverSecurity'
import { loadStatement, readDocToken } from '@/lib/docLinks'
import { formatDate, formatPeso } from '@/lib/format'
import { PrintBar } from '@/app/components/docs/PrintBar'
import styles from '@/app/components/docs/doc.module.css'

// A bill as a printable statement (what is owed, what was paid, how to pay).
// Opened from Accounting (Print / send link) or from a link sent to the customer.
export const dynamic = 'force-dynamic'
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params
  const title = readDocToken('i', token) ? 'Billing statement' : 'Statement link not valid'
  return { title, robots: { index: false, follow: false } }
}

export default async function StatementLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const id = readDocToken('i', token)
  const admin = adminClient()
  if (!id || !admin) notFound()
  const s = await loadStatement(admin, id)
  if (!s) notFound()
  const settled = s.balance <= 0

  return (
    <main className={styles.page}>
      <style>{`@media print { .noPrint { display: none !important; } body { background: #fff !important; } }`}</style>
      <div className={styles.shell}>
        <PrintBar title={`Statement ${s.billRef || ''}`.trim()} />
        <article className={styles.receipt}>
          <header className={styles.head}>
            <div>
              <div className={styles.brandName}>{s.business}</div>
              <small>Billing statement &middot; not a BIR invoice</small>
              <span className={`${styles.status} ${settled ? styles.statusPaid : ''}`}>
                {settled ? 'Paid' : s.pending > 0 ? 'Payment under review' : 'Unpaid'}
              </span>
            </div>
            <div className={styles.number}>
              <small>Bill no.</small>
              <strong>{s.billRef || '—'}</strong>
            </div>
          </header>

          <dl className={styles.rows}>
            <div>
              <dt>Customer</dt>
              <dd>{s.customerName || '—'}</dd>
            </div>
            <div>
              <dt>Account ID</dt>
              <dd>{s.accountId || '—'}</dd>
            </div>
            {s.address && (
              <div>
                <dt>Address</dt>
                <dd>{s.address}</dd>
              </div>
            )}
            <div>
              <dt>For</dt>
              <dd>
                {s.billType && s.billType !== 'Monthly' ? s.billType : `Internet service${s.plan ? ` (${s.plan})` : ''}`}
              </dd>
            </div>
            {s.periodStart && s.periodEnd && (
              <div>
                <dt>Billing period</dt>
                <dd>
                  {formatDate(s.periodStart)} – {formatDate(s.periodEnd)}
                </dd>
              </div>
            )}
            <div>
              <dt>Bill date</dt>
              <dd>{formatDate(s.billDate)}</dd>
            </div>
            <div>
              <dt>Due date</dt>
              <dd>{formatDate(s.dueDate)}</dd>
            </div>
          </dl>

          <table className={styles.table}>
            <tbody>
              <tr>
                <td>Amount</td>
                <td className={styles.num}>{formatPeso(s.original)}</td>
              </tr>
              {s.discount > 0 && (
                <tr>
                  <td>Discount{s.discountReason ? ` (${s.discountReason})` : ''}</td>
                  <td className={styles.num}>−{formatPeso(s.discount)}</td>
                </tr>
              )}
              <tr>
                <td>
                  <strong>Total</strong>
                </td>
                <td className={styles.num}>
                  <strong>{formatPeso(s.total)}</strong>
                </td>
              </tr>
              {s.paid > 0 && (
                <tr>
                  <td>Paid</td>
                  <td className={styles.num}>−{formatPeso(s.paid)}</td>
                </tr>
              )}
            </tbody>
          </table>

          {s.payments.length > 0 && (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Payment date</th>
                  <th>Method</th>
                  <th>Receipt</th>
                  <th className={styles.num}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {s.payments.map((p, i) => (
                  <tr key={i}>
                    <td>{formatDate(p.date)}</td>
                    <td>{p.method || '—'}</td>
                    <td>{p.receipt || '—'}</td>
                    <td className={styles.num}>{formatPeso(p.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className={styles.total}>
            <span>{settled ? 'Balance' : 'Amount due'}</span>
            <strong>{formatPeso(Math.max(0, s.balance))}</strong>
          </div>

          {!settled && (
            <div className={styles.pay}>
              {s.gcashQr && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={s.gcashQr} alt="GCash QR code" />
              )}
              <div>
                <strong>How to pay</strong>
                <br />
                {s.gcashQr ? 'Scan the QR with GCash or any bank app, then send the receipt in the app or on our Facebook page. ' : ''}
                You can also pay in the app, or in cash to our collector or at the office.
                {s.pending > 0 ? ` ${formatPeso(s.pending)} you sent is being checked by Accounting.` : ''}
              </div>
            </div>
          )}

          <p className={styles.thanks}>
            Issued electronically by {s.business}.{s.hotline ? ` Questions? Call ${s.hotline}.` : ''}
          </p>
        </article>
      </div>
    </main>
  )
}
