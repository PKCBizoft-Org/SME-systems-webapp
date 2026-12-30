// node --test lib/resetLimit.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { canResetByEmail, metaAfterReset, resetsUsed } from './resetLimit.ts'

test('everyone who signs in to the app can reset by email', () => {
  for (const role of ['customer', 'technician', 'collector']) assert.equal(canResetByEmail(role), true, role)
})

test('office staff and unknown accounts cannot', () => {
  for (const role of ['admin', 'accounting', 'inventory', 'stockman', '', null, undefined]) {
    assert.equal(canResetByEmail(role), false, String(role))
  }
})

test('a reset counts for this month and clears an old temporary password mark', () => {
  const meta = metaAfterReset(1)
  assert.equal(resetsUsed(meta), 2)
  assert.equal(meta.must_change_password, null)
  assert.equal(meta.temp_expires_at, null)
})
