// /api/driver/submit — route submit (existing) + box-photo endpoints (new).
//
// Dispatch by ?action= :
//   route (default, POST)   — existing JSON submit; when TODAY (New York) is a
//                              photo day it also posts the box photos to
//                              Telegram once, naming stops with no photo.
//                              Photos NEVER block sales. Operators are not
//                              asked for photos (backfill path).
//   photo (POST)            — one box photo for one stop; JSON with base64
//                              `file` (client resizes to ~1400px JPEG first).
//                              Stores it in the private Supabase Storage bucket
//                              `box-photos`, upserts route_photo_submissions.
//   photo-status (GET)      — photos_count / stops_total / done_stop_ids / link
//                              for (routeKey, forDate), so the UI can warn before submit.
//   photo-list (GET)        — operator only: signed URLs for a date + route,
//                              used by /ops/photos.
//
//   drive-sync (POST)       — operator only: copy photos missing from Drive.
//   photo-selftest (POST)   — operator only: live check of storage, Drive and
//                              Telegram with the real settings (no messages sent).
//   rehearsal-clear (POST)  — operator only: delete rehearsal photos.
//
// Rehearsal: operators can open /driver?rehearsal=1 any day and run the real
// photo flow against REHEARSAL_DATE (a photo day in 2099 that is never a real
// one). Only operators may upload for that date; its Drive copies go to the
// "_rehearsal" folder; route submit is disabled on the page.
//
// Photos are saved in Supabase Storage first (drivers never depend on
// Google), then copied to Google Drive as the folder owner's account (see
// api/_lib/drive.js). The old service-account Drive upload never worked: the
// account was not on the folder, and service accounts cannot own uploaded
// files in a personal Drive. route_photo_submissions.drive_folder_id/link
// hold the Drive day folder once a copy succeeded; until then the id is ''
// and the link is the /ops/photos page.
//
// Folded into a single serverless function to stay under Vercel Hobby's
// 12-function cap. The existing route-submit behavior is byte-for-byte
// identical outside the photo-day Telegram tail.

const { supabase, requireRole } = require('../_lib/auth');

// ─── pricing ───────────────────────────────────────────────────────
const PRICE_SINGLE_CENTS = 215;
const PRICE_DOUBLE_CENTS = 385;
const priceSingleFor = s => (s && s.price_single_cents != null) ? s.price_single_cents : PRICE_SINGLE_CENTS;
const priceDoubleFor = s => (s && s.price_double_cents != null) ? s.price_double_cents : PRICE_DOUBLE_CENTS;

// ─── bi-weekly photo days ──────────────────────────────────────────
// Anchor: Friday 2026-12-04. A day counts when it is ≥ anchor and the
// day-delta is a multiple of 14. Pure function; the driver HTML copies
// the same constants so the popup can show without a round-trip.
const PHOTO_ANCHOR_ISO = '2026-12-04';
const PHOTO_PERIOD_DAYS = 14;
function daysBetweenIso(a, b) {
  const [ya, ma, da] = a.split('-').map(Number);
  const [yb, mb, db] = b.split('-').map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86400000);
}
function isPhotoDay(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = daysBetweenIso(PHOTO_ANCHOR_ISO, iso);
  return d >= 0 && d % PHOTO_PERIOD_DAYS === 0;
}

const WEEKDAY = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const toIso = d => {
  const y = d.getFullYear(), m = String(d.getMonth()+1).padStart(2,'0'), day = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
};
const parseBody = req => (typeof req.body === 'object' && req.body !== null)
  ? req.body
  : (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })();

// The photo check follows the driver's VISIT day (today in New York), not the
// sheet's for_date. Drivers log yesterday's sales, so on a photo Friday they
// submit Thursday's sheet with Friday's photos, and on Saturday they submit
// Friday's sheet and are not asked for photos. (Until 2026-12-21 the server
// gated on the sheet date while the page used the visit day, which blocked
// every Saturday submit with no way to add photos.)
function nyToday() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

const REHEARSAL_DATE = '2099-01-09';
// Drive top folder for a photo: the route, or "_rehearsal" for rehearsals.
const driveRouteFolder = (forDate, routeKey) => (forDate === REHEARSAL_DATE ? '_rehearsal' : routeKey);

// ─── box-photo storage (Supabase Storage) ──────────────────────────
const PHOTO_BUCKET = 'box-photos';
const photoPrefix = (forDate, routeKey, driverId) => `${forDate}/${routeKey}/${driverId}`;
// Always the production host: this link is posted to the group chat.
const PUBLIC_ORIGIN = 'https://the-pretzel-cup.vercel.app';
const opsPhotosLink = (forDate, routeKey) =>
  `${PUBLIC_ORIGIN}/ops/photos?date=${encodeURIComponent(forDate)}&route=${encodeURIComponent(routeKey)}`;

let _bucketReady = false;
async function ensurePhotoBucket(sb) {
  if (_bucketReady) return;
  const { data, error } = await sb.storage.getBucket(PHOTO_BUCKET);
  if (data && !error) {
    if (data.public) {
      const { error: ue } = await sb.storage.updateBucket(PHOTO_BUCKET, { public: false });
      if (ue) throw ue;
    }
    _bucketReady = true; return;
  }
  const { error: ce } = await sb.storage.createBucket(PHOTO_BUCKET, {
    public: false,
    fileSizeLimit: 5 * 1024 * 1024,
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
  });
  // Another request may have created it a moment ago.
  if (ce && !/already exists|duplicate/i.test(ce.message || '')) throw ce;
  _bucketReady = true;
}

// Stop ids (among `activeIds`) that have a stored photo for this driver/day/route.
async function storedStopIds(sb, forDate, routeKey, driverId, activeIds) {
  const { data, error } = await sb.storage.from(PHOTO_BUCKET)
    .list(photoPrefix(forDate, routeKey, driverId), { limit: 1000 });
  if (error) {
    if (/not found/i.test(error.message || '')) return [];
    throw error;
  }
  const active = new Set(activeIds);
  return (data || [])
    .map(f => String(f.name || '').replace(/\.jpe?g$/i, ''))
    .filter(id => active.has(id));
}

// ─── Google Drive copy (best effort, never blocks a driver) ──────────
const DRIVE_UPLOAD_BUDGET_MS = 7000;
const DRIVE_SYNC_BUDGET_MS = 8000;
const DRIVE_STATUS_BUDGET_MS = 4000;   // read-only status for /ops/photos
// Note: on timeout the Drive call is abandoned, not cancelled. That is fine:
// the photo is already safe in Supabase and the copy is idempotent.
const withDeadline = (p, ms) => {
  let t;
  return Promise.race([
    p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('Google Drive did not answer in time'), { kind: 'timeout' })), ms); }),
  ]).finally(() => clearTimeout(t));
};

async function driverNameOf(sb, driverId, fallback) {
  const { data } = await sb.from('people').select('name').eq('id', driverId).maybeSingle();
  return (data && data.name) || fallback || 'Unknown';
}

// Remember the Drive day folder on the submission row (Telegram + sheet link).
async function saveDriveFolder(sb, { forDate, routeKey, driverId }, folder) {
  if (!folder || !folder.id) return;
  await sb.from('route_photo_submissions')
    .update({ drive_folder_id: folder.id, drive_folder_link: folder.webViewLink || '' })
    .eq('for_date', forDate).eq('route_key', routeKey).eq('driver_id', driverId);
}

// Copy one just-saved photo. Returns { ok, folder?, error? }.
async function copyOneToDrive(sb, { forDate, routeKey, driverId, stop, buffer }) {
  const drive = require('../_lib/drive');
  if (!drive.isConfigured()) return { ok: false, error: { kind: 'not_configured' } };
  try {
    return await withDeadline((async () => {
      const driverName = await driverNameOf(sb, driverId);
      const folder = await drive.ensureDayFolder({ routeKey: driveRouteFolder(forDate, routeKey), forDate, driverName });
      await drive.uploadPhoto({ folderId: folder.id, filename: drive.photoFileName(stop), buffer, mimeType: 'image/jpeg' });
      return { ok: true, folder };
    })(), DRIVE_UPLOAD_BUDGET_MS);
  } catch (e) {
    const c = e && e.kind === 'timeout' ? { kind: 'timeout', hint: e.message } : drive.classifyDriveError(e);
    console.error('drive copy:', c.kind, c.hint);
    return { ok: false, error: c };
  }
}

// Copy every stored photo that is not in Drive yet, within a time budget.
// create=false only reports (never creates folders or files).
// Hard wall-clock cap around syncDriveInner: a hanging Google never holds
// up a route submit or the ops page.
async function syncDrive(sb, args) {
  const drive = require('../_lib/drive');
  if (!drive.isConfigured()) return { configured: false };
  const capMs = (args.budgetMs || DRIVE_STATUS_BUDGET_MS) + 1500;
  try {
    return await withDeadline(syncDriveInner(sb, args), capMs);
  } catch (e) {
    return { configured: true, folder_link: null, copied: 0, total: null, error: { kind: 'timeout', hint: 'Google Drive did not answer in time' } };
  }
}

async function syncDriveInner(sb, { forDate, routeKey, driverId, budgetMs, create = true }) {
  const drive = require('../_lib/drive');
  const started = Date.now();
  try {
    const { data: stops, error: se } = await sb.from('stops').select('id,name,stop_order,active').eq('route_key', routeKey);
    if (se) throw se;
    const byId = Object.fromEntries((stops || []).map(s => [s.id, s]));
    const stored = await storedStopIds(sb, forDate, routeKey, driverId, (stops || []).filter(s => s.active).map(s => s.id));
    const driverName = await driverNameOf(sb, driverId);
    const dRoute = driveRouteFolder(forDate, routeKey);
    const folder = create
      ? await drive.ensureDayFolder({ routeKey: dRoute, forDate, driverName })
      : await drive.findDayFolder({ routeKey: dRoute, forDate, driverName });
    if (!folder) return { configured: true, folder_link: null, copied: 0, total: stored.length, error: null };
    const have = await drive.listFileNames(folder.id);
    let copied = 0;
    for (const id of stored) {
      const fname = drive.photoFileName(byId[id]);
      if (have.has(fname)) { copied++; continue; }
      if (!create || Date.now() - started > budgetMs) continue;
      const { data: blob, error: de } = await sb.storage.from(PHOTO_BUCKET)
        .download(`${photoPrefix(forDate, routeKey, driverId)}/${id}.jpg`);
      if (de) throw de;
      const buffer = Buffer.from(await blob.arrayBuffer());
      await drive.uploadPhoto({ folderId: folder.id, filename: fname, buffer, mimeType: 'image/jpeg' });
      copied++;
    }
    if (create) await saveDriveFolder(sb, { forDate, routeKey, driverId }, folder);
    return { configured: true, folder_link: folder.webViewLink || null, copied, total: stored.length, error: null };
  } catch (e) {
    const c = drive.classifyDriveError(e);
    console.error('drive sync:', c.kind, c.hint);
    return { configured: true, folder_link: null, copied: 0, total: null, error: c };
  }
}

// ─── photo report after a submit (best effort, never blocks sales) ───
const PHOTO_REPORT_BUDGET_MS = 14000;  // the whole report
const PHOTO_LIST_BUDGET_MS = 3000;
const SUBMIT_DRIVE_BUDGET_MS = 3000;   // + 1.5 s, see syncDrive
const TELEGRAM_BUDGET_MS = 4000;
const TELEGRAM_CLAIMED = -1;           // being sent (or sent, id unknown)
const errText = e => (e && e.kind === 'timeout' ? 'timed out' : (e && (e.message || String(e))) || 'failed');

// The submission row, created when the driver has no photos yet, so that
// Telegram still posts exactly once.
async function photoRowFor(sb, { photoDate, routeKey, driverId }) {
  const find = () => sb.from('route_photo_submissions').select('id,photos_count,telegram_message_id')
    .eq('for_date', photoDate).eq('route_key', routeKey).eq('driver_id', driverId).maybeSingle();
  let { data, error } = await find();
  if (error) throw error;
  if (data) return data;
  const ins = await sb.from('route_photo_submissions').insert({
    for_date: photoDate, route_key: routeKey, driver_id: driverId,
    drive_folder_id: '', drive_folder_link: opsPhotosLink(photoDate, routeKey), photos_count: 0,
  });
  // A photo upload or a second submit may have created it a moment ago.
  if (ins.error && ins.error.code !== '23505') throw ins.error;
  ({ data, error } = await find());
  if (error) throw error;
  if (!data) throw new Error('photo row missing');
  return data;
}

// Fills `out` as it goes, so a timeout still returns what is known.
async function reportPhotos(sb, { photoDate, routeKey, sess }, out) {
  const driverId = sess.sub;
  const row = await photoRowFor(sb, { photoDate, routeKey, driverId });

  // Compare what is stored right now with today's active stops.
  try {
    await withDeadline((async () => {
      const { data: active, error } = await sb.from('stops').select('id,name,stop_order').eq('route_key', routeKey).eq('active', true);
      if (error) throw error;
      const done = new Set(await storedStopIds(sb, photoDate, routeKey, driverId, active.map(x => x.id)));
      out.photos_count = done.size;
      out.stops_total = active.length;
      out.missing_photos = active.filter(x => !done.has(x.id))
        .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0)).map(x => x.name);
    })(), PHOTO_LIST_BUDGET_MS);
    if (row.photos_count !== out.photos_count) {  // the row can lag when uploads overlap
      await sb.from('route_photo_submissions').update({ photos_count: out.photos_count, updated_at: new Date().toISOString() }).eq('id', row.id);
    }
  } catch (e) {
    out.photo_error = errText(e);
    console.error('box photo check:', out.photo_error);
  }
  if (row.telegram_message_id) { out.telegram_posted = true; return; }

  // Catch up any photo whose Drive copy failed at upload time.
  if (out.photos_count) out.drive_sync = await syncDrive(sb, { forDate: photoDate, routeKey, driverId, budgetMs: SUBMIT_DRIVE_BUDGET_MS });

  const routeRow = await sb.from('routes').select('label').eq('key', routeKey).maybeSingle();
  const routeLabel = (routeRow.data && routeRow.data.label) || routeKey;
  const weekday = WEEKDAY[new Date(photoDate + 'T12:00:00').getDay()];
  const opsLink = opsPhotosLink(photoDate, routeKey);
  const ds = out.drive_sync;
  const driveLink = ds && ds.folder_link;
  const n = out.photos_count, missing = out.missing_photos;
  let text = `📸 Bi-weekly box photos · ${routeLabel} · ${sess.name}\n${weekday}, ${photoDate}\n`;
  if (out.photo_error) text += `⚠️ Sales were submitted, but the box photos could not be checked. Look here:`;
  else if (missing.length) text += `${n} of ${out.stops_total} boxes documented.\n\n⚠️ No photo for: ${missing.join(', ')}`;
  else text += `${n} box${n === 1 ? '' : 'es'} documented.`;
  text += `\n\n${driveLink || opsLink}`;
  if (ds && ds.configured) {
    const uncopied = ds.error ? n : Math.max(0, (ds.total || 0) - (ds.copied || 0));
    if (uncopied > 0) text += `\n\n⚠️ ${uncopied} photo${uncopied === 1 ? '' : 's'} not in Google Drive yet${ds.error ? ` (${ds.error.hint})` : ''}. All photos: ${opsLink}`;
  }

  // Claim the post first, so two submits at once cannot both send it.
  const mark = (id) => sb.from('route_photo_submissions').update({ telegram_message_id: id, updated_at: new Date().toISOString() }).eq('id', row.id);
  try {
    const chat_id = process.env.TELEGRAM_CHAT_ID;
    if (!chat_id) throw new Error('TELEGRAM_CHAT_ID not set');
    const claim = await mark(TELEGRAM_CLAIMED).is('telegram_message_id', null).select('id');
    if (claim.error) throw claim.error;
    if (!claim.data || !claim.data.length) { out.telegram_posted = true; return; }
    const { tgCall } = require('../_lib/telegram');
    try {
      const sent = await withDeadline(tgCall('sendMessage', { chat_id, text }), TELEGRAM_BUDGET_MS);
      out.telegram_posted = true;
      await mark(sent.message_id);
    } catch (e) {
      // A definite failure is retried on the next submit. After a timeout the
      // message may still arrive, so keep the claim rather than post twice.
      if (e.kind !== 'timeout') await mark(null);
      throw e;
    }
  } catch (e) {
    out.telegram_error = errText(e);
    console.error('tg box photos:', out.telegram_error);
  }
  // Companion sheet row (best effort).
  await appendBoxPhotoSheetRow({
    forDate: photoDate, weekday, routeKey, routeLabel, driverName: sess.name,
    photosCount: n, folderLink: driveLink || opsLink, submittedAt: new Date().toISOString(),
  });
}

// ─── best-effort sheet writers ─────────────────────────────────────
async function pushToSheet(args) {
  try {
    const mod = require('../_lib/sheet');
    return await mod.appendRouteRow(args);
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND') return { skipped: true, reason: 'sheet writer not configured yet' };
    throw e;
  }
}
async function appendBoxPhotoSheetRow(args) {
  try {
    const mod = require('../_lib/sheet');
    if (typeof mod.appendBoxPhotoRow !== 'function') return { skipped: true };
    return await mod.appendBoxPhotoRow(args);
  } catch (e) {
    console.error('box-photo sheet:', e && (e.message || e));
    return { error: (e && e.message) || String(e) };
  }
}

// ─── dispatcher ────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const action = (req.query && typeof req.query.action === 'string') ? req.query.action : '';

  if (req.method === 'GET') {
    if (action === 'photo-status') return handlePhotoStatus(req, res);
    if (action === 'photo-list') return handlePhotoList(req, res);
    res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'method not allowed' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'method not allowed' });
  }

  if (action === 'photo') return handlePhotoUpload(req, res);
  if (action === 'drive-sync') return handleDriveSync(req, res);
  if (action === 'photo-selftest') return handlePhotoSelftest(req, res);
  if (action === 'rehearsal-clear') return handleRehearsalClear(req, res);
  return handleRouteSubmit(req, res);
};

// Expose pure helpers for tests + the HTML (bundled by hand).
module.exports.__helpers = { isPhotoDay, PHOTO_ANCHOR_ISO, PHOTO_PERIOD_DAYS, PHOTO_BUCKET, photoPrefix, REHEARSAL_DATE };

// Raise JSON body size cap so a ~400 KB base64 photo payload fits. The
// Vercel Node runtime honors this when present; ignored elsewhere.
module.exports.config = { api: { bodyParser: { sizeLimit: '5mb' } } };

// ─── route submit ──────────────────────────────────────────────────
async function handleRouteSubmit(req, res) {
  const sess = await requireRole(req, res, ['driver','operator']);
  if (!sess) return;

  const body = parseBody(req);
  const routeKey = typeof body.routeKey === 'string' ? body.routeKey : '';
  const forDate  = typeof body.forDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.forDate) ? body.forDate : null;
  const entries  = Array.isArray(body.entries) ? body.entries : [];

  if (!routeKey) return res.status(400).json({ error: 'routeKey required' });
  if (!entries.length) return res.status(400).json({ error: 'no entries' });

  let targetDate = forDate;
  if (!targetDate) { const y = new Date(); y.setDate(y.getDate() - 1); targetDate = toIso(y); }

  const inputs = [];
  for (const e of entries) {
    if (!e || typeof e.stopId !== 'string') return res.status(400).json({ error: 'bad entry: stopId required' });
    const s = Math.max(0, Math.round(Number(e.soldSingles) || 0));
    const d = Math.max(0, Math.round(Number(e.soldDoubles) || 0));
    inputs.push({ stopId: e.stopId, soldSingles: s, soldDoubles: d });
  }

  try {
    const sb = supabase();

    const stopIds = inputs.map(r => r.stopId);
    const { data: stops, error: se } = await sb
      .from('stops')
      .select('id,route_key,active,name,town,stop_order,singles_drop,doubles_drop,singles_drop_wknd,doubles_drop_wknd,price_single_cents,price_double_cents')
      .in('id', stopIds);
    if (se) throw se;
    const stopById = Object.create(null);
    stops.forEach(s => { stopById[s.id] = s; });

    const dow = new Date(targetDate + 'T12:00:00').getDay();
    const isWeekend = dow === 0 || dow === 6;
    const singlesFor = s => isWeekend && s.singles_drop_wknd != null ? s.singles_drop_wknd : s.singles_drop;
    const doublesFor = s => isWeekend && s.doubles_drop_wknd != null ? s.doubles_drop_wknd : s.doubles_drop;

    const rows = [];
    for (const r of inputs) {
      const s = stopById[r.stopId];
      if (!s)                       return res.status(404).json({ error: `stop not found: ${r.stopId}` });
      if (s.route_key !== routeKey) return res.status(400).json({ error: `stop ${s.name} not in route ${routeKey}` });
      if (!s.active)                return res.status(409).json({ error: `stop ${s.name} is inactive` });
      const maxS = singlesFor(s), maxD = doublesFor(s);
      if (r.soldSingles > maxS) return res.status(400).json({ error: `${s.name}: ${r.soldSingles} singles sold exceeds drop of ${maxS}` });
      if (r.soldDoubles > maxD) return res.status(400).json({ error: `${s.name}: ${r.soldDoubles} doubles sold exceeds drop of ${maxD}` });
      const psAtSubmit = priceSingleFor(s);
      const pdAtSubmit = priceDoubleFor(s);
      rows.push({
        for_date:     targetDate,
        route_key:    routeKey,
        stop_id:      r.stopId,
        sold_singles: r.soldSingles,
        sold_doubles: r.soldDoubles,
        sold_cents:   r.soldSingles * psAtSubmit + r.soldDoubles * pdAtSubmit,
        price_single_cents_at_submit: psAtSubmit,
        price_double_cents_at_submit: pdAtSubmit,
        submitted_by: sess.sub,
        submitted_at: new Date().toISOString(),
      });
    }

    // ─── Upsert returns ─────────────────────────────────────────
    const { error: ue } = await sb.from('returns').upsert(rows, { onConflict: 'for_date,stop_id' });
    if (ue) { console.error('submit upsert:', ue); return res.status(500).json({ error: 'server error' }); }

    const totals = rows.reduce((a, r) => ({
      singles: a.singles + r.sold_singles,
      doubles: a.doubles + r.sold_doubles,
      cents:   a.cents   + r.sold_cents,
    }), { singles: 0, doubles: 0, cents: 0 });

    // Full state for the sales-sheet row (so re-submits write a clean row).
    const { data: myAll, error: me } = await sb.from('returns')
      .select('stop_id, sold_singles, sold_doubles, sold_cents')
      .eq('for_date', targetDate).eq('route_key', routeKey).eq('submitted_by', sess.sub);
    if (me) throw me;
    const allStopIds = Array.from(new Set(myAll.map(r => r.stop_id)));
    let stopByIdAll = stopById;
    const missing = allStopIds.filter(id => !stopByIdAll[id]);
    if (missing.length) {
      const { data: more } = await sb.from('stops').select('id,name').in('id', missing);
      stopByIdAll = Object.assign({}, stopByIdAll);
      (more || []).forEach(s => { stopByIdAll[s.id] = s; });
    }

    let sheet_pushed = false, sheet_error = null, sheet_tabs = null;
    try {
      const sheet = await pushToSheet({
        supabase: sb, routeKey, forDate: targetDate,
        rows: myAll, stopById: stopByIdAll, driverName: sess.name,
      });
      if (sheet && sheet.ok) { sheet_pushed = true; sheet_tabs = sheet.tabs; }
      else if (sheet && sheet.skipped) sheet_error = sheet.reason;
      else if (sheet && sheet.error)   sheet_error = sheet.error;
    } catch (e) {
      sheet_error = (e && (e.message || String(e))) || 'sheet push failed';
      console.error('sheet push:', e);
    }

    // ─── Box photos: report, never block ────────────────────────
    // Sales are already saved above. Everything here is best effort under one
    // hard cap: missing photos, or a photo system, Drive, Telegram or sheet
    // that fails or hangs, must never fail or hold up the submit.
    // Operators are backfilling, so they are not asked for photos.
    const photoDate = nyToday();
    const photoDay = isPhotoDay(photoDate) && sess.role !== 'operator';
    const photos = { photos_count: 0, stops_total: 0, missing_photos: [], photo_error: null, telegram_posted: false, telegram_error: null, drive_sync: null };
    if (photoDay) {
      try {
        await withDeadline(reportPhotos(sb, { photoDate, routeKey, sess }, photos), PHOTO_REPORT_BUDGET_MS);
      } catch (e) {
        photos.photo_error = photos.photo_error || errText(e);
        console.error('box photo report:', errText(e));
      }
    }

    return res.status(200).json({
      ok: true,
      for_date: targetDate,
      route_key: routeKey,
      stops: rows.length,
      totals,
      sheet_pushed,
      sheet_error,
      sheet_tabs,
      photo_day: photoDay,
      ...photos,
    });
  } catch (err) {
    console.error('driver/submit error:', err && (err.stack || err.message || err));
    return res.status(500).json({ error: 'server error' });
  }
}

// ─── photo upload ──────────────────────────────────────────────────
async function handlePhotoUpload(req, res) {
  const sess = await requireRole(req, res, ['driver','operator']);
  if (!sess) return;

  const body = parseBody(req);
  const stopId   = typeof body.stopId === 'string' ? body.stopId : '';
  const routeKey = typeof body.routeKey === 'string' ? body.routeKey : '';
  const forDate  = typeof body.forDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.forDate) ? body.forDate : null;
  const fileB64  = typeof body.file === 'string' ? body.file : '';
  // The page always sends a resized JPEG; files are stored as <stopId>.jpg.
  const mimeType = 'image/jpeg';
  if (typeof body.mimeType === 'string' && body.mimeType !== 'image/jpeg') {
    return res.status(415).json({ error: 'photo must be a JPEG' });
  }

  if (!routeKey || !forDate || !stopId || !fileB64) {
    return res.status(400).json({ error: 'routeKey, forDate, stopId, file required' });
  }
  if (forDate === REHEARSAL_DATE && sess.role !== 'operator') {
    return res.status(403).json({ error: 'rehearsal is for operators only' });
  }
  if (!isPhotoDay(forDate)) {
    return res.status(400).json({ error: 'not a photo day', anchor: PHOTO_ANCHOR_ISO, period_days: PHOTO_PERIOD_DAYS });
  }

  const stripped = fileB64.replace(/^data:[^;]+;base64,/, '');
  let buffer;
  try { buffer = Buffer.from(stripped, 'base64'); }
  catch { return res.status(400).json({ error: 'bad base64 file' }); }
  const MAX_BYTES = 4 * 1024 * 1024;  // 4 MB cap; client should resize first.
  if (buffer.length > MAX_BYTES) {
    return res.status(413).json({ error: 'file too large', max_bytes: MAX_BYTES, got: buffer.length });
  }
  if (buffer.length < 1024) {
    return res.status(400).json({ error: 'file too small (likely empty)' });
  }

  try {
    const sb = supabase();
    const { data: stop, error: se } = await sb
      .from('stops').select('id,route_key,active,name,stop_order')
      .eq('id', stopId).maybeSingle();
    if (se) throw se;
    if (!stop) return res.status(404).json({ error: 'stop not found' });
    if (stop.route_key !== routeKey) return res.status(400).json({ error: 'stop not in route' });
    if (!stop.active) return res.status(409).json({ error: 'stop inactive' });

    const prefix = photoPrefix(forDate, routeKey, sess.sub);
    try {
      await ensurePhotoBucket(sb);
      const { error: upErr } = await sb.storage.from(PHOTO_BUCKET)
        .upload(`${prefix}/${stopId}.jpg`, buffer, { contentType: mimeType, upsert: true });
      if (upErr) throw upErr;
    } catch (e) {
      const msg = (e && (e.message || String(e))) || 'unknown';
      console.error('photo storage error:', msg);
      return res.status(502).json({ error: 'photo upload failed', hint: `storage: ${msg.slice(0, 160)}` });
    }

    // Count from what is actually stored, so retries and retakes never double count.
    const { data: activeStops, error: ase } = await sb.from('stops').select('id').eq('route_key', routeKey).eq('active', true);
    if (ase) throw ase;
    const activeIds = (activeStops || []).map(r => r.id);
    const doneIds = await storedStopIds(sb, forDate, routeKey, sess.sub, activeIds);
    const link = opsPhotosLink(forDate, routeKey);

    // Update when the row exists (keeps its Drive folder); otherwise insert a
    // full row. A partial upsert would fail: Postgres checks NOT NULL on the
    // proposed row before it looks for the conflict.
    const { data: prior } = await sb.from('route_photo_submissions')
      .select('id').eq('for_date', forDate).eq('route_key', routeKey).eq('driver_id', sess.sub).maybeSingle();
    const now = new Date().toISOString();
    let photoRow, pe;
    if (prior) {
      ({ data: photoRow, error: pe } = await sb.from('route_photo_submissions')
        .update({ photos_count: doneIds.length, updated_at: now })
        .eq('id', prior.id)
        .select('id,photos_count,drive_folder_link').single());
    } else {
      ({ data: photoRow, error: pe } = await sb.from('route_photo_submissions')
        .upsert({
          for_date: forDate, route_key: routeKey, driver_id: sess.sub,
          drive_folder_id: '', drive_folder_link: link,
          photos_count: doneIds.length, updated_at: now,
        }, { onConflict: 'for_date,route_key,driver_id' })
        .select('id,photos_count,drive_folder_link').single());
    }
    if (pe) throw pe;

    // Copy to Google Drive. The photo is already saved, so a Drive problem is
    // reported but never fails the upload.
    const driveCopy = await copyOneToDrive(sb, { forDate, routeKey, driverId: sess.sub, stop, buffer });
    if (driveCopy.ok) {
      await saveDriveFolder(sb, { forDate, routeKey, driverId: sess.sub }, driveCopy.folder);
      photoRow = { ...photoRow, drive_folder_link: driveCopy.folder.webViewLink || photoRow.drive_folder_link };
    }

    return res.status(200).json({
      ok: true,
      stop_id: stopId,
      photos_count: photoRow.photos_count,
      stops_total: activeIds.length,
      done_stop_ids: doneIds,
      folder_link: photoRow.drive_folder_link,
      drive: driveCopy.ok ? { ok: true } : { ok: false, kind: driveCopy.error && driveCopy.error.kind },
    });
  } catch (err) {
    console.error('photo upload error:', err && (err.stack || err.message || err));
    return res.status(500).json({ error: 'server error' });
  }
}

// ─── photo status ─────────────────────────────────────────────────
async function handlePhotoStatus(req, res) {
  const sess = await requireRole(req, res, ['driver','operator']);
  if (!sess) return;

  const routeKey = typeof (req.query && req.query.routeKey) === 'string' ? req.query.routeKey : '';
  const forDate  = typeof (req.query && req.query.forDate)  === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.forDate)
    ? req.query.forDate : null;
  if (!routeKey || !forDate) return res.status(400).json({ error: 'routeKey and forDate required' });

  try {
    const required = isPhotoDay(forDate);
    const sb = supabase();
    const { data: activeStops, error: as } = await sb.from('stops').select('id').eq('route_key', routeKey).eq('active', true);
    if (as) throw as;
    const stopsTotal = activeStops.length;
    const { data: row } = await sb.from('route_photo_submissions')
      .select('photos_count,drive_folder_link,telegram_message_id')
      .eq('for_date', forDate).eq('route_key', routeKey).eq('driver_id', sess.sub)
      .maybeSingle();
    let doneIds = [];
    let photosCount = row ? row.photos_count : 0;
    if (required) {
      try {
        doneIds = await storedStopIds(sb, forDate, routeKey, sess.sub, activeStops.map(r => r.id));
        photosCount = doneIds.length;  // storage is the truth; the row can lag
      } catch (e) { console.error('photo-status list:', e && (e.message || e)); }
    }
    return res.status(200).json({
      ok: true,
      required,
      anchor: PHOTO_ANCHOR_ISO,
      period_days: PHOTO_PERIOD_DAYS,
      photos_count: photosCount,
      stops_total: stopsTotal,
      done_stop_ids: doneIds,
      folder_link: row ? row.drive_folder_link : null,
      telegram_posted: !!(row && row.telegram_message_id),
    });
  } catch (err) {
    console.error('photo-status error:', err && (err.stack || err.message || err));
    return res.status(500).json({ error: 'server error' });
  }
}

// ─── photo list (operators) ──────────────────────────────────────────
async function handlePhotoList(req, res) {
  const sess = await requireRole(req, res, ['operator']);
  if (!sess) return;

  const routeKey = typeof (req.query && req.query.route) === 'string' ? req.query.route : '';
  const forDate  = typeof (req.query && req.query.date) === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date : null;
  if (!forDate) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });

  try {
    const sb = supabase();
    let q = sb.from('route_photo_submissions')
      .select('route_key,driver_id,photos_count,updated_at,telegram_message_id')
      .eq('for_date', forDate);
    if (routeKey) q = q.eq('route_key', routeKey);
    const { data: subs, error: se } = await q;
    if (se) throw se;

    const driverIds = [...new Set((subs || []).map(r => r.driver_id))];
    const routeKeys = [...new Set((subs || []).map(r => r.route_key))];
    const [{ data: people }, { data: routes }, { data: stops }] = await Promise.all([
      driverIds.length ? sb.from('people').select('id,name').in('id', driverIds) : Promise.resolve({ data: [] }),
      routeKeys.length ? sb.from('routes').select('key,label').in('key', routeKeys) : Promise.resolve({ data: [] }),
      routeKeys.length ? sb.from('stops').select('id,name,town,stop_order,route_key').in('route_key', routeKeys) : Promise.resolve({ data: [] }),
    ]);
    const nameOf  = Object.fromEntries((people || []).map(p => [p.id, p.name]));
    const labelOf = Object.fromEntries((routes || []).map(r => [r.key, r.label]));
    const stopOf  = Object.fromEntries((stops || []).map(s => [s.id, s]));

    // Drive status for every group at once, under one cap (see syncDrive).
    const driveStatus = await Promise.all((subs || []).map(sub =>
      syncDrive(sb, { forDate, routeKey: sub.route_key, driverId: sub.driver_id, create: false, budgetMs: DRIVE_STATUS_BUDGET_MS })));
    const groups = [];
    for (const [gi, sub] of (subs || []).entries()) {
      const prefix = photoPrefix(forDate, sub.route_key, sub.driver_id);
      const { data: files, error: le } = await sb.storage.from(PHOTO_BUCKET).list(prefix, { limit: 1000 });
      if (le && !/not found/i.test(le.message || '')) throw le;
      const paths = (files || []).filter(f => /\.jpe?g$/i.test(f.name)).map(f => `${prefix}/${f.name}`);
      let signed = [];
      if (paths.length) {
        const { data: urls, error: ue } = await sb.storage.from(PHOTO_BUCKET).createSignedUrls(paths, 3600);
        if (ue) throw ue;
        signed = urls || [];
      }
      const photos = signed.filter(u => u && u.signedUrl).map(u => {
        const stopId = String(u.path || '').split('/').pop().replace(/\.jpe?g$/i, '');
        const st = stopOf[stopId] || {};
        return { stop_id: stopId, stop_name: st.name || stopId, town: st.town || '', stop_order: st.stop_order || 0, url: u.signedUrl };
      }).sort((a, b) => a.stop_order - b.stop_order);
      const drive = driveStatus[gi];
      groups.push({
        drive,
        route_key: sub.route_key,
        route_label: labelOf[sub.route_key] || sub.route_key,
        driver_name: nameOf[sub.driver_id] || 'Unknown',
        photos_count: sub.photos_count,
        submitted: !!sub.telegram_message_id,
        updated_at: sub.updated_at,
        photos,
      });
    }
    groups.sort((a, b) => a.route_label.localeCompare(b.route_label));
    return res.status(200).json({ ok: true, for_date: forDate, groups });
  } catch (err) {
    console.error('photo-list error:', err && (err.stack || err.message || err));
    return res.status(500).json({ error: 'server error' });
  }
}

// ─── drive sync (operators) ──────────────────────────────────────────
async function handleDriveSync(req, res) {
  const sess = await requireRole(req, res, ['operator']);
  if (!sess) return;
  const body = parseBody(req);
  const forDate = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
  const routeKey = typeof body.route === 'string' ? body.route : '';
  if (!forDate) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });
  try {
    const sb = supabase();
    let q = sb.from('route_photo_submissions').select('route_key,driver_id').eq('for_date', forDate);
    if (routeKey) q = q.eq('route_key', routeKey);
    const { data: subs, error } = await q;
    if (error) throw error;
    const started = Date.now();
    const results = [];
    for (const sub of subs || []) {
      const left = DRIVE_SYNC_BUDGET_MS - (Date.now() - started);
      if (left <= 0) { results.push({ route_key: sub.route_key, skipped: 'out of time; press again' }); continue; }
      const r = await syncDrive(sb, { forDate, routeKey: sub.route_key, driverId: sub.driver_id, budgetMs: left });
      results.push({ route_key: sub.route_key, ...r });
    }
    return res.status(200).json({ ok: true, for_date: forDate, results });
  } catch (err) {
    console.error('drive-sync error:', err && (err.stack || err.message || err));
    return res.status(500).json({ error: 'server error' });
  }
}

// ─── live system check (operators) ───────────────────────────────────
// Runs the real pipeline with the real settings and reports every step in
// plain words with the fix. Sends no messages. Leaves at most one test file
// in Drive (_system-check/, overwritten each run).
function nextPhotoDay(fromIso) {
  const [y, m, d] = fromIso.split('-').map(Number);
  for (let i = 0; i < 15; i++) {
    const t = new Date(Date.UTC(y, m - 1, d + i));
    const iso = t.toISOString().slice(0, 10);
    if (isPhotoDay(iso)) return iso;
  }
  return null;
}

async function handlePhotoSelftest(req, res) {
  const sess = await requireRole(req, res, ['operator']);
  if (!sess) return;
  const steps = [];
  const failed = new Set();
  async function step(id, label, needs, fn, fix) {
    if (needs.some(n => failed.has(n))) { steps.push({ id, label, status: 'skipped', detail: 'skipped: an earlier step failed' }); failed.add(id); return null; }
    const t0 = Date.now();
    try {
      const detail = await withDeadline(Promise.resolve().then(fn), 10000);
      steps.push({ id, label, status: 'pass', ms: Date.now() - t0, detail: detail || '' });
      return detail;
    } catch (e) {
      failed.add(id);
      const msg = (e && (e.hint || e.message)) || String(e);
      steps.push({ id, label, status: 'fail', ms: Date.now() - t0, detail: String(msg).slice(0, 200), fix });
      return null;
    }
  }
  const sb = supabase();
  const drive = require('../_lib/drive');
  const testBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('ppf-selftest-' + Date.now()), Buffer.alloc(2048, 0x20), Buffer.from([0xff, 0xd9])]);
  const testPath = '_selftest/check.jpg';

  await step('dates', 'Photo days (server, New York time)', [], () => {
    const today = nyToday();
    return isPhotoDay(today) ? `today ${today} IS a photo day` : `today ${today}; next photo day ${nextPhotoDay(today)}`;
  });
  await step('bucket', 'Photo storage exists and is private', [], async () => {
    await ensurePhotoBucket(sb);
    const { data, error } = await sb.storage.getBucket(PHOTO_BUCKET);
    if (error) throw error;
    if (data.public) throw new Error('bucket is public');
    return `bucket "${PHOTO_BUCKET}" is private`;
  }, 'In Supabase → Storage, create a private bucket named box-photos.');
  await step('upload', 'Save a test photo', ['bucket'], async () => {
    const { error } = await sb.storage.from(PHOTO_BUCKET).upload(testPath, testBytes, { contentType: 'image/jpeg', upsert: true });
    if (error) throw error;
    return `${testBytes.length} bytes saved`;
  }, 'Check SUPABASE_SERVICE_ROLE_KEY in Vercel and the box-photos bucket settings.');
  await step('list', 'Find the test photo again', ['upload'], async () => {
    const { data, error } = await sb.storage.from(PHOTO_BUCKET).list('_selftest');
    if (error) throw error;
    if (!(data || []).some(f => f.name === 'check.jpg')) throw new Error('test photo not listed');
    return 'listed';
  });
  await step('signed', 'Open the test photo by link (as /ops/photos does)', ['upload'], async () => {
    const { data, error } = await sb.storage.from(PHOTO_BUCKET).createSignedUrl(testPath, 60);
    if (error) throw error;
    const r = await fetch(data.signedUrl);
    if (!r.ok) throw new Error('link returned HTTP ' + r.status);
    const got = Buffer.from(await r.arrayBuffer());
    if (!got.equals(testBytes)) throw new Error('downloaded bytes differ from the upload');
    return 'same bytes came back';
  });
  await step('cleanup', 'Delete the test photo', ['upload'], async () => {
    const { error } = await sb.storage.from(PHOTO_BUCKET).remove([testPath]);
    if (error) throw error;
    return 'deleted';
  });

  const driveOn = drive.isConfigured();
  await step('drive-config', 'Google Drive copy is set up', [], () => {
    if (!driveOn) {
      const missing = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_DRIVE_REFRESH_TOKEN', 'GOOGLE_DRIVE_PHOTOS_FOLDER_ID']
        .filter(k => !process.env[k]);
      throw new Error('missing in Vercel: ' + missing.join(', '));
    }
    return 'all four settings present';
  }, 'Follow docs/runbooks/google-drive-photos.md steps 1-4.');
  let checkFolder = null;
  await step('drive-signin', 'Google sign-in works and the photos folder is reachable', ['drive-config'], async () => {
    try {
      checkFolder = await drive.ensureDayFolder({ routeKey: '_system-check', forDate: REHEARSAL_DATE, driverName: 'System check' });
    } catch (e) { const c = drive.classifyDriveError(e); throw Object.assign(new Error(c.hint), { hint: c.hint }); }
    return 'signed in; folder ok';
  }, 'See docs/runbooks/google-drive-photos.md, "When the Drive copy stops".');
  await step('drive-upload', 'Copy a test file to Drive and see it there', ['drive-signin'], async () => {
    try {
      await drive.uploadPhoto({ folderId: checkFolder.id, filename: 'check.jpg', buffer: testBytes, mimeType: 'image/jpeg' });
      const names = await drive.listFileNames(checkFolder.id);
      if (!names.has('check.jpg')) throw new Error('uploaded file not listed');
    } catch (e) { const c = e.hint ? e : drive.classifyDriveError(e); throw Object.assign(new Error(c.hint || c.message), { hint: c.hint || c.message }); }
    return 'copied to the photos folder, in _system-check';
  }, 'See docs/runbooks/google-drive-photos.md, "When the Drive copy stops".');

  await step('telegram', 'Telegram bot reachable (no message sent)', [], async () => {
    if (!process.env.TELEGRAM_CHAT_ID) throw new Error('TELEGRAM_CHAT_ID not set');
    const { tgCall } = require('../_lib/telegram');
    const me = await tgCall('getMe', {});
    return me && me.username ? `bot @${me.username}` : 'bot reachable';
  }, 'Check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Vercel.');

  const fails = steps.filter(x => x.status === 'fail').length;
  return res.status(200).json({ ok: fails === 0, failed: fails, ran_at: new Date().toISOString(), steps });
}

// ─── clear rehearsal photos (operators) ──────────────────────────────
async function handleRehearsalClear(req, res) {
  const sess = await requireRole(req, res, ['operator']);
  if (!sess) return;
  try {
    const sb = supabase();
    const { data: subs, error } = await sb.from('route_photo_submissions')
      .select('id,route_key,driver_id').eq('for_date', REHEARSAL_DATE);
    if (error) throw error;
    let removed = 0;
    for (const sub of subs || []) {
      const prefix = photoPrefix(REHEARSAL_DATE, sub.route_key, sub.driver_id);
      const { data: files, error: le } = await sb.storage.from(PHOTO_BUCKET).list(prefix, { limit: 1000 });
      if (le && !/not found/i.test(le.message || '')) throw le;
      const paths = (files || []).map(f => `${prefix}/${f.name}`);
      if (paths.length) {
        const { error: re } = await sb.storage.from(PHOTO_BUCKET).remove(paths);
        if (re) throw re;
        removed += paths.length;
      }
      await sb.from('route_photo_submissions').delete().eq('id', sub.id);
    }
    return res.status(200).json({ ok: true, removed_photos: removed, removed_rows: (subs || []).length });
  } catch (err) {
    console.error('rehearsal-clear error:', err && (err.stack || err.message || err));
    return res.status(500).json({ error: 'server error' });
  }
}
