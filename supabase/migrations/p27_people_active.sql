-- p27_people_active — staff offboarding without deleting history.
--
-- Before this, public.people had no way to say "this person no longer
-- works here". Deleting the row is wrong: shifts and acks cascade,
-- returns.submitted_by is nulled, and route_photo_submissions.driver_id
-- has no on-delete rule, so the delete fails for anyone with photos.
--
-- This migration adds an `active` flag and makes the PIN functions
-- respect it. The Node side (api/_lib/auth.js) re-checks the flag on
-- every request, so a signed-in device loses access too.
--
-- Additive and safe to apply BEFORE the matching deploy: the old code
-- never selects the new columns, verify_pin keeps its four-column
-- signature, and every existing person stays active.
-- Deploy order: apply this file, then deploy, then deactivate people.
-- Safe to re-run.
--
-- Rollback (only after reverting the Node code):
--   begin;
--   drop function if exists public.add_person(text, user_role, text);
--   drop function if exists public.reactivate_person(uuid, text);
--   drop function if exists public.deactivate_person(uuid, uuid);
--   -- re-run the verify_pin body from p26_secondary_role.sql
--   -- re-run supabase/migrations/p1_set_pin.sql
--   alter table public.people drop column if exists deactivated_at;
--   alter table public.people drop column if exists active;
--   commit;
-- Dropping `active` makes every deactivated person able to sign in
-- again only if their PIN hash was not replaced; deactivate_person
-- replaces it, so they stay locked out until a PIN is set for them.

begin;

alter table public.people
  add column if not exists active boolean not null default true;
alter table public.people
  add column if not exists deactivated_at timestamptz;

-- ─── verify_pin: inactive people never match ───────────────────────
-- Same signature, search_path and revoke as p26.
create or replace function public.verify_pin(p_name text, p_pin text)
returns table(id uuid, name text, role user_role, secondary_role user_role)
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  return query
    select p.id, p.name, p.role, p.secondary_role
    from public.people p
    where p.name = p_name
      and p.active
      and p.pin_hash = crypt(p_pin, p.pin_hash)
    limit 1;
end
$$;
revoke all on function public.verify_pin(text, text) from public, anon, authenticated;

-- ─── set_pin: only for active people ───────────────────────────────
create or replace function public.set_pin(p_person_id uuid, p_new_pin text)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_new_pin is null or p_new_pin !~ '^\d{4,6}$' then
    raise exception 'invalid pin';
  end if;
  update public.people
    set pin_hash = crypt(p_new_pin, gen_salt('bf', 10))
    where id = p_person_id
      and active;
  return found;
end
$$;
revoke all on function public.set_pin(uuid, text) from public, anon, authenticated;

-- ─── deactivate_person ─────────────────────────────────────────────
-- One atomic step: the person can no longer sign in, loses their
-- Telegram link, and their standing work goes to p_transfer_to (or is
-- cleared when no one is named). From today on they are removed as
-- anyone's time-off cover and their pending requests are closed.
-- Past rows are untouched.
-- Returns false when the person does not exist.
create or replace function public.deactivate_person(p_id uuid, p_transfer_to uuid default null)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_is_operator boolean;
begin
  select (p.role = 'operator' or p.secondary_role = 'operator')
    into v_is_operator
    from public.people p
   where p.id = p_id
     for update;
  if not found then
    return false;
  end if;

  if p_transfer_to is not null then
    if p_transfer_to = p_id then
      raise exception 'cannot hand work to the same person';
    end if;
    if not exists (select 1 from public.people t where t.id = p_transfer_to and t.active) then
      raise exception 'transfer target is not an active person';
    end if;
  end if;

  -- Lock every operator row first, so two operators deactivating each
  -- other at the same moment cannot both pass the check below.
  if v_is_operator then
    perform 1 from public.people o
      where (o.role = 'operator' or o.secondary_role = 'operator')
      for update;
  end if;
  if v_is_operator and not exists (
    select 1 from public.people o
     where o.id <> p_id
       and o.active
       and (o.role = 'operator' or o.secondary_role = 'operator')
  ) then
    raise exception 'cannot deactivate the last active operator';
  end if;

  if p_transfer_to is not null then
    update public.shifts set person_id = p_transfer_to where person_id = p_id;
    update public.routes set primary_driver_id = p_transfer_to where primary_driver_id = p_id;
  else
    delete from public.shifts where person_id = p_id;
    update public.routes set primary_driver_id = null where primary_driver_id = p_id;
  end if;

  -- Time off from today on: they can no longer cover anyone (the
  -- operator picks a new cover in /ops/time-off), and their own
  -- undecided requests are closed. Past rows are history and stay.
  update public.time_off_requests
     set cover_person_id = null
   where cover_person_id = p_id
     and requested_date >= current_date;
  update public.time_off_requests
     set status = 'denied', decided_at = now()
   where person_id = p_id
     and status = 'pending'
     and requested_date >= current_date;

  -- A UUID is not 4-8 digits, so the sign-in API can never match it,
  -- even if `active` were flipped back by hand.
  update public.people
     set active = false,
         deactivated_at = now(),
         telegram_handle = null,
         telegram_user_id = null,
         pin_hash = crypt(gen_random_uuid()::text, gen_salt('bf', 10))
   where id = p_id;
  return true;
end
$$;
revoke all on function public.deactivate_person(uuid, uuid) from public, anon, authenticated;
grant execute on function public.deactivate_person(uuid, uuid) to service_role;

-- ─── reactivate_person ─────────────────────────────────────────────
-- Active again with a starter PIN. 0000 forces a PIN change at first
-- sign-in but is known to all staff; pass a private PIN to avoid that.
-- Shifts are not restored. Returns false when the person does not exist
-- or is already active (so this can never reset an active person's PIN).
create or replace function public.reactivate_person(p_id uuid, p_pin text default '0000')
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_pin is null or p_pin !~ '^\d{4,6}$' then
    raise exception 'invalid pin';
  end if;
  update public.people
     set active = true,
         deactivated_at = null,
         pin_hash = crypt(p_pin, gen_salt('bf', 10))
   where id = p_id
     and not active;   -- never resets the PIN of someone who is active
  return found;
end
$$;
revoke all on function public.reactivate_person(uuid, text) from public, anon, authenticated;
grant execute on function public.reactivate_person(uuid, text) to service_role;

-- ─── add_person ────────────────────────────────────────────────────
-- Bakers and drivers only: operator seats are still added by hand.
-- Names are unique ignoring case and surrounding spaces, including
-- inactive people, so a returning person is reactivated, not duplicated.
create or replace function public.add_person(p_name text, p_role user_role, p_pin text default '0000')
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_id   uuid;
begin
  if v_name = '' or length(v_name) > 40 then
    raise exception 'invalid name';
  end if;
  if p_role is null or p_role not in ('baker', 'driver') then
    raise exception 'invalid role';
  end if;
  if p_pin is null or p_pin !~ '^\d{4,6}$' then
    raise exception 'invalid pin';
  end if;
  if exists (select 1 from public.people p where lower(p.name) = lower(v_name)) then
    raise exception 'name taken';
  end if;
  insert into public.people (name, role, pin_hash)
  values (v_name, p_role, crypt(p_pin, gen_salt('bf', 10)))
  returning id into v_id;
  return v_id;
end
$$;
revoke all on function public.add_person(text, user_role, text) from public, anon, authenticated;
grant execute on function public.add_person(text, user_role, text) to service_role;

commit;
