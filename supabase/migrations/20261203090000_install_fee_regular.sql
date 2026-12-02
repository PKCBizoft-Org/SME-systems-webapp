-- Optional "regular" installation fee, so a lower install_fee can be shown as a
-- promo (e.g. ₱250, regularly ₱1,000) by the Messenger bot. Null = no promo.
alter table public.tenants
  add column if not exists install_fee_regular numeric
  check (install_fee_regular is null or (install_fee_regular > 0 and install_fee_regular <= 100000));

-- PKC NetLink: installation promo ₱250 from ₱1,000 (owner, 2026-12-02).
update public.tenants set install_fee_regular = 1000 where name = 'PKC NetLink';
