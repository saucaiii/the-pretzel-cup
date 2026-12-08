# plan: photo-visit-date

**Risk:** medium (public driver UI; no DB, no secrets, no API change).

## Root cause
Drivers saw the photo banner on Saturday 2026-12-05, not Friday 12-04.

Why: `/api/driver/today` defaults the route sheet to **yesterday**,
following the Google Form "log yesterday's sales the next morning"
semantic. The client then runs `isPhotoDay(_plan.for_date)` to decide
whether to show the banner. So on Saturday the sheet is for Friday —
the banner fires. On Friday the sheet is for Thursday — nothing.

Design intent: the banner marks the **physical visit day** (Friday), so
drivers photograph boxes on-route. The current code marks the **sheet
day**, which is one day behind.

## Fix (client-only)
Switch the client's photo-day logic from `_plan.for_date` to
**today's local calendar date in the browser** (America/New_York-ish —
the driver's phone clock). The server's photo-upload endpoint
authorizes each upload against the `forDate` the client sends, so the
server accepts Friday uploads naturally. The DB photo row is tagged
with `for_date = Friday` (today). On Saturday's submit, the gate
queries DB for `for_date = Friday` (= yesterday on the submit's
`targetDate` default) — finds the Friday rows, passes.

No server anchor change. No DB change. No new endpoints.

## Scope
- `driver/index.html` — `PhotoDay` module:
  - add `todayIso()` helper (local date `YYYY-MM-DD`)
  - `onRouteLoaded`: `state.active = isPhotoDay(todayIso())`
    and `state.forDate = todayIso()` (was `_plan.for_date`)
  - `fetchStatus(todayIso(), routeKey)` (was `_plan.for_date`)
  - the ack-cookie key already uses `state.forDate`, so it tracks
    "today" automatically

## Out of scope
- Server's `handleRouteSubmit` photo gate stays as-is: it uses
  `targetDate` (= yesterday on Saturday = Friday), queries DB on
  Friday-tagged rows, matches Friday's uploads. Correct already.
- `handlePhotoUpload` / `handlePhotoStatus`: honor the client's
  `forDate` already. No change.
- Operator-side recovery flow when a driver opens the app only on
  Saturday (missed Friday → 409 at submit with no photo UI available):
  known gap, left as a separate plan.

## Steps
1. Edit `driver/index.html` per scope above.
2. Local smoke: open `/driver` in the browser pane with a fake
   today = Fri 2026-12-04 and verify the banner fires; then with
   today = Sat 2026-12-05 and verify it does NOT fire.
3. `npm test` → stay at baseline 75/77.
4. Commit on `agent/photo-visit-date`, push, open PR.
5. Human merges, runs `npm run deploy`.

## Success criteria
- Friday 2026-12-04 at 9am ET: driver sees "📸 Bi-weekly box day"
  banner. Upload works.
- Saturday 2026-12-05 at 9am ET: driver sees no photo banner.
  Submitting Friday's sales with the Friday photo row already written
  still gates correctly and posts to Telegram.
- Friday 2026-12-18: banner fires. Saturday 2026-12-19: no banner.

## Rollback
`git revert <sha>` on `main`. Vercel redeploys previous commit.
