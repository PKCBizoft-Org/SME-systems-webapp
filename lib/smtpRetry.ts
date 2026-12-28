const RETRY_DELAYS_MS = [200, 500]

function isTransientDnsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const detail = error as { code?: unknown; syscall?: unknown; message?: unknown }
  if (detail.syscall !== 'getaddrinfo') return false
  if (detail.code === 'EBUSY' || detail.code === 'EAI_AGAIN') return true
  return detail.code === 'EDNS' && typeof detail.message === 'string' && /\b(?:EBUSY|EAI_AGAIN)\b/.test(detail.message)
}

export async function withTransientDnsRetry<T>(operation: () => Promise<T>): Promise<T> {
  let retries = 0
  while (true) {
    try {
      return await operation()
    } catch (error) {
      if (!isTransientDnsError(error) || retries >= RETRY_DELAYS_MS.length) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[retries]))
      retries += 1
    }
  }
}
