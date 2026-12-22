# Working memory (short-term). Keep under 60 lines.
Branch: claude/gallant-clarke-wwva8d (continues agent/driver-photo-storage)
Task: driver-photo-storage (box photos never saved; gallery picker; keep photos on phone)
Status: tested on a preview; see 2026-12-22 below. No PR, not live.
Started: 2026-12-21. Risk: MEDIUM (no high-risk paths; api/_lib/drive.js left in place, unused).
Previous task (james-replaces-julianna) merged as PR #64.

## Diagnosis (evidence)
- 0 rows ever in route_photo_submissions; driver screenshot: "drive upload failed:
  GOOGLE_DRIVE_PARENT_ID may be wrong or not shared" (service account not on the folder, and
  service accounts cannot own files in a personal Drive). No returns for 12-04 / 12-18.

## Progress
- 1685686/34a024e/1cebaa2: Supabase Storage upload, gallery picker, photos kept on the phone,
  visit-day gate (NY time), operator backfill, /ops/photos. Details in commits.
- Drive copy (plan rev 2, approved 14:49Z via approve-plan.sh, hash matches):
  api/_lib/drive.js now OAuth (refresh token, drive.file); per-upload copy (7 s cap), catch-up
  sync at submit (8 s), Telegram posts Drive link or warns + /ops/photos link; photo-list
  shows Drive status; drive-sync (operator) + "Copy missing to Drive" button.
  scripts/setup/google-drive-auth.mjs (human-run); docs/runbooks/google-drive-photos.md.
  Unused now: env GOOGLE_DRIVE_PARENT_ID (can be deleted after deploy).

## Review 1 (1685686): fail -> fixed in 34a024e (stale gate count; offline photos not
  re-sent next day; IndexedDB onabort; low items). Code scanning not checked.

## Saturday block (user report 2026-12-21, screenshot from 12-19)
- "Need 9 more box photos" on Saturday: server gated on the SHEET date (Fri sheet submitted
  Sat) while the page (PR #63) used the VISIT day, so Saturday had no photo buttons and
  could not pass. Explains no returns on 12-04 and 12-18 too. Root cause: reasoning error
  in PR #63 (client moved to visit day, server left on sheet date).
- Fix: server gates on today in America/New_York; page photo day = today only (reverted my
  sheet-date fallback); photos saved offline on an earlier photo day upload quietly later.
- Checks 22/22 (adds Saturday-not-gated and Friday-8:30pm-NY-still-gated); npm 217/217;
  harness: Friday offline pick -> Saturday no photo UI, submit enabled, photo uploaded.

- Drive review (d546e32): FAIL. (1) 2nd+ upload 500: partial upsert vs NOT NULL drive_* cols
  (confirmed on a temp table in Postgres; reasoning error) -> update when row exists.
  (2) syncDrive had no hard cap; gaxios retries -> withDeadline on every sync, photo-list in
  parallel under one cap, retry:false. (3) duplicate folders on races -> oldest by createdTime.
  Also: drive_full/429/401 kinds, PKCE+state in setup script, runbook fixes.
- Checks 34/34 (fake DB now enforces NOT NULL; hanging Drive: upload <8.5 s, ops <6.5 s);
  the old code fails 5 of them. drive.js stub check 9/9; npm 217/217.
  NOT verified: real Google sign-in and a real Drive upload.

## 2026-12-22 (branch claude/gallant-clarke-wwva8d, no PR until the user is satisfied)
- Drive connected (4 Vercel settings, production + this branch's preview), original folder.
- Preview system check: storage + Drive pass for real; Telegram not set on preview (expected).
- Rehearsal on preview: 2 photos + 1 retake verified in storage, DB row and Drive.
- Never block sales: 409 gate removed; report runs after sales are saved, 14 s cap, one post
  (claimed first). Review found uncapped Telegram/sheet waits and double posts
  (root cause: reasoning error); fixed. A page script typo was caught in a browser; parse test added.
- NOT verified: real Telegram post, real photo-day submit.

## Human next steps
- Merge, `npm run deploy`, run the system check before 2027-01-01.
- Operator: backfill sales for 12-04, 12-18 (all routes) and 12-17 (FBW, LYN).
