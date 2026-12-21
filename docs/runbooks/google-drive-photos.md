# Runbook: Google Drive copy of the box photos

Box photos are saved in Supabase first (drivers never depend on Google), then the app copies
each one into Google Drive as **your** Google account. This one-time setup connects the app to
that account. It takes about 10 minutes. Until it is done, everything works except the Drive
copy, and /ops/photos says "Google Drive copy is not set up yet".

Do it on your own computer. The values in steps 2 and 3 are secrets: paste them only into
Vercel, never into chat, Telegram, a file in the repo, or a screenshot.

## 1. Google Cloud: turn on Drive and the sign-in screen

Use the same Google Cloud project that holds the sales-sheet key (any project you own works).

1. Open https://console.cloud.google.com/apis/library/drive.googleapis.com and click **Enable**.
2. Open **APIs & Services → OAuth consent screen** (also called "Google Auth Platform").
   - User type: **External**. App name: `PPF Box Photos`. Support and developer email: yours.
   - Scopes: you can skip this screen (the script asks for `drive.file` itself).
   - Test users: add the Google account that owns the photos folder.
3. **Publish the app**: on the same screen, under Publishing status / Audience, click
   **Publish app** so it says **In production**.
   - Do not skip this. While it says "Testing", Google ends the sign-in after 7 days and the
     Drive copy stops.
   - `drive.file` is a non-sensitive scope, so Google does not ask you to verify the app.

## 2. Create the sign-in client

1. **APIs & Services → Credentials → Create credentials → OAuth client ID**.
2. Application type: **Desktop app**. Name: `PPF Box Photos setup`. Create.
3. Copy the **Client ID** and **Client secret**.
4. Vercel → the-pretzel-cup → Settings → Environment Variables → add, for **Production**:
   - `GOOGLE_OAUTH_CLIENT_ID` = the client ID
   - `GOOGLE_OAUTH_CLIENT_SECRET` = the client secret

## 3. Sign in once with the script

In a terminal in this repo (on `main` after the PR is merged, or on the PR branch):

```bash
read -s GOOGLE_OAUTH_CLIENT_SECRET
```

Paste the client secret and press Enter (nothing is shown, and it stays out of your shell
history). Then, with your client ID in place of `paste-id`:

```bash
export GOOGLE_OAUTH_CLIENT_ID='paste-id' GOOGLE_OAUTH_CLIENT_SECRET
```

```bash
node scripts/setup/google-drive-auth.mjs
```

1. A browser opens. Sign in as the account that should own the photos.
2. If Google shows an "unverified app" screen: **Advanced → Go to PPF Box Photos**. It is
   your own app; it can only see files it creates.
3. Allow access. The tab says "Done".
4. The terminal prints two lines. Add both to Vercel (Production):
   - `GOOGLE_DRIVE_PHOTOS_FOLDER_ID=...`
   - `GOOGLE_DRIVE_REFRESH_TOKEN=...` (treat it like a password)
5. Clear the terminal (`clear`, or Cmd+K) so the token is not left on screen.

The script made a Drive folder called **PPF Box Photos**. You can drag it anywhere, for example
into "Bi-weekly Box Photos". The app keeps access wherever it goes.

## 4. Deploy and test

1. `npm run deploy` (Vercel only reads new environment variables on a new deploy).
2. Test as an operator: open /driver, then use **Gallery** to add any photo to one stop.
   - Photos are only accepted on a photo day. Between photo days, test on the next photo day
     (2027-01-01, then every 14 days), or test in the morning before drivers start.
3. Within a few seconds the photo is in Drive at
   `PPF Box Photos / <route> / <YYYYMMDD> - <name> / <NN>-<stop>.jpg`.
4. Open /ops/photos for that day: it says "Google Drive: 1 / 1 copied · open Drive folder".

## 5. Tidy the old folder (optional)

The old "Bi-weekly Box Photos" folder is shared as **anyone with the link can edit**. In Drive,
Share → General access → **Restricted**, unless people outside your account need it.

## When the Drive copy stops

Drivers are never blocked. You will see it in two places:
- The Telegram photo message says "N photos not in Google Drive yet (...)" with a link to /ops/photos.
- /ops/photos shows the reason in yellow for each route, e.g. "Google sign-in expired or was revoked".

| Reason shown | Fix |
| --- | --- |
| Google sign-in expired or was revoked | Make sure the app is **In production** (step 1.3), re-run step 3, replace `GOOGLE_DRIVE_REFRESH_TOKEN` in Vercel, redeploy. Removing the app at https://myaccount.google.com/permissions, or 6 months without any use, also ends the sign-in. |
| Google Drive is full | Free up space in that Google account or add storage, then press **Copy missing to Drive**. |
| GOOGLE_DRIVE_PHOTOS_FOLDER_ID is missing, trashed, or was not made by the app | Restore "PPF Box Photos" from Drive's trash, or re-run step 3 (it makes a new folder) and update the folder ID in Vercel. |
| Google Drive did not answer in time / rate limiting | Nothing to fix. Press **Copy missing to Drive** on /ops/photos later. |
| Google Drive copy is not set up yet | Steps 1–4 have not been done, or a variable is missing in Vercel Production. |

After fixing, open /ops/photos for the affected day and press **Copy missing to Drive**. Every
photo saved since the problem started is copied over.

To switch the Drive copy off entirely, delete `GOOGLE_DRIVE_REFRESH_TOKEN` in Vercel and redeploy.
