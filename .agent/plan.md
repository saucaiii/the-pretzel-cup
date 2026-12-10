# plan: james-replaces-julianna (staff offboarding + active flag)

**Risk:** high

Why high: touches `api/_lib/` (auth, telegram) and `supabase/migrations/`. One part is
critical and is prepare-only: applying the migration, the deploy, and the production edits
to the people table change a real person's access. The human runs those.

## Goal
A driver has left and a new driver takes over her two weekend shifts. She must lose all
access (sign-in, any device still signed in, Telegram buttons) without deleting her row,
so her past returns and photos keep her name. Removing staff must work from /ops/people
next time, with no SQL.

Scope: api/_lib/auth.js, api/_lib/telegram.js, api/_lib/updates.js, api/auth/signin.js, api/schedule.js, api/time-off.js, api/updates/index.js, ops/people/, ops/onboard/index.html, signin.html, supabase/, tests/, docs/runbooks/

## Findings (origin/main at 34a0207)
- `people` has no active flag. Sessions are stateless 30-day JWT cookies; `readSession`
  never re-checks the DB, so a signed-in device keeps working for up to 30 days.
- Hard delete is wrong: shifts and acks cascade, `returns.submitted_by` is nulled, and
  `route_photo_submissions.driver_id` has no on-delete rule (delete fails).
- Telegram callbacks re-bind a person by handle, so clearing only the user id is not enough.
- /ops/people exists (GET/PATCH `/api/schedule?resource=people`); it only edits the handle.
- Pickers (shift editor, cover picker, team grids) read the default people list in
  `api/schedule.js`; the onboard driver dropdown reads `resource=people`.
- Store-portal sessions use role `store` with a stop id as subject, not a person id.

## Steps
1. `supabase/migrations/p27_people_active.sql` (one transaction, additive, re-runnable):
   - `people.active boolean not null default true`, `people.deactivated_at timestamptz`.
   - `verify_pin`: same four-column signature, search_path and revoke, plus `and p.active`.
   - `set_pin`: only updates active people.
   - `deactivate_person(p_id, p_transfer_to)`: atomic. Sets inactive + timestamp, clears
     Telegram handle and user id, replaces the PIN hash with a random non-PIN value, moves
     shifts and `routes.primary_driver_id` to `p_transfer_to` (or deletes the shifts and
     nulls the primary driver when no one is named). Refuses an inactive transfer target.
   - `reactivate_person(p_id)`: active again with starter PIN (forces a PIN change).
   - `add_person(p_name, p_role, p_pin)`: baker or driver only, name must be new, PIN
     4-6 digits (default 0000). All new functions: security definer, locked search_path,
     revoked from public/anon/authenticated.
   - `supabase/schema.sql` synced to match.
2. `api/_lib/auth.js` `readSession`: after the JWT verifies, non-store sessions look up
   the person by `sub` and are rejected when the row is missing or inactive. 60 s
   in-memory cache per warm function. Never throws. If the column does not exist yet
   (Postgres 42703 / PostgREST PGRST204) the session is allowed, so a deploy before the
   migration cannot lock everyone out. Any other lookup error: last cached answer, else
   reject. Checks only `active`, never the role (dual-role sessions carry the chosen role).
   Test seam: `__setSupabaseForTests`, `__resetSessionCache`.
3. `api/auth/signin.js`: roster GET lists active people only.
4. Telegram: `api/_lib/telegram.js` both person lookups require active;
   `api/_lib/updates.js` mentions, `api/time-off.js` operator handles and
   `api/updates/index.js` audience sizes count active people only.
5. `api/schedule.js`:
   - people GET returns `active`, `deactivated_at`; PATCH accepts `{ active, transfer_to }`
     through the two RPCs; POST adds a person through `add_person`. Operator only.
     Guards: cannot deactivate yourself or the last active operator.
   - Default people list (pickers, team grids) returns active people only. History and
     report lookups keep everyone so old names still resolve.
   - Shift POST, route primary-driver PATCH and (in `api/time-off.js`) cover pick reject
     an inactive person.
6. UI: `ops/people/index.html` gets an Active/Inactive state per person, Deactivate (with
   "hand shifts to" picker) / Reactivate, and an "Add person" form.
   `ops/onboard/index.html` driver dropdown hides inactive people.
7. Repo data: `signin.html` fallback list, `supabase/seed.sql` (new driver gets the two
   weekend shifts; departed driver dropped from the seed) and `supabase/README.md`.
8. Tests `tests/people-active.test.mjs` (node --test, fake Supabase client): inactive
   session rejected; missing person rejected; active allowed and cached; store session
   skips the lookup; missing column fails soft; other errors use the stale answer or
   reject; roster hides inactive; people PATCH guards (self, last operator).
9. `docs/runbooks/staff-change-2026-12.md`: SQL the human runs. Part A (today, no code
   needed): add the new driver, move the two shifts, repoint the primary driver, lock the
   departed driver's PIN and Telegram. Part B (after p27 + deploy): mark her inactive.
   Verification selects and rollback included.

## Success criteria
- Quantitative: `npm test` passes including the new file; `tests/guardrails.sh` passes;
  `scripts/agent/eval-report.sh` passes; changed files stay inside the Scope line; no new
  file under `api/` that Vercel would count as a function.
- Qualitative: an inactive person cannot sign in, is absent from the sign-in picker and
  every assignment picker, gets 401 on any API call within 60 s even with a valid cookie,
  and cannot act through Telegram; their past returns still show their name; the store
  portal and dual-role sign-in behave as before.

## Risks + mitigations
- Deploy before migration: list endpoints selecting `active` would 500. Mitigation: order
  is migration first (additive, safe with the old code), then deploy; `readSession` also
  fails soft on the missing column.
- One extra DB read per request on a cold cache. Mitigation: 60 s cache per warm function.
  Trade-off: a deactivated person can keep access for up to 60 s per warm function.
- Starter PIN 0000 is known to all staff, so a new account is open until first sign-in.
  Mitigation: `add_person` accepts a private starter PIN; the runbook recommends one.
- Locking out the operator. Mitigation: self and last-operator guards, tested.
- Until this ships, a device the departed driver is signed in on works for up to 30 days.
  Only rotating `APP_JWT_SECRET` (signs everyone out once) closes that sooner; that is the
  human's call and a secret the agent never touches.
- Not verifiable by the agent: p27 on a real database, live sign-in, real Telegram taps.

## Rollback / escalation
- Code: `git revert` the PR's commits and redeploy the previous commit.
- DB: p27 is additive. Rollback block in the migration header restores the p26
  `verify_pin`, the p1 `set_pin`, drops the three new functions and the two columns.
- Data: runbook has a rollback for Part A and Part B (`reactivate_person`).
- Escalate on: any need to edit outside the Scope line, a failing guard after 2 changed
  retries, or any sign that the production roster differs from what the runbook assumes.
