# Working memory (short-term). Keep under 60 lines.
Branch: agent/photo-visit-date
Task: photo-visit-date
Status: edit applied, smoke green, ready to commit
Started: 2026-12-08

## Plan
- Full plan at .agent/plan.md. Risk: medium.
- Drivers saw photo banner on Sat 12-05, not Fri 12-04. Root cause:
  client checks isPhotoDay(for_date) where for_date defaults to
  yesterday (Form semantic). Switch client to isPhotoDay(todayIso()).
  Server already correct.

## Progress
- Branch agent/photo-visit-date created.
- Plan approved (hash recorded).
- Edited driver/index.html: added todayIso() helper, switched
  onRouteLoaded to use it.
- Smoke test .agent/visit-date-check.mjs: 12/12 green.
  - Fri 12-04 → banner fires; Sat 12-05 → no banner.
  - Fri 12-18, 2027-01-01 → fires. Sat 12-19 + Wed 12-16 → no.
- npm test: 75/77 (baseline).

## Next
- Commit, push, PR.
- Human merges + npm run deploy.
