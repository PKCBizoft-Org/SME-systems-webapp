-- PKC 2026-12-05: only some plans are advertised (Messenger bot / page). Others stay in the app.
alter table public.internet_plans add column if not exists promote boolean not null default true;
update public.internet_plans ip set promote = false
from public.tenants t
where t.id = ip.tenant_id and t.name = 'PKC NetLink' and ip.price not in (750, 1000, 1500);
