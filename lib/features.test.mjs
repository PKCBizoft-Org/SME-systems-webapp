// node --test lib/features.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FEATURES, featureForPath, planErrorText } from './features.ts'

const SPEC_KEYS = ['inventory', 'collectors', 'attendance', 'sms', 'tracking', 'referrals', 'money', 'router', 'messenger', 'fraud_guard', 'expansion', 'hr']

test('page paths map to their feature', () => {
  assert.equal(featureForPath('/inventory'), 'inventory')
  assert.equal(featureForPath('/insights/stock-audit'), 'inventory')
  assert.equal(featureForPath('/accounting/money/x'), 'money')
  assert.equal(featureForPath('/accounting/collections'), 'collectors')
  assert.equal(featureForPath('/insights/expansion'), 'expansion')
})

test('core and look-alike paths are not gated', () => {
  assert.equal(featureForPath('/accounting/moneybags'), null)
  assert.equal(featureForPath('/accounting/verification'), null)
  assert.equal(featureForPath('/clients'), null)
})

test('plan error texts', () => {
  assert.equal(planErrorText('feature_not_in_plan'), "This feature isn't in your business's plan. Ask Bizoft to upgrade.")
  assert.equal(planErrorText('customer_limit_reached'), "Your plan's customer limit is reached. Ask Bizoft to upgrade.")
  assert.equal(planErrorText('customer_limit_reached_signup'), 'This business is not taking online sign-ups right now. Please contact them directly.')
  assert.equal(planErrorText('something else'), null)
  assert.equal(planErrorText('ERROR: feature_not_in_plan'), "This feature isn't in your business's plan. Ask Bizoft to upgrade.")
})

test('catalog is exactly the 12 spec keys with a minimum plan', () => {
  assert.deepEqual(Object.keys(FEATURES).sort(), [...SPEC_KEYS].sort())
  for (const k of ['router', 'messenger', 'fraud_guard', 'expansion', 'hr']) assert.equal(FEATURES[k].minPlan, 'Business')
  for (const k of ['inventory', 'collectors', 'attendance', 'sms', 'tracking', 'referrals', 'money']) assert.equal(FEATURES[k].minPlan, 'Pro')
})

test('plan row without a features column means everything on (null), not nothing', async () => {
  const { planFromRow } = await import('./features.ts')
  assert.equal(planFromRow({ name: 'PKC NetLink' }).features, null)
  assert.deepEqual(planFromRow({ plan_name: 'Pro', features: ['sms'], customer_limit: 600, customer_count: 12 }), { planName: 'Pro', features: ['sms'], limit: 600, count: 12 })
})
