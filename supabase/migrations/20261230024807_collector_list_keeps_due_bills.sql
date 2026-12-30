-- The collector list was cut at 300 bills in area order (500 at most). With a month's new bills added
-- there are about 500 open, so whole areas would drop off, overdue customers included.
-- Now up to 1000 bills are sent, and if the list is ever cut, bills that are due or overdue stay in.
create or replace function public.collector_open_bills(p_search text default null, p_limit integer default 300)
returns table (billing_id uuid, bill_id text, client_id uuid, customer_name text, account_id text, area text,
               address text, mobile_number text, balance numeric, pending numeric, due_date date, days_overdue integer,
               stage text, last_visit_outcome text, last_visit_at timestamptz, billing_schedule text)
language sql
stable security definer
set search_path to 'public'
as $function$
  select k.* from (
    select bb.id, bb.bill_id, c.id as client_id, c.customer_name, c.account_id, c.area, c.address, c.mobile_number,
           bb.balance, coalesce(bb.pending_review, 0) as pending, bb.due_date, coalesce(bb.days_overdue, 0)::integer as days_overdue, bb.stage,
           v.outcome, v.visited_at, c.billing_schedule
    from public.billing_balances bb
    join public.clients c on c.id = bb.client_id
    left join lateral (
      select cv.outcome, cv.visited_at from public.collection_visits cv
      where cv.client_id = c.id and cv.visited_at > now() - interval '45 days'
      order by cv.visited_at desc limit 1
    ) v on true
    where public.actor_is_collector(auth.uid(), bb.tenant_id)
      and not coalesce(bb.closed, false)
      and bb.balance > 0
      and lower(coalesce(c.account_status, '')) <> 'terminated'
      and (
        nullif(btrim(coalesce(p_search, '')), '') is null
        or c.customer_name ilike '%' || btrim(p_search) || '%'
        or c.account_id ilike '%' || btrim(p_search) || '%'
        or c.area ilike '%' || btrim(p_search) || '%'
        or c.address ilike '%' || btrim(p_search) || '%'
        or c.mobile_number ilike '%' || btrim(p_search) || '%'
        or bb.bill_id ilike '%' || btrim(p_search) || '%'
      )
    order by coalesce(bb.due_date > public.today_ph(), false), coalesce(c.area, 'zzz'), c.customer_name, bb.due_date
    limit greatest(1, least(coalesce(p_limit, 300), 1000))
  ) k
  order by coalesce(k.area, 'zzz'), k.customer_name, k.due_date;
$function$;
