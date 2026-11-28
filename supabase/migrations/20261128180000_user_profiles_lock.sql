-- Security fix: "users can update own profile" let anyone change every column of
-- their own user_profiles row, including the staff ID (employee_number), the
-- approval status and the hire date. Those are set by admins (through the server)
-- only. Name, address, birthday, gender and mobile stay editable by the user.
create or replace function public.guard_user_profile_admin_fields()
returns trigger
language plpgsql
set search_path to 'public'
as $fn$
begin
  if current_user not in ('authenticated', 'anon') or public.user_is_global_admin() then
    return NEW;
  end if;

  if tg_op = 'INSERT' then
    if NEW.employee_number is not null or NEW.date_hired is not null
       or coalesce(NEW.approval_status, 'pending') <> 'pending' then
      raise exception 'Staff ID, approval and hire date are set by an admin.';
    end if;
    return NEW;
  end if;

  if NEW.employee_number is distinct from OLD.employee_number
     or NEW.approval_status is distinct from OLD.approval_status
     or NEW.date_hired is distinct from OLD.date_hired then
    raise exception 'Staff ID, approval and hire date are set by an admin.';
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists user_profile_admin_fields_guard on public.user_profiles;
create trigger user_profile_admin_fields_guard
  before insert or update on public.user_profiles
  for each row execute function public.guard_user_profile_admin_fields();
