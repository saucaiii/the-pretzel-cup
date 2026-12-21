# Plan: driver box photos that actually save

Branch: `agent/driver-photo-storage` (from origin/main 6284783)
Date: 2026-12-21

## Risk: MEDIUM
- Operational: changes the bi-weekly photo gate on route submit. Reversible (git revert + redeploy).
- Security: no auth, hook, MCP or `api/_lib/` change. Uses the existing Supabase service role on the server.
- Compliance: photos are of store boxes, not people. Stored in a private bucket (the old Drive folder is "anyone with link can edit").
- Paths: `driver/index.html`, `api/driver/submit.js`, new `ops/photos/index.html`, `.agent/*`. No high-risk paths.
  `api/_lib/drive.js` is left in place (unused) so no high-risk file changes; removing it is a later cleanup.

Scope: `driver/index.html`, `api/driver/submit.js`, `ops/photos/`, `assets/ops-nav.js`, `.agent/`

## Goal
1. Uploads work: no box photo has ever saved (0 rows in `route_photo_submissions`; screenshot shows
   "drive upload failed: GOOGLE_DRIVE_PARENT_ID may be wrong or not shared with the service account").
   The service account is not on the Drive folder, and even if it were, service accounts cannot own
   uploaded files in a personal Drive (no storage quota). Move photos to Supabase Storage.
2. Drivers can pick a photo from the phone gallery, not only the camera.
3. Photos are not lost if the app closes: keep each photo on the phone until the server has it,
   and offer to save camera shots to the phone's photos.
4. Backfill: no returns exist for 2026-12-04 or 2026-12-18 because the gate blocked every submit.
   Operators must be able to submit those days without photos.

## Update 2026-12-21 (user report: Saturday submits blocked)
- The photo gate follows the visit day (today in New York), matching the page. Saturday
  submits of Friday's sheet are never gated. Photos are only asked for on the photo day.

## Steps
1. Server (`api/driver/submit.js`):
   - `?action=photo`: upload to private bucket `box-photos` at `<forDate>/<routeKey>/<driverId>/<stopId>.jpg`
     (upsert, so a retake replaces). Create the bucket on first use if missing (private, 5 MB, images only).
   - Count = stored files whose stopId is an active stop on the route (idempotent, survives retries).
     Keep `route_photo_submissions` as the state row; `drive_folder_id` holds the storage prefix,
     `drive_folder_link` holds the `/ops/photos` link (legacy column names, no migration).
   - `?action=photo-status`: also return `done_stop_ids` so the UI marks stops done after a reload.
   - `?action=photo-list` (GET, operator only): signed URLs (1 h) for a date/route, for the ops page.
   - Clear error messages for storage failures; no more Drive hints.
   - Operator role skips the photo gate on route submit (backfill path). Drivers still must upload.
2. Client (`driver/index.html`):
   - Two buttons per stop: Camera (capture) and Gallery (no capture).
   - Resized JPEG saved to IndexedDB before upload; thumbnail shown; on page load, pending photos are
     re-uploaded automatically. Entries older than 3 days are pruned.
   - After a camera shot, a "Save to phone" button (Web Share with the file, so iOS/Android offer
     "Save Image"; download link fallback). Dialog tip: shooting with the phone camera and then using
     Gallery keeps every photo in the phone's photos automatically.
   - Operators are not blocked by the photo gate.
3. New `ops/photos/index.html`: operator page, pick date + route, see the photos (grid, tap to open).
4. Validate, record, push, draft PR.

## Success criteria
- Quantitative: `node --check` on changed JS; inline-script syntax check on both HTML files;
  local smoke of the upload/count/status logic against a mocked Supabase client; eval-report; reviewer.
- Qualitative: a driver can upload from camera or gallery, close the app, reopen, and see the photos
  still there and uploading; the route submits once every stop has a photo; operators can backfill
  12-04 / 12-18.
- Not verifiable by the agent: a real upload in production (needs a deploy, which the human runs).

## Risks + mitigations
- Bucket auto-create fails (permissions): the error text says so; the human can create `box-photos`
  (private) in the Supabase dashboard.
- Vercel body limit 4.5 MB: client resizes to 1400 px JPEG (~300 KB); server caps at 4 MB.
- IndexedDB unavailable (private mode): falls back to upload-only, same as today.
- Web Share with files unsupported: falls back to a download link.

## Rollback / escalation
- `git revert` the merge and redeploy. Photos already in the bucket stay; nothing else depends on them.
- Escalate if the storage upload fails in production after deploy.
