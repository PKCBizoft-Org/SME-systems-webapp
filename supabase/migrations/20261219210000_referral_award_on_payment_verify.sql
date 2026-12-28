-- PKC 2026-12-19: close the install-before-payment referral gap.
--
-- award_referral_core() pays the referrer/staff reward only once the referred
-- customer is installed AND has a VERIFIED install payment. The award was only
-- ever attempted at install-job completion (installation_job_done) and when an
-- admin sets the referrer (admin_set_referrer).
--
-- With install-before-payment, the install completes FIRST and the payment is
-- verified LATER -- so at install time there is no verified payment yet (award
-- skipped), and nothing re-attempted the award when the payment was finally
-- verified. The referrer / staff reward never opened.
--
-- This adds an AFTER-verify re-attempt: whenever an install/plan payment
-- submission flips to Verified, retry the award. award_referral_core is
-- idempotent (guards against a second reward for the same customer), so this is
-- safe to call on every verification. A referral hiccup never blocks the
-- payment verification itself.

create or replace function public.award_referral_on_payment_verify()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $fn$
begin
  if lower(coalesce(NEW.status, '')) = 'verified'
     and lower(coalesce(OLD.status, '')) is distinct from 'verified'
     and NEW.service_request_id is not null
     and NEW.client_id is not null then
    perform public.award_referral(NEW.client_id);
  end if;
  return NEW;
exception when others then
  -- Never block payment verification because of a referral problem.
  raise warning 'award_referral_on_payment_verify: %', sqlerrm;
  return NEW;
end;
$fn$;

-- Runs after the existing verification trigger has recorded the payment.
-- Named with a 'zz' sort so it fires after the status-change side effects.
drop trigger if exists payment_submission_zz_award_referral on public.payment_submissions;
create trigger payment_submission_zz_award_referral
after update of status on public.payment_submissions
for each row execute function public.award_referral_on_payment_verify();

revoke all on function public.award_referral_on_payment_verify() from public, anon;

-- One-time backfill: re-attempt the award for every customer who already has a
-- referrer attached. award_referral is idempotent and self-guards every rule
-- (tenant enabled, valid active plan, installed, VERIFIED install payment, not
-- already rewarded, no self/circular referral), so this only opens rewards for
-- those who now qualify and is a no-op for everyone else and on replay. It picks
-- up install-before-payment cases whose payment was verified before this trigger
-- existed (e.g. the referrer/staff reward that never opened).
do $backfill$
declare r record;
begin
  for r in
    select id from public.clients
    where referred_by_client_id is not null or referred_by_staff_id is not null
  loop
    perform public.award_referral(r.id);
  end loop;
end
$backfill$;
