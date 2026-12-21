#!/usr/bin/env node
// One-time Google sign-in for the box-photo Drive copy. HUMAN-RUN, locally.
//
// What it does:
//   1. Opens Google's consent page for the account that should own the photos.
//      Scope: drive.file (the app only ever sees files and folders it creates).
//   2. Catches the answer on http://127.0.0.1:<random port> (no server needed).
//   3. Finds or creates the app's own Drive folder "PPF Box Photos".
//   4. Prints the two values to paste into Vercel (production):
//        GOOGLE_DRIVE_REFRESH_TOKEN, GOOGLE_DRIVE_PHOTOS_FOLDER_ID
//
// Needs, in this shell only (never commit them):
//   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET   (OAuth client of type "Desktop app")
//
// Usage:
//   read -s GOOGLE_OAUTH_CLIENT_SECRET   (paste, press Enter; nothing is shown or saved in history)
//   export GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET
//   node scripts/setup/google-drive-auth.mjs
//
// The refresh token is a password for the app's Drive access. It is printed
// once to this terminal and written nowhere. Paste it into Vercel, then clear
// the terminal. Full steps: docs/runbooks/google-drive-photos.md

import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { google } = require('googleapis');

const FOLDER_NAME = 'PPF Box Photos';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in this shell first.');
  console.error('See docs/runbooks/google-drive-photos.md, step 2.');
  process.exit(1);
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); } catch { /* the URL is printed anyway */ }
}

const server = http.createServer();
await new Promise(r => server.listen(0, '127.0.0.1', r));
const redirectUri = `http://127.0.0.1:${server.address().port}`;
const oauth = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

// PKCE + state, as Google recommends for installed apps.
const { codeVerifier, codeChallenge } = await oauth.generateCodeVerifierAsync();
const state = crypto.randomBytes(16).toString('hex');
const authUrl = oauth.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',          // always return a refresh token
  scope: [SCOPE],
  state,
  code_challenge_method: 'S256',
  code_challenge: codeChallenge,
});

console.log('\nSign in as the Google account that should OWN the box photos.');
console.log('If the browser does not open, paste this link into it:\n');
console.log(authUrl + '\n');
console.log('If Google warns that the app is unverified: choose Advanced, then continue.\n');
openBrowser(authUrl);

const code = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out after 5 minutes waiting for Google')), 5 * 60 * 1000);
  server.on('request', (req, res) => {
    const u = new URL(req.url, redirectUri);
    const c = u.searchParams.get('code');
    const err = u.searchParams.get('error');
    if (!c && !err) { res.writeHead(404); res.end(); return; }
    if (u.searchParams.get('state') !== state) { res.writeHead(400); res.end('state mismatch'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(c ? '<h2>Done. You can close this tab and go back to the terminal.</h2>'
              : `<h2>Google said: ${String(err).replace(/[<>&]/g, '')}</h2>`);
    clearTimeout(timer);
    c ? resolve(c) : reject(new Error('Google returned: ' + err));
  });
}).finally(() => server.close());

const { tokens } = await oauth.getToken({ code, codeVerifier });
if (!tokens.refresh_token) {
  console.error('Google did not return a refresh token. Remove the app at');
  console.error('https://myaccount.google.com/permissions and run this script again.');
  process.exit(1);
}
oauth.setCredentials(tokens);

const drive = google.drive({ version: 'v3', auth: oauth });
const found = await drive.files.list({
  q: `name = '${FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
  fields: 'files(id,webViewLink)', pageSize: 1,
});
let folder = found.data.files && found.data.files[0];
if (!folder) {
  folder = (await drive.files.create({
    requestBody: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' },
    fields: 'id,webViewLink',
  })).data;
  console.log(`Created Drive folder "${FOLDER_NAME}": ${folder.webViewLink}`);
} else {
  console.log(`Using existing Drive folder "${FOLDER_NAME}": ${folder.webViewLink}`);
}

console.log('\nPaste these into Vercel → the-pretzel-cup → Settings → Environment Variables (Production):\n');
console.log(`GOOGLE_DRIVE_PHOTOS_FOLDER_ID=${folder.id}`);
console.log(`GOOGLE_DRIVE_REFRESH_TOKEN=${tokens.refresh_token}`);
console.log('\nThe refresh token works like a password. Clear this terminal after pasting it.');
console.log('You can drag the folder anywhere in your Drive (e.g. into "Bi-weekly Box Photos").\n');
