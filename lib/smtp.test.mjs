// node --test lib/smtp.test.mjs
// Runs the real sender against small mail servers on this computer: a working one, one that refuses
// the login, one that never answers, and a port where nothing listens.
import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { registerHooks } from 'node:module'

// The site's own "@/lib/..." imports, for plain Node.
registerHooks({
  resolve: (name, context, next) =>
    next(name.startsWith('@/') ? new URL(`../${name.slice(2)}.ts`, import.meta.url).href : name, context),
})
mock.method(console, 'error', () => {})

const servers = []
after(() => servers.forEach((server) => server.close()))

// kind: 'ok' | 'bad-login' | 'bad-address' | 'silent'
async function mailServer(kind) {
  const inbox = []
  const stats = { connections: 0 }
  const server = net.createServer((socket) => {
    stats.connections += 1
    socket.on('error', () => {})
    if (kind === 'silent') return
    let from = ''
    let data = null
    let rest = ''
    socket.write('220 test ESMTP\r\n')
    socket.on('data', (chunk) => {
      rest += chunk
      let end
      while ((end = rest.indexOf('\r\n')) >= 0) {
        const line = rest.slice(0, end)
        rest = rest.slice(end + 2)
        if (data !== null) {
          if (line === '.') {
            inbox.push({ from, data })
            data = null
            socket.write('250 taken\r\n')
          } else data += `${line}\n`
        } else if (/^EHLO/i.test(line)) socket.write('250-test\r\n250 AUTH PLAIN\r\n')
        else if (/^AUTH/i.test(line)) socket.write(kind === 'bad-login' ? '535 login refused\r\n' : '235 welcome\r\n')
        else if (/^MAIL FROM/i.test(line)) {
          from = line.match(/<(.*?)>/)[1]
          socket.write('250 ok\r\n')
        } else if (/^RCPT TO/i.test(line)) socket.write(kind === 'bad-address' ? '550 no such person\r\n' : '250 ok\r\n')
        else if (/^DATA/i.test(line)) {
          data = ''
          socket.write('354 go on\r\n')
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return { port: server.address().port, inbox, stats, server }
}

let copies = 0
// A fresh copy of the sender each time, so one test's outage is not remembered by the next.
async function sender({ main, backup }) {
  for (const name of Object.keys(process.env)) if (name.startsWith('SMTP_')) delete process.env[name]
  if (main) {
    Object.assign(process.env, {
      SMTP_HOST: '127.0.0.1', SMTP_PORT: String(main), SMTP_USER: 'main-login', SMTP_PASS: 'x', SMTP_FROM: 'Main <main@test.local>',
    })
  }
  if (backup) {
    Object.assign(process.env, {
      SMTP_BACKUP_HOST: '127.0.0.1', SMTP_BACKUP_PORT: String(backup), SMTP_BACKUP_USER: 'backup@test.local', SMTP_BACKUP_PASS: 'y',
    })
  }
  return import(`./smtp.ts?copy=${copies++}`)
}

const mail = (subject = '123456 is your code') => ({ to: 'staff@test.local', subject, text: '123456', html: '<b>123456</b>' })

async function closedPort() {
  const { port, server } = await mailServer('ok')
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('the main sender takes the email; the backup is left alone', async () => {
  const main = await mailServer('ok')
  const backup = await mailServer('ok')
  const { sendMail, smtpConfigured } = await sender({ main: main.port, backup: backup.port })
  assert.equal(smtpConfigured(), true)
  await sendMail(mail())
  assert.equal(main.inbox.length, 1)
  assert.equal(main.inbox[0].from, 'main@test.local')
  assert.equal(backup.stats.connections, 0)
})

test('the main server is down: the same email goes out through the backup, from the backup address', async () => {
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: await closedPort(), backup: backup.port })
  await sendMail(mail())
  assert.equal(backup.inbox.length, 1)
  assert.equal(backup.inbox[0].from, 'backup@test.local')
  assert.match(backup.inbox[0].data, /^To: staff@test\.local$/m)
  assert.match(backup.inbox[0].data, /^Subject: 123456 is your code$/m)
  assert.match(backup.inbox[0].data, /<b>123456<\/b>/)
})

test('the main server refuses the login: the backup sends it', async () => {
  const main = await mailServer('bad-login')
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: main.port, backup: backup.port })
  await sendMail(mail())
  assert.equal(main.inbox.length, 0)
  assert.equal(backup.inbox.length, 1)
})

test('the main server hangs: the backup sends it after about 10 seconds, and later emails do not wait', async () => {
  const main = await mailServer('silent')
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: main.port, backup: backup.port })
  let started = Date.now()
  await sendMail(mail('first'))
  const firstTook = Date.now() - started
  assert.ok(firstTook > 8_000 && firstTook < 14_000, `the first email took ${firstTook} ms`)
  started = Date.now()
  await sendMail(mail('second'))
  assert.ok(Date.now() - started < 2_000, 'the second email waited')
  assert.equal(main.stats.connections, 1)
  assert.equal(backup.inbox.length, 2)
})

test('the main sender is used again five minutes after a failure', async () => {
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: await closedPort(), backup: backup.port })
  await sendMail(mail('during the outage'))
  const main = await mailServer('ok')
  process.env.SMTP_PORT = String(main.port)
  await sendMail(mail('still resting'))
  assert.equal(main.inbox.length, 0)
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 5 * 60_000 + 1_000 })
  try {
    await sendMail(mail('main again'))
  } finally {
    mock.timers.reset()
  }
  assert.equal(main.inbox.length, 1)
  assert.equal(backup.inbox.length, 2)
})

test('the backup fails while the main sender rests: the main one still gets a try', async () => {
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: await closedPort(), backup: backup.port })
  await sendMail(mail('during the outage'))
  const main = await mailServer('ok')
  process.env.SMTP_PORT = String(main.port)
  process.env.SMTP_BACKUP_PORT = String(await closedPort())
  await sendMail(mail('backup is down now'))
  assert.equal(main.inbox.length, 1)
})

test('one refused address is not an outage: it fails, and the main sender stays in use', async () => {
  const main = await mailServer('bad-address')
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: main.port, backup: backup.port })
  await assert.rejects(sendMail(mail()), { code: 'EENVELOPE' })
  await assert.rejects(sendMail(mail()), { code: 'EENVELOPE' })
  assert.equal(main.stats.connections, 2)
  assert.equal(backup.stats.connections, 0)
})

test('both servers are down: the caller is told', async () => {
  const { sendMail } = await sender({ main: await closedPort(), backup: await closedPort() })
  await assert.rejects(sendMail(mail()))
})

test('no backup set: works as before, and an outage is reported every time', async () => {
  const { sendMail } = await sender({ main: await closedPort() })
  await assert.rejects(sendMail(mail()))
  const main = await mailServer('ok')
  process.env.SMTP_PORT = String(main.port)
  await sendMail(mail())
  assert.equal(main.inbox.length, 1)
})

test('a code asked for again goes out through the backup, even while the main sender works', async () => {
  const main = await mailServer('ok')
  const backup = await mailServer('ok')
  const { sendMail } = await sender({ main: main.port, backup: backup.port })
  await sendMail(mail('first'))
  await sendMail(mail('again'), { backupFirst: true })
  await sendMail(mail('someone else'))
  assert.equal(main.inbox.length, 2)
  assert.equal(backup.inbox.length, 1)
  assert.match(backup.inbox[0].data, /^Subject: again$/m)
})

test('a code asked for again still goes out when the backup is down or not set', async () => {
  const main = await mailServer('ok')
  let copy = await sender({ main: main.port, backup: await closedPort() })
  await copy.sendMail(mail(), { backupFirst: true })
  copy = await sender({ main: main.port })
  await copy.sendMail(mail(), { backupFirst: true })
  assert.equal(main.inbox.length, 2)
})

test('the daily check: silent when the backup works, and it sends no email', async () => {
  const backup = await mailServer('ok')
  const { backupProblem } = await sender({ backup: backup.port })
  assert.equal(await backupProblem(), null)
  assert.equal(backup.stats.connections, 1)
  assert.equal(backup.inbox.length, 0)
})

test('the daily check names a backup that is missing, refuses the login, or is down', async () => {
  const main = await mailServer('ok')
  assert.match(await (await sender({ main: main.port })).backupProblem(), /no backup email sender.*SMTP_BACKUP_USER/)
  const refuses = await mailServer('bad-login')
  assert.match(await (await sender({ backup: refuses.port })).backupProblem(), /does not work: .*535 login refused/)
  assert.match(await (await sender({ backup: await closedPort() })).backupProblem(), /does not work: .*ECONNREFUSED/)
})

test('nothing set: says so', async () => {
  const { sendMail, smtpConfigured } = await sender({})
  assert.equal(smtpConfigured(), false)
  await assert.rejects(sendMail(mail()), /No mail sender is set up/)
})
