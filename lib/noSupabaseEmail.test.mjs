import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

// Supabase has no mail server set for this project. What it sends by itself only reaches our own team,
// so a customer never gets it: from Dec 22 to 24, 2026 nobody could sign up on the website because of that.
// Every email has to go through lib/mailer.ts, which also has the backup sender.
const ASKS_SUPABASE_TO_SEND =
  /\.auth\s*\.\s*(signUp|resend|resetPasswordForEmail|signInWithOtp)\s*\(|\binviteUserByEmail\s*\(/

test('no page or route relies on an email sent by Supabase', () => {
  const root = new URL('../', import.meta.url)
  const files = ['app', 'lib'].flatMap(dir =>
    readdirSync(new URL(dir, root), { recursive: true })
      .map(name => `${dir}/${name.replaceAll('\\', '/')}`)
      .filter(name => /\.tsx?$/.test(name)))
  assert.ok(files.includes('app/login/SignUp/page.tsx'), 'the sign-up page was looked at')
  assert.deepEqual(files.filter(name => ASKS_SUPABASE_TO_SEND.test(readFileSync(new URL(name, root), 'utf8'))), [])
})
