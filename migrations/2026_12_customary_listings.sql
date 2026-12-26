-- Customary / community property listings ("Customary claim").
-- Standard listings are untouched. A customary listing stays hidden from buyers until an admin or a GHA approves it.

alter table properties add column if not exists ownership_type text default 'standard';        -- 'standard' | 'customary'
alter table properties add column if not exists customary_status text;                          -- 'pending' | 'approved' | 'rejected'
alter table properties add column if not exists customary_details jsonb;                        -- seller ID, allocation docs, authority confirmation, survey plan (private paths)
alter table properties add column if not exists customary_reviewed_by uuid;
alter table properties add column if not exists customary_reviewed_by_type text;                -- 'ADMIN' | 'GHA'
alter table properties add column if not exists customary_reviewed_at timestamptz;
alter table properties add column if not exists customary_review_note text;
alter table properties add column if not exists customary_legal_search_done boolean default false;

create index if not exists properties_customary_idx on properties (ownership_type, customary_status);

-- An agent must never be able to approve their own listing, even by calling the database directly.
create or replace function guard_customary_fields() returns trigger as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if tg_op = 'INSERT' then
      if new.ownership_type = 'customary' then
        new.customary_status := 'pending';
        new.customary_reviewed_by := null;
        new.customary_reviewed_by_type := null;
        new.customary_reviewed_at := null;
        new.customary_review_note := null;
        new.customary_legal_search_done := false;
      end if;
    elsif tg_op = 'UPDATE' then
      if new.customary_status is distinct from old.customary_status
         or new.customary_reviewed_by is distinct from old.customary_reviewed_by
         or new.customary_reviewed_by_type is distinct from old.customary_reviewed_by_type
         or new.customary_reviewed_at is distinct from old.customary_reviewed_at
         or new.customary_review_note is distinct from old.customary_review_note
         or new.customary_legal_search_done is distinct from old.customary_legal_search_done
         or new.ownership_type is distinct from old.ownership_type then
        raise exception 'Customary review fields can only be changed by GetHome';
      end if;
    end if;
  end if;
  return new;
end;
$$ language plpgsql security definer;

drop trigger if exists guard_customary_fields_trg on properties;
create trigger guard_customary_fields_trg
  before insert or update on properties
  for each row execute function guard_customary_fields();
