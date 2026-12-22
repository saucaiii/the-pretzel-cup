// Google Drive copy of the bi-weekly box photos.
//
// The photos themselves are stored in Supabase Storage (see
// api/driver/submit.js). This module copies them into Google Drive so the
// team can browse them there. A Drive failure never blocks a driver.
//
// It signs in AS the Google account that owns the photos folder, with an
// OAuth refresh token (scope drive.file: the app can only see files and
// folders it created itself). The old service-account approach could never
// work: a service account has no storage quota in a personal Gmail Drive.
//
// Env (production, set by a human; see docs/runbooks/google-drive-photos.md):
//   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET   OAuth "Desktop app" client
//   GOOGLE_DRIVE_REFRESH_TOKEN                           from scripts/setup/google-drive-auth.mjs
//   GOOGLE_DRIVE_PHOTOS_FOLDER_ID                        the app's "PPF Box Photos" folder
//
// Layout under that folder:
//   <routeKey>/<YYYYMMDD> - <driverName>/<NN>-<stop>.jpg
// Folders are list-or-create; photos are upload-or-replace by name.

const { google } = require('googleapis');
const { Readable } = require('stream');

const REQ_TIMEOUT_MS = 8000;

function isConfigured() {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET
    && process.env.GOOGLE_DRIVE_REFRESH_TOKEN && process.env.GOOGLE_DRIVE_PHOTOS_FOLDER_ID);
}
function rootFolderId() { return process.env.GOOGLE_DRIVE_PHOTOS_FOLDER_ID; }

let _drive = null;
function getDrive() {
  if (_drive) return _drive;
  if (!isConfigured()) throw Object.assign(new Error('Google Drive copy is not set up'), { kind: 'not_configured' });
  const auth = new google.auth.OAuth2(process.env.GOOGLE_OAUTH_CLIENT_ID, process.env.GOOGLE_OAUTH_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN });
  _drive = google.drive({ version: 'v3', auth });
  return _drive;
}

// Escape single quotes for Drive's q= query syntax.
function qesc(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }

// Strip characters that are awkward in Drive folder/file names.
function sanitize(s) { return String(s).replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim(); }

// No automatic retries: callers have their own time budget, and a retried
// timeout would triple the wait. Missing copies are caught up later.
const opts = { timeout: REQ_TIMEOUT_MS, retry: false };

async function findFolder(parentId, name) {
  const q = `'${qesc(parentId)}' in parents and name = '${qesc(name)}' `
          + `and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  // Oldest first: if two uploads ever raced and made two folders, everyone
  // keeps using the same (first) one.
  const found = await getDrive().files.list({ q, fields: 'files(id,name,webViewLink)', orderBy: 'createdTime', pageSize: 1 }, opts);
  return (found.data.files && found.data.files[0]) || null;
}

async function ensureFolder(parentId, name) {
  const hit = await findFolder(parentId, name);
  if (hit) return hit;
  const made = await getDrive().files.create({
    requestBody: { name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
    fields: 'id,name,webViewLink',
  }, opts);
  return made.data;
}

function dayFolderName(forDate, driverName) {
  return `${String(forDate).replace(/-/g, '')} - ${sanitize(driverName || 'Unknown')}`;
}
function photoFileName(stop) {
  return `${String((stop && stop.stop_order) || 0).padStart(2, '0')}-${sanitize((stop && stop.name) || 'stop')}.jpg`;
}

// <root>/<routeKey>/<YYYYMMDD> - <driverName>, created when missing.
async function ensureDayFolder({ routeKey, forDate, driverName }) {
  const route = await ensureFolder(rootFolderId(), routeKey);
  return await ensureFolder(route.id, dayFolderName(forDate, driverName));
}

// Same folder, but never creates anything (for status checks). null if absent.
async function findDayFolder({ routeKey, forDate, driverName }) {
  const route = await findFolder(rootFolderId(), routeKey);
  if (!route) return null;
  return await findFolder(route.id, dayFolderName(forDate, driverName));
}

async function listFileNames(folderId) {
  const res = await getDrive().files.list({
    q: `'${qesc(folderId)}' in parents and trashed = false`,
    fields: 'files(name)', pageSize: 200,
  }, opts);
  return new Set((res.data.files || []).map(f => f.name));
}

// Upload-or-replace a file by name inside folderId.
async function uploadPhoto({ folderId, filename, buffer, mimeType }) {
  const drive = getDrive();
  const existing = await drive.files.list({
    q: `'${qesc(folderId)}' in parents and name = '${qesc(filename)}' and trashed = false`,
    fields: 'files(id)', orderBy: 'createdTime', pageSize: 1,
  }, opts);
  const media = { mimeType: mimeType || 'image/jpeg', body: Readable.from(buffer) };
  if (existing.data.files && existing.data.files.length) {
    const upd = await drive.files.update({ fileId: existing.data.files[0].id, media, fields: 'id,webViewLink' }, opts);
    return Object.assign({ created: false }, upd.data);
  }
  const made = await drive.files.create({
    requestBody: { name: filename, parents: [folderId] }, media, fields: 'id,webViewLink',
  }, opts);
  return Object.assign({ created: true }, made.data);
}

// Turn a Drive/OAuth error into something an operator can act on.
function classifyDriveError(err) {
  if (err && err.kind === 'not_configured') return { kind: 'not_configured', hint: 'Google Drive copy is not set up yet (docs/runbooks/google-drive-photos.md)' };
  const data = err && err.response && err.response.data;
  const code = err && (err.code || (err.response && err.response.status));
  const msg = String((err && err.message) || (data && data.error && data.error.message) || '');
  if (/invalid_grant|invalid_client|unauthorized_client/i.test(msg) || (data && /invalid_grant|invalid_client/i.test(String(data.error)))) {
    return { kind: 'auth_expired', hint: 'Google sign-in expired or was revoked: re-run scripts/setup/google-drive-auth.mjs' };
  }
  const status = (err && err.response && err.response.status) || code;
  if (status === 401) return { kind: 'auth_expired', hint: 'Google sign-in expired or was revoked: re-run scripts/setup/google-drive-auth.mjs' };
  if (/storageQuotaExceeded|storage quota/i.test(msg) || (data && /storageQuotaExceeded/.test(JSON.stringify(data)))) {
    return { kind: 'drive_full', hint: 'Google Drive is full: free up space or add storage to the account' };
  }
  if (status === 429 || /rateLimitExceeded|userRateLimit/i.test(msg)) return { kind: 'rate_limited', hint: 'Google Drive is rate limiting; try again shortly' };
  if (code === 404 || status === 404 || /notFound|File not found/i.test(msg)) {
    return { kind: 'not_found', hint: 'GOOGLE_DRIVE_PHOTOS_FOLDER_ID is missing, trashed, or was not made by the app' };
  }
  if (status === 403 && /rate/i.test(msg)) return { kind: 'rate_limited', hint: 'Google Drive is rate limiting; try again shortly' };
  if (status === 403) return { kind: 'forbidden', hint: msg.slice(0, 160) || 'Google Drive refused the upload' };
  if (/timeout|ETIMEDOUT|ECONNRESET|aborted/i.test(msg)) return { kind: 'timeout', hint: 'Google Drive did not answer in time' };
  return { kind: 'unknown', hint: msg.slice(0, 160) || 'unknown Drive error' };
}

module.exports = {
  isConfigured,
  ensureDayFolder,
  findDayFolder,
  listFileNames,
  uploadPhoto,
  photoFileName,
  classifyDriveError,
  sanitize,
  __resetForTests() { _drive = null; },
};
