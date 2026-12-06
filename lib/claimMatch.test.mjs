// node --test lib/claimMatch.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickClaimTargets } from './claimMatch.ts'

const rec = (id, customer_name, account_holder_id = null, tenant_id = 't1') => ({ id, customer_name, account_holder_id, tenant_id })

test('one match links that record', () => {
  assert.deepEqual(pickClaimTargets([rec('a', 'Ana Cruz')]), { ids: ['a'] })
})

test('no match asks for nothing', () => {
  assert.deepEqual(pickClaimTargets([]), { none: true })
})

test('records in one holder group link together, holder first', () => {
  assert.deepEqual(pickClaimTargets([rec('b', 'Ana Cruz', 'a'), rec('a', 'Ana Cruz')]), { ids: ['a', 'b'] })
})

test('same name with a line number links together', () => {
  assert.deepEqual(pickClaimTargets([rec('x', 'Juan Dela Cruz 1'), rec('y', 'juan  dela cruz2')]), { ids: ['x', 'y'] })
})

test('two different people on one number ask staff', () => {
  assert.deepEqual(pickClaimTargets([rec('x', 'Juan Dela Cruz'), rec('y', 'Maria Dela Cruz')]), { ask: true })
})

test('same name in two businesses asks staff', () => {
  assert.deepEqual(pickClaimTargets([rec('x', 'Juan Cruz 1', null, 't1'), rec('y', 'Juan Cruz 2', null, 't2')]), { ask: true })
})
