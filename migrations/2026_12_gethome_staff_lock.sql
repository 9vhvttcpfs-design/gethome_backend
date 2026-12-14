-- GetHome staff agents (added by admin, listing under GetHome's CAC and name) cannot change their own
-- name, agency name or profile picture, and cannot remove their staff flag. Admin changes made by the
-- backend (service role) are not affected. Safe to run more than once.
create or replace function lock_gethome_staff_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() = old.id and old.is_gethome_staff is true then
    new.full_name := old.full_name;
    new.agency_name := old.agency_name;
    new.profile_photo_url := old.profile_photo_url;
    new.is_gethome_staff := old.is_gethome_staff;
  end if;
  return new;
end $$;

drop trigger if exists lock_gethome_staff_profile on profiles;
create trigger lock_gethome_staff_profile before update on profiles
  for each row execute function lock_gethome_staff_profile();

-- The agents table holds a copy of the same fields.
create or replace function lock_gethome_staff_agent() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() = old.id and exists (select 1 from profiles p where p.id = old.id and p.is_gethome_staff is true) then
    new.full_name := old.full_name;
    new.agency_name := old.agency_name;
    new.profile_photo_url := old.profile_photo_url;
  end if;
  return new;
end $$;

drop trigger if exists lock_gethome_staff_agent on agents;
create trigger lock_gethome_staff_agent before update on agents
  for each row execute function lock_gethome_staff_agent();
