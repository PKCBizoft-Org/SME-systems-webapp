// node --test lib/pwnedPassword.test.mjs
// Uses a fake fetch, so it runs offline and sends nothing anywhere.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { isLeakedPassword, leakedPasswordCount } from './pwnedPassword.ts'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const sha1 = (s) => createHash('sha1').update(s).digest('hex').toUpperCase()

function fakeService(leaked) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    const prefix = String(url).slice(-5)
    const rows = ['0000000000000000000000000000000000A:0'] // a padding row
    for (const [pw, n] of Object.entries(leaked)) {
      const h = sha1(pw)
      if (h.startsWith(prefix)) rows.push(`${h.slice(5)}:${n}`)
    }
    return new Response(rows.join('\r\n'), { status: 200 })
  }
  return calls
}

test('a leaked password is refused with its count', async () => {
  fakeService({ password123: 2500000 })
  assert.equal(await leakedPasswordCount('password123'), 2500000)
  assert.equal(await isLeakedPassword('password123'), true)
})

test('a password not in the list is allowed', async () => {
  fakeService({ password123: 5 })
  assert.equal(await leakedPasswordCount('Tz9#unlisted-QA'), 0)
  assert.equal(await isLeakedPassword('Tz9#unlisted-QA'), false)
})

test('only the first 5 characters of the hash are sent, never the password', async () => {
  const calls = fakeService({})
  await isLeakedPassword('my secret pass')
  assert.equal(calls.length, 1)
  const url = calls[0].url
  assert.equal(url, `https://api.pwnedpasswords.com/range/${sha1('my secret pass').slice(0, 5)}`)
  assert.ok(!url.includes('secret'))
  assert.equal(calls[0].init.headers['Add-Padding'], 'true')
})

test('padding rows (count 0) do not count as leaked', async () => {
  globalThis.fetch = async () => {
    const rest = sha1('padme').slice(5)
    return new Response(`${rest}:0`, { status: 200 })
  }
  assert.equal(await isLeakedPassword('padme'), false)
})

test('if the service is down or errors, the password is allowed', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  assert.equal(await leakedPasswordCount('anything1'), null)
  assert.equal(await isLeakedPassword('anything1'), false)
  globalThis.fetch = async () => new Response('busy', { status: 503 })
  assert.equal(await isLeakedPassword('anything1'), false)
})

test('a slow service times out and the password is allowed', async () => {
  globalThis.fetch = (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')))
  })
  const started = Date.now()
  assert.equal(await leakedPasswordCount('slowpass1', 200), null)
  assert.ok(Date.now() - started < 2000)
})
