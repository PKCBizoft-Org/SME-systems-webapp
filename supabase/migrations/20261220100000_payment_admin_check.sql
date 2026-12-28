-- PKC 2026-12-20: admin confirmation step for ONLINE payment verification.
--
-- Existing manual flow: a customer sends e.g. a GCash receipt; accounting
-- forwards it to the admin on Telegram; the admin opens GCash, finds the
-- reference, and replies "Received"/"Not found"; accounting then verifies.
-- GCash has no lookup API, so the admin's manual check must stay -- but the
-- relay and sign-off are now in the system:
--   * accounting escalates an online payment -> the bot posts the details to
--     the Telegram group and the payment is flagged "Waiting";
--   * the admin REPLIES "Received"/"Not found" to that Telegram message -> the
--     webhook flips the payment's admin_check_status;
--   * verifying an online payment is BLOCKED until admin_check_status = Received.

alter table public.payment_submissions
  add column if not exists admin_check_status text,   -- null | Waiting | Received | NotFound
  add column if not exists admin_check_by text,
  add column if not exists admin_check_at timestamptz,
  add column if not exists admin_check_note text,
  add column if not exists admin_check_code text,
  add column if not exists telegram_message_id bigint;

create index if not exists payment_submissions_tg_msg_idx
  on public.payment_submissions(telegram_message_id) where telegram_message_id is not null;
create index if not exists payment_submissions_admin_code_idx
  on public.payment_submissions(admin_check_code) where admin_check_code is not null;

-- Hard gate: an online payment cannot become Verified until the admin confirmed it.
create or replace function public.guard_online_payment_admin_check()
returns trigger
language plpgsql
set search_path to 'public'
as $fn$
begin
  if lower(coalesce(NEW.status, '')) = 'verified'
     and lower(coalesce(OLD.status, '')) <> 'verified'
     and NEW.payment_method in ('GCash', 'Maya', 'GoTyme', 'BPI')
     and lower(coalesce(NEW.admin_check_status, '')) <> 'received' then
    raise exception 'This online payment must be confirmed by the admin first. Send it for admin check, then verify once the admin replies "Received" in Telegram.';
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists payment_submission_admin_check_gate on public.payment_submissions;
create trigger payment_submission_admin_check_gate
  before update of status on public.payment_submissions
  for each row execute function public.guard_online_payment_admin_check();

-- A random webhook secret so only Telegram can call our webhook.
do $seed$
begin
  if not exists (select 1 from vault.secrets where name = 'telegram_webhook_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text, '-', ''), 'telegram_webhook_secret');
  end if;
end
$seed$;

-- Server-only accessor for the Telegram bot token / chat / webhook secret.
create or replace function public.telegram_config()
returns table(bot_token text, chat_id text, webhook_secret text)
language sql
security definer
set search_path to 'public'
as $fn$
  select
    (select decrypted_secret from vault.decrypted_secrets where name = 'telegram_bot_token'),
    (select decrypted_secret from vault.decrypted_secrets where name = 'telegram_chat_id'),
    (select decrypted_secret from vault.decrypted_secrets where name = 'telegram_webhook_secret');
$fn$;
revoke all on function public.telegram_config() from public, anon, authenticated;
grant execute on function public.telegram_config() to service_role;

-- Accounting escalates an online payment for the admin's GCash check. Called by
-- the server AFTER it has posted the Telegram message (so it has the message id).
create or replace function public.escalate_payment_admin_check(
  p_submission uuid,
  p_code text,
  p_message_id bigint,
  p_actor uuid
)
returns void
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  sub public.payment_submissions%rowtype;
begin
  select * into sub from public.payment_submissions where id = p_submission for update;
  if not found then raise exception 'Payment not found.'; end if;
  if not public.actor_is_payment_staff(p_actor, sub.tenant_id) then
    raise exception 'Only accounting or admin can do this.';
  end if;
  if lower(coalesce(sub.status, 'pending')) <> 'pending' then
    raise exception 'This payment is already %.', lower(sub.status);
  end if;
  if sub.payment_method not in ('GCash', 'Maya', 'GoTyme', 'BPI') then
    raise exception 'The admin check is only for online payments.';
  end if;
  update public.payment_submissions
  set admin_check_status = 'Waiting',
      admin_check_code = p_code,
      telegram_message_id = p_message_id,
      admin_check_by = null,
      admin_check_at = null,
      admin_check_note = null,
      updated_at = now()
  where id = p_submission;
end;
$fn$;
revoke all on function public.escalate_payment_admin_check(uuid, text, bigint, uuid) from public, anon;
grant execute on function public.escalate_payment_admin_check(uuid, text, bigint, uuid) to authenticated, service_role;

-- The Telegram webhook calls this with the admin's reply. Matches the waiting
-- payment by the replied-to message id (or a code token in the text), records
-- the verdict, and tells accounting.
create or replace function public.admin_check_respond(
  p_message_id bigint,
  p_code text,
  p_verdict text,
  p_by text,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  sub public.payment_submissions%rowtype;
  cl public.clients%rowtype;
begin
  if p_verdict not in ('Received', 'NotFound') then
    raise exception 'Unknown verdict.';
  end if;

  select * into sub from public.payment_submissions
  where lower(coalesce(admin_check_status, '')) = 'waiting'
    and (
      (p_message_id is not null and telegram_message_id = p_message_id)
      or (nullif(btrim(coalesce(p_code, '')), '') is not null and upper(admin_check_code) = upper(btrim(p_code)))
    )
  order by created_at desc
  limit 1
  for update;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  update public.payment_submissions
  set admin_check_status = p_verdict,
      admin_check_by = nullif(btrim(coalesce(p_by, '')), ''),
      admin_check_at = now(),
      admin_check_note = nullif(btrim(coalesce(p_note, '')), ''),
      updated_at = now()
  where id = sub.id;

  select * into cl from public.clients where id = sub.client_id;

  perform public.push_billing_staff(
    sub.tenant_id,
    case when p_verdict = 'Received' then 'Payment confirmed by admin' else 'Payment NOT found by admin' end,
    format('%s — %s %s (ref %s). %s',
      coalesce(cl.customer_name, 'A customer'),
      sub.payment_method,
      to_char(sub.amount_claimed, 'FM999,999,990.00'),
      coalesce(sub.reference_number, '—'),
      case when p_verdict = 'Received' then 'You can verify it now.' else 'Please reject it.' end)
  );

  return jsonb_build_object(
    'found', true,
    'verdict', p_verdict,
    'customer', coalesce(cl.customer_name, 'the customer'),
    'amount', sub.amount_claimed,
    'reference', sub.reference_number,
    'code', sub.admin_check_code
  );
end;
$fn$;
revoke all on function public.admin_check_respond(bigint, text, text, text, text) from public, anon, authenticated;
grant execute on function public.admin_check_respond(bigint, text, text, text, text) to service_role;
