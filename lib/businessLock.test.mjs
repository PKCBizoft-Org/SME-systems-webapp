// node --test lib/businessLock.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lockView } from './businessLock.ts'

test('nothing when there is no row', () => {
  assert.deepEqual(lockView(null), { kind: 'none' })
})

test('nothing when paid up', () => {
  assert.deepEqual(lockView({ locked: false, warning: false, lock_date: null, amount_due: 0 }), { kind: 'none' })
})

test('warning names the amount and the last day to pay', () => {
  assert.deepEqual(lockView({ locked: false, warning: true, lock_date: '2027-01-16', amount_due: 2500 }), {
    kind: 'warning',
    text: 'Your Bizoft bill of ₱2,500.00 is overdue. Pay by Jan 15 to avoid being locked out.',
  })
})

test('warning across a month end', () => {
  const v = lockView({ locked: false, warning: true, lock_date: '2027-02-01', amount_due: '2500.5' })
  assert.equal(v.text, 'Your Bizoft bill of ₱2,500.50 is overdue. Pay by Jan 31 to avoid being locked out.')
})

test('locked wins over warning', () => {
  assert.deepEqual(lockView({ locked: true, warning: true, lock_date: '2027-01-16', amount_due: 2500 }), { kind: 'locked' })
})
