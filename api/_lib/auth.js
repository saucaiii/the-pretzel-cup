// ─────────────────────────────────────────────────────────────
// Shared auth + Supabase helpers for /api routes.
//
// We do NOT use Supabase Auth. Instead:
//   1. /api/auth/signin verifies name + PIN against the DB via the
//      verify_pin RPC (bcrypt check in Postgres).
//   2. On success it mints an app JWT (HS256, APP_JWT_SECRET) and
//      sets an httpOnly cookie called `ppf_session`.
//   3. Any /api route that needs auth imports requireRole() from
//      here. The cookie is the only trusted session carrier.
//
// All DB writes/reads server-side use the SERVICE_ROLE key, which
// bypasses RLS. The schema's RLS is deny-all, so direct anon-key
// access from the browser leaks nothing even if the key were exposed.
// ─────────────────────────────────────────────────────────────
const { createClient } = require('@supabase/supabase-js');
const { SignJWT, jwtVerify } = require('jose');

const COOKIE_NAME = 'ppf_session';
const JWT_ALG = 'HS256';
// 30 days — operator rotates PINs rarely; convenient for drivers on the road.
const SESSION_SECONDS = 60 * 60 * 24 * 30;

let _supabase = null;
let _supabaseForTests = null;
function supabase() {
  if (_supabaseForTests) return _supabaseForTests;
  if (_supabase) return _supabase;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase env vars missing');
  _supabase = createClient(url, key, { auth: { persistSession: false } });
  return _supabase;
}

function secretKey() {
  const s = process.env.APP_JWT_SECRET;
  if (!s) throw new Error('APP_JWT_SECRET missing');
  return new TextEncoder().encode(s);
}

async function signSession({ sub, name, role }) {
  return await new SignJWT({ name, role })
    .setProtectedHeader({ alg: JWT_ALG })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + SESSION_SECONDS)
    .sign(secretKey());
}

async function verifySession(token) {
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: [JWT_ALG] });
    return payload;
  } catch { return null; }
}

// Parse the raw Cookie header into a plain {name:value} object.
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (!k) continue;
    out[k] = decodeURIComponent(rest.join('='));
  }
  return out;
}

// ─── Session revocation ──────────────────────────────────────
// The JWT alone is valid for 30 days, so a person who has left would
// keep access on any device they were signed in on. Every staff session
// is therefore re-checked against people.active (migration p27).
//
// Cost: one small read per person per warm function per minute. The
// trade-off is that a deactivated person can keep access for up to
// ACTIVE_TTL_MS on a function that had them cached.
//
// Store-portal sessions (role 'store') carry a stop id as subject, not
// a person id, and are not checked here.
const ACTIVE_TTL_MS = 60 * 1000;
const ACTIVE_CACHE_MAX = 500;
const _activeCache = new Map(); // person id -> { ok: boolean, at: ms }

function rememberActive(sub, ok) {
  if (_activeCache.size >= ACTIVE_CACHE_MAX) _activeCache.clear();
  _activeCache.set(sub, { ok, at: Date.now() });
  return ok;
}

// True when the DB says "that column does not exist": the code was
// deployed before p27 was applied. 42703 is Postgres undefined_column;
// PGRST204 is PostgREST's "column not found in the schema cache".
function isMissingColumn(error) {
  const code = error && error.code;
  return code === '42703' || code === 'PGRST204';
}

// Never throws. Missing person or active=false -> false.
async function personIsActive(sub) {
  if (typeof sub !== 'string' || !sub) return false;
  const hit = _activeCache.get(sub);
  if (hit && Date.now() - hit.at < ACTIVE_TTL_MS) return hit.ok;
  try {
    const { data, error } = await supabase()
      .from('people').select('active').eq('id', sub).maybeSingle();
    if (error) {
      // Pre-migration: let everyone through rather than lock the whole
      // team out. Goes away once p27 is applied.
      if (isMissingColumn(error)) return rememberActive(sub, true);
      throw error;
    }
    return rememberActive(sub, !!data && data.active === true);
  } catch (err) {
    console.error('session active check failed:', err && (err.message || err));
    // DB trouble: keep the last answer we had for this person, however
    // old. With no answer at all, refuse; the cookie stays, so the next
    // request retries.
    return hit ? hit.ok : false;
  }
}

// Drop the cached answer so a change made on this function instance
// applies at once (other warm instances catch up within the TTL).
function forgetSession(sub) {
  if (sub) _activeCache.delete(sub);
}

async function readSession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return null;
  const payload = await verifySession(token);
  if (!payload) return null;
  if (payload.role === 'store') return payload;
  if (!(await personIsActive(payload.sub))) return null;
  return payload;
}

function setSessionCookie(res, token) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_SECONDS}`,
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
}

// Guard helper used by every /api route that needs auth.
// Returns the session payload on success, or false (and writes a 401)
// on failure. `roles` is an array like ['operator'] or ['operator','baker'].
async function requireRole(req, res, roles) {
  const sess = await readSession(req);
  if (!sess) {
    res.status(401).json({ error: 'not signed in' });
    return false;
  }
  if (roles && roles.length && !roles.includes(sess.role)) {
    res.status(403).json({ error: 'wrong role' });
    return false;
  }
  return sess;
}

module.exports = {
  COOKIE_NAME,
  supabase,
  signSession,
  verifySession,
  readSession,
  setSessionCookie,
  clearSessionCookie,
  requireRole,
  forgetSession,
  // Test seams only. Never call these from route code.
  __setSupabaseForTests(client) { _supabaseForTests = client || null; },
  __resetSessionCache() { _activeCache.clear(); },
};
