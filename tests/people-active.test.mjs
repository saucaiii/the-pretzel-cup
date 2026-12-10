// Staff offboarding (migration p27): people.active, session revocation,
// roster filtering and the operator people API.
//
// No network and no database: api/_lib/auth.js gets a fake Supabase
// client through its test seam. The SQL functions themselves
// (verify_pin, deactivate_person, ...) are NOT exercised here; they
// need a real Postgres.
//
// Run: node --test tests/people-active.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.env.APP_JWT_SECRET = 'test-only-secret-not-used-anywhere-else';

const auth = require('../api/_lib/auth.js');
const signin = require('../api/auth/signin.js');
const schedule = require('../api/schedule.js');
const timeOff = require('../api/time-off.js');

// Synthetic roster. Ids are made up.
const OP = 'aaaaaaaa-0000-4000-8000-000000000001';
const DRIVER = 'aaaaaaaa-0000-4000-8000-000000000002';
const LEFT = 'aaaaaaaa-0000-4000-8000-000000000003';
const GHOST = 'aaaaaaaa-0000-4000-8000-000000000009';

function roster() {
  return [
    { id: OP, name: 'Op', role: 'operator', active: true, created_at: '2026-01-01' },
    { id: DRIVER, name: 'Dee', role: 'driver', active: true, created_at: '2026-01-02' },
    { id: LEFT, name: 'Lee', role: 'driver', active: false, created_at: '2026-01-03', deactivated_at: '2026-12-01' },
  ];
}

// Minimal chainable stand-in for the supabase-js query builder.
function fakeSupabase(cfg = {}) {
  const state = {
    people: cfg.people || roster(),
    selects: 0,          // number of people reads that reached the "DB"
    rpcCalls: [],
    inserts: [],
    updates: [],
    error: cfg.error || null,           // error for every people read
    rpc: cfg.rpc || {},                 // name -> (args) => ({ data, error })
  };
  function query(table) {
    const filters = [];
    let op = 'select';
    let payload = null;
    const run = () => {
      if (table === 'people' && op === 'select') {
        state.selects++;
        if (state.error) return { data: null, error: state.error };
        return { data: state.people.filter(r => filters.every(([c, v]) => r[c] === v)), error: null };
      }
      if (op === 'insert') { state.inserts.push({ table, payload }); return { data: [{ id: 'new', ...payload }], error: null }; }
      if (op === 'update') { state.updates.push({ table, payload, filters }); return { data: [{ ...payload }], error: null }; }
      return { data: [], error: null };
    };
    const q = {
      select() { return q; },
      insert(p) { op = 'insert'; payload = p; return q; },
      update(p) { op = 'update'; payload = p; return q; },
      eq(c, v) { filters.push([c, v]); return q; },
      order() { return q; },
      not() { return q; },
      in() { return q; },
      async maybeSingle() { const r = run(); return { data: r.data ? r.data[0] || null : null, error: r.error }; },
      async single() {
        const r = run();
        if (r.error) return r;
        if (!r.data[0]) return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
        return { data: r.data[0], error: null };
      },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return q;
  }
  return {
    state,
    from: query,
    async rpc(name, args) {
      state.rpcCalls.push({ name, args });
      const h = state.rpc[name];
      return h ? h(args) : { data: true, error: null };
    },
  };
}

async function cookieFor(sub, role = 'driver', name = 'X') {
  const token = await auth.signSession({ sub, name, role });
  return `${auth.COOKIE_NAME}=${token}`;
}
function mkReq({ method = 'GET', cookie = '', query = {}, body } = {}) {
  return { method, headers: { cookie }, query, body };
}
function mkRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
}
function use(cfg) {
  const sb = fakeSupabase(cfg);
  auth.__setSupabaseForTests(sb);
  auth.__resetSessionCache();
  return sb;
}

beforeEach(() => { auth.__setSupabaseForTests(null); auth.__resetSessionCache(); });

// ─── readSession / requireRole ─────────────────────────────────────

test('active person: session accepted and the answer is cached', async () => {
  const sb = use();
  const req = mkReq({ cookie: await cookieFor(DRIVER) });
  const a = await auth.readSession(req);
  const b = await auth.readSession(req);
  assert.equal(a.sub, DRIVER);
  assert.equal(b.sub, DRIVER);
  assert.equal(sb.state.selects, 1, 'second read must come from the cache');
});

test('inactive person: a still-valid cookie is rejected', async () => {
  use();
  const req = mkReq({ cookie: await cookieFor(LEFT) });
  assert.equal(await auth.readSession(req), null);
  const res = mkRes();
  assert.equal(await auth.requireRole(req, res, ['driver', 'operator']), false);
  assert.equal(res.statusCode, 401);
});

test('person row missing: session rejected', async () => {
  use();
  assert.equal(await auth.readSession(mkReq({ cookie: await cookieFor(GHOST) })), null);
});

test('store-portal session: no people lookup at all', async () => {
  const sb = use();
  const sess = await auth.readSession(mkReq({ cookie: await cookieFor('stop-123', 'store') }));
  assert.equal(sess.role, 'store');
  assert.equal(sb.state.selects, 0);
});

test('dual-role session: only active is checked, not the role', async () => {
  use();
  // Dee's row says driver; she signed in with a secondary role.
  const sess = await auth.readSession(mkReq({ cookie: await cookieFor(DRIVER, 'baker') }));
  assert.equal(sess.role, 'baker');
});

test('before the migration (column missing): sessions are allowed', async () => {
  for (const code of ['42703', 'PGRST204']) {
    use({ error: { code, message: 'column people.active does not exist' } });
    const sess = await auth.readSession(mkReq({ cookie: await cookieFor(LEFT) }));
    assert.ok(sess, `code ${code} must fail soft`);
  }
});

test('database error with nothing cached: session rejected, never throws', async () => {
  use({ error: { code: '57014', message: 'timeout' } });
  assert.equal(await auth.readSession(mkReq({ cookie: await cookieFor(DRIVER) })), null);
});

test('database error after the cache expired: last known answer is kept', async () => {
  const sb = use();
  const req = mkReq({ cookie: await cookieFor(DRIVER) });
  assert.ok(await auth.readSession(req));
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5 * 60 * 1000;
    sb.state.error = { code: '57014', message: 'timeout' };
    assert.ok(await auth.readSession(req), 'stale "active" answer is reused');
    assert.equal(sb.state.selects, 2, 'the expired entry triggered a fresh read');
  } finally { Date.now = realNow; }
});

test('deactivation reaches a cached session once the cache entry is dropped', async () => {
  const sb = use();
  const req = mkReq({ cookie: await cookieFor(DRIVER) });
  assert.ok(await auth.readSession(req));
  sb.state.people.find(p => p.id === DRIVER).active = false;
  assert.ok(await auth.readSession(req), 'still cached (up to 60 s on a warm function)');
  auth.forgetSession(DRIVER);
  assert.equal(await auth.readSession(req), null);
});

test('no cookie or a forged cookie: rejected without a lookup', async () => {
  const sb = use();
  assert.equal(await auth.readSession(mkReq()), null);
  assert.equal(await auth.readSession(mkReq({ cookie: `${auth.COOKIE_NAME}=not.a.jwt` })), null);
  assert.equal(sb.state.selects, 0);
});

// ─── sign-in roster ────────────────────────────────────────────────

test('sign-in picker lists active people only', async () => {
  use();
  const res = mkRes();
  await signin(mkReq({ method: 'GET' }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.people.map(p => p.name), ['Op', 'Dee']);
});

// ─── operator people API ───────────────────────────────────────────

async function people(method, { id, body, as = OP, role = 'operator', cfg } = {}) {
  const sb = use(cfg);
  const res = mkRes();
  const query = { resource: 'people' };
  if (id) query.id = id;
  await schedule(mkReq({ method, cookie: await cookieFor(as, role), query, body }), res);
  return { res, sb };
}

test('people list: operator sees inactive people with the flag', async () => {
  const { res } = await people('GET');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.people.find(p => p.id === LEFT).active, false);
});

test('people API is operator only', async () => {
  const { res } = await people('GET', { as: DRIVER, role: 'driver' });
  assert.equal(res.statusCode, 403);
});

test('deactivate: calls deactivate_person with the hand-over target', async () => {
  const { res, sb } = await people('PATCH', { id: DRIVER, body: { active: false, transfer_to: OP } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(sb.state.rpcCalls, [{ name: 'deactivate_person', args: { p_id: DRIVER, p_transfer_to: OP } }]);
});

test('deactivate with no hand-over passes null', async () => {
  const { sb } = await people('PATCH', { id: DRIVER, body: { active: false } });
  assert.equal(sb.state.rpcCalls[0].args.p_transfer_to, null);
});

test('an operator cannot deactivate themself', async () => {
  const { res, sb } = await people('PATCH', { id: OP, body: { active: false } });
  assert.equal(res.statusCode, 400);
  assert.equal(sb.state.rpcCalls.length, 0);
});

test('last active operator: the database refusal becomes a 409', async () => {
  const { res } = await people('PATCH', {
    id: DRIVER, body: { active: false },
    cfg: { rpc: { deactivate_person: () => ({ data: null, error: { message: 'cannot deactivate the last active operator' } }) } },
  });
  assert.equal(res.statusCode, 409);
});

test('unknown person: 404', async () => {
  const { res } = await people('PATCH', {
    id: GHOST, body: { active: false },
    cfg: { rpc: { deactivate_person: () => ({ data: false, error: null }) } },
  });
  assert.equal(res.statusCode, 404);
});

test('ids are normalised and validated before the database is called', async () => {
  const upper = await people('PATCH', { id: OP.toUpperCase(), body: { active: false } });
  assert.equal(upper.res.statusCode, 400, 'an uppercase copy of your own id is still you');
  assert.equal(upper.sb.state.rpcCalls.length, 0);
  const junk = await people('PATCH', { id: 'not-a-uuid', body: { active: false } });
  assert.equal(junk.res.statusCode, 400);
  const badTo = await people('PATCH', { id: DRIVER, body: { active: false, transfer_to: 'x' } });
  assert.equal(badTo.res.statusCode, 400);
  assert.equal(badTo.sb.state.rpcCalls.length, 0);
});

test('reactivating someone who is already active is refused (404), PIN untouched', async () => {
  const { res } = await people('PATCH', {
    id: DRIVER, body: { active: true },
    cfg: { rpc: { reactivate_person: () => ({ data: false, error: null }) } },
  });
  assert.equal(res.statusCode, 404);
});

test('active must be a boolean', async () => {
  const { res, sb } = await people('PATCH', { id: DRIVER, body: { active: 'no' } });
  assert.equal(res.statusCode, 400);
  assert.equal(sb.state.rpcCalls.length, 0);
});

test('reactivate: default starter PIN, bad PIN refused', async () => {
  const ok = await people('PATCH', { id: LEFT, body: { active: true } });
  assert.equal(ok.res.statusCode, 200);
  assert.deepEqual(ok.sb.state.rpcCalls[0], { name: 'reactivate_person', args: { p_id: LEFT, p_pin: '0000' } });
  const bad = await people('PATCH', { id: LEFT, body: { active: true, pin: '12' } });
  assert.equal(bad.res.statusCode, 400);
  assert.equal(bad.sb.state.rpcCalls.length, 0);
});

test('add person: baker or driver only, name required, duplicate is a 409', async () => {
  const op = await people('POST', { body: { name: 'New', role: 'operator' } });
  assert.equal(op.res.statusCode, 400);
  const blank = await people('POST', { body: { name: '  ', role: 'driver' } });
  assert.equal(blank.res.statusCode, 400);
  const dup = await people('POST', {
    body: { name: 'Dee', role: 'driver' },
    cfg: { rpc: { add_person: () => ({ data: null, error: { message: 'name taken' } }) } },
  });
  assert.equal(dup.res.statusCode, 409);
  const ok = await people('POST', {
    body: { name: 'Dee', role: 'driver', pin: '4821' },
    cfg: { rpc: { add_person: () => ({ data: DRIVER, error: null }) } },
  });
  assert.equal(ok.res.statusCode, 200);
  assert.deepEqual(ok.sb.state.rpcCalls[0].args, { p_name: 'Dee', p_role: 'driver', p_pin: '4821' });
  assert.equal(ok.res.body.starter_pin_is_default, false);
});

// ─── assignment guards ─────────────────────────────────────────────

test('a shift cannot be given to an inactive person', async () => {
  const sb = use();
  const res = mkRes();
  await schedule(mkReq({
    method: 'POST', cookie: await cookieFor(OP, 'operator'), query: { resource: 'shifts' },
    body: { person_id: LEFT, role: 'driver', location: 'Test route', route_key: 'FSQ', days: [6] },
  }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(sb.state.inserts.length, 0);
});

test('a route cannot get an inactive primary driver', async () => {
  const sb = use();
  const res = mkRes();
  await schedule(mkReq({
    method: 'PATCH', cookie: await cookieFor(OP, 'operator'), query: { resource: 'routes', key: 'FSQ' },
    body: { primary_driver_id: LEFT },
  }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(sb.state.updates.length, 0);
});

test('an inactive person cannot be picked to cover time off', async () => {
  const sb = use();
  const res = mkRes();
  await timeOff(mkReq({
    method: 'PATCH', cookie: await cookieFor(OP, 'operator'), query: { id: 'req-1' },
    body: { status: 'approved', coverPersonId: LEFT },
  }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(sb.state.updates.length, 0);
});
