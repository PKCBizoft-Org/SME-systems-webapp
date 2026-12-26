'use client'

import { useEffect, useState } from 'react'
import styles from './doc.module.css'
import { appAlert } from '@/app/components/AppDialog';

// Messenger / Facebook / Instagram and other in-app browsers ignore window.print().
function inAppBrowser(ua: string) {
  return /FBAN|FBAV|FB_IAB|FBIOS|Messenger|Instagram|Line\/|; wv\)/i.test(ua)
}

// Print / Save as PDF, plus Share on phones (Messenger, SMS, email...).
export function PrintBar({ title }: { title: string }) {
  const [hint, setHint] = useState('')

  // Opened from the in-app browser with ?print=1: show the print / save screen right away.
  useEffect(() => {
    const url = new URL(window.location.href)
    if (url.searchParams.get('print') !== '1' || inAppBrowser(navigator.userAgent)) return
    url.searchParams.delete('print')
    window.history.replaceState(null, '', url.toString())
    const t = setTimeout(() => window.print(), 600)
    return () => clearTimeout(t)
  }, [])

  async function share() {
    try {
      if (navigator.share) await navigator.share({ title, url: window.location.href })
      else {
        await navigator.clipboard.writeText(window.location.href)
        await appAlert('Paste it into a message to share this document.', { title: 'Link copied' })
      }
    } catch {
      /* cancelled */
    }
  }

  function print() {
    const ua = navigator.userAgent
    if (!inAppBrowser(ua)) {
      window.print()
      return
    }
    if (/Android/i.test(ua)) {
      // Hand the page to Chrome, which can save it as PDF.
      const url = new URL(window.location.href)
      url.searchParams.set('print', '1')
      const fallback = encodeURIComponent(window.location.href)
      window.location.href = `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${fallback};end`
      setHint('If nothing opens: tap ⋯ at the top, then "Open in browser", then Print / Save as PDF.')
      return
    }
    setHint('Messenger cannot save files. Tap ⋯ at the top, then "Open in browser" (Safari), then Print / Save as PDF.')
  }

  return (
    <div className="noPrint">
      <div className={styles.bar}>
        <button type="button" className={styles.print} onClick={() => void share()}>
          Share link
        </button>
        <button type="button" className={styles.print} onClick={print}>
          Print / Save as PDF
        </button>
      </div>
      {hint && (
        <p role="status" style={{ margin: '0 0 12px', padding: '10px 12px', borderRadius: 8, background: '#0e2a36', color: '#cfe8f0', fontSize: 14 }}>
          {hint}
        </p>
      )}
    </div>
  )
}
