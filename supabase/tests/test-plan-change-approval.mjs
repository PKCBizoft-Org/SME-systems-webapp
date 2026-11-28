// Plan changes by approval: the customer asks (no payment), Accounting approves or
// declines, and an approved change starts at the next billing.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await applyMigrations(db, [
  ...(
    process.env.MIGRATIONS ||
    '20261009220000_bill_payments.sql,20261009230000_referral_payouts.sql,20261012200000_install_needs_plan_billing_day.sql,20261013170000_billing_grace_termination.sql,20261013190000_billing_schedule_final.sql,20261014085900_billing_day_new_installs_on_the_1st.sql,20261014090000_billing_video_schedule.sql,20261017090000_bill_the_install_month.sql,20261017110000_disconnection_push.sql,20261020090000_billing_day_15_25_and_more_pushes.sql,20261020110000_billing_review_fixes.sql,20261020120000_pending_payment_hold_3_days.sql,20261020130000_pending_hold_tied_to_bill.sql'
  ).split(',').filter(Boolean),
  '20261128130000_plan_change_by_approval.sql',
  '20261128140000_plan_change_insert_guard.sql',
])
await seed(db)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const ask = async (user, client, plan) => (await as(user, `select public.request_plan_change($1, $2) id`, [client, plan])).rows[0].id
const review = async (req, approve, note = null, actor = ID.acc) =>
  (await one(`select public.review_plan_change_as($1, $2, $3, $4) r`, [req, actor, approve, note])).r
const req = (id) => one(`select status, effective_at, requested_amount, payment_method from public.service_requests where id = $1`, [id])
const plan = async (client) => (await one(`select plan_name from public.clients where id = $1`, [client])).plan_name

section('1. The customer asks, nothing to pay')
let R1
await t('an installed customer can ask for another plan', async () => {
  R1 = await ask(ID.u1, ID.c1, 'G1_P1500')
  const r = await req(R1)
  eq(r.status, 'Awaiting Approval')
  eq(Number(r.requested_amount), 1500)
  eq(r.payment_method, null)
})
await t('no payment submission is created', async () => {
  eq(Number((await one(`select count(*) n from public.payment_submissions where service_request_id = $1`, [R1])).n), 0)
})
await t('only one request at a time', async () => {
  await rejects(() => ask(ID.u1, ID.c1, 'G1_P2000'), /already have a plan change/)
})
await t('the current plan or a plan off sale is refused', async () => {
  await rejects(() => ask(ID.u3, ID.c3, 'G1_P750'), /already your current plan/)
  await rejects(() => ask(ID.u3, ID.c3, 'G1_P500'), /not available/)
})
await t('a customer cannot ask for someone else', async () => {
  await rejects(() => ask(ID.u3, ID.c1, 'G1_P1000'), /not found/)
})
await t('a not-yet-installed customer is sent to the install flow', async () => {
  await rejects(() => ask(ID.u2, ID.c2, 'G1_P1000'), /installed customers/)
})
await t('the old pay-upfront function is closed', async () => {
  await rejects(
    () => as(ID.u3, `select public.submit_plan_purchase($1, 'G1_P1000', 1000, 'Manual', 'GCash', 'X1', null, null, null, '09170000003', null, 'p.jpg', null)`, [ID.c3]),
    /update the PKC NetLink app/,
  )
})

section('2. Accounting sees and reviews it')
await t('accounting of the same business sees it; the other business does not', async () => {
  const mine = (await as(ID.acc, `select id, current_plan, requested_plan from public.list_plan_change_requests()`)).rows
  ok(mine.some((r) => r.id === R1 && r.current_plan === 'G1_P750' && r.requested_plan === 'G1_P1500'), JSON.stringify(mine))
  eq((await as(ID.acc2, `select id from public.list_plan_change_requests()`)).rows.length, 0)
})
await t('a customer sees nothing in the staff list', async () => {
  eq((await as(ID.u1, `select id from public.list_plan_change_requests()`)).rows.length, 0)
})
await t('staff of another business cannot review it', async () => {
  await rejects(() => review(R1, true, null, ID.acc2), /Only accounting or admin/)
})
await t('customers cannot call the review function', async () => {
  await rejects(() => as(ID.u1, `select public.review_plan_change_as($1, $2, true, null)`, [R1, ID.u1]), /permission denied/)
})
await t('declining needs a reason and tells the customer', async () => {
  await rejects(() => review(R1, false, '  '), /why the plan change is declined/)
  const r = await review(R1, false, 'Not available in your area yet')
  eq(r.approved, false)
  eq((await req(R1)).status, 'Declined')
  eq(await plan(ID.c1), 'G1_P750')
})
await t('a declined request cannot be approved later', async () => {
  await rejects(() => review(R1, true), /no longer waiting/)
})

section('3. Approved: starts at the next billing')
await t('with this month already billed, it starts the day after that period', async () => {
  await addBill(db, { client: ID.c1, billId: 'SAM-CUR', amount: 750, dueOffset: 10, periodStartOffset: -5, periodEndOffset: 10 })
  const R2 = await ask(ID.u1, ID.c1, 'G1_P1000')
  const r = await review(R2, true)
  eq(r.approved, true); eq(r.active_now, false)
  const row = await one(`select status, effective_at::date d, (current_date + 11) want from public.service_requests where id = $1`, [R2])
  eq(row.status, 'Scheduled')
  eq(String(row.d), String(row.want))
  eq(await plan(ID.c1), 'G1_P750') // the bill that is out keeps the old plan
  eq(Number((await one(`select final_amount from public.billing where bill_id = 'SAM-CUR'`)).final_amount), 750)
})
await t('the daily job switches the plan on that day, with no payment needed', async () => {
  await db.exec(`update public.service_requests set effective_at = now() - interval '1 minute' where status = 'Scheduled' and client_id = '${ID.c1}'`)
  eq(await one(`select public.activate_due_scheduled_plan_changes() n`).then((r) => r.n), 1)
  eq(await plan(ID.c1), 'G1_P1000')
})
await t('with no billed period running, approval switches it right away', async () => {
  await db.exec(`delete from public.billing where client_id = '${ID.c3}'`)
  const R3 = await ask(ID.u3, ID.c3, 'G1_P2000')
  const r = await review(R3, true)
  eq(r.active_now, true)
  eq((await req(R3)).status, 'Completed')
  eq(await plan(ID.c3), 'G1_P2000')
})
await t('an old paid-upfront scheduled request still needs its payment', async () => {
  const id = (await one(`insert into public.service_requests (user_id, client_id, request_type, requested_plan, requested_amount, status, effective_at)
    values ($1, $2, 'plan_change', 'G1_P1500', 1500, 'Scheduled', now() - interval '1 day') returning id`, [ID.u3, ID.c3])).id
  eq(await one(`select public.activate_due_scheduled_plan_changes() n`).then((r) => r.n), 0)
  eq((await req(id)).status, 'Scheduled')
})

section('4. No way around the review')
await t('a customer cannot insert an already-approved plan change directly', async () => {
  await rejects(
    () => as(ID.u1, `insert into public.service_requests (user_id, client_id, request_type, requested_plan, status, payment_mode, effective_at)
      values ($1, $2, 'plan_change', 'G1_P2000', 'Scheduled', 'Approval', now() - interval '1 day')`, [ID.u1, ID.c1]),
    /Plan & Bills/,
  )
})
await t('a customer cannot set review fields on any request', async () => {
  await rejects(
    () => as(ID.u1, `insert into public.service_requests (user_id, client_id, request_type, status, reviewed_by) values ($1, $2, 'help', 'Pending', $1)`, [ID.u1, ID.c1]),
    /set by staff/,
  )
})
await t('repair tickets can still be filed directly', async () => {
  await as(ID.u1, `insert into public.service_requests (user_id, client_id, request_type, issue_type, description, status) values ($1, $2, 'repair', 'No internet', 'test', 'Pending')`, [ID.u1, ID.c1])
})
await t('an approval-mode row with no staff reviewer is never activated', async () => {
  const id = (await one(`insert into public.service_requests (user_id, client_id, request_type, requested_plan, requested_amount, status, payment_mode, effective_at)
    values ($1, $2, 'plan_change', 'G1_P1500', 1500, 'Scheduled', 'Approval', now() - interval '1 day') returning id`, [ID.u1, ID.c1])).id
  eq(await one(`select public.activate_due_scheduled_plan_changes() n`).then((r) => r.n), 0)
  eq((await req(id)).status, 'Scheduled')
  eq(await plan(ID.c1), 'G1_P1000')
})

summary()
