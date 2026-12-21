# Working memory (short-term). Keep under 60 lines.
Branch: agent/driver-photo-storage
Task: driver-photo-storage (box photos never saved; gallery picker; keep photos on phone)
Status: implemented, reviewed, review fixes applied, draft PR. Nothing deployed or applied by the agent.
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
- api/driver/submit.js: photos -> private Supabase Storage bucket `box-photos`
  (<forDate>/<routeKey>/<driverId>/<stopId>.jpg, upsert, bucket auto-created private).
  Count from stored files. photo-status returns done_stop_ids. New photo-list (operator).
  Operators skip the photo gate (backfill 12-04 / 12-18). Telegram link -> /ops/photos.
- driver/index.html: Camera + Gallery buttons; photos kept in IndexedDB until uploaded and
  re-sent on reopen; thumbnails; "Save to phone" (share sheet / download) for camera shots;
  new dialog copy; operators not gated.
- ops/photos/index.html (new) + nav link in assets/ops-nav.js.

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

## Human next steps
- Merge the PR, `npm run deploy`, then test one upload on a phone before 2027-01-01.
- Operator: open /driver, pick 12/04 and 12/18 and submit those routes to backfill sales.
