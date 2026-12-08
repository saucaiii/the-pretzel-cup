// Smoke test for photo-visit-date fix.
// Extracts the PhotoDay IIFE helpers (isPhotoDay, todayIso) from
// driver/index.html and runs them against a mocked `new Date()`.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '..', 'driver', 'index.html'), 'utf8');

const m = html.match(/const PhotoDay = \(\(\) => \{([\s\S]*?)\n  \/\/ Per-stop state kept/);
if (!m) throw new Error('could not find PhotoDay helpers block');
const helpers = m[1];

function withMockNow(isoLocal, fn) {
  const real = globalThis.Date;
  const stub = function (...args) {
    if (args.length === 0) return new real(isoLocal);
    return new real(...args);
  };
  stub.now = () => new real(isoLocal).getTime();
  stub.UTC = real.UTC;
  stub.parse = real.parse;
  stub.prototype = real.prototype;
  Object.setPrototypeOf(stub, real);
  globalThis.Date = stub;
  try { return fn(); } finally { globalThis.Date = real; }
}

function loadPD() {
  return new Function(helpers + '\nreturn { isPhotoDay, todayIso, ANCHOR, PERIOD };')();
}

const checks = [];
const assertEq = (label, got, want) => checks.push({ label, got, want, pass: got === want });

// 9am ET → ISO with offset, so new Date() yields that moment.
const FRI = '2026-12-04T14:00:00Z';
const SAT = '2026-12-05T14:00:00Z';
const FRI2 = '2026-12-18T14:00:00Z';
const SAT2 = '2026-12-19T14:00:00Z';
const NY_FRI = '2027-01-01T14:00:00Z';
const WED = '2026-12-16T14:00:00Z';

withMockNow(FRI, () => {
  const pd = loadPD();
  assertEq('ANCHOR is 2026-12-04', pd.ANCHOR, '2026-12-04');
  assertEq('PERIOD is 14',          pd.PERIOD, 14);
  assertEq('Fri 12-04 todayIso()',             pd.todayIso(),               '2026-12-04');
  assertEq('Fri 12-04 isPhotoDay(todayIso())', pd.isPhotoDay(pd.todayIso()), true);
});
withMockNow(SAT, () => {
  const pd = loadPD();
  assertEq('Sat 12-05 todayIso()',             pd.todayIso(),               '2026-12-05');
  assertEq('Sat 12-05 isPhotoDay(todayIso())', pd.isPhotoDay(pd.todayIso()), false);
});
withMockNow(FRI2, () => {
  const pd = loadPD();
  assertEq('Fri 12-18 todayIso()',             pd.todayIso(),               '2026-12-18');
  assertEq('Fri 12-18 isPhotoDay(today)',      pd.isPhotoDay(pd.todayIso()), true);
});
withMockNow(SAT2, () => {
  const pd = loadPD();
  assertEq('Sat 12-19 isPhotoDay(today)',      pd.isPhotoDay(pd.todayIso()), false);
});
withMockNow(NY_FRI, () => {
  const pd = loadPD();
  assertEq('Fri 2027-01-01 todayIso()',        pd.todayIso(),               '2027-01-01');
  assertEq('Fri 2027-01-01 isPhotoDay(today)', pd.isPhotoDay(pd.todayIso()), true);
});
withMockNow(WED, () => {
  const pd = loadPD();
  assertEq('Wed 12-16 isPhotoDay(today)',      pd.isPhotoDay(pd.todayIso()), false);
});

let fail = 0;
for (const c of checks) {
  const mark = c.pass ? '✓' : '✗';
  console.log(`${mark} ${c.label} — got ${JSON.stringify(c.got)} want ${JSON.stringify(c.want)}`);
  if (!c.pass) fail++;
}
console.log('');
if (fail) { console.log(`FAIL ${fail}/${checks.length}`); process.exit(1); }
console.log(`ALL GREEN ✅ ${checks.length}/${checks.length}`);
