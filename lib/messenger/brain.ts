// Messenger bot "brain": no AI, no paid API. Typo- and Bisaya-tolerant intent
// matching (same idea as the mobile HelpBot) plus several hand-written ways to
// say each answer in Bisaya or English, so replies sound like a person and don't
// repeat word for word. Pure functions only (no Supabase / fetch), unit-tested
// with `node --test lib/messenger/brain.test.ts`.

export type Lang = 'ceb' | 'en'
export type Intent =
  | 'greet' | 'thanks' | 'bill' | 'plans' | 'pay' | 'verify'
  | 'repair' | 'human' | 'link' | 'unlink' | 'fallback'
  | 'coverage' | 'contact' | 'apply' | 'numchange' | 'cancel' | 'status' | 'app'

export function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim()
}

// ---- language -------------------------------------------------------------
const CEB_WORDS = new Set([
  'ko', 'nako', 'ako', 'akong', 'imong', 'nimo', 'wala', 'walay', 'way', 'unsa', 'unsay', 'unsaon', 'giunsa',
  'pila', 'tagpila', 'bayad', 'bayronon', 'salamat', 'palihug', 'kay', 'ug', 'nga', 'man', 'karon', 'gahapon',
  'hinay', 'putol', 'guba', 'naguba', 'maayo', 'ayo', 'tabang', 'diay', 'gyud', 'jud', 'pud', 'lang', 'ra',
  'kanus-a', 'kanusa', 'asa', 'dili', 'naa', 'wa', 'mo', 'nasad', 'sad', 'unta', 'gani', 'intawon', 'nganong',
  'maam', 'sir', 'po', 'pa', 'naka', 'oo', 'opo', 'sa', 'migo', 'day', 'dong', 'inday', 'mangutana', 'ngano', 'ani', 'ana', 'kini', 'kana',
])

export function detectLang(text: string): Lang {
  const toks = expandShort(normalize(text)).split(' ')
  let hits = 0
  for (const t of toks) if (CEB_WORDS.has(t)) hits++
  return hits >= 1 && (hits >= 2 || toks.length <= 3) ? 'ceb' : 'en'
}

// Where customers get the app, and the how-to video (set APP_GUIDE_URL when the video is up).
export const APP_DOWNLOAD_URL = 'https://bizoftph.com/download'
export const APP_GUIDE_URL = 'https://youtu.be/rHG2xtTZpwc'

// ---- intents ----------------------------------------------------------------
const SYNONYMS: Record<string, string> = {
  wala: 'no', walay: 'no', wla: 'no', way: 'no', wa: 'no', dili: 'no',
  hinay: 'slow', mahinay: 'slow', bagal: 'slow', kahinay: 'slow',
  bayad: 'pay', magbayad: 'pay', mobayad: 'pay', bayaran: 'pay', nagbayad: 'paid', bayronon: 'bill', utang: 'bill',
  pila: 'howmuch', tagpila: 'howmuch', magkano: 'howmuch', presyo: 'price',
  konek: 'connection', koneksyon: 'connection', signal: 'internet', net: 'internet', wifi: 'wifi',
  guba: 'broken', naguba: 'broken', sira: 'broken', putol: 'intermittent', naputol: 'intermittent',
  tabang: 'help', tawo: 'human', tao: 'human', staff: 'human',
  // Tagalog / Taglish
  walang: 'no', wlang: 'no', mabagal: 'slow', nasira: 'broken', bayarin: 'bill', singil: 'bill', babayaran: 'bill',
  magbabayad: 'pay', nawalan: 'no', paano: 'how', pano: 'how', salamat: 'thanks', thank: 'thanks', ty: 'thanks', tnx: 'thanks', thx: 'thanks',
}

type Topic = { id: Intent; keywords: string[] }
const TOPICS: Topic[] = [
  { id: 'numchange', keywords: ['new number', 'changed number', 'change number', 'change my number', 'update number', 'update my number', 'lost my number', 'lost number', 'old number', 'number changed', 'different number', 'lain na number', 'lain na akong number', 'bag o number', 'bago number', 'bag ong number', 'nausab number', 'na ilis number', 'ilis number', 'nawala akong number', 'nawala number', 'wala na akong number', 'wala na ang number', 'no longer use', 'not using that number'] },
  { id: 'cancel', keywords: ['cancel', 'never mind', 'nevermind', 'ayaw na', 'ayaw lang', 'di na lang', 'dili na lang', 'stop'] },
  { id: 'status', keywords: ['status', 'asa na', 'asa na ang technician', 'asa na technician', 'kanus a', 'kanusa', 'when will', 'follow up', 'followup', 'moabot', 'padulong', 'eta', 'where is the technician', 'my report', 'akong report', 'update sa report', 'update sa repair', 'repair status'] },
  { id: 'unlink', keywords: ['unlink', 'unlink account', 'dili ko', 'not my account', 'wrong account'] },
  { id: 'link', keywords: ['link', 'link account', 'connect account', 'register', 'my account'] },
  { id: 'repair', keywords: ['no internet', 'no connection', 'slow', 'intermittent', 'broken', 'repair', 'not working', 'down', 'offline', 'red light', 'los', 'outage', 'problem', 'problema', 'report a problem', 'report problema', 'wifi', 'modem', 'router', 'technician', 'internet', 'connection', 'signal', 'loading', 'lag'] },
  { id: 'verify', keywords: ['verify', 'verified', 'approved', 'pending', 'paid', 'paid already', 'received', 'confirm', 'nadawat', 'nakabayad', 'nakabayad na', 'nakabayad nako', 'nakabayad na ko', 'nagbayad nako', 'nakapagbayad', 'nabayaran', 'bayad na'] },
  { id: 'pay', keywords: ['pay', 'gcash', 'how to pay', 'payment', 'qr', 'cash', 'collector', 'instapay', 'maya'] },
  { id: 'bill', keywords: ['bill', 'balance', 'due', 'howmuch', 'overdue', 'disconnect', 'disconnection', 'statement', 'amount'] },
  { id: 'plans', keywords: ['plan', 'plans', 'price', 'speed', 'mbps', 'package', 'upgrade', 'downgrade', 'promo', 'internet plans', 'pila ang plan', 'pila plan', 'tagpila ang plan', 'pila ang internet', 'magkano plan'] },
  { id: 'apply', keywords: ['apply', 'how to apply', 'application', 'new connection', 'install', 'installation', 'magpa install', 'magpainstall', 'pakabit', 'magpakabit', 'kabit', 'sign up', 'signup', 'subscribe', 'requirements', 'requirement'] },
  { id: 'coverage', keywords: ['coverage', 'check coverage', 'covered', 'service area', 'area', 'areas', 'available', 'availability', 'sakop', 'abot', 'location', 'lugar', 'dapit', 'mabini', 'pantukan', 'bongabong'] },
  { id: 'contact', keywords: ['contact', 'contact info', 'contact number', 'hotline', 'office', 'office hours', 'hours', 'open', 'oras', 'abri', 'sirado', 'phone', 'cellphone', 'landline'] },
  { id: 'human', keywords: ['human', 'person', 'agent', 'talk', 'call', 'help', 'existing customer support', 'please check', 'pa check', 'pacheck', 'paki check', 'pakicheck', 'palihug check', 'check please'] },
  { id: 'thanks', keywords: ['thanks', 'thank you', 'okay thanks', 'sige salamat'] },
  { id: 'greet', keywords: ['get started', 'getting started', 'start', 'start chat', 'hi', 'hello', 'hey', 'good morning', 'good afternoon', 'good evening', 'good eve', 'gud eve', 'gud evening', 'gud morning', 'gud am', 'gud pm', 'good am', 'good pm', 'gudmorning', 'gudeve', 'goodeve', 'goodmorning', 'goodmorningg', 'goodafternoon', 'goodevening', 'goodnoon', 'good noon', 'gud noon', 'gudnoon', 'gudafternoon', 'gudevening', 'gudam', 'gudpm', 'goodam', 'goodpm', 'gm', 'magandang umaga', 'magandang hapon', 'magandang gabi', 'maayong udto', 'evening', 'morning', 'afternoon', 'buntag', 'maayong buntag', 'maayong hapon', 'maayong gabii', 'maayong gabi', 'maayong adlaw', 'musta', 'kumusta'] },
]

// "I'm not registered (yet)": "wala pa ko naka-register", "wala paman ko naka pa register", "not a customer".
const NOT_REGISTERED = [
  /\b(wala|dili|di|wa) ?(pa|paman|pamn)( (po|man|gyud|jud|gud))* (ko|ako|q|mi|kami)( (po|man|gyud|jud|pa))*( ka)? ?(naka ?-?(pa ?-?)?register|nakaregister|nakapa ?-?register|register|registered|customer|client|member|subscriber)\b/,
  /\bnot (yet )?(a )?(registered|customer|client|subscriber)\b/,
]

export function notRegistered(input: string): boolean {
  const t = expandShort(normalize(input))
  return NOT_REGISTERED.some((re) => re.test(t))
}

// "I don't know (which number / about that)": the person can't answer the account question.
export function unsureOfAccount(input: string): boolean {
  const t = expandShort(normalize(input))
  return /\b(wala|di|dili|wa) (ko|ako|q|mi|kami) (kabalo|kahibalo|kbalo|kabaw|kbaw|kahbalo)\b|\b(don ?t|dont|do not) know\b|\b(di|hindi) ko alam\b|\bnot sure\b|\bewan\b|\bno idea\b/.test(t)
}

// "I want internet installed" in the ways people really type it. Checked before
// scoring, because these messages also say "internet" (repair) or "register" (link).
const NEW_CONNECTION = [
  /\b(mag)?pa ?-?kabit\b|\bmagpapakabit\b|\bmagpapa ?install\b/,
  /\b(mag)?pa ?-?(tau ?-?od|tawod|taod|taud|tauod|tau-od|kabit|install|instal|instol|connect|konek|konekta)\b/,
  /\b(mag|mo|ma)?(tau ?-?od|tawod|taod|taud|tauod)\b/,
  /\bnew (internet|connection|client|customer|subscriber|account|installation)\b/,
  /\bbag ?-?o ?-?ng? (internet|connection|client|customer|account|subscriber)\b/,
  ...NOT_REGISTERED,
  /\b(want|need|like) (to (have|get|apply for) )?(an? )?(internet|wifi|connection)\b/,
  /\bgusto (ko|nako|mi|kami) (og |ug |mag |magpa )?(internet|wifi|connection)/,
]

export function wantsNewConnection(input: string): boolean {
  const t = normalize(input)
  return NEW_CONNECTION.some((re) => re.test(t))
}

// "Where is your app?", "wala pa ko naka-install sa app", "download app": about the
// phone app, not a new internet connection (they also say "install").
export function asksAboutApp(input: string): boolean {
  const t = normalize(input)
  if (!/\b(app|apps|application nga app|apk|playstore|play store)\b/.test(t)) return false
  return /\b(asa|where|download|i-download|idownload|install|i-install|naka ?-?install|nainstall|wala|unsaon|paano|link|kuha|get|dili|cant|can t|wala pa)\b/.test(t)
}

// Does the address name one of the places the business covers (town or barangay)?
// null = the business set no keywords, so there is nothing to check.
export function inCoverage(address: string, keywords: string[]): boolean | null {
  const keys = keywords.map(normalize).filter(Boolean)
  if (!keys.length) return null
  const text = normalize(address)
  const toks = text.split(' ')
  return keys.some((k) => (k.includes(' ') ? text.includes(k) : toks.some((t) => t === k || (k.length >= 5 && t.length >= 5 && lev(t, k) <= 1))))
}

function lev(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 0; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

// Text-speak people really send ("wla net", "pgbyad", "nko", "pls check").
const SHORT: Record<string, string> = {
  pko: 'pa ko', pq: 'pa ko', pku: 'pa ko', wla: 'wala', wlay: 'walay', nwla: 'nawala', nwala: 'nawala', hnay: 'hinay', kaau: 'kaayo', kau: 'kaayo', kaw: 'kaayo',
  nko: 'nako', nmo: 'nimo', q: 'ko', aq: 'ako', ak: 'ako', pki: 'paki', pky: 'paki', plz: 'please', pls: 'please', pls2: 'please',
  pwd: 'pwede', pde: 'pwede', pwde: 'pwede', pd: 'pwede', lng: 'lang', nlng: 'nalang', nmn: 'naman', d2: 'dinhi', dri: 'diri', dre: 'diri',
  kng: 'kung', nganu: 'ngano', ngnu: 'ngano', bkt: 'bakit', bkit: 'bakit', asan: 'asa', nsaan: 'asa', nasaan: 'asa', san: 'asa',
  kelan: 'kanusa', kailan: 'kanusa', kilan: 'kanusa', darating: 'moabot', dumating: 'moabot', parating: 'padulong',
  pgbyad: 'pagbayad', byad: 'bayad', bayd: 'bayad', mgbyad: 'magbayad', nkbyad: 'nakabayad', nkabayad: 'nakabayad', nkbayad: 'nakabayad',
  bayrn: 'bayran', bayrnan: 'bayronon', txt: 'text', msg: 'message', cp: 'cellphone', num: 'number', acct: 'account', acc: 'account',
  inet: 'internet', intrnet: 'internet', internt: 'internet', conection: 'connection', koneksyon: 'connection', mdem: 'modem',
  tnx: 'thanks', tnks: 'thanks', thnx: 'thanks', slmat: 'salamat', slamat: 'salamat', slmt: 'salamat', gdmorning: 'goodmorning',
}

// The consonants of a word: "pgbyad" and "pagbayad" are both "pgbyd".
const skeleton = (w: string) => w.replace(/[aeiou]/g, '').replace(/(.)\1+/g, '$1')
const PREFIXES = ['naka', 'nka', 'nag', 'mag', 'pag', 'ng', 'ga', 'na', 'ma', 'mo', 'pg']

// Expand short forms, "putol2" -> "putol putol", "hellooo" -> "hello".
export function expandShort(normalized: string): string {
  return normalized
    .split(' ')
    .flatMap((t) => {
      const w = t.replace(/([a-z])\1{2,}/g, '$1')
      const dup = w.match(/^([a-z]{3,})2$/)
      if (dup) return [dup[1], dup[1]]
      return [SHORT[w] || w]
    })
    .join(' ')
}

// Synonym of a token, also when vowels are dropped ("hnay") or a verb prefix is added ("ngputol").
function synonymOf(t: string): string | null {
  if (SYNONYMS[t]) return SYNONYMS[t]
  const sk = skeleton(t)
  if (sk.length >= 3) {
    for (const key of Object.keys(SYNONYMS)) if (key.length > t.length && skeleton(key) === sk) return SYNONYMS[key]
  }
  for (const p of PREFIXES) {
    const rest = t.slice(p.length)
    if (t.startsWith(p) && rest.length >= 4 && SYNONYMS[rest]) return SYNONYMS[rest]
  }
  return null
}

export function classify(input: string): Intent {
  const text = expandShort(normalize(input))
  if (!text) return 'fallback'
  if (asksAboutApp(text)) return 'app'
  if (wantsNewConnection(text)) return 'apply'
  const toks: string[] = []
  for (const t of text.split(' ')) {
    toks.push(t)
    const syn = synonymOf(t)
    if (syn) toks.push(syn)
  }
  let best: { id: Intent; score: number } | null = null
  for (const topic of TOPICS) {
    let score = 0
    for (const raw of topic.keywords) {
      const k = normalize(raw)
      if (k.includes(' ')) { if (text.includes(k)) score += 3; continue }
      for (const tok of toks) {
        if (tok === k) { score += 1; break }
        if (k.length >= 5 && tok.length >= 5 && lev(tok, k) <= 1) { score += 1; break }
        // vowels dropped: "instl" / "pymnt" / "tchnician"
        if (k.length >= 5 && tok.length >= 3 && tok.length < k.length && skeleton(k).length >= 3 && skeleton(tok) === skeleton(k)) { score += 1; break }
      }
    }
    // greetings/thanks only win when nothing more specific was asked
    if ((topic.id === 'greet' || topic.id === 'thanks') && score > 0) score = 0.5
    if (score > 0 && (!best || score > best.score)) best = { id: topic.id, score }
  }
  return best ? best.id : 'fallback'
}

// Repair issue type, using the same labels as the mobile app's Report form.
export function issueType(input: string): string {
  const t = expandShort(normalize(input)).replace(/\b(ng|ga|nag|na)(putol|hinay)/g, '$2')
  if (/\b(slow|hinay|mahinay|bagal|mabagal|lag|loading)\b/.test(t)) return 'Slow Internet'
  if (/\b(putol|naputol|intermittent|nawala-wala|on off|mawala)\b/.test(t)) return 'Intermittent Connection'
  if (/\b(wifi|wi-fi|password|ssid)\b/.test(t)) return 'Wi-Fi Problem'
  if (/\b(modem|router|onu|red light|pula|los|blinking)\b/.test(t)) return 'Router / ONU Problem'
  return 'No Internet Connection'
}

// 09171234567, 9171234567, +639171234567 or 639171234567 anywhere in the text.
export function extractMobile(input: string): string | null {
  const m = input.replace(/[\s-]/g, '').match(/(\+?63|0)?9\d{9}/)
  if (!m) return null
  return '63' + m[0].slice(-10)
}

// GCash / InstaPay reference: 8-20 digits or letters, spaces and dashes ignored.
export function extractRef(input: string): string | null {
  const m = input.toUpperCase().replace(/(REF(ERENCE)?\.?\s*(NO\.?|NUMBER|#)?\s*:?)/g, ' ').match(/[A-Z0-9][A-Z0-9 -]{6,30}[A-Z0-9]/)
  if (!m) return null
  const ref = m[0].replace(/[\s-]/g, '')
  return ref.length >= 8 && ref.length <= 20 && /\d{6}/.test(ref) ? ref : null
}

// "750", "₱1,000", "1000.50 pesos" -> number; null if none or not a sane amount.
export function extractAmount(input: string): number | null {
  const m = input.replace(/,/g, '').match(/(\d{1,6})(\.\d{1,2})?/)
  if (!m) return null
  const n = Number(m[0])
  return Number.isFinite(n) && n > 0 && n <= 100000 ? Math.round(n * 100) / 100 : null
}

export function extractCode(input: string): string | null {
  const m = input.trim().match(/^\D*(\d{6})\D*$/)
  return m ? m[1] : null
}

// ---- replies ----------------------------------------------------------------
export type Vars = {
  name?: string | null
  planList?: string
  biz?: string
  guide?: string
  amount?: string
  due?: string | null
  last4?: string
  issue?: string
  plan?: string | null
  hotline?: string | null
  coverage?: string | null
  hours?: string | null
  contacts?: string | null
  mobile?: string
  title?: string
  detail?: string
  until?: string
  when?: string
  tech?: string
  fee?: string
  note?: string
  ref?: string
  receipt?: string
  regular?: string
}

type Lines = Record<Lang, string[]>
const R: Record<string, Lines> = {
  greet: {
    ceb: ['Hi {name}! 👋 Unsa may ikatabang nako karon?', 'Maayong adlaw {name}! 😊 Unsay atong maatiman para nimo?', 'Hello {name}! Naa ko diri — unsa man imong pangutana?'],
    en: ['Hi {name}! 👋 How can I help you today?', 'Hello {name}! 😊 What can I do for you?', 'Hi {name}! I’m here — what do you need help with?'],
  },
  thanks: {
    ceb: ['Walay sapayan, {name}! 😊 Message lang kung naa pay lain.', 'Salamat pud! Ingat kanunay. 🙏', 'Way problema! Naa ra ko diri kung kinahanglan nimo ko.'],
    en: ['You’re welcome, {name}! 😊 Just message us if you need anything else.', 'Anytime! Take care. 🙏', 'No problem at all — I’m here if you need me.'],
  },
  needLink: {
    ceb: ['Para makita nako imong account, i-link sa nato. 😊 Unsa imong mobile number nga naka-register sa {biz}? (pananglitan: 09171234567)', 'Sige! Una sa tanan, unsa imong mobile number nga gigamit nimo sa {biz}? Mag-send ko og code para ma-link imong account.'],
    en: ['To see your account, let’s link it first. 😊 What mobile number is registered with {biz}? (e.g. 09171234567)', 'Sure! First, what’s the mobile number on your {biz} account? I’ll text you a code to link it.'],
  },
  codeSent: {
    ceb: ['Salamat! Kung naka-register ang number nga nag-end og {last4}, naa nay 6-digit code nga padulong. I-type lang dinhi ang code. 📲 Walay text sulod 5 minutos? I-check ang number. Nausab na imong number? I-type ang "new number".', 'Sige! Kung kini nga number (…{last4}) ang naa sa imong account, gipadala na nako ang code. I-reply lang dinhi ang 6 ka numero. Wala nakadawat? I-type ang "new number" kung nausab na imong number.'],
    en: ['Thanks! If the number ending in {last4} is on an account, a 6-digit code is on its way. Just type it here. 📲 No text in 5 minutes? Check the number, or type "new number" if your number changed.', 'Got it — if …{last4} is the number on your account, the code is on its way. Reply here with the 6 digits. Nothing came? Type "new number" if your number changed.'],
  },
  codeWrong: {
    ceb: ['Murag sayop ang code. 🤔 Palihug i-check ug sulayi usab.', 'Dili mo-match ang code. Tan-awa usab ang text ug i-type ang 6 ka numero.'],
    en: ['That code doesn’t look right. 🤔 Please check and try again.', 'The code didn’t match. Please check the text and type the 6 digits again.'],
  },
  codeExpired: {
    ceb: ['Na-expire na ang code. I-type usab imong mobile number para makapadala ko og bag-o.'],
    en: ['That code has expired. Type your mobile number again and I’ll send a new one.'],
  },
  tooManyCodes: {
    ceb: ['Daghan na kaayo ta og code karong adlawa. 😅 Sulayi ugma, o i-pass nako ni sa among staff para matabangan ka.'],
    en: ['We’ve sent too many codes today. 😅 Please try again tomorrow, or I can pass this to our staff.'],
  },
  mobileNotFound: {
    ceb: ['Wala koy nakita nga account nga naay ana nga number. 🤔 Palihug i-check, o hulat gamay — i-pass nako ni sa among staff.', 'Hmm, wala ko kakita og account sa ana nga number. Basin lain nga number ang naka-register? Pwede pud nimo hulaton among staff.'],
    en: ['I couldn’t find an account with that number. 🤔 Please double-check it, or wait a moment and our staff will help.', 'Hmm, no account uses that number. Maybe a different number is registered? Our staff can also help you here.'],
  },
  linked: {
    ceb: ['Na-link na imong account, {name}! ✅ Pwede na ka mangutana bahin sa imong bill, bayad, o kung naay problema sa internet.', 'Ayos! ✅ Na-link na, {name}. Unsa man atong tan-awon — bill, bayad, o internet?'],
    en: ['Your account is linked, {name}! ✅ You can now ask about your bill, payments, or any internet problem.', 'All set! ✅ Linked, {name}. What would you like to check — your bill, a payment, or your internet?'],
  },
  unlinked: {
    ceb: ['Sige, gi-unlink na nako ang account niining Messenger. Kung gusto nimo i-link usab, i-type lang ang imong mobile number.'],
    en: ['Okay, I’ve unlinked the account from this Messenger. To link again, just type your mobile number.'],
  },
  bill: {
    ceb: ['Ang imong balance karon kay {amount}{due}. 😊 Pwede ka mobayad sa GCash diha sa PKC app o cash sa among collector.', 'Sa pagkakaron, {amount} ang imong balance{due}. Kung naa kay pangutana bahin ani, istoryahon lang ko.'],
    en: ['Your current balance is {amount}{due}. 😊 You can pay with GCash in the PKC app or in cash to our collector.', 'Right now your balance is {amount}{due}. Let me know if you have any questions about it.'],
  },
  billDue: { ceb: [', due sa {due}'], en: [', due on {due}'] },
  billDisconnect: {
    ceb: [' ⚠️ Naka-flag na imong linya para sa disconnection, palihug bayri dayon para dili maputlan.'],
    en: [' ⚠️ Your line is flagged for disconnection, so please settle it soon to avoid an interruption.'],
  },
  billNone: {
    ceb: ['Wala kay balance karon, {name}! ✅ Salamat sa pagbayad sa saktong oras. 🙏', 'Clear ka, {name}! ✅ Wala kay bayronon karon.'],
    en: ['You have no balance right now, {name}! ✅ Thanks for paying on time. 🙏', 'You’re all clear, {name}! ✅ Nothing to pay right now.'],
  },
  plans: {
    ceb: ['{planLine}Mao ni among mga plan:{planList}{feeLine}\nKung gusto ka mo-upgrade o magpa-install, ingna lang ko. 😊'],
    en: ['{planLine}Here are our plans:{planList}{feeLine}\nIf you want to upgrade or get a new connection, just tell me. 😊'],
  },
  coverage: {
    ceb: ['📍 Mao ni among service area karon: {coverage}.\nSakop ka? I-type ang "how to apply" para makapa-install. Kung dili ka sigurado, i-send lang imong purok, barangay ug lungsod, i-check sa among staff. 😊'],
    en: ['📍 We currently serve: {coverage}.\nIn one of these areas? Type "how to apply" to get connected. Not sure? Send your purok, barangay and town and our staff will check. 😊'],
  },
  coverageUnknown: {
    ceb: ['I-send lang imong purok, barangay ug lungsod, i-check dayon sa among staff kung sakop ka. 😊'],
    en: ['Send your purok, barangay and town and our staff will check if we cover your area. 😊'],
  },
  contact: {
    ceb: ['📞 Among mga number:\n{contacts}\n🕖 Office hours: {hours}\nPwede pud ka mag-message diri bisan kanus-a. 😊'],
    en: ['📞 Our numbers:\n{contacts}\n🕖 Office hours: {hours}\nYou can also message us here anytime. 😊'],
  },
  apply: {
    ceb: ['Sayon ra! 😊\n1) Siguroha nga sakop ka: {coverage}.\n2) Mag-sign up sa bizoftph.com (Create a customer account) ug pili og plan, O i-send diri imong full name, kompleto nga address ug plan nga gusto nimo — ang among staff na ang mo-asikaso.\nI-type ang "plans" para makita ang mga presyo.'],
    en: ['Easy! 😊\n1) Make sure you’re in our area: {coverage}.\n2) Sign up at bizoftph.com (Create a customer account) and pick a plan, OR send us here your full name, complete address and the plan you want — our staff will take care of it.\nType "plans" to see prices.'],
  },
  askCustomer: {
    ceb: ['Sige! 😊 Una sa tanan: existing client na ba ka sa {biz} (naa nay {biz} internet sa inyong balay)?'],
    en: ['Sure! 😊 First: are you an existing {biz} client (you have {biz} internet at home)?'],
  },
  greetAskCustomer: {
    ceb: ['Hi {name}! 👋 Welcome sa {biz}. Existing client na ba ka (naa nay {biz} internet sa inyong balay)?'],
    en: ['Hi {name}! 👋 Welcome to {biz}. Are you an existing {biz} client (you have {biz} internet at home)?'],
  },
  imageAsk: {
    ceb: ['Salamat sa picture! 📷 Resibo ba kini sa imong bayad?'],
    en: ['Thanks for the picture! 📷 Is this a receipt for a payment?'],
  },
  imageNotReceipt: {
    ceb: ['Sige, salamat! 😊 Tan-awon ni sa among staff ug mo-reply sila diri.'],
    en: ['Okay, thank you! 😊 Our staff will take a look and reply here.'],
  },
  askApp: {
    ceb: ['Salamat! 😊 Naka-install ug naka-register na ba ka sa among {biz} app?'],
    en: ['Thanks! 😊 Have you installed and registered on our {biz} app?'],
  },
  askMobile: {
    ceb: ['Nindot! 😊 Unsa ang mobile number nga gigamit nimo sa app? (pananglitan: 09171234567)'],
    en: ['Great! 😊 What mobile number do you use on the app? (e.g. 09171234567)'],
  },
  appDownload: {
    ceb: ['📲 I-download ug i-install ang among {biz} app diri: ' + APP_DOWNLOAD_URL + ' (Android). Didto ka makakita sa imong bill ug makabayad.\nGusto ka magpa-install og internet? I-type lang ang "magpa-install". 😊'],
    en: ['📲 Download and install our {biz} app here: ' + APP_DOWNLOAD_URL + ' (Android). It shows your bills and lets you pay.\nWant internet installed? Just type "new connection". 😊'],
  },
  appGuide: {
    ceb: ['Okay ra! 😊 Mao ni ang giya unsaon pag-install ug pag-register sa app:{guide}\nInig human nimo, i-type diri ang mobile number nga imong gi-register para magpadayon.'],
    en: ['No problem! 😊 Here’s how to install and register on the app:{guide}\nWhen you’re done, type the mobile number you registered here to continue.'],
  },
  whoAreYou: {
    ceb: ['Okay ra! 😊 Asa ka niini?\n• Customer na ka (naa nay internet gikan sa {biz}) pero wala ka kabalo sa naka-register nga number → i-tap ang "Customer na ko". Pangitaon sa among staff imong account.\n• Wala pa kay internet sa {biz} ug gusto ka magpa-install → i-tap ang "Magpa-install".'],
    en: ['No problem! 😊 Which one are you?\n• Already a customer (you have {biz} internet) but not sure which number is registered → tap "I’m a customer". Our staff will find your account.\n• No {biz} internet yet and you want it installed → tap "New connection".'],
  },
  findAskName: {
    ceb: ['Sige, pangitaon sa among staff imong account. 😊 Unsa ang full name nga naka-pangalan sa account (o sa tag-iya sa connection)? (I-type ang "cancel" kung dili na.)'],
    en: ['Sure, our staff will find your account. 😊 What’s the full name on the account (or of the connection owner)? (Type "cancel" to stop.)'],
  },
  ncAskName: {
    ceb: ['Sige, tabangan tika ma-update imong number. 😊 Unsa ang full name nga naka-pangalan sa account? (I-type ang "cancel" kung dili na.)'],
    en: ['Sure, I’ll help you update your number. 😊 What’s the full name on the account? (Type "cancel" to stop.)'],
  },
  ncAskAddress: {
    ceb: ['Salamat! Unsa ang address sa imong connection? (purok, barangay, lungsod)'],
    en: ['Thanks! What’s the address of your connection? (purok, barangay, town)'],
  },
  ncAskMobile: {
    ceb: ['Okay! Unsa imong BAG-ONG mobile number? (pananglitan: 09171234567)'],
    en: ['Okay! What’s your NEW mobile number? (e.g. 09171234567)'],
  },
  ncBadMobile: {
    ceb: ['Murag dili sakto ang number. 🤔 I-type ang 11 ka digit, pananglitan 09171234567.'],
    en: ['That doesn’t look like a mobile number. 🤔 Please type all 11 digits, e.g. 09171234567.'],
  },
  ncDone: {
    ceb: ['Nadawat na! ✅ I-verify sa among staff (basin tawagan ka nila sa {mobile}) ug i-update nila imong number sulod sa office hours ({hours}). Mag-message ko diri inig human. 🙏'],
    en: ['Got it! ✅ Our staff will verify it (they may call you at {mobile}) and update your number during office hours ({hours}). I’ll message you here once it’s done. 🙏'],
  },
  cancelled: {
    ceb: ['Sige, gi-cancel na nako. Unsa pa akong matabang nimo? 😊'],
    en: ['Okay, cancelled. Anything else I can help with? 😊'],
  },
  outageNow: {
    ceb: ['Pasensya kaayo, {name}! 😔 Naa mi nahibaw-an nga outage sa inyong area karon: {title}.{detail}{until} Gi-ayo na sa among team, dili na kinahanglan mag-report. Mag-text mi inig balik sa serbisyo. 🙏'],
    en: ['So sorry, {name}! 😔 There’s a known outage in your area right now: {title}.{detail}{until} Our team is already fixing it, so there’s no need to report it. We’ll text you when service is back. 🙏'],
  },
  statusNone: {
    ceb: ['Wala kay open nga repair request karon, {name}. 😊 Kung naa kay problema, ingna lang ko (pananglitan: "wala koy internet").'],
    en: ['You don’t have an open repair request right now, {name}. 😊 If something’s wrong, just tell me (e.g. "no internet").'],
  },
  statusPending: {
    ceb: ['📋 Imong report ({issue}) naa pa sa listahan sukad {when}. Ang sunod nga available nga technician ang mo-asikaso. Salamat sa pasensya! 🙏'],
    en: ['📋 Your report ({issue}) is in the queue since {when}. The next available technician will take it. Thanks for your patience! 🙏'],
  },
  statusAccepted: {
    ceb: ['🚐 Naa nay technician sa imong report ({issue}){tech}. Mo-text siya inig padulong na.'],
    en: ['🚐 A technician has taken your report ({issue}){tech}. They’ll text you when they’re on the way.'],
  },
  statusWorking: {
    ceb: ['🔧 Gi-asikaso na sa among technician{tech} ang imong report ({issue}). Hapit na! 🙏'],
    en: ['🔧 Our technician{tech} is working on your report ({issue}) now. Almost there! 🙏'],
  },
  statusDone: {
    ceb: ['✅ Nahuman na ang imong last repair ({issue}) sa {when}. Naa pa ba problema? Ingna lang ko.'],
    en: ['✅ Your last repair ({issue}) was finished on {when}. Still having trouble? Just tell me.'],
  },
  attachment: {
    ceb: ['Salamat! 📷 Tan-awon ni sa among staff. Kung bayad ni, i-type ang "mobayad" ug i-send balik ang resibo. 🙏'],
    en: ['Thanks! 📷 Our staff will take a look. If it’s a payment, type "pay" and send the receipt again. 🙏'],
  },
  leadStart: {
    ceb: ['Salamat sa pag-interes sa {biz}! 😊{feeLine}\nPara ma-check kung ma-installan ang inyong lugar, unsa imong active nga contact number? (pananglitan: 09171234567)\n(I-type ang "cancel" kung dili na.)'],
    en: ['Thanks for your interest in {biz}! 😊{feeLine}\nTo check if we can install in your area, what’s your active contact number? (e.g. 09171234567)\n(Type "cancel" to stop.)'],
  },
  feeLine: { ceb: ['\n🔧 Installation fee: {fee}'], en: ['\n🔧 Installation fee: {fee}'] },
  feePromo: { ceb: ['{fee} lang (promo, gikan sa {regular})'], en: ['only {fee} (promo, regularly {regular})'] },
  leadAskInstallAddress: {
    ceb: ['Salamat! Asa ang address sa installation? (purok, barangay, lungsod — apil na ang landmark kung naa)'],
    en: ['Thanks! Where is the installation address? (purok, barangay, town — add a landmark if you can)'],
  },
  leadSurvey: {
    ceb: ['Salamat, {name}! ✅ Nadawat na. Kontakon ka sa among technician sa {mobile} para ma-survey ang area ug ma-check kung ma-installan. 🙏\nGusto makita ang mga plan? I-type lang ang "plans".'],
    en: ['Thank you, {name}! ✅ Got it. Our technician will contact you at {mobile} to survey the area and check if we can install there. 🙏\nWant to see our plans? Just type "plans".'],
  },
  leadOutside: {
    ceb: ['Salamat, {name}! ✅ Nadawat na. Murag wala pa sa among listahan ang inyong lugar ({coverage}), pero i-check gihapon sa among staff ug kontakon ka sa {mobile}. 🙏'],
    en: ['Thank you, {name}! ✅ Got it. Your area may not be on our list yet ({coverage}), but our staff will still check and contact you at {mobile}. 🙏'],
  },
  updSurvey: {
    ceb: ['Hi {name}! 📅 Na-schedule na ang survey sa inyong lugar{when}. Ang among technician{tech} mo-contact nimo una moadto. Salamat! 🙏'],
    en: ['Hi {name}! 📅 The survey of your area is scheduled{when}. Our technician{tech} will contact you before coming. Thank you! 🙏'],
  },
  updCanInstall: {
    ceb: ['Maayong balita, {name}! 🎉 Ma-installan ang inyong lugar. Tawagan ka sa among staff para sa schedule sa installation.{feeLine}\nSa installation, i-install sa technician ang {biz} app ug i-register ka didto. 😊'],
    en: ['Good news, {name}! 🎉 We can install in your area. Our staff will call you to schedule the installation.{feeLine}\nOn installation day the technician will set up the {biz} app and register you there. 😊'],
  },
  updNotCovered: {
    ceb: ['Pasensya kaayo, {name}. 😔 Sa pagkakaron dili pa ma-abot sa among linya ang inyong lugar{note}. I-save namo imong number ug mag-message mi kung maabot na. Salamat sa pagsabot! 🙏'],
    en: ['So sorry, {name}. 😔 For now our line can’t reach your area yet{note}. We’ll keep your number and message you once it does. Thank you for understanding! 🙏'],
  },
  updInstalled: {
    ceb: ['Welcome sa {biz}, {name}! 🎉 Naka-install na imong internet. Kung naay problema o pangutana sa bill, i-message lang mi diri. 😊'],
    en: ['Welcome to {biz}, {name}! 🎉 Your internet is installed. For any problem or bill question, just message us here. 😊'],
  },
  afterHours: {
    ceb: [' Sirado na ang office karon — mo-reply ang staff inig abli sa {hours}.'],
    en: [' Our office is closed right now — staff will reply when we open ({hours}).'],
  },
  planLine: { ceb: ['Naka-{plan} plan ka karon. '], en: ['You’re currently on the {plan} plan. '] },
  pay: {
    ceb: ['Pwede ka mobayad diri mismo bisan wala kay app! 😊{balanceLine}\n1️⃣ GCash: i-scan o i-save ang QR sa ubos, dayon bayri sa GCash.\n2️⃣ Human mabayad, i-send diri ang screenshot sa resibo — pangutan-on dayon tika sa reference number ug kantidad.\nPwede pud: cash sa among collector, o sa PKC app (Payment).'],
    en: ['You can pay right here, even without the app! 😊{balanceLine}\n1️⃣ GCash: scan or save the QR below and pay in GCash.\n2️⃣ After paying, send the receipt screenshot here — I’ll ask for the reference number and amount.\nAlso possible: cash to our collector, or in the PKC app (Payment).'],
  },
  balanceLine: { ceb: ['\n💳 Imong balance karon: {amount}.'], en: ['\n💳 Your balance right now: {amount}.'] },
  payNeedLink: {
    ceb: ['Sige! 😊 Para makita nako imong balance ug ma-record imong bayad, i-link sa nato imong account. Unsa imong mobile number nga naka-register sa {biz}?'],
    en: ['Sure! 😊 So I can see your balance and record your payment, let’s link your account first. What mobile number is registered with {biz}?'],
  },
  payProofSaved: {
    ceb: ['Nadawat ang resibo! 📷 Unsa ang reference number? (makita sa ubos sa GCash receipt, pananglitan: 1234 567 890123)'],
    en: ['Receipt received! 📷 What’s the reference number? (at the bottom of the GCash receipt, e.g. 1234 567 890123)'],
  },
  payProofUnlinked: {
    ceb: ['Nadawat ang picture! 📷 Para ma-record ang bayad sa saktong account, unsa imong mobile number nga naka-register sa {biz}?'],
    en: ['Got the picture! 📷 To record the payment on the right account, what mobile number is registered with {biz}?'],
  },
  payBadRef: {
    ceb: ['Murag dili kana reference number. 🤔 I-type ang numero sa ubos sa resibo (pananglitan: 1234 567 890123).'],
    en: ['That doesn’t look like a reference number. 🤔 Type the number at the bottom of the receipt (e.g. 1234 567 890123).'],
  },
  payAskAmount: {
    ceb: ['Salamat! Pila imong gibayad?{balanceLine}'],
    en: ['Thanks! How much did you pay?{balanceLine}'],
  },
  payBadAmount: {
    ceb: ['I-type lang ang kantidad nga numero, pananglitan: 750'],
    en: ['Just type the amount as a number, e.g. 750'],
  },
  payDone: {
    ceb: ['✅ Nadawat na, {name}! Imong bayad nga {amount} (ref {ref}) gi-check na sa among Accounting. Makadawat ka og text ug message diri inig ma-approve. 🙏'],
    en: ['✅ Got it, {name}! Your {amount} payment (ref {ref}) is now with our Accounting. You’ll get a text and a message here once it’s approved. 🙏'],
  },
  payFailed: {
    ceb: ['Pasensya, dili nako ma-record: {detail} 😅 I-pass nako ni sa among staff.'],
    en: ['Sorry, I couldn’t record it: {detail} 😅 I’m passing this to our staff.'],
  },
  payVerified: {
    ceb: ['✅ Na-approve na imong bayad nga {amount}, {name}! Resibo: {receipt}. Salamat! 🙏'],
    en: ['✅ Your {amount} payment is approved, {name}! Receipt: {receipt}. Thank you! 🙏'],
  },
  payRejected: {
    ceb: ['Pasensya, {name} — wala ma-approve imong bayad nga {amount}{detail}. Pwede nimo i-send pag-usab ang saktong resibo diri. 🙏'],
    en: ['Sorry, {name} — your {amount} payment was not approved{detail}. You can send the correct receipt here again. 🙏'],
  },
  app: {
    ceb: ['📲 I-download ang PKC app diri: https://bizoftph.com/download (Android). Didto makita nimo imong bill, bayad, ug report sa problema.\nPero dili kinahanglan ang app para mobayad — pwede ka mobayad diri sa Messenger. I-type lang ang "mobayad". 😊'],
    en: ['📲 Download the PKC app here: https://bizoftph.com/download (Android). It shows your bills, payments and repair reports.\nYou don’t need the app to pay, though — you can pay right here in Messenger. Just type "pay". 😊'],
  },
  verify: {
    ceb: ['Ang mga bayad kay gi-check sa among Accounting. Kung naka-submit na ka, hulat lang gamay — makadawat ka og text kung na-approve na. 🙏', 'Gi-verify pa sa Accounting ang mga bayad. Mag-text mi dayon kung na-approve na. Salamat sa pasensya! 🙏'],
    en: ['Payments are checked by our Accounting team. If you’ve submitted yours, please give it a little time — you’ll get a text once it’s approved. 🙏', 'Accounting verifies each payment by hand. We’ll text you as soon as yours is approved. Thanks for your patience! 🙏'],
  },
  repairNeedLink: {
    ceb: ['Pasensya kaayo sa kasamok! 😔 Para makapadala ko og technician, i-link sa nato imong account. Unsa imong mobile number nga naka-register sa {biz}?'],
    en: ['So sorry about the trouble! 😔 To send a technician, let’s link your account first. What mobile number is registered with {biz}?'],
  },
  repairCreated: {
    ceb: ['Pasensya kaayo sa kasamok, {name}! 😔 Nag-create na ko og repair request ({issue}) ug nakita na ni sa among mga technician. Samtang naghulat, sulayi usa i-restart ang modem (i-off 1 minuto, dayon i-on). Mag-update mi nimo dinhi o pinaagi sa text. 🙏', 'Sorry kaayo ana, {name}. 😔 Na-report na nako ({issue}) — usa sa among technician ang mo-asikaso. Tip: i-unplug sa ang modem og 1 minuto, basin mo-ayo dayon. Mag-text mi kung padulong na ang technician. 🙏'],
    en: ['So sorry about this, {name}! 😔 I’ve created a repair request ({issue}) and our technicians can see it now. While you wait, try restarting your modem (off for 1 minute, then on). We’ll update you here or by text. 🙏', 'Really sorry about that, {name}. 😔 It’s reported ({issue}) and a technician will handle it. Tip: unplug the modem for a minute — sometimes that fixes it right away. We’ll text you when the technician is on the way. 🙏'],
  },
  repairDuplicate: {
    ceb: ['Naa na kay open nga report bahin ani, {name}, ug gi-asikaso na sa among technician. 🙏 Mag-update mi nimo dayon. Kung mas ni-grabe, ingna lang ko.'],
    en: ['You already have an open report for this, {name}, and our technician is on it. 🙏 We’ll update you soon. If it gets worse, just tell me.'],
  },
  human: {
    ceb: ['Sige! I-pass nako ni sa among staff — mo-reply sila diri dayon pag-abot nila. 🙏{hotlineLine}', 'Okay, ipahibalo nako among staff. Hulat lang gamay, mo-reply sila diri. 🙏{hotlineLine}'],
    en: ['Sure! I’m passing this to our staff — they’ll reply here as soon as they can. 🙏{hotlineLine}', 'Okay, I’ve let our staff know. Please wait a moment, they’ll reply here. 🙏{hotlineLine}'],
  },
  hotlineLine: { ceb: [' Kung dinalian, tawag sa {hotline}.'], en: [' If it’s urgent, call {hotline}.'] },
  fallback: {
    ceb: ['Pasensya, wala kaayo ko kasabot. 😅 Makatabang ko sa: bill ug balance, unsaon pagbayad, status sa bayad, problema sa internet, o magpa-install og bag-ong internet. Kung lain, i-pass nako sa among staff.', 'Hmm, dili ko sigurado ana. 🤔 Pwede ko mutabang sa bill, bayad, internet nga problema, o magpa-install — o hulata among staff, mo-reply sila diri.'],
    en: ['Sorry, I didn’t quite get that. 😅 I can help with your bill and balance, how to pay, payment status, internet problems, or a new connection. For anything else, I’ll pass you to our staff.', 'Hmm, I’m not sure about that one. 🤔 I can help with bills, payments, internet problems, or a new connection — or our staff will reply here.'],
  },
  error: {
    ceb: ['Pasensya, naa koy problema karon. 😅 I-pass nako ni sa among staff.'],
    en: ['Sorry, something went wrong on my side. 😅 I’m passing this to our staff.'],
  },
}

function fill(s: string, v: Vars): string {
  return s.replace(/\{(\w+)\}/g, (_, k: string) => {
    const val = (v as Record<string, unknown>)[k]
    return val == null ? '' : String(val)
  })
}

// One reply for `key`, picked at random from its variants. `rnd` is injectable
// so tests are deterministic.
export function say(key: keyof typeof R | string, lang: Lang, v: Vars = {}, rnd: () => number = Math.random): string {
  const set = R[key]
  if (!set) throw new Error(`No reply text for ${key}`)
  const opts = set[lang]
  const vars: Vars & Record<string, unknown> = { ...v, name: v.name ? firstName(v.name) : '' }
  if (key === 'plans') vars.planLine = v.plan ? fill(R.planLine[lang][0], v) : ''
  vars.feeLine = v.fee ? fill(R.feeLine[lang][0], v) : ''
  vars.balanceLine = v.amount ? fill(R.balanceLine[lang][0], v) : ''
  if (key === 'human') vars.hotlineLine = v.hotline ? fill(R.hotlineLine[lang][0], v) : ''
  if (key === 'bill') {
    vars.due = v.due ? fill(R.billDue[lang][0], v) : ''
  }
  const text = fill(opts[Math.floor(rnd() * opts.length) % opts.length], vars as Vars)
  // tidy up after an empty {name}: "Hi !" -> "Hi!", "kasamok, !" -> "kasamok!", "ani, , ug" -> "ani, ug"
  return text
    .replace(/,\s*,/g, ',')
    .replace(/,\s*([!.?])/g, '$1')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/ {2,}/g, ' ')
    .trim()
}

export function disconnectNote(lang: Lang): string {
  return R.billDisconnect[lang][0]
}

// "₱250" or "only ₱250 (promo, regularly ₱1,000)" when a higher regular price is set.
export function feeText(lang: Lang, fee: number | null, regular: number | null): string {
  if (!fee || fee <= 0) return ''
  if (regular && regular > fee) return fill(R.feePromo[lang][0], { fee: peso(fee), regular: peso(regular) })
  return peso(fee)
}

export function firstName(full: string): string {
  const f = full.trim().split(/\s+/)[0] || full
  return f.charAt(0).toUpperCase() + f.slice(1).toLowerCase()
}

export function peso(n: number): string {
  return '₱' + Math.round(n).toLocaleString('en-PH')
}
