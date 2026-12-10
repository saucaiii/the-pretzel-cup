# Runbook: driver handover, December 2026

A driver has left and a new driver takes over her weekend shifts. A human runs every
block here in Supabase → SQL Editor. The agent prepared it and has not run any of it.

- **Part A** works today with the code that is live now.
- **Part B** needs migration `p27_people_active.sql` applied and the matching deploy.

## What Part A does and does not do

Does: adds the new driver, moves the two shifts, repoints the route's primary driver,
replaces the departed driver's PIN with a value nobody can type, unlinks her Telegram.

Does not: remove her name from the sign-in picker, or end a session on a phone she is
already signed in on. Sessions last 30 days. Until Part B ships, the only way to end that
session sooner is to rotate `APP_JWT_SECRET` in Vercel and redeploy, which signs
everyone out once. That is your call.

## Part A: run today

Before running, replace `CHANGE_ME` with a private 4 to 6 digit starter PIN and give it
to the new driver yourself. Do not use 0000: every staff member knows that starter PIN,
so the new account would be open to anyone until his first sign-in. The block refuses to
run with `CHANGE_ME` or `0000`. Do not commit the PIN anywhere.

```sql
do $$
declare
  v_pin  text := 'CHANGE_ME';   -- private starter PIN, 4-6 digits, not 0000
  v_old  uuid;
  v_new  uuid;
  v_moved int;
begin
  perform set_config('search_path', 'public, extensions', true);

  if v_pin !~ '^\d{4,6}$' or v_pin = '0000' then
    raise exception 'Set v_pin to a private 4-6 digit PIN (not 0000) first.';
  end if;

  select id into v_old from public.people where name = 'Julianna';
  if v_old is null then
    raise exception 'No person named Julianna. Check the roster before going on.';
  end if;
  if exists (select 1 from public.people where name = 'James') then
    raise exception 'A person named James already exists. Stop and check the roster.';
  end if;

  insert into public.people (name, role, pin_hash)
  values ('James', 'driver', crypt(v_pin, gen_salt('bf', 10)))
  returning id into v_new;

  update public.shifts set person_id = v_new where person_id = v_old;
  get diagnostics v_moved = row_count;

  update public.routes set primary_driver_id = v_new where primary_driver_id = v_old;

  -- A UUID is not 4-8 digits, so the sign-in API can never match it.
  update public.people
     set pin_hash = crypt(gen_random_uuid()::text, gen_salt('bf', 10)),
         telegram_handle = null,
         telegram_user_id = null
   where id = v_old;

  raise notice 'Done. Shifts moved: % (expected 2).', v_moved;
end $$;
```

The whole block is one transaction: if any check fails, nothing changes.

### Check Part A

```sql
-- The new driver should hold the two weekend shifts; the departed driver none.
select p.name, s.location, s.route_key, s.days
  from public.shifts s join public.people p on p.id = s.person_id
 where p.name in ('James', 'Julianna')
 order by p.name;

-- No route should still point at the departed driver.
select r.key, p.name as primary_driver
  from public.routes r left join public.people p on p.id = r.primary_driver_id;

-- Open time-off requests that still involve her (handle these by hand in /ops/time-off).
select t.id, t.requested_date, t.status, p.name as requester, c.name as cover
  from public.time_off_requests t
  join public.people p on p.id = t.person_id
  left join public.people c on c.id = t.cover_person_id
 where t.status in ('pending', 'approved')
   and t.requested_date >= current_date
   and 'Julianna' in (p.name, c.name);
```

Then try to sign in as her with her old PIN: it must say "wrong name or PIN".

### Undo Part A

Only before the new driver has submitted anything (his row is deleted).

```sql
do $$
declare v_old uuid; v_new uuid;
begin
  perform set_config('search_path', 'public, extensions', true);
  select id into v_old from public.people where name = 'Julianna';
  select id into v_new from public.people where name = 'James';
  if v_old is null or v_new is null then
    raise exception 'Both people must exist to undo Part A. Nothing changed.';
  end if;
  update public.shifts set person_id = v_old where person_id = v_new;
  update public.routes set primary_driver_id = v_old where primary_driver_id = v_new;
  delete from public.people where id = v_new;
  -- Her old PIN cannot be restored. This gives her the starter PIN; she must change it.
  update public.people set pin_hash = crypt('0000', gen_salt('bf', 10)) where id = v_old;
end $$;
```

## Part B: after p27 is applied and the new code is deployed

Order matters: apply `supabase/migrations/p27_people_active.sql`, then deploy, then this.

Either open /ops/people and press **Deactivate** on her row, or run:

```sql
select public.deactivate_person(
  (select id from public.people where name = 'Julianna'),
  (select id from public.people where name = 'James')
);
```

### Check Part B

```sql
select name, role, active, deactivated_at from public.people order by active desc, role, name;
```

- She is gone from the sign-in picker and from the shift and cover pickers.
- A phone she is still signed in on gets sent to the sign-in page within about a minute.
- Her past returns and route photos still show her name in reports.
- Deactivating also removes her as anyone's time-off cover from today on and closes her
  own pending requests. Pick new covers in /ops/time-off if the first check listed any.

### Undo Part B

```sql
select public.reactivate_person((select id from public.people where name = 'Julianna'));
```

She is active again with the starter PIN and must choose a new one. Her shifts are not
moved back automatically.
