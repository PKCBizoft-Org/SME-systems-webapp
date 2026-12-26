// One customer login with several lines (PLDT model): each line is a clients row that
// shares the login; customer functions pick a line, staff add and link lines.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
// Columns and tables newer than the replica that these functions touch.
await db.exec(`
  alter table public.clients add column if not exists referred_by_staff_id uuid, add column if not exists address text;
  create table if not exists public.staff_referral_rewards (id uuid primary key default gen_random_uuid(), tenant_id uuid, staff_user_id uuid, client_id uuid, amount numeric);
`)
await applyMigrations(db, [
  '20261009220000_bill_payments.sql',
  '20261010110000_cancel_bill_payment.sql',
  '20261025090000_pay_all_bills_one_receipt.sql',
  '20261025140000_payment_group_server_only.sql',
  '20261203170000_claim_existing_client.sql',
  '20261206150000_multi_line_accounts.sql',
  '20261015110000_referral_rules.sql',
  '20261206120000_admin_manual_referrer.sql',
  '20261206130000_admin_referrer_no_self.sql',
  '20261206151000_multi_line_staff.sql',
  '20261206170000_multi_line_followups.sql',
  '20261206200000_claim_keeps_signup_address.sql',
  '20261226140000_claim_moves_signup_history.sql',
])
await seed(db)

const ADMIN = 'b0000000-0000-0000-0000-0000000000aa'
const TECH = 'b0000000-0000-0000-0000-0000000000bb'
const C4 = 'd0000000-0000-0000-0000-000000000004' // u1's second line
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test'), ('${TECH}', 'tech@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${ID.tenant}', 'admin'), ('${TECH}', '${ID.tenant}', 'technician');
  insert into public.clients (id, tenant_id, customer_name, plan_name, account_status, installation_status, install_date, user_id, mobile_number, billing_day, account_holder_id, line_label, area)
  values ('${C4}', '${ID.tenant}', 'Active Customer', 'G1_P1000', 'Active', 'Installed', current_date - 10, '${ID.u1}', '09170000001', 15, '${ID.c1}', 'Store', 'Purok 2');
`)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const asOne = async (user, sql, params) => (await as(user, sql, params)).rows[0]

section('1. My lines')
await t('my_lines lists both lines, holder first', async () => {
  const rows = (await as(ID.u1, `select * from public.my_lines()`)).rows
  eq(rows.map((r) => r.id).join(','), [ID.c1, C4].join(','))
  eq(rows[0].is_holder, true, 'holder flag')
  eq(rows[1].label, 'Store', 'label')
})
await t('a single-line customer has one line', async () => {
  eq((await as(ID.u3, `select * from public.my_lines()`)).rows.length, 1)
})
await t('old callers get the holder line', async () => {
  eq((await asOne(ID.u1, `select (public.my_line()).id id`)).id, ID.c1)
})
await t('p_client picks the line', async () => {
  eq((await asOne(ID.u1, `select (public.my_line($1)).id id`, [C4])).id, C4)
  eq((await asOne(ID.u1, `select public.is_my_line($1) ok`, [C4])).ok, true)
})
await t("cannot act on another customer's line", async () => {
  await rejects(() => as(ID.u1, `select public.my_line($1)`, [ID.c3]), /not on your account/)
  eq((await asOne(ID.u1, `select public.is_my_line($1) ok`, [ID.c3])).ok, false)
})
await t('default line prefers an installed line', async () => {
  await db.exec(`update public.clients set installation_status = 'Terminated' where id = '${ID.c1}'`)
  eq((await asOne(ID.u1, `select (public.my_line()).id id`)).id, C4)
  await db.exec(`update public.clients set installation_status = 'Installed' where id = '${ID.c1}'`)
})
await t('referrals stay on the main line when it is terminated', async () => {
  await db.exec(`update public.clients set installation_status = 'Terminated' where id = '${ID.c1}'`)
  eq((await asOne(ID.u1, `select (public.my_main_line()).id id`)).id, ID.c1)
  const rows = (await as(ID.u1, `select * from public.my_lines()`)).rows
  eq(rows[0].id, C4, 'service line first')
  eq(rows.find((r) => r.is_holder).id, ID.c1, 'main line flagged')
  await db.exec(`update public.clients set installation_status = 'Installed' where id = '${ID.c1}'`)
})
await t('set_my_location_pin with p_client updates only that line', async () => {
  await as(ID.u1, `select public.set_my_location_pin(7.25, 125.84, $1)`, [C4])
  eq((await one(`select latitude from public.clients where id = $1`, [C4])).latitude, 7.25)
  eq((await one(`select latitude from public.clients where id = $1`, [ID.c1])).latitude, null)
})

section('2. Referral reward once per customer')
await t('2nd line earns no extra referral reward', async () => {
  eq((await one(`select public.customer_already_rewarded($1) r`, [C4])).r, false)
  const ref = await one(`insert into public.referrals (referrer_client_id, referred_client_id, referral_code, status) values ($1, $2, 'X', 'Successful') returning id`, [ID.c3, ID.c1])
  await db.query(`insert into public.referral_rewards (referral_id, referrer_client_id, amount, status) values ($1, $2, 250, 'Eligible')`, [ref.id, ID.c3])
  eq((await one(`select public.customer_already_rewarded($1) r`, [C4])).r, true)
  eq((await one(`select public.customer_already_rewarded($1) r`, [ID.c1])).r, false, 'the rewarded line itself')
})

section('3. Staff add and link lines')
let added
await t('admin adds a line that copies the customer', async () => {
  added = (await one(`select public.admin_add_line_as($1, $2, 'House 2', 'Purok 5', 'Near chapel', 'G1_P750', 1) r`, [ADMIN, ID.c1])).r
  const c = await one(`select * from public.clients where id = $1`, [added.id])
  eq(c.user_id, ID.u1, 'login'); eq(c.customer_name, 'Active Customer', 'name'); eq(c.mobile_number, '09170000001', 'mobile')
  eq(c.account_holder_id, ID.c1, 'holder'); eq(c.installation_status, 'For installation', 'status'); eq(c.line_label, 'House 2', 'label')
  ok(/^PKC-|.+/.test(added.account_id), 'account id returned')
})
await t('adding a line to a 2nd line points to the same holder', async () => {
  const r = (await one(`select public.admin_add_line_as($1, $2, null, 'Purok 6', null, 'G1_P750', 15) r`, [ADMIN, C4])).r
  eq((await one(`select account_holder_id h from public.clients where id = $1`, [r.id])).h, ID.c1)
})
await t('technician cannot add a line', async () => {
  await rejects(() => db.query(`select public.admin_add_line_as($1, $2, null, null, null, 'G1_P750', 1)`, [TECH, ID.c1]), /admin/i)
})
const L1 = 'd0000000-0000-0000-0000-000000000011'
const L2 = 'd0000000-0000-0000-0000-000000000012'
await t('link two unclaimed records then claim copies the login', async () => {
  await db.exec(`insert into public.clients (id, tenant_id, customer_name, mobile_number, installation_status) values
    ('${L1}', '${ID.tenant}', 'Juan Dela Cruz 1', '09171111111', 'Installed'), ('${L2}', '${ID.tenant}', 'Juan Dela Cruz 2', '09171111111', 'Installed')`)
  await db.query(`select public.admin_link_line_as($1, $2, $3)`, [ADMIN, L2, L1])
  eq((await one(`select account_holder_id h from public.clients where id = $1`, [L2])).h, L1)
  await db.exec(`update public.clients set user_id = '${ID.u2}' where id = '${L1}'`) // holder claimed
  await db.query(`select public.admin_link_line_as($1, $2, $3)`, [ADMIN, L2, L1]) // re-link copies the login
  eq((await one(`select user_id u from public.clients where id = $1`, [L2])).u, ID.u2)
})
await t('cannot link two different logins', async () => {
  await rejects(() => db.query(`select public.admin_link_line_as($1, $2, $3)`, [ADMIN, ID.c3, ID.c1]), /two different logins/)
})
await t('unlink keeps a line that signed up itself', async () => {
  await db.query(`select public.admin_unlink_line_as($1, $2)`, [ADMIN, C4])
  const c = await one(`select account_holder_id h, user_id u from public.clients where id = $1`, [C4])
  eq(c.h, null, 'holder cleared'); eq(c.u, ID.u1, 'own login kept')
  await db.exec(`update public.clients set account_holder_id = '${ID.c1}' where id = '${C4}'`)
})

await t('unlink takes the login away from a line that got it from the customer', async () => {
  await db.query(`select public.admin_unlink_line_as($1, $2)`, [ADMIN, added.id])
  eq((await one(`select user_id u from public.clients where id = $1`, [added.id])).u, null)
})
await t('cannot use the referral code of your own other line', async () => {
  await db.exec(`delete from public.referral_rewards; delete from public.referrals;
    update public.clients set installation_status = 'For installation', referred_by_client_id = null, referred_by_staff_id = null where id in ('${ID.c1}', '${C4}')`)
  const code = (await one(`select referral_code from public.clients where id = $1`, [C4])).referral_code
  await rejects(() => as(ID.u1, `select public.set_my_referrer($1)`, [code]), /own referral code/)
  await db.exec(`update public.clients set installation_status = 'Installed' where id in ('${ID.c1}', '${C4}')`)
})
await t('no reward when the referrer is the same customer', async () => {
  eq((await one(`select public.same_customer($1, $2) s`, [C4, ID.c1])).s, true)
  eq((await one(`select public.same_customer($1, $2) s`, [ID.c3, ID.c1])).s, false)
})

await t('unlinking a wrongly linked customer takes their login off the other group', async () => {
  const H = 'd0000000-0000-0000-0000-000000000031'
  const L = 'd0000000-0000-0000-0000-000000000032'
  await db.exec(`insert into public.clients (id, tenant_id, customer_name, installation_status) values ('${H}', '${ID.tenant}', 'Holder No Login', 'Installed');
    insert into public.clients (id, tenant_id, customer_name, installation_status, user_id) values ('${L}', '${ID.tenant}', 'Own Login', 'Installed', '${ID.u3}')`)
  await db.query(`select public.admin_link_line_as($1, $2, $3)`, [ADMIN, L, H])
  eq((await one(`select user_id u from public.clients where id = $1`, [H])).u, ID.u3, 'holder got the login')
  await db.query(`select public.admin_unlink_line_as($1, $2)`, [ADMIN, L])
  eq((await one(`select user_id u from public.clients where id = $1`, [H])).u, null, 'holder login removed')
  eq((await one(`select user_id u from public.clients where id = $1`, [L])).u, ID.u3, 'own login kept')
})
await t('a line cannot be linked under its own child', async () => {
  await rejects(() => db.query(`select public.admin_link_line_as($1, $2, $3)`, [ADMIN, ID.c1, C4]), /another customer/)
})

section('4. Linking by number takes every line')
await t('one code links all records of the customer under the first', async () => {
  const U9 = 'c0000000-0000-0000-0000-000000000009'
  const A = 'd0000000-0000-0000-0000-000000000021'
  const B = 'd0000000-0000-0000-0000-000000000022'
  await db.exec(`insert into auth.users (id, email) values ('${U9}', 'u9@pkc.test');
    insert into public.clients (id, tenant_id, customer_name, mobile_number, installation_status) values
      ('${A}', '${ID.tenant}', 'Pedro Santos 1', '09172222222', 'Installed'), ('${B}', '${ID.tenant}', 'Pedro Santos 2', '09172222222', 'Installed')`)
  await db.query(`select public.claim_client_lines($1, $2)`, [U9, [A, B]])
  const rows = await q(`select id, user_id, account_holder_id from public.clients where id in ($1, $2) order by id`, [A, B])
  eq(rows.map((r) => r.user_id).join(','), `${U9},${U9}`, 'both have the login')
  eq(rows[1].account_holder_id, A, 'second under the first')
})
await t('a line taken by number loses the login when unlinked', async () => {
  await db.query(`select public.admin_unlink_line_as($1, $2)`, [ADMIN, 'd0000000-0000-0000-0000-000000000022'])
  eq((await one(`select user_id u from public.clients where id = $1`, ['d0000000-0000-0000-0000-000000000022'])).u, null)
})
await t('a record that already has a login is never taken', async () => {
  await rejects(() => db.query(`select public.claim_client_lines($1, $2)`, ['c0000000-0000-0000-0000-000000000009', [ID.c3]]), /already linked/)
})

section('5. Pushes name the line')
await t('a multi-line customer gets the line name, others nothing', async () => {
  eq((await one(`select public.line_push_suffix($1) s`, [C4])).s, ' (Store line)')
  eq((await one(`select public.line_push_suffix($1) s`, ['d0000000-0000-0000-0000-000000000031'])).s, '')
})

section('6. Follow-ups')
await t('a push for several lines names each line once', async () => {
  eq((await one(`select public.push_lines_prefix($1::uuid[]) s`, [[C4, ID.c1]])).s, 'PKC-00001 line, Store line: ')
  eq((await one(`select public.push_lines_prefix($1::uuid[]) s`, [['d0000000-0000-0000-0000-000000000031']])).s, '')
})
await t('admin cannot set the customer own other line as referrer', async () => {
  await db.exec(`delete from public.referral_rewards; delete from public.referrals; update public.clients set referred_by_client_id = null where id = '${C4}'`)
  const code = (await one(`select referral_code from public.clients where id = $1`, [ID.c1])).referral_code
  await rejects(() => as(ADMIN, `select public.admin_set_referrer($1, $2)`, [C4, code]), /own referrer/)
})
await t('an added line does not copy the referrer', async () => {
  await db.exec(`update public.clients set referred_by_client_id = '${ID.c3}' where id = '${ID.c1}'`)
  const r = (await one(`select public.admin_add_line_as($1, $2, 'Shop', null, null, 'G1_P750', 1) r`, [ADMIN, ID.c1])).r
  eq((await one(`select referred_by_client_id x from public.clients where id = $1`, [r.id])).x, null)
  await db.exec(`update public.clients set referred_by_client_id = null where id = '${ID.c1}'`)
})
await t('cannot link when any line of the group has another login', async () => {
  const H = 'd0000000-0000-0000-0000-000000000041', K = 'd0000000-0000-0000-0000-000000000042', N = 'd0000000-0000-0000-0000-000000000043'
  await db.exec(`insert into public.clients (id, tenant_id, customer_name, installation_status) values ('${H}', '${ID.tenant}', 'G Holder', 'Installed');
    insert into public.clients (id, tenant_id, customer_name, installation_status, user_id, account_holder_id) values ('${K}', '${ID.tenant}', 'G Child', 'Installed', '${ID.u2}', '${H}');
    insert into public.clients (id, tenant_id, customer_name, installation_status, user_id) values ('${N}', '${ID.tenant}', 'Other', 'Installed', '${ID.u3}')`)
  await rejects(() => db.query(`select public.admin_link_line_as($1, $2, $3)`, [ADMIN, N, H]), /two different logins/)
})
await t('claim by number keeps lines under the real holder but never takes a record with another number', async () => {
  const U8 = 'c0000000-0000-0000-0000-000000000008'
  const R = 'd0000000-0000-0000-0000-000000000051', X = 'd0000000-0000-0000-0000-000000000052', Y = 'd0000000-0000-0000-0000-000000000053'
  await db.exec(`insert into auth.users (id, email) values ('${U8}', 'u8@pkc.test');
    insert into public.clients (id, tenant_id, customer_name, mobile_number, installation_status) values ('${R}', '${ID.tenant}', 'Rosa Lim', '09990000000', 'Installed');
    insert into public.clients (id, tenant_id, customer_name, mobile_number, installation_status, account_holder_id) values
      ('${X}', '${ID.tenant}', 'Rosa Lim 2', '09173333333', 'Installed', '${R}'), ('${Y}', '${ID.tenant}', 'Rosa Lim 3', '09173333333', 'Installed', '${R}')`)
  await db.query(`select public.claim_client_lines($1, $2)`, [U8, [X, Y]])
  const rows = await q(`select id, user_id u, account_holder_id h from public.clients where id in ($1, $2, $3) order by id`, [R, X, Y])
  eq(rows.map((r) => r.u ?? '-').join(','), `-,${U8},${U8}`, 'only the verified records get the login')
  eq(rows.map((r) => r.h ?? '-').join(','), `-,${R},${R}`, 'all under the real holder')
})

section('7. Linking keeps what the customer typed at sign-up')
await t('the sign-up address fills the empty address of the imported record', async () => {
  const U7 = 'c0000000-0000-0000-0000-000000000007'
  const APP = 'd0000000-0000-0000-0000-000000000091', REAL = 'd0000000-0000-0000-0000-000000000092'
  await db.exec(`insert into auth.users (id, email) values ('${U7}', 'u7@pkc.test');
    insert into public.clients (id, tenant_id, customer_name, installation_status, user_id, area, address, gender) values
      ('${APP}', '${ID.tenant}', 'Ana Reyes', 'Pending', '${U7}', 'Purok 3, Brgy Sample, Tagum City', 'Near the chapel', 'Female');
    insert into public.clients (id, tenant_id, customer_name, installation_status, area, address) values
      ('${REAL}', '${ID.tenant}', 'Ana Reyes', 'Installed', null, 'Typed by staff')`)
  await db.query(`select public.claim_client_account($1, $2)`, [U7, REAL])
  const c = await one(`select user_id, area, address, gender from public.clients where id = $1`, [REAL])
  eq(c.user_id, U7, 'login moved')
  eq(c.area, 'Purok 3, Brgy Sample, Tagum City', 'empty area filled from sign-up')
  eq(c.address, 'Typed by staff', 'staff address kept')
  eq(c.gender, 'Female', 'gender filled')
  eq((await one(`select count(*)::int n from public.clients where id = $1`, [APP])).n, 0, 'sign-up record removed')
})

section('8. Linking keeps the sign-up record history (it used to fail on the audit log)')
await t('history moves to the real record and the pin fills an empty one', async () => {
  const U6 = 'c0000000-0000-0000-0000-000000000006'
  const APP = 'd0000000-0000-0000-0000-000000000081', REAL = 'd0000000-0000-0000-0000-000000000082'
  await db.exec(`insert into auth.users (id, email) values ('${U6}', 'u6@pkc.test');
    insert into public.clients (id, tenant_id, customer_name, installation_status, user_id, latitude, longitude) values
      ('${APP}', '${ID.tenant}', 'Lyn Tan', 'Pending', '${U6}', 7.45, 125.81);
    insert into public.clients (id, tenant_id, customer_name, installation_status) values
      ('${REAL}', '${ID.tenant}', 'Lyn Tan', 'Installed');
    insert into public.audit_log (id, tenant_id, client_id, changed_by_email, field_name, old_value, new_value) values
      (900001, '${ID.tenant}', '${APP}', 'u6@pkc.test', 'latitude / longitude', null, '7.45, 125.81')`)
  await db.query(`select public.claim_client_lines($1, $2)`, [U6, [REAL]])
  const c = await one(`select user_id, latitude, longitude from public.clients where id = $1`, [REAL])
  eq(c.user_id, U6, 'login moved')
  eq(`${c.latitude},${c.longitude}`, '7.45,125.81', 'empty pin filled from sign-up')
  eq((await one(`select client_id from public.audit_log where id = 900001`)).client_id, REAL, 'history kept on the real record')
  eq((await one(`select count(*)::int n from public.clients where id = $1`, [APP])).n, 0, 'sign-up record removed')
})
await t('a pin staff already set is kept', async () => {
  const U5 = 'c0000000-0000-0000-0000-000000000005'
  const APP = 'd0000000-0000-0000-0000-000000000071', REAL = 'd0000000-0000-0000-0000-000000000072'
  await db.exec(`insert into auth.users (id, email) values ('${U5}', 'u5@pkc.test');
    insert into public.clients (id, tenant_id, customer_name, installation_status, user_id, latitude, longitude) values
      ('${APP}', '${ID.tenant}', 'Ben Cruz', 'Pending', '${U5}', 7.45, 125.81);
    insert into public.clients (id, tenant_id, customer_name, installation_status, latitude, longitude) values
      ('${REAL}', '${ID.tenant}', 'Ben Cruz', 'Installed', 7.1, 125.6)`)
  await db.query(`select public.claim_client_lines($1, $2)`, [U5, [REAL]])
  const c = await one(`select latitude, longitude from public.clients where id = $1`, [REAL])
  eq(`${c.latitude},${c.longitude}`, '7.1,125.6', 'staff pin kept')
})

summary()
