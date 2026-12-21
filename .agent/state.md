# Working memory (short-term). Keep under 60 lines.
Branch: agent/driver-photo-storage
Task: driver-photo-storage (box photos never saved; gallery picker; keep photos on phone)
Status: Drive copy implemented; reviewer pass pending; draft PR next. Nothing deployed or applied by the agent.
Started: 2026-12-21. Risk: MEDIUM (no high-risk paths; api/_lib/drive.js left in place, unused).
Previous task (james-replaces-julianna) merged as PR #64.

## Diagnosis (evidence)
- route_photo_submissions had 0 rows ever: no photo has ever saved (12-04, 12-18).
- Driver screenshot (12-18): "drive upload failed: GOOGLE_DRIVE_PARENT_ID may be wrong or not
  shared with the service account" (Drive 404).
- Drive folder "Bi-weekly Box Photos": only owner + "anyone with link: editor"; service account
  not on it; no route/date subfolders ever created.
- Even if shared, service accounts cannot own uploaded files in a personal Drive (no quota).
- returns: no rows for 2026-12-04 or 2026-12-18. The photo gate blocked every submit.
- Vercel Hobby keeps runtime logs 1 hour, so Friday's server errors are gone.
- Earlier "fixes" (PR #60, #63) only changed the photo-day date; upload path never tested.

## Progress
- 1685686/34a024e/1cebaa2: Supabase Storage upload, gallery picker, photos kept on the phone,
  visit-day gate (NY time), operator backfill, /ops/photos. Details in commits.
- Drive copy (plan rev 2, approved 14:49Z via approve-plan.sh, hash matches):
  api/_lib/drive.js now OAuth (refresh token, drive.file); per-upload copy (7 s cap), catch-up
  sync at submit (8 s), Telegram posts Drive link or warns + /ops/photos link; photo-list
  shows Drive status; drive-sync (operator) + "Copy missing to Drive" button.
  scripts/setup/google-drive-auth.mjs (human-run); docs/runbooks/google-drive-photos.md.
  Unused now: env GOOGLE_DRIVE_PARENT_ID (can be deleted after deploy).

## Validation
- Checks + harness: see Review and Saturday sections below. Harness image step failed once
  (no PIL; context/environment issue); switched to a canvas image in the browser.
- NOT verified: real Supabase Storage upload in production; real-phone pickers/share sheet.

## Review (reviewer subagent, commit 1685686) -> fixed in follow-up commit
- Verdict fail: (1) submit gate read row photos_count, which overlapping uploads can leave
  stale -> gate now recounts stored files vs active stops and repairs the row (root cause:
  reasoning error). (2) pending photos only re-sent on the photo day itself; drivers submit
  Friday on Saturday -> photo date = today if photo day, else the sheet date if photo day;
  re-sends use that date (reasoning error). (3) IndexedDB tx lacked onabort -> added.
- Low items fixed: messages reflect whether the phone kept the photo; unsent photos kept 14d;
  local photos keyed by driver; retry on 'online'; in-flight guard; fixed production host
  for the Telegram link; JPEG only; bucket forced private; null signed URLs filtered.
- Code scanning alerts: not checked (GitHub MCP unavailable).

## Saturday block (user report 2026-12-21, screenshot from 12-19)
- "Need 9 more box photos" on Saturday: server gated on the SHEET date (Fri sheet submitted
  Sat) while the page (PR #63) used the VISIT day, so Saturday had no photo buttons and
  could not pass. Explains no returns on 12-04 and 12-18 too. Root cause: reasoning error
  in PR #63 (client moved to visit day, server left on sheet date).
- Fix: server gates on today in America/New_York; page photo day = today only (reverted my
  sheet-date fallback); photos saved offline on an earlier photo day upload quietly later.
- Checks 22/22 (adds Saturday-not-gated and Friday-8:30pm-NY-still-gated); npm 217/217;
  harness: Friday offline pick -> Saturday no photo UI, submit enabled, photo uploaded.

- Drive part: photo-storage-check 30/30 (fake Drive up/down/expired, sync at submit, ops
  sync); drive.js vs stubbed googleapis 9/9 (scratch script); ops page harness checked.
  NOT verified: real Google sign-in and a real Drive upload.

## Human next steps
- Follow docs/runbooks/google-drive-photos.md steps 1-3 (Critical: secrets, human only).
- Merge the PR, `npm run deploy`, then test one upload on a phone before 2027-01-01.
- Operator: open /driver, pick 12/04 and 12/18 and submit those routes to backfill sales.
