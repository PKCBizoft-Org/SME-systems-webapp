// Sends many different texts in one run without tripping the provider's limit.
// Semaphore accepts 120 calls a minute on /messages; one text every 550 ms is about 109,
// which leaves room for the payment texts other routes send at the same time.

export type SmsResult = 'sent' | 'skipped' | 'failed'

export async function sendSmsBatch<T>(
  rows: T[],
  send: (row: T) => Promise<SmsResult>,
  options: {
    /** Stop starting new texts after this time, so the rest of the job can still finish. */
    deadline: number
    maxTexts: number
    gapMs?: number
    retryWaitMs?: number
    now?: () => number
    sleep?: (ms: number) => Promise<void>
  },
) {
  const { deadline, maxTexts, gapMs = 550, retryWaitMs = 15_000 } = options
  const now = options.now || Date.now
  const sleep = options.sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let sent = 0
  let failed = 0
  let done = 0
  let failStreak = 0

  for (const row of rows.slice(0, maxTexts)) {
    // Three different customers in a row failed even after waiting: the provider is down or out of credits.
    if (failStreak >= 3 || now() >= deadline) break
    const started = now()
    let result = await send(row)
    if (result === 'failed' && now() + retryWaitMs < deadline) {
      // Usually the per-minute limit. send() claims each text once, so trying again cannot text twice.
      await sleep(retryWaitMs)
      result = await send(row)
    }
    done += 1
    if (result === 'sent') { sent += 1; failStreak = 0 }
    else if (result === 'failed') { failed += 1; failStreak += 1 }
    const wait = gapMs - (now() - started)
    if (result !== 'skipped' && wait > 0) await sleep(wait)
  }

  return { sent, failed, notTried: rows.length - done }
}
