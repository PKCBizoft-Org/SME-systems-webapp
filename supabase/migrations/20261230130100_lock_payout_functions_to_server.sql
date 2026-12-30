-- These three trust the "who is doing this" value they are given, so only our server may call them (it checks the
-- sign-in, the 2-step and the role first). They were server-only until 2026-12-20, when the payout-proof and
-- admin-check updates also opened them to every signed-in user: a customer login could mark a staff reward Paid
-- in accounting's name. Only the permission changes here, not what they do.
revoke execute on function public.staff_referral_mark_paid_as(uuid, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.process_referral_withdrawal_as(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke execute on function public.escalate_payment_admin_check(uuid, text, bigint, uuid) from public, anon, authenticated;
grant execute on function public.staff_referral_mark_paid_as(uuid, uuid, text, text) to service_role;
grant execute on function public.process_referral_withdrawal_as(uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.escalate_payment_admin_check(uuid, text, bigint, uuid) to service_role;
