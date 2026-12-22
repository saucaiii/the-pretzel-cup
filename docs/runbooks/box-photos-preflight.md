# Runbook: box photos pre-flight (smoke test)

Three layers check the box-photo system. The first runs by itself; the other two take a person a
few minutes and test the **real** site, phones and Google, which is where every past failure was.

| Layer | When | Who | Time |
| --- | --- | --- | --- |
| 1. Automated tests (`npm test`, in CI) | every pull request | CI | automatic |
| 2. System check (/ops/photos) | after every deploy, and the day before every photo Friday | an operator | 1 minute |
| 3. Phone rehearsal (/driver?rehearsal=1) | after this deploy, then after any change to the driver page | an operator, 2 phones | 10 minutes |

Photo Fridays: 2027-01-01, 2027-01-15, then every 14 days. Run the system check the Thursday before.

## 2. System check (1 minute)

1. Sign in as an operator, open **/ops/photos** (Ops menu → Box Photos).
2. Press **Run system check**. It takes about 10 seconds and sends no messages.
3. Every line should show ✓ and the summary "All checks passed."

| Line | What it proves |
| --- | --- |
| Photo days | the server agrees with you on today's date (New York) and the next photo day |
| Photo storage exists and is private | photos have somewhere to go and are not public |
| Save a test photo / Find it / Open it by link / Delete it | a photo can be saved, found, viewed on /ops/photos, and cleaned up |
| Google Drive copy is set up | all four Google settings are in Vercel (it names any that are missing) |
| Google sign-in works | the Google sign-in has not expired; the Drive folder exists |
| Copy a test file to Drive | a file really lands in Drive (`PPF Box Photos/_system-check/`) |
| Telegram bot reachable | the bot that posts the photo message works (no message is sent) |

A ✗ line shows the reason and the fix. Do not wait for Friday: fix it, then run the check again.
If you cannot fix a Drive line in time, Friday still works for drivers (photos are saved and
copied to Drive later with **Copy missing to Drive**). A ✗ on photo storage means Friday's photos will not save (sales still go through): fix it
first. Do not revert the deploy: older versions block drivers from submitting sales.

## 3. Phone rehearsal (10 minutes, two phones: one iPhone, one Android if you have it)

The rehearsal runs the real driver photo flow on any day, as an operator, using a reserved date
(9 Jan 2099) that is never a real photo day. Uploads are real (storage and Drive); nothing is
submitted and no sales are written. Drivers cannot use it.

On each phone, signed in as an operator:

1. Open **/driver?rehearsal=1**. Expect the photo reminder, then a banner ending
   "REHEARSAL: real uploads, nothing is submitted", and **Camera** + **Gallery** on every stop.
2. **Camera**: take a photo of anything on stop 1. Expect a thumbnail and "✓ Box photo saved".
   Tap **Save to phone**, choose Save Image, and check it is in the phone's photos.
3. **Gallery**: pick an existing photo for stop 2. Expect "✓ Box photo saved".
4. **No signal**: turn on airplane mode, add a photo for stop 3 (Camera or Gallery). Expect
   "No signal. The photo is saved on this phone and will upload when signal is back."
5. **App closed**: close the browser tab completely. Turn airplane mode off. Reopen
   /driver?rehearsal=1. Expect stop 3 to upload by itself and show "✓ Box photo saved".
6. **Retake**: add a different photo to stop 1. The count must not go up.
7. Add the rest of the stops. The banner turns green ("Box photos ready"). Enter a sale on any
   stop and press **Submit route**: expect "Rehearsal: nothing was submitted…".
8. On a computer, open /ops/photos → **See rehearsal photos**: every photo is there, each under
   the right stop, and "Google Drive: N / N copied · open Drive folder" opens
   `PPF Box Photos/_rehearsal/` with the same photos.
9. Press **Clear rehearsal photos**. (The Drive `_rehearsal` folder is left for you to delete
   or keep.)

Anything different from "Expect …": stop, take a screenshot, and report it before the next photo day.

## After this deploy (once)

1. Google Drive setup: docs/runbooks/google-drive-photos.md.
2. `npm run deploy`.
3. System check: all ✓.
4. Phone rehearsal on two phones.
5. Backfill the lost sales: as an operator, open /driver, pick 12/04 and then 12/18 for each
   route, and submit those days' sales (operators are not asked for photos).
