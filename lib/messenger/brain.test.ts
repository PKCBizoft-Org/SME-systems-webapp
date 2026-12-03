import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, detectLang, extractCode, extractMobile, issueType, notRegistered, say, unsureOfAccount } from './brain.ts'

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

test('new connection wins over repair/link (PKC test chats 2026-12-02)', () => {
  for (const m of [
    'pwede po patauod ug internet?', 'Magpatawod ko ug internet', 'magpatauod ko', 'pa-tauod ko internet',
    'wala pa po ko naka register, magpatauod pa po', 'Wala pa man ko nakaregister', 'new connection please',
    'gusto ko og internet', 'magpa install ko', 'I want to get internet', 'bag ong client ko',
  ]) assert.equal(classify(m), 'apply', m)
  // real repair reports must stay repair
  for (const m of ['wala koy internet', 'putol putol akong internet', 'no internet since morning', 'report a problem'])
    assert.equal(classify(m), 'repair', m)
  assert.equal(classify('link my account'), 'link')
})

test('casual greetings', () => {
  for (const m of ['Gud eve po?', 'good eve', 'gud pm po', 'maayong gabi']) assert.equal(classify(m), 'greet', m)
})

test('install fee line and promo', async () => {
  const { feeText } = await import('./brain.ts')
  assert.equal(feeText('en', 250, 1000), 'only ₱250 (promo, regularly ₱1,000)')
  assert.equal(feeText('en', 750, null), '₱750')
  assert.equal(feeText('en', 750, 500), '₱750')
  const start = say('leadStart', 'ceb', { biz: 'PKC NetLink', fee: feeText('ceb', 250, 1000) }, () => 0)
  assert.ok(start.includes('Installation fee: ₱250 lang (promo, gikan sa ₱1,000)'))
  assert.ok(start.includes('active nga contact number'))
  assert.ok(!say('leadStart', 'en', { biz: 'X' }, () => 0).includes('Installation fee'))
  const plans = say('plans', 'en', { planList: '\n• 50 Mbps — ₱750/month', fee: '₱250' }, () => 0)
  assert.ok(plans.includes('₱750/month\n🔧 Installation fee: ₱250\nIf you want'), plans)
  assert.ok(say('leadSurvey', 'en', { name: 'Paul Kent', mobile: '09171234567' }, () => 0).includes('technician will contact you at 09171234567 to survey'))
})

test('coverage keywords (town or barangay, typo-tolerant)', async () => {
  const { inCoverage } = await import('./brain.ts')
  const keys = ['mabini', 'bongabong']
  assert.equal(inCoverage('Purok 3, Cuambog, Mabini', keys), true)
  assert.equal(inCoverage('purok 5 bongabong pantukan', keys), true)
  assert.equal(inCoverage('Prk 2 Mabinii DDO', keys), true)
  assert.equal(inCoverage('Tagum City', keys), false)
  assert.equal(inCoverage('anywhere', []), null)
})

test('Tagalog / Taglish', () => {
  assert.equal(classify('walang internet po'), 'repair')
  assert.equal(classify('magkano ang bayarin ko'), 'bill')
  assert.equal(classify('magpapakabit po ako'), 'apply')
  assert.equal(classify('pakabit ng wifi'), 'apply')
})

test('lead update texts fill cleanly', () => {
  for (const k of ['updSurvey', 'updCanInstall', 'updNotCovered', 'updInstalled', 'leadOutside'])
    for (const l of ['ceb', 'en'] as const) {
      const t = say(k, l, { name: 'Ana Cruz', biz: 'PKC NetLink', when: ' for Fri, Dec 5', tech: ' (Ben)', mobile: '0917', coverage: 'Mabini' }, () => 0)
      assert.ok(!t.includes('{'), `${k}/${l}: ${t}`)
    }
  assert.ok(say('updSurvey', 'en', { name: 'Ana', when: ' for Fri, Dec 5', tech: ' (Ben)' }, () => 0).includes('scheduled for Fri, Dec 5. Our technician (Ben)'))
})

test('greetings written as one word (live chat 2026-12-03)', () => {
  for (const m of ['goodmorning', 'Goodmorning po', 'gm', 'Good afternoon', 'goodevening', 'magandang umaga po', 'maayong udto'])
    assert.equal(classify(m), 'greet', m)
  assert.equal(classify('ga putol akong internet'), 'repair')
})

test('app questions are not new connections', () => {
  for (const m of ['asa inyung app? wala pako naka install', 'where can i download the app', 'unsaon pag download sa app', 'wala pa ko app'])
    assert.equal(classify(m), 'app', m)
  assert.equal(classify('pa install ko internet'), 'apply')
  assert.equal(classify('mag bayad ko'), 'pay')
  assert.equal(classify('mobayad'), 'pay')
})

test('reference number and amount', async () => {
  const { extractRef, extractAmount } = await import('./brain.ts')
  assert.equal(extractRef('1234 567 890123'), '1234567890123')
  assert.equal(extractRef('Ref No. 9012 345 678901'), '9012345678901')
  assert.equal(extractRef('750'), null)
  assert.equal(extractRef('hello there'), null)
  assert.equal(extractAmount('750'), 750)
  assert.equal(extractAmount('₱1,000.50'), 1000.5)
  assert.equal(extractAmount('1000 pesos'), 1000)
  assert.equal(extractAmount('wala'), null)
})

test('pay texts', () => {
  const p = say('pay', 'en', { amount: '₱750' }, () => 0)
  assert.ok(p.includes('Your balance right now: ₱750.'), p)
  assert.ok(!say('pay', 'ceb', {}, () => 0).includes('balance'))
  for (const k of ['payNeedLink', 'payProofSaved', 'payProofUnlinked', 'payBadRef', 'payAskAmount', 'payBadAmount', 'payDone', 'payFailed', 'payVerified', 'payRejected', 'app'])
    for (const l of ['ceb', 'en'] as const)
      assert.ok(!say(k, l, { name: 'Ana', biz: 'PKC', amount: '₱1', ref: '123', receipt: 'R', detail: ' x' }, () => 0).includes('{'), k)
})

test('text-speak and shortcuts', () => {
  const cases: [string, string][] = [
    ['hnay kaau', 'repair'], ['ngputol2', 'repair'], ['unsaon pgbyad', 'pay'], ['nkabayad nko', 'verify'],
    ['pls check', 'human'], ['pki check', 'human'], ['pa connect', 'apply'], ['kailan darating', 'status'],
    ['asan na technician', 'status'], ['wla net', 'repair'], ['pila bill q', 'bill'], ['how 2 pay', 'pay'],
    ['helloooo', 'greet'], ['slmat po', 'thanks'],
  ]
  for (const [m, want] of cases) assert.equal(classify(m), want, m)
  assert.equal(issueType('hnay kaau'), 'Slow Internet')
  assert.equal(issueType('ngputol2 akong net'), 'Intermittent Connection')
})

test('Get Started button and "not registered / I don\'t know"', () => {
  assert.equal(classify('Get started'), 'greet')
  assert.equal(classify('hi'), 'greet')
  assert.ok(notRegistered('wala paman ko naka pa register, wala ko kabalo ana'))
  assert.ok(notRegistered('wala pa ko naka-register'))
  assert.ok(notRegistered('i am not a customer yet'))
  assert.ok(unsureOfAccount('wala ko kabalo ana'))
  assert.ok(unsureOfAccount('i dont know which number'))
  assert.ok(!unsureOfAccount('09514466107'))
  assert.ok(!notRegistered('naa koy internet pero hinay'))
  assert.equal(classify('wala pa ko naka-register'), 'apply')
})

test('recording 2026-12-03: "wala pko naka register sa pkc netlink" is Bisaya and "not registered"', () => {
  assert.ok(notRegistered('wala pko naka register sa pkc netlink'))
  assert.equal(detectLang('wala pko naka register sa pkc netlink'), 'ceb')
  assert.equal(detectLang('Oo'), 'ceb')
  assert.equal(detectLang('wala pa po, dili'), 'ceb')
  assert.equal(classify('magbayad po'), 'pay')
  assert.ok(say('appGuide', 'ceb', { guide: '\n1. x' }).includes('1. x'))
  assert.ok(say('appDownload', 'en', { biz: 'PKC' }).includes('https://bizoftph.com/download'))
})
