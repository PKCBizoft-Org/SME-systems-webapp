// Every edit of a customer's details reaches the Activity history, written by the database itself.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, section, summary } from './kit.mjs'

const { db } = await createDb()
await applyMigrations(db, ['20261224130000_customer_edit_history.sql'])
await seed(db)

const ADMIN = 'e0000000-0000-0000-0000-000000000021'
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${ID.tenant}', 'admin');
  delete from public.audit_log;
`)

// What happened to the history while fn ran, oldest first.
async function added(fn) {
  const last = (await db.query('select coalesce(max(id), 0) n from public.audit_log')).rows[0].n
  await fn()
  return (await db.query('select * from public.audit_log where id > $1 order by id', [last])).rows
}
const save = (user, set, params = [], client = ID.c1) =>
  asUser(db, user, () => db.query(`update public.clients set ${set} where id = '${client}'`, params))

section('1. An admin edits a customer on the page')
for (const [field, value] of [
  ['customer_name', 'Renamed Customer'], ['mobile_number', '09179999999'], ['area', 'Magugpo'], ['address', 'Purok 1'],
  ['install_date', '2026-12-01'], ['plan_name', 'G1_P1000'], ['pppoe_name', 'renamed-customer'], ['technicians', 'Juan'],
  ['map_location', 'near the chapel'], ['account_id', 'PKC-90001'],
]) {
  await t(`${field}: who, the old value and the new value are kept`, async () => {
    const before = (await db.query(`select ${field}::text v from public.clients where id = $1`, [ID.c1])).rows[0].v
    const rows = await added(() => save(ADMIN, `${field} = $1`, [value]))
    eq(rows.length, 1, 'history rows')
    eq([rows[0].field_name, rows[0].old_value, rows[0].new_value, rows[0].changed_by_email, rows[0].client_id, rows[0].tenant_id].join(' | '),
      [field, before, value, 'admin@pkc.test', ID.c1, ID.tenant].join(' | '))
  })
}
await t('emptying a field is kept too', async () => {
  const rows = await added(() => save(ADMIN, 'area = null'))
  eq(rows.map((r) => `${r.field_name}: ${r.old_value} > ${r.new_value}`).join(), 'area: Magugpo > null')
})
await t('saving the same value again adds nothing', async () => eq((await added(() => save(ADMIN, `address = 'Purok 1'`))).length, 0))
await t('two details in one save are two rows', async () => {
  const rows = await added(() => save(ADMIN, `area = 'Apokon', address = 'Purok 2'`))
  eq(rows.map((r) => r.field_name).sort().join(), 'address,area')
})
await t('moving the map pin is one row', async () => {
  const rows = await added(() => save(ADMIN, 'latitude = 7.44, longitude = 125.8'))
  eq(rows.map((r) => `${r.field_name}: ${r.old_value} > ${r.new_value}`).join(), 'latitude / longitude: —, — > 7.44, 125.8')
})

section('2. Status changes are recorded as before')
await t('by a person: once, with their email', async () => {
  const rows = await added(() => save(ADMIN, `account_status = 'Suspended'`))
  eq(rows.map((r) => `${r.field_name}: ${r.old_value} > ${r.new_value} by ${r.changed_by_email}`).join(), 'account_status: Active > Suspended by admin@pkc.test')
})
await t('by the system: once, as Unknown', async () => {
  const rows = await added(() => db.query(`update public.clients set account_status = 'Active', installation_status = 'Pending' where id = $1`, [ID.c1]))
  eq(rows.map((r) => `${r.field_name} by ${r.changed_by_email}`).sort().join(), 'account_status by Unknown,installation_status by Unknown')
})
await t('details changed by the system are left to the function that changed them', async () => {
  eq((await added(() => db.query(`update public.clients set mobile_number = '09170000009', latitude = 7.5 where id = $1`, [ID.c1]))).length, 0)
})

section('3. Who can write and read the history')
await t('a customer who changes their own number is named', async () => {
  const rows = await added(() => save(ID.u3, `mobile_number = '09178888888'`, [], ID.c3))
  eq(rows.map((r) => `${r.field_name} by ${r.changed_by_email}`).join(), 'mobile_number by u3@pkc.test')
})
await t('nobody can write a history row from the browser (this is why the page never could)', () =>
  rejects(() => asUser(db, ADMIN, () => db.query(`insert into public.audit_log (client_id, tenant_id, field_name) values ('${ID.c1}', '${ID.tenant}', 'made_up')`)), /row-level security/))
await t('nor change or erase one', async () => {
  const count = async () => (await db.query(`select count(*)::int n from public.audit_log where new_value is distinct from 'forged'`)).rows[0].n
  const before = await count()
  await asUser(db, ADMIN, () => db.query(`update public.audit_log set new_value = 'forged'`))
  await asUser(db, ADMIN, () => db.query('delete from public.audit_log'))
  eq(await count(), before)
})
await t('staff of another business see none of it', async () => {
  const seen = (user) => asUser(db, user, () => db.query('select count(*)::int n from public.audit_log')).then((r) => r.rows[0].n)
  eq(await seen(ID.acc2), 0)
  eq((await seen(ADMIN)) > 10, true)
})

summary()
