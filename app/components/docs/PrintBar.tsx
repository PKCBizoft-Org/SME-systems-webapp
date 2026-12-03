'use client'

import styles from './doc.module.css'

// Print / Save as PDF, plus Share on phones (Messenger, SMS, email...).
export function PrintBar({ title }: { title: string }) {
  async function share() {
    try {
      if (navigator.share) await navigator.share({ title, url: window.location.href })
      else {
        await navigator.clipboard.writeText(window.location.href)
        alert('Link copied.')
      }
    } catch {
      /* cancelled */
    }
  }
  return (
    <div className={`${styles.bar} noPrint`}>
      <button type="button" className={styles.print} onClick={() => void share()}>
        Share link
      </button>
      <button type="button" className={styles.print} onClick={() => window.print()}>
        Print / Save as PDF
      </button>
    </div>
  )
}
