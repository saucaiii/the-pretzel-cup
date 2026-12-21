# Plan: driver box photos that actually save (+ Drive copy + smoke tests)

Branch: `agent/driver-photo-storage` (from origin/main 6284783)
Date: 2026-12-21 (revision 3: smoke tests at the user's request; rev 2 Drive copy approved and done)

## Risk: HIGH (only because of the CI workflow edit in step 1; it waits for `approve-plan.sh`)
- Already done on this branch (rev 1-2, reviewed, fixed): Supabase Storage upload, gallery,
  photos kept on the phone, visit-day gate, operator backfill, /ops/photos, Drive copy (OAuth,
  drive.file), human-run setup script + runbook. Commits 1685686..31e4c55.
- Rev 3 adds no Google, auth or `api/_lib/` change. Nothing sends messages: the live check only
  asks Telegram "who am I" (getMe).

Scope: `.github/workflows/ci.yml`, `tests/`, `api/driver/submit.js`, `driver/index.html`, `ops/photos/`, `docs/runbooks/`, `.agent/`

## Goal
User: "i need a smoke test to ensure everything functions as intended. We cannot afford another
mess up." Every past failure came from something only production shows (Drive permission,
server/page date mismatch, Postgres NOT NULL). So three layers:

1. **Every PR (automated):** the photo checks become `tests/box-photos.test.mjs`, and CI actually
   runs `npm test` (today `ci.yml` only prints "No tests configured", so 217 tests gate nothing).
2. **Live system check (any day, production, about 10 s):** operator button on /ops/photos,
   `?action=photo-selftest` (operator, POST). Runs the real pipeline with real settings and
   reports each step in plain words with the fix:
   env vars present (names only) · Supabase bucket exists and is private · upload a test JPEG ·
   list it · signed URL downloads the same bytes · delete it · Drive configured · Drive sign-in
   works · Drive folder reachable · upload test file to Drive `_system-check/` and see it listed ·
   Telegram bot reachable (getMe only, no message) · today/next photo day per server (New York).
3. **Rehearsal on a real phone (operators):** `/driver?rehearsal=1` shows the full photo flow any
   day, using the reserved date 2099-01-09 (a photo day, never a real one). Real uploads to
   Supabase and Drive (Drive folder `_rehearsal`), real camera, gallery, offline/reopen, "Save to
   phone". Route submit is disabled in rehearsal (no sales written). Server: only operators may
   upload for 2099-01-09. The live check clears rehearsal photos from Supabase.

## Steps
1. `tests/box-photos.test.mjs` (node:test) from `.agent/photo-storage-check.mjs`, plus self-test
   and rehearsal cases. `ci.yml`: replace the "No tests configured" step with `npm test | tee
   results/test-output.txt` (HIGH: waits for approval; done last).
2. `api/driver/submit.js`: `photo-selftest` action; REHEARSAL_DATE handling (operator-only,
   Drive folder `_rehearsal`). No new function (12-function cap).
3. `ops/photos/index.html`: "Run system check" button + checklist; "Clear rehearsal photos".
4. `driver/index.html`: rehearsal mode for operators (banner "REHEARSAL — nothing is submitted").
5. `docs/runbooks/box-photos-preflight.md`: after deploy (once, two phones) and every Thursday
   before a photo Friday (system check, 1 minute).
6. Validate (npm test, harness for rehearsal UI, eval-report vs origin/main, reviewer), record, PR.

## Success criteria
- Quantitative: `npm test` passes locally and runs in CI; scope-check; eval-report; reviewer.
- Qualitative: on deploy day a human can see, on the real site, every part of the photo system
  pass (system check all green; rehearsal photo from a phone visible in /ops/photos and Drive).
- Not verifiable by the agent: running the live check and rehearsal in production (human, after deploy).

## Risks + mitigations
- Self-test leaves data: Supabase test object deleted at the end; Drive test file is overwritten
  each run in `_system-check/` (one file). Rehearsal photos cleared by the button.
- Rehearsal confused with real data: reserved year 2099, own Drive folder, operator-only, submit off.
- CI starts failing on an existing flaky test: all 217 pass locally; if CI differs, fix or report.

## Rollback / escalation
- `git revert`; the self-test and rehearsal are additive. Escalate if the live check fails after deploy.
