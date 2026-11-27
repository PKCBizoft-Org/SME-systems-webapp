// More than one business: referrals stay inside one business, use that business's
// reward and fee, and a new customer joins the business they chose (or their referrer's).
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
// The 2026-10-09 snapshot predates these two tables; create_customer_client needs them.
await db.exec(`
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261103160000_referral_both_active.sql',
  '20261128100000_multi_business_referrals.sql',
])
await seed(db)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const rewards = async () => (await q(`select amount from public.referral_rewards order by created_at`)).map((r) => Number(r.amount))
const reset = () => db.exec(`delete from public.referral_rewards; delete from public.referrals;`)

// c2 becomes an installed customer on a plan with a confirmed plan payment.
async function qualify(clientId, userId, tenant = ID.tenant, plan = 'G1_P750') {
  await db.query(`update public.clients set plan_name = $2, installation_status = 'Installed', tenant_id = $3 where id = $1`, [clientId, plan, tenant])
  const req = await one(`insert into public.service_requests (user_id, client_id, request_type, requested_plan, status) values ($1, $2, 'plan_change', $3, 'Completed') returning id`, [userId, clientId, plan])
  await db.query(`insert into public.payment_submissions (client_id, user_id, service_request_id, amount_claimed, payment_method, status) values ($1, $2, $3, 750, 'GCash', 'Verified')`, [clientId, userId, req.id])
}

await db.exec(`
  update public.tenants set slug = 'pkc', listed = true where id = '${ID.tenant}';
  update public.tenants set slug = 'other-isp', listed = true where id = '${ID.tenant2}';
  insert into public.internet_plans (tenant_id, plan_name, price, speed, active) values ('${ID.tenant2}', 'B_P900', 900, '900 Mbps', true);
  update public.clients set referred_by_client_id = '${ID.c1}' where id = '${ID.c2}';
`)
await qualify(ID.c2, ID.u2)

section('1. Each business has its own referral settings')
await t('defaults are PHP 250 reward, PHP 5 fee, referrals on', async () => {
  const b = await one(`select referral_enabled, referral_reward, referral_fee from public.tenants where id = $1`, [ID.tenant2])
  eq(b.referral_enabled, true); eq(Number(b.referral_reward), 250); eq(Number(b.referral_fee), 5)
})
await t('the reward uses the business amount', async () => {
  await db.exec(`update public.tenants set referral_reward = 300 where id = '${ID.tenant}'`)
  await db.query(`select public.award_referral($1)`, [ID.c2])
  eq((await rewards()).join(','), '300')
  eq(Number((await one(`select bonus_amount from public.referrals`)).bonus_amount), 300)
})
await t('no reward when the business turned referrals off', async () => {
  await reset()
  await db.exec(`update public.tenants set referral_enabled = false where id = '${ID.tenant}'`)
  await db.query(`select public.award_referral($1)`, [ID.c2])
  eq((await rewards()).length, 0)
  await db.exec(`update public.tenants set referral_enabled = true, referral_reward = 250 where id = '${ID.tenant}'`)
})

section('2. Referrals never cross businesses')
await t('a customer of another business earns the referrer nothing', async () => {
  await reset()
  // c2 moves to the other business (with a plan on sale there), still pointing at c1's code.
  await qualify(ID.c2, ID.u2, ID.tenant2, 'B_P900')
  await db.query(`select public.award_referral($1)`, [ID.c2])
  eq((await rewards()).length, 0)
})
await t('same business again: the reward is paid', async () => {
  await db.exec(`update public.clients set tenant_id = '${ID.tenant}', plan_name = 'G1_P750' where id = '${ID.c2}'`)
  await db.query(`select public.award_referral($1)`, [ID.c2])
  eq((await rewards()).join(','), '250')
})

section('3. The withdrawal fee comes from the business')
await t('a business fee of PHP 10 is charged instead of PHP 5', async () => {
  await db.exec(`
    update public.tenants set referral_fee = 10 where id = '${ID.tenant}';
    update public.clients set account_status = 'Active' where id = '${ID.c2}';
  `)
  const id = (await as(ID.u1, `select public.request_referral_withdrawal(250, 'GCash', 'Active Customer', '09170000001', null) id`)).rows[0].id
  const w = await one(`select transfer_fee, net_amount from public.referral_withdrawals where id = $1`, [id])
  eq(Number(w.transfer_fee), 10); eq(Number(w.net_amount), 240)
  await rejects(() => as(ID.u3, `select public.request_referral_withdrawal(10, 'GCash', 'x', '1', null)`), /more than the PHP 10 transfer fee/)
})

section('4. Who can see which business')
await t('anyone can list the businesses open for sign-ups', async () => {
  await db.exec(`update public.tenants set listed = false where id = '${ID.tenant2}'`)
  const rows = await q(`select slug from public.public_businesses()`)
  eq(rows.map((r) => r.slug).join(','), 'pkc')
  await db.exec(`update public.tenants set listed = true where id = '${ID.tenant2}'`)
})
await t('my_business() returns the customer\'s and the staff member\'s own business', async () => {
  eq((await as(ID.u1, `select slug from public.my_business()`)).rows[0].slug, 'pkc')
  eq((await as(ID.acc2, `select slug from public.my_business()`)).rows[0].slug, 'other-isp')
})

section('5. A new customer joins the right business')
await db.exec(`
  alter table auth.users add column if not exists raw_user_meta_data jsonb;
  alter table public.user_profiles add column if not exists mobile_number text;
  update public.clients set referral_code = 'PKC1' where id = '${ID.c1}';
`)
async function signUp(id, meta) {
  await db.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)`, [id, `${id.slice(-4)}@new.test`, JSON.stringify(meta)])
  await db.query(`insert into public.profiles (id, email, role) values ($1, $2, 'customer') on conflict (id) do nothing`, [id, `${id.slice(-4)}@new.test`])
  const cid = (await one(`select public.create_customer_client($1) id`, [id])).id
  return one(`select tenant_id, referred_by_client_id from public.clients where id = $1`, [cid])
}
await t('the business chosen at sign-up (by slug)', async () => {
  const c = await signUp('e0000000-0000-0000-0000-000000000001', { business: 'other-isp' })
  eq(c.tenant_id, ID.tenant2); eq(c.referred_by_client_id, null)
})
await t('a referral code puts the customer in the referrer\'s business', async () => {
  const c = await signUp('e0000000-0000-0000-0000-000000000002', { referral_code: 'pkc1' })
  eq(c.tenant_id, ID.tenant); eq(c.referred_by_client_id, ID.c1)
})
await t('a code from a different business than the one chosen is ignored', async () => {
  const c = await signUp('e0000000-0000-0000-0000-000000000003', { business: 'other-isp', referral_code: 'PKC1' })
  eq(c.tenant_id, ID.tenant2); eq(c.referred_by_client_id, null)
})
await t('an unlisted business cannot be chosen', async () => {
  await db.exec(`update public.tenants set listed = false where id = '${ID.tenant2}'`)
  const c = await signUp('e0000000-0000-0000-0000-000000000004', { business: 'other-isp' })
  eq(c.tenant_id, ID.tenant)
})
await t('nothing chosen: the listed business', async () => {
  const c = await signUp('e0000000-0000-0000-0000-000000000005', {})
  eq(c.tenant_id, ID.tenant)
})
await t('no listed business at all: sign-up is refused, not dumped into a business', async () => {
  await db.exec(`update public.tenants set listed = false`)
  await rejects(() => signUp('e0000000-0000-0000-0000-000000000006', {}), /No business is open/)
  ok(true)
})

summary()
