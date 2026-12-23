// node --test lib/smtpRetry.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withTransientDnsRetry } from './smtpRetry.ts'

function brevoBusyError() {
  return Object.assign(new Error('getaddrinfo EBUSY smtp-relay.brevo.com'), {
    code: 'EDNS',
    syscall: 'getaddrinfo',
  })
}

test('retries a transient Brevo DNS EBUSY and succeeds', async () => {
  let attempts = 0
  const result = await withTransientDnsRetry(async () => {
    attempts += 1
    if (attempts === 1) throw brevoBusyError()
    return 'sent'
  })

  assert.equal(result, 'sent')
  assert.equal(attempts, 2)
})

test('does not retry non-DNS SMTP failures', async () => {
  const error = Object.assign(new Error('Invalid login'), { code: 'EAUTH', syscall: 'AUTH' })
  let attempts = 0

  await assert.rejects(withTransientDnsRetry(async () => {
    attempts += 1
    throw error
  }), error)
  assert.equal(attempts, 1)
})

test('stops after the bounded DNS retries', async () => {
  const error = brevoBusyError()
  let attempts = 0

  await assert.rejects(withTransientDnsRetry(async () => {
    attempts += 1
    throw error
  }), error)
  assert.equal(attempts, 3)
})
