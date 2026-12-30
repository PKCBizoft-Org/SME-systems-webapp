// Who may answer a payment check on Telegram, and what the answer means (lib/telegramVerdict.ts).
import fs from 'node:fs'
import ts from 'typescript'
import { t, eq, section, summary } from './kit.mjs'
const src = fs.readFileSync(new URL('../../lib/telegramVerdict.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
const { telegramVerdict, isOurChat } = await import('data:text/javascript,' + encodeURIComponent(js))
section('Telegram payment check')
const cases = {
  Received: ['Received', 'received', 'Received V3F9', 'ok', 'Yes', 'oo', 'Confirmed', 'got it', 'Found', 'nakuha na'],
  NotFound: ['Not found', 'notfound', 'Not received', 'not yet received', "didn't receive", 'didn’t receive', 'wala', 'hindi pa', 'invalid', 'unverified', 'not ok', 'dili pa nadawat'],
  null: ['good morning', 'token', 'checking'],
}
for (const [want, texts] of Object.entries(cases)) for (const text of texts)
  await t(`"${text}" = ${want}`, () => eq(String(telegramVerdict(text)), want, 'verdict'))
await t('only our own group counts', () => {
  eq(isOurChat(-100, '-100'), true, 'ours'); eq(isOurChat(12345, '-100'), false, 'private message'); eq(isOurChat(undefined, '-100'), false, 'no chat'); eq(isOurChat(-100, ''), false, 'not set up')
})
summary()
