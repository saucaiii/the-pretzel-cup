// Box photos: storage, never blocking sales, Drive copy, live system check and
// rehearsal. api/driver/submit.js against an in-memory fake Supabase (it
// enforces NOT NULL like Postgres) and a fake Google Drive (can fail or hang).
// No network. The live system check is run for real from /ops/photos.
//
// Run: node --test tests/box-photos.test.mjs   (about 13 s: two cases wait
// out the hanging-Drive time caps on purpose)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
process.env.APP_JWT_SECRET = 'test-secret-only-for-local-smoke-0123456789';
process.env.TELEGRAM_CHAT_ID = '-1000';

// Controllable clock: the photo check uses today's date in New York.
const RealDate = Date;
let NOW = RealDate.parse('2026-12-18T20:00:00Z');   // Fri 3pm New York
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const setClock = iso => { NOW = RealDate.parse(iso); };

const auth = require('../api/_lib/auth.js');

// ── fake supabase ──────────────────────────────────────────────
const DRIVER = '11111111-1111-1111-1111-111111111111';
const OPER   = '22222222-2222-2222-2222-222222222222';
const tables = {
  people: [{ id: DRIVER, name: 'Test Driver', active: true }, { id: OPER, name: 'Test Operator', active: true }],
  routes: [{ key: 'TST', label: 'Test Route' }],
  stops: [
    { id: 's1', route_key: 'TST', active: true,  name: 'Stop One', town: 'TownA', stop_order: 1, singles_drop: 5, doubles_drop: 5 },
    { id: 's2', route_key: 'TST', active: true,  name: 'Stop Two', town: 'TownB', stop_order: 2, singles_drop: 5, doubles_drop: 5 },
    { id: 's3', route_key: 'TST', active: false, name: 'Old Stop', town: 'TownC', stop_order: 3, singles_drop: 5, doubles_drop: 5 },
  ],
  route_photo_submissions: [],
  returns: [],
};
const files = new Map();   // path -> bytes
let bucket = null;
let tgSent = [];

function qb(name) {
  let rows = () => tables[name];
  const filters = [];
  let op = 'select', payload = null, conflict = null;
  const apply = () => tables[name].filter(r => filters.every(f => f(r)));
  const api = {
    select() { return api; },
    eq(k, v) { filters.push(r => r[k] === v); return api; },
    is(k, v) { filters.push(r => (r[k] ?? null) === v); return api; },
    in(k, vs) { filters.push(r => vs.includes(r[k])); return api; },
    order() { return api; },
    gte() { return api; }, lte() { return api; },
    update(p) { op = 'update'; payload = p; return api; },
    delete() { op = 'delete'; return api; },
    insert(p) { op = 'insert'; payload = p; return api; },
    upsert(p, o) { op = 'upsert'; payload = p; conflict = (o && o.onConflict || 'id').split(','); return api; },
    run() {
      if (op === 'select') return { data: apply(), error: null };
      if (op === 'delete') { const gone = apply(); tables[name] = tables[name].filter(r => !gone.includes(r)); return { data: gone, error: null }; }
      const list = Array.isArray(payload) ? payload : [payload];
      const out = [];
      const NOT_NULL = { route_photo_submissions: ['drive_folder_id', 'drive_folder_link', 'for_date', 'route_key', 'driver_id'] };
      if ((op === 'insert' || op === 'upsert') && NOT_NULL[name]) {
        for (const p of list) for (const c of NOT_NULL[name]) {
          if (p[c] === undefined || p[c] === null) return { data: [], error: { code: '23502', message: `null value in column "${c}" violates not-null constraint` } };
        }
      }
      for (const p of list) {
        if (op === 'update') { apply().forEach(r => { Object.assign(r, p); out.push(r); }); continue; }
        let hit = op === 'upsert' ? tables[name].find(r => conflict.every(c => r[c] === p[c])) : null;
        if (hit) Object.assign(hit, p);
        else { hit = { id: 'row' + (tables[name].length + 1), photos_count: 0, telegram_message_id: null, ...p }; tables[name].push(hit); }
        out.push(hit);
      }
      return { data: out, error: null };
    },
    maybeSingle() { const r = api.run(); return Promise.resolve({ data: r.data[0] || null, error: r.error || null }); },
    single() { const r = api.run(); return Promise.resolve({ data: r.data[0], error: r.error || (r.data[0] ? null : { message: 'no row' }) }); },
    then(res, rej) { return Promise.resolve(api.run()).then(res, rej); },
  };
  return api;
}
const fake = {
  from: qb,
  storage: {
    async getBucket(id) { return bucket === id ? { data: { id, public: false }, error: null } : { data: null, error: { message: 'Bucket not found' } }; },
    async createBucket(id, opts) { if (opts.public !== false) throw new Error('bucket must be private'); bucket = id; return { data: { name: id }, error: null }; },
    from(b) {
      return {
        async upload(path, buf, opts) {
          if (b !== bucket) return { error: { message: 'Bucket not found' } };
          if (files.has(path) && !opts.upsert) return { error: { message: 'exists' } };
          files.set(path, buf); return { data: { path }, error: null };
        },
        async list(prefix) {
          const names = [...files.keys()].filter(p => p.startsWith(prefix + '/')).map(p => ({ name: p.slice(prefix.length + 1) }));
          return { data: names, error: null };
        },
        async download(path) {
          if (!files.has(path)) return { data: null, error: { message: 'Object not found' } };
          return { data: new Blob([files.get(path)]), error: null };
        },
        async remove(paths) { paths.forEach(p => files.delete(p)); return { data: paths, error: null }; },
        async createSignedUrl(path) { return { data: { signedUrl: 'https://signed.example.com/' + path }, error: null }; },
        async createSignedUrls(paths) { return { data: paths.map(p => ({ path: p, signedUrl: 'https://signed.example.com/' + p })), error: null }; },
      };
    },
  },
};
auth.__setSupabaseForTests(fake);

// Telegram stub
const tg = require('../api/_lib/telegram.js');
tg.tgCall = async (m, body) => { if (m === 'getMe') return { username: 'ppf_test_bot' }; tgSent.push(body.text); return { message_id: 42 }; };
// Signed-URL downloads in the live system check
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, o) => {
  const u = String(url);
  if (u.startsWith('https://signed.example.com/')) {
    const b = files.get(u.slice('https://signed.example.com/'.length));
    return b ? new Response(b) : new Response('missing', { status: 404 });
  }
  return realFetch(url, o);
};
// Sheet stub
const sheet = require('../api/_lib/sheet.js');
sheet.appendRouteRow = async () => ({ ok: true });
sheet.appendBoxPhotoRow = async () => ({ ok: true });

const handler = require('../api/driver/submit.js');

async function call({ method = 'GET', query = {}, body, who = DRIVER, role = 'driver' }) {
  const token = await auth.signSession({ sub: who, name: who === DRIVER ? 'Test Driver' : 'Test Operator', role });
  const req = { method, query, body, headers: { cookie: `ppf_session=${token}`, host: 'preview-abc.vercel.app' } };
  let status = 200, json = null;
  const res = { setHeader() {}, status(s) { status = s; return res; }, json(j) { json = j; return res; } };
  await handler(req, res);
  return { status, json };
}

const results = [];
const ok = (cond, msg) => { results.push([!!cond, msg]); };
const jpeg = Buffer.alloc(4096, 7).toString('base64');
const FRI = '2026-12-18';
const THU = '2026-12-17';

// 1. status before any upload
let r = await call({ query: { action: 'photo-status', forDate: FRI, routeKey: 'TST' } });
ok(r.status === 200 && r.json.required && r.json.photos_count === 0 && r.json.stops_total === 2, 'status: 0/2 before uploads');

// 2. upload s1 creates private bucket and counts 1
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FRI, routeKey: 'TST', stopId: 's1', file: jpeg } });
ok(r.status === 200 && r.json.photos_count === 1 && r.json.stops_total === 2, 'upload s1 -> 1/2');
ok(bucket === 'box-photos', 'bucket created (private)');
ok(files.has(`${FRI}/TST/${DRIVER}/s1.jpg`), 'stored at date/route/driver/stop.jpg');
ok(/\/ops\/photos\?date=2026-12-18&route=TST$/.test(r.json.folder_link), 'link points at /ops/photos');

// 3. retake s1 does not double count
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FRI, routeKey: 'TST', stopId: 's1', file: jpeg } });
ok(r.status === 200 && r.json.photos_count === 1, 'retake s1 stays 1/2');

// 4. inactive stop is refused
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FRI, routeKey: 'TST', stopId: 's3', file: jpeg } });
ok(r.status === 409, 'inactive stop refused');

// 5. non photo day refused
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: '2026-12-19', routeKey: 'TST', stopId: 's1', file: jpeg } });
ok(r.status === 400, 'non photo day refused');

// 6. MISSING PHOTOS NEVER BLOCK SALES: submit at 1/2 saves the sales, and
//    Telegram names the stop with no photo, once.
const entries = [{ stopId: 's1', soldSingles: 1, soldDoubles: 0 }, { stopId: 's2', soldSingles: 0, soldDoubles: 1 }];
const salesSaved = d => tables.returns.filter(x => x.for_date === d).length === 2;
r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
ok(r.status === 200 && salesSaved(THU) && JSON.stringify(r.json.missing_photos) === '["Stop Two"]', '1 photo missing: sales are saved');
ok(tgSent.length === 1 && /1 of 2 boxes documented/.test(tgSent[0]) && /No photo for: Stop Two/.test(tgSent[0]), '1 photo missing: Telegram names the stop');
await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
ok(tgSent.length === 1, '1 photo missing: re-submit does not post again');

// 6b. no photos at all: still saved, posted once
tables.returns = [];
const DRIVER0 = '44444444-4444-4444-4444-444444444444';
tables.people.push({ id: DRIVER0, name: 'No Photo Driver', active: true });
for (let i = 0; i < 2; i++) r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries }, who: DRIVER0 });
ok(r.status === 200 && salesSaved(THU) && tgSent.length === 2 && /0 of 2 boxes.*\n\n.*Stop One, Stop Two/.test(tgSent[1]), 'no photos: sales saved, Telegram lists every stop, once');

// 6c. photo storage broken, hanging, or its table failing: sales still saved
const realFrom = fake.storage.from, realQb = fake.from;
for (const [what, breakIt] of [
  ['storage error', () => { fake.storage.from = () => ({ list: async () => ({ data: null, error: { message: 'storage down' } }) }); }],
  ['storage hang', () => { fake.storage.from = () => ({ list: () => new Promise(() => {}) }); }],
  ['photo table error', () => { fake.from = n => { if (n === 'route_photo_submissions') throw new Error('table down'); return realQb(n); }; }],
]) {
  tables.returns = []; const before = tgSent.length;
  tables.route_photo_submissions.forEach(x => { x.telegram_message_id = null; });
  breakIt();
  const t = RealDate.now();
  r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
  ok(r.status === 200 && r.json.photo_error && salesSaved(THU) && RealDate.now() - t < 7500, `${what}: sales are saved anyway`);
  if (what === 'storage error') ok(tgSent.length === before + 1 && /could not be checked/.test(tgSent.at(-1)), 'storage error: Telegram is told');
  fake.storage.from = realFrom; fake.from = realQb;
}
// 6d. Telegram down: sales still saved
tables.returns = [];
const realTg = tg.tgCall; tg.tgCall = async () => { throw new Error('telegram down'); };
tables.route_photo_submissions.forEach(x => { x.telegram_message_id = null; });
r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
ok(r.status === 200 && r.json.telegram_error && salesSaved(THU), 'Telegram down: sales are saved anyway');
ok(tables.route_photo_submissions[0].telegram_message_id === null, 'Telegram down: the next submit tries again');

// 6e. Telegram or the photo log sheet hanging: the driver still gets an answer
for (const what of ['Telegram', 'photo log sheet']) {
  tables.returns = []; tables.route_photo_submissions.forEach(x => { x.telegram_message_id = null; });
  tg.tgCall = what === 'Telegram' ? () => new Promise(() => {}) : realTg;
  sheet.appendBoxPhotoRow = what === 'Telegram' ? async () => ({ ok: true }) : () => new Promise(() => {});
  const t = RealDate.now();
  r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
  ok(r.status === 200 && salesSaved(THU) && RealDate.now() - t < 15000, `${what} hangs: sales saved and the driver gets an answer`);
}
sheet.appendBoxPhotoRow = async () => ({ ok: true });
// 6f. two submits at the same moment post once
tables.route_photo_submissions.forEach(x => { x.telegram_message_id = null; });
const n0 = tgSent.length;
tg.tgCall = async (...a) => { await new Promise(z => setTimeout(z, 50)); return realTg(...a); };
const both = await Promise.all([0, 1].map(() => call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } })));
ok(both.every(x => x.status === 200) && tgSent.length === n0 + 1, 'two submits at once post to Telegram once');
tg.tgCall = realTg;
tables.route_photo_submissions = tables.route_photo_submissions.filter(x => x.driver_id !== DRIVER0);
tables.route_photo_submissions.forEach(x => { x.telegram_message_id = null; });
tgSent = [];

// 7. status lists done stop ids
r = await call({ query: { action: 'photo-status', forDate: FRI, routeKey: 'TST' } });
ok(JSON.stringify(r.json.done_stop_ids) === '["s1"]', 'status done_stop_ids = [s1]');

// 8. upload s2 -> 2/2, then submit passes and posts Telegram once
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FRI, routeKey: 'TST', stopId: 's2', file: jpeg } });
ok(r.json.photos_count === 2, 'upload s2 -> 2/2');
r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
ok(r.status === 200 && r.json.telegram_posted, 'driver submit passes, telegram posted');
ok(tgSent.length === 1 && tgSent[0].includes('/ops/photos?date=2026-12-18&route=TST'), 'telegram text has ops link');
r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
ok(r.status === 200 && tgSent.length === 1, 're-submit does not post again');

// 8b. stale row count (overlapping uploads): gate trusts storage, not the row
const rowA = tables.route_photo_submissions.find(r => r.for_date === FRI);
rowA.photos_count = 1;
rowA.telegram_message_id = 42;
r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries } });
ok(r.status === 200 && r.json.photos_count === 2 && rowA.photos_count === 2, 'stale row count (1): recounted to 2 and the row is fixed');

// 8c. non-JPEG refused; link uses the production host even from a preview
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FRI, routeKey: 'TST', stopId: 's1', file: jpeg, mimeType: 'image/png' } });
ok(r.status === 415, 'non-JPEG refused');
ok(rowA.drive_folder_link.startsWith('https://the-pretzel-cup.vercel.app/ops/photos'), 'link uses production host');

// 8d. THE REPORTED BUG: Saturday submit of Friday's sheet never asks for photos,
//     even by a driver who uploaded no photos at all.
setClock('2026-12-19T15:00:00Z');   // Sat 10am New York
const DRIVER2 = '33333333-3333-3333-3333-333333333333';
tables.people.push({ id: DRIVER2, name: 'Second Driver', active: true });
r = await call({ method: 'POST', body: { forDate: FRI, routeKey: 'TST', entries }, who: DRIVER2 });
ok(r.status === 200 && r.json.photo_day === false, 'Saturday: Friday sheet submits with no photos');
// Late Friday night in New York (01:30 UTC Saturday) is still Friday.
setClock('2026-12-19T01:30:00Z');
r = await call({ method: 'POST', body: { forDate: THU, routeKey: 'TST', entries }, who: DRIVER2 });
ok(r.status === 200 && r.json.photo_day === true, 'Friday 8:30pm New York is still the photo day (UTC already Saturday)');
setClock('2026-12-18T20:00:00Z');
tables.route_photo_submissions = tables.route_photo_submissions.filter(x => x.driver_id !== DRIVER2);

// 9. operator backfill on 12-04 with no photos
r = await call({ method: 'POST', body: { forDate: '2026-12-04', routeKey: 'TST', entries }, who: OPER, role: 'operator' });
ok(r.status === 200, 'operator can backfill a photo day without photos');

// 10. photo-list: operator gets signed URLs, driver refused
r = await call({ query: { action: 'photo-list', date: FRI, route: 'TST' }, who: OPER, role: 'operator' });
ok(r.status === 200 && r.json.groups.length === 1 && r.json.groups[0].photos.length === 2 && r.json.groups[0].photos[0].stop_name === 'Stop One', 'photo-list returns 2 signed photos in stop order');
r = await call({ query: { action: 'photo-list', date: FRI } });
ok(r.status === 403 || r.status === 401, 'photo-list refused for drivers');

// ── Google Drive copy (fake Drive) ─────────────────────────────
const drive = require('../api/_lib/drive.js');
const dfolders = new Map();   // id -> { name, parent, link }
const dfiles = new Map();     // folderId -> Set(names)
let driveDown = false, driveHang = false;
const down = async () => { if (driveHang) await new Promise(() => {}); if (driveDown) { const e = new Error('invalid_grant'); e.response = { status: 400, data: { error: 'invalid_grant' } }; throw e; } };
const findF = (parent, name) => { for (const [id, f] of dfolders) if (f.parent === parent && f.name === name) return { id, webViewLink: f.link }; return null; };
const mkF = (parent, name) => { const id = 'f' + (dfolders.size + 1); const link = 'https://drive.google.com/drive/folders/' + id; dfolders.set(id, { name, parent, link }); return { id, webViewLink: link }; };
drive.isConfigured = () => true;
drive.ensureDayFolder = async ({ routeKey, forDate, driverName }) => {
  await down();
  const r = findF('ROOT', routeKey) || mkF('ROOT', routeKey);
  const n = `${forDate.replace(/-/g, '')} - ${driverName}`;
  return findF(r.id, n) || mkF(r.id, n);
};
drive.findDayFolder = async ({ routeKey, forDate, driverName }) => {
  await down();
  const r = findF('ROOT', routeKey); if (!r) return null;
  return findF(r.id, `${forDate.replace(/-/g, '')} - ${driverName}`);
};
drive.listFileNames = async (id) => { await down(); return new Set(dfiles.get(id) || []); };
drive.uploadPhoto = async ({ folderId, filename }) => { await down(); if (!dfiles.has(folderId)) dfiles.set(folderId, new Set()); dfiles.get(folderId).add(filename); return { created: true }; };

ok(drive.classifyDriveError(Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } })).kind === 'auth_expired', 'expired Google sign-in is named as such');

const JAN1 = '2027-01-01', DEC31 = '2026-12-31';
setClock('2027-01-01T20:00:00Z');   // Fri 3pm New York
tgSent = [];

// a. Drive up: upload copies the photo into <route>/<YYYYMMDD - driver>/<NN-stop>.jpg
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: JAN1, routeKey: 'TST', stopId: 's1', file: jpeg } });
const dayF = findF(findF('ROOT', 'TST').id, '20270101 - Test Driver');
ok(r.status === 200 && r.json.drive.ok && dayF && dfiles.get(dayF.id).has('01-Stop One.jpg'), 'Drive up: photo copied to TST/20270101 - Test Driver/01-Stop One.jpg');

// b. Drive down: the upload still succeeds and counts
driveDown = true;
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: JAN1, routeKey: 'TST', stopId: 's2', file: jpeg } });
ok(r.status === 200 && r.json.photos_count === 2 && r.json.drive.ok === false && r.json.drive.kind === 'auth_expired', 'Drive down: upload still 200, counted, Drive error reported');

// c. Drive back: submit catches up the missing copy and posts the Drive link, no warning
driveDown = false;
r = await call({ method: 'POST', body: { forDate: DEC31, routeKey: 'TST', entries } });
ok(r.status === 200 && r.json.drive_sync.copied === 2 && r.json.drive_sync.total === 2, 'submit: missing Drive copy synced (2/2)');
ok(tgSent.length === 1 && tgSent[0].includes(dayF.webViewLink) && !tgSent[0].includes('not in Google Drive'), 'Telegram posts the Drive folder link, no warning');

// d. Drive down for a whole route: driver still submits; Telegram warns and links /ops/photos
driveDown = true;
for (const st of ['s1', 's2']) await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: JAN1, routeKey: 'TST', stopId: st, file: jpeg }, who: DRIVER2 });
r = await call({ method: 'POST', body: { forDate: DEC31, routeKey: 'TST', entries }, who: DRIVER2 });
ok(r.status === 200 && tgSent.length === 2 && /2 photos not in Google Drive yet/.test(tgSent[1]) && tgSent[1].includes('/ops/photos?date=2027-01-01'), 'Drive down at submit: route submits, Telegram warns + links /ops/photos');

// e. ops: photo-list shows Drive status; drive-sync copies the missing ones
driveDown = false;
r = await call({ query: { action: 'photo-list', date: JAN1, route: 'TST' }, who: OPER, role: 'operator' });
const g1 = r.json.groups.find(g => g.driver_name === 'Test Driver'), g2 = r.json.groups.find(g => g.driver_name === 'Second Driver');
ok(g1.drive.copied === 2 && g1.drive.total === 2 && g2.drive.copied === 0, 'photo-list: Drive status per driver (2/2 and 0 copied)');
r = await call({ method: 'POST', query: { action: 'drive-sync' }, body: { date: JAN1, route: 'TST' }, who: OPER, role: 'operator' });
ok(r.status === 200 && r.json.results.length === 2 && r.json.results.every(x => x.copied === x.total), 'drive-sync: every stored photo now in Drive');
r = await call({ method: 'POST', query: { action: 'drive-sync' }, body: { date: JAN1 } });
ok(r.status === 403 || r.status === 401, 'drive-sync refused for drivers');

// f. second upload for a row that exists must not hit NOT NULL (reviewer finding 1)
driveDown = false;
const FEB = '2027-01-15';
setClock('2027-01-15T20:00:00Z');
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FEB, routeKey: 'TST', stopId: 's1', file: jpeg } });
const r2 = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FEB, routeKey: 'TST', stopId: 's2', file: jpeg } });
ok(r.status === 200 && r2.status === 200 && r2.json.photos_count === 2, '2nd photo on an existing row saves (no NOT NULL failure)');

// g. a hanging Google never holds up the driver or the ops page beyond the caps
driveHang = true;
let t0 = RealDate.now();
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: FEB, routeKey: 'TST', stopId: 's1', file: jpeg } });
const upMs = RealDate.now() - t0;
ok(r.status === 200 && r.json.drive.ok === false && upMs < 8500, `hanging Drive: upload still 200 in ${upMs} ms (cap 7 s)`);
t0 = RealDate.now();
r = await call({ query: { action: 'photo-list', date: FEB }, who: OPER, role: 'operator' });
const listMs = RealDate.now() - t0;
ok(r.status === 200 && r.json.groups.length === 1 && r.json.groups[0].drive.error.kind === 'timeout' && listMs < 6500, `hanging Drive: /ops/photos loads in ${listMs} ms and says timeout`);
driveHang = false;

// h. live system check: everything up
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || 'test';
driveDown = false; driveHang = false;
r = await call({ method: 'POST', query: { action: 'photo-selftest' }, body: {}, who: OPER, role: 'operator' });
const st = id => r.json.steps.find(x => x.id === id);
ok(r.status === 200 && r.json.ok === true && r.json.steps.every(x => x.status === 'pass'), 'system check: all steps pass when everything is up');
ok(st('signed').detail === 'same bytes came back' && !files.has('_selftest/check.jpg'), 'system check: test photo round-trips by link and is deleted');
ok(/@ppf_test_bot/.test(st('telegram').detail) && tgSent.length === 2, 'system check: Telegram checked with getMe, no message sent');
ok(/next photo day 2027-01-29|IS a photo day/.test(st('dates').detail), 'system check: reports today and the next photo day (New York)');

// i. system check with Drive sign-in broken: names the problem, skips what depends on it
driveDown = true;
r = await call({ method: 'POST', query: { action: 'photo-selftest' }, body: {}, who: OPER, role: 'operator' });
ok(r.json.ok === false && st('drive-signin').status === 'fail' && /re-run scripts\/setup\/google-drive-auth/.test(st('drive-signin').detail)
   && st('drive-upload').status === 'skipped' && st('upload').status === 'pass', 'system check: expired Google sign-in is named, Drive upload skipped, storage still checked');
driveDown = false;

// j. system check with Drive not set up: lists the missing setting names
const realIsConfigured = drive.isConfigured;
drive.isConfigured = () => false;
const saved = process.env.GOOGLE_DRIVE_REFRESH_TOKEN; delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
r = await call({ method: 'POST', query: { action: 'photo-selftest' }, body: {}, who: OPER, role: 'operator' });
ok(st('drive-config').status === 'fail' && /GOOGLE_DRIVE_REFRESH_TOKEN/.test(st('drive-config').detail) && st('drive-config').fix, 'system check: Drive not set up lists the missing settings and the fix');
drive.isConfigured = realIsConfigured; if (saved) process.env.GOOGLE_DRIVE_REFRESH_TOKEN = saved;
r = await call({ method: 'POST', query: { action: 'photo-selftest' }, body: {} });
ok(r.status === 403 || r.status === 401, 'system check refused for drivers');

// k. rehearsal: drivers cannot use the reserved date; operators can, Drive copy goes to _rehearsal
const REH = '2099-01-09';
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: REH, routeKey: 'TST', stopId: 's1', file: jpeg } });
ok(r.status === 403, 'rehearsal date refused for drivers');
r = await call({ method: 'POST', query: { action: 'photo' }, body: { forDate: REH, routeKey: 'TST', stopId: 's1', file: jpeg }, who: OPER, role: 'operator' });
const rehF = findF('ROOT', '_rehearsal') && findF(findF('ROOT', '_rehearsal').id, '20990109 - Test Operator');
ok(r.status === 200 && r.json.drive.ok && rehF && dfiles.get(rehF.id).has('01-Stop One.jpg'), 'rehearsal upload works and copies to Drive _rehearsal/, not the route folder');
ok(!findF(findF('ROOT', 'TST').id, '20990109 - Test Operator'), 'rehearsal never touches the real route folder in Drive');
r = await call({ method: 'POST', query: { action: 'rehearsal-clear' }, body: {}, who: OPER, role: 'operator' });
ok(r.status === 200 && r.json.removed_photos === 1 && ![...files.keys()].some(k => k.startsWith(REH))
   && !tables.route_photo_submissions.some(x => x.for_date === REH), 'rehearsal-clear removes rehearsal photos and rows');

test('box photos', async (t) => {
  for (const [cond, msg] of results) await t.test(msg, () => assert.ok(cond, msg));
});

// A typo in an inline script leaves the page stuck on "Loading…".
test('photo page scripts parse', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  for (const f of ['driver/index.html', 'ops/photos/index.html']) {
    const html = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    const scripts = html.split('<script>').slice(1).map(x => x.split('</script>')[0]);
    assert.ok(scripts.length, f + ' has an inline script');
    for (const code of scripts) assert.doesNotThrow(() => new vm.Script(code), f);
  }
});
