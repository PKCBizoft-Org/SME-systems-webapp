import test from 'node:test'
import assert from 'node:assert/strict'
import { sendSmsBatch } from './smsBatch.ts'

// A pretend clock and a pretend provider, so 207 texts are tested in an instant.
function world({ perMinute = 120, sendMs = 250, down = false } = {}) {
  let t = 0
  const calls = []
  const texted = new Map()
  return {
    now: () => t,
    sleep: async (ms) => { t += ms },
    texted,
    time: () => t,
    busiestMinute: () => Math.max(...calls.map((c) => calls.filter((x) => x >= c && x < c + 60_000).length)),
    send: async (row) => {
      const recent = calls.filter((c) => c > t - 60_000).length
      calls.push(t)
      t += sendMs
      if (down || recent >= perMinute) return 'failed'
      texted.set(row, (texted.get(row) || 0) + 1)
      return 'sent'
    },
  }
}
const people = (n) => Array.from({ length: n }, (_, i) => i)

test('December 31: all 207 texts go out once, under the limit, in time', async () => {
  const w = world()
  const r = await sendSmsBatch(people(207), w.send, { deadline: 190_000, maxTexts: 500, now: w.now, sleep: w.sleep })
  assert.deepEqual(r, { sent: 207, failed: 0, notTried: 0 })
  assert.equal(w.texted.size, 207)
  assert.ok([...w.texted.values()].every((n) => n === 1))
  assert.ok(w.busiestMinute() <= 120, `busiest minute ${w.busiestMinute()}`)
  assert.ok(w.time() < 130_000, `took ${w.time()}`)
})

test('the old way (no gap) does hit the limit, so this test can catch it', async () => {
  const w = world()
  await sendSmsBatch(people(207), w.send, { deadline: 190_000, maxTexts: 500, gapMs: 0, retryWaitMs: 0, now: w.now, sleep: w.sleep })
  assert.ok(w.texted.size < 207)
})

test('a short limit from the provider is waited out, nobody is skipped or texted twice', async () => {
  const w = world({ perMinute: 90 })
  const r = await sendSmsBatch(people(207), w.send, { deadline: 280_000, maxTexts: 500, now: w.now, sleep: w.sleep })
  assert.equal(r.sent, 207)
  assert.ok([...w.texted.values()].every((n) => n === 1))
})

test('provider down: stops after three customers and reports the rest', async () => {
  const w = world({ down: true })
  const r = await sendSmsBatch(people(207), w.send, { deadline: 190_000, maxTexts: 500, now: w.now, sleep: w.sleep })
  assert.deepEqual(r, { sent: 0, failed: 3, notTried: 204 })
})

test('stops at the deadline and at the daily limit, and counts who was left', async () => {
  const w = world()
  const late = await sendSmsBatch(people(207), w.send, { deadline: 30_000, maxTexts: 500, now: w.now, sleep: w.sleep })
  assert.ok(w.time() <= 31_000)
  assert.equal(late.sent + late.notTried, 207)
  const v = world()
  const capped = await sendSmsBatch(people(10), v.send, { deadline: 190_000, maxTexts: 4, now: v.now, sleep: v.sleep })
  assert.deepEqual(capped, { sent: 4, failed: 0, notTried: 6 })
})

test('already-sent texts are skipped without waiting', async () => {
  const w = world()
  const r = await sendSmsBatch(people(300), async () => 'skipped', { deadline: 190_000, maxTexts: 500, now: w.now, sleep: w.sleep })
  assert.deepEqual(r, { sent: 0, failed: 0, notTried: 0 })
  assert.equal(w.time(), 0)
})
