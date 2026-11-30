import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, detectLang, extractCode, extractMobile, issueType, say } from './brain.ts'

test('classify: Bisaya and English questions', () => {
  assert.equal(classify('wala koy internet sukad gahapon'), 'repair')
  assert.equal(classify('ga putol-putol akong net'), 'repair')
  assert.equal(classify('my internet is so slow'), 'repair')
  assert.equal(classify('pila akong bayronon?'), 'bill')
  assert.equal(classify('how much is my bill'), 'bill')
  assert.equal(classify('unsaon pagbayad sa gcash'), 'pay')
  assert.equal(classify('nakabayad nako, na approve na ba?'), 'verify')
  assert.equal(classify('pwede ko makaistorya og tawo'), 'human')
  assert.equal(classify('what plans do you have'), 'plans')
  assert.equal(classify('salamat kaayo'), 'thanks')
  assert.equal(classify('hello'), 'greet')
  assert.equal(classify('hi wala koy internet'), 'repair')
  assert.equal(classify('asdfgh'), 'fallback')
})

test('classify tolerates a typo', () => {
  assert.equal(classify('my balanse please'), 'bill')
})

test('detectLang', () => {
  assert.equal(detectLang('wala koy internet karon'), 'ceb')
  assert.equal(detectLang('salamat'), 'ceb')
  assert.equal(detectLang('my internet is down since yesterday'), 'en')
})

test('issueType maps to the app labels', () => {
  assert.equal(issueType('hinay kaayo akong net'), 'Slow Internet')
  assert.equal(issueType('putol putol ang connection'), 'Intermittent Connection')
  assert.equal(issueType('red light sa modem'), 'Router / ONU Problem')
  assert.equal(issueType('wala gyud internet'), 'No Internet Connection')
})

test('extractMobile and extractCode', () => {
  assert.equal(extractMobile('akong number kay 0917 123 4567'), '639171234567')
  assert.equal(extractMobile('+639171234567'), '639171234567')
  assert.equal(extractMobile('no number here'), null)
  assert.equal(extractCode('123456'), '123456')
  assert.equal(extractCode('code: 654321'), '654321')
  assert.equal(extractCode('09171234567'), null)
})

test('say fills variables and varies', () => {
  const a = say('bill', 'en', { name: 'MARIA DELA CRUZ', amount: '₱1,299', due: 'Dec 31' }, () => 0)
  assert.equal(a, 'Your current balance is ₱1,299, due on Dec 31. 😊 You can pay with GCash in the PKC app or in cash to our collector.')
  const b = say('bill', 'ceb', { amount: '₱500' }, () => 0)
  assert.ok(b.startsWith('Ang imong balance karon kay ₱500.'))
  const g1 = say('greet', 'en', { name: 'juan' }, () => 0)
  const g2 = say('greet', 'en', { name: 'juan' }, () => 0.99)
  assert.notEqual(g1, g2)
  assert.ok(g1.includes('Juan'))
  assert.ok(!say('human', 'en', {}, () => 0).includes('{'))
  assert.equal(say('billNone', 'en', {}, () => 0), 'You have no balance right now! ✅ Thanks for paying on time. 🙏')
  assert.ok(say('greet', 'en', {}, () => 0).startsWith('Hi! 👋'))
  assert.ok(say('repairDuplicate', 'ceb', {}, () => 0).startsWith('Naa na kay open nga report bahin ani, ug'))
  assert.ok(say('human', 'en', { hotline: '0917' }, () => 0).includes('call 0917'))
})
