# Plan: driver box photos that actually save (+ copy to Google Drive)

Branch: `agent/driver-photo-storage` (from origin/main 6284783)
Date: 2026-12-21 (revision 2: Drive copy added at the user's request)

## Risk: HIGH (needs `scripts/agent/approve-plan.sh` before the Drive part is edited)
- Security: changes how the app signs in to Google (`api/_lib/drive.js`) and adds a setup script
  under `scripts/setup/`. Both are high-risk paths.
- Critical parts are prepared only, the human runs them: creating the Google OAuth client, running
  the sign-in script (it prints a refresh token), and setting the env vars in Vercel. The agent
  never sees or stores the token.
- Already done on this branch (medium, committed 1685686, 34a024e, 1cebaa2): Supabase Storage
  upload, gallery picker, photos kept on the phone, visit-day gate, operator backfill, /ops/photos.

Scope: `driver/index.html`, `api/driver/submit.js`, `api/_lib/drive.js`, `scripts/setup/google-drive-auth.mjs`, `ops/photos/`, `assets/ops-nav.js`, `docs/runbooks/`, `.agent/`

## Goal
Every box photo lands in Google Drive, organised by route and day, without drivers ever being
blocked by Google. User decision (2026-12-21): "Save, then copy to Drive".
- Why the old Drive upload failed: it used a service account, which was never on the folder and
  cannot own uploaded files in a personal (Gmail) Drive anyway. The copy must upload AS the
  folder owner's Google account (OAuth refresh token).

## Steps
1. `scripts/setup/google-drive-auth.mjs` (human runs once, locally): reads the OAuth client id and
   secret from env, opens Google's consent page (scope `drive.file`), receives the code on a
   localhost port, creates the app's own Drive folder "PPF Box Photos", and prints the two values
   to paste into Vercel: `GOOGLE_DRIVE_REFRESH_TOKEN` and `GOOGLE_DRIVE_PHOTOS_FOLDER_ID`.
   - `drive.file` = least privilege: the app can only see files and folders it created. The user
     can drag "PPF Box Photos" into "Bi-weekly Box Photos"; access follows the folder.
2. `api/_lib/drive.js`: sign in with OAuth (client id/secret + refresh token) instead of the
   service account; keep folder layout `<route>/<YYYYMMDD> - <driver>/<NN>-<stop>.jpg`
   (upload-or-replace). Clear errors: sign-in expired/revoked ("re-run google-drive-auth"),
   folder missing, not configured. If not configured, Drive copy is skipped, never an error for drivers.
3. `api/driver/submit.js`:
   - `?action=photo`: after the Supabase save succeeds, copy the same photo to Drive (best effort,
     time-boxed). A Drive failure never fails the upload or the count.
   - Route submit on a photo day: sync step copies any stored photos not yet in Drive (time-boxed),
     then the Telegram message posts the Drive folder link (fallback: /ops/photos link) and says
     "N not copied to Drive" if any are missing.
   - `?action=photo-list` reports Drive status per route/driver (copied x of y + folder link);
     new `?action=drive-sync` (operator, POST) copies missing ones on demand. No new function.
4. `ops/photos/index.html`: per group "Drive: x / y copied · open folder", and a "Copy missing to
   Drive" button.
5. `docs/runbooks/google-drive-photos.md`: the human setup steps (below), and how to recover when
   the sign-in expires.
6. Tests: extend `.agent/photo-storage-check.mjs` with a fake Drive (copy ok, Drive down -> upload
   still 200 and submit passes, missing copies synced at submit, Telegram link = Drive folder,
   expired sign-in message). npm test, eval-report vs origin/main, reviewer.

## Human setup (prepared by the agent, run by the human; Critical)
1. Google Cloud console, same project as the sheet key: enable the Drive API; OAuth consent screen
   "External", add the folder owner's Gmail as a user, then **Publish app ("In production")**.
   Refresh tokens of apps left in "Testing" expire after 7 days.
2. Create an OAuth client of type "Desktop app"; put its id and secret in Vercel (production) as
   `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`.
3. Run `node scripts/setup/google-drive-auth.mjs` with those two in the shell, sign in as the
   folder owner, paste the printed `GOOGLE_DRIVE_REFRESH_TOKEN` and `GOOGLE_DRIVE_PHOTOS_FOLDER_ID`
   into Vercel (production).
4. Optional: drag "PPF Box Photos" into "Bi-weekly Box Photos"; turn off "anyone with the link
   can edit" on that folder.
5. Deploy; upload one test photo; check it appears in Drive and on /ops/photos.

## Success criteria
- Quantitative: smoke checks pass incl. Drive-down cases; npm test; scope-check; eval-report.
- Qualitative: with Google working, every photo appears in the Drive folder within seconds of
  upload; with Google broken, drivers still upload and submit, and /ops/photos shows what is missing.
- Not verifiable by the agent: the real Google sign-in and a real Drive upload (human setup + deploy).

## Risks + mitigations
- Refresh token expires/revoked (app left in Testing, password change, revoke): Drive copy stops,
  drivers unaffected; Telegram + /ops/photos say so; runbook says how to re-run the script.
- Unverified-app warning on the consent screen: expected for a personal app; the user clicks through once.
- Function time: one Drive upload per photo request; submit-time sync is time-boxed (about 8 s) and
  the rest can be copied from /ops/photos.
- Token handling: only in Vercel env and the human's terminal; never in files, logs or the repo.

## Rollback / escalation
- Unset `GOOGLE_DRIVE_REFRESH_TOKEN` to switch the Drive copy off (Supabase path keeps working),
  or `git revert` and redeploy. Escalate if Drive copies fail in production after setup.
