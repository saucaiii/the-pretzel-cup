# Working memory (short-term). Keep under 60 lines.
Branch: agent/james-replaces-julianna
Task: james-replaces-julianna (staff offboarding + people.active flag)
Status: implemented, reviewed, draft PR. Waiting for the human: merge, apply p27, deploy,
  run the runbook. Nothing was applied to any database or deployed by the agent.
Started: 2026-12-10 (plan approved by the user with approve-plan.sh at 14:47Z)

## Context
- User decisions (directly, in the starting session): the new driver takes over the
  departed driver's responsibilities; add him as a new person; she "should be removed so
  she can no longer access the site"; "Be more ambitious ... make the best choices".
- Agent choice under that mandate: stopgap SQL today + a proper `active` flag with
  session revocation and /ops/people controls. Never hard-delete (history, FK rules).

## Progress
- p27_people_active.sql: active + deactivated_at; verify_pin/set_pin respect it;
  deactivate_person / reactivate_person / add_person. schema.sql synced.
- api/_lib/auth.js: readSession re-checks people.active (60 s cache, store sessions
  skipped, missing column fails soft, other errors use the stale answer or reject).
- Roster, Telegram lookups, mentions, audience sizes: active only. Shift POST, route
  primary driver and time-off cover refuse an inactive person.
- api/schedule.js resource=people: GET with flag, PATCH {active,...}, POST add person.
- ops/people: Deactivate (hand shifts to), Reactivate, Add person. ops/onboard dropdown.
- signin.html fallback, seed.sql, README: departed driver replaced by the new one.
- docs/runbooks/staff-change-2026-12.md: Part A (today), Part B (after p27 + deploy).
- .agent/verify-signin.mjs stub updated for the new roster query (14/14).

## Validation
- npm test 217/217 (24 -> 26 new in tests/people-active.test.mjs). The first run showed
  75/77 only because node_modules was missing in this checkout; `npm ci` fixed it.
- tests/guardrails.sh: 106/0 on a clean copy. In this checkout 5 retry-counter checks
  fail because the fixture copies this checkout's untracked failures.json (kit issue).
- eval-report.sh must be run with base origin/main (local main is 67 commits behind).
- NOT verified: p27 and the runbook SQL on a real Postgres; live sign-in; Telegram taps;
  the /ops/people page in a browser (a local mock server was denied by the session's
  permission classifier, so only a syntax check of the page script ran).

## Handoffs
- starting session -> this session: remaining plan handed over.
- planner subagent (read-only): design gap check, folded into the plan.
- implementer (this session) -> reviewer subagent: no blockers, 9 findings. Fixed:
  reactivate cannot reset an active person's PIN; deactivate clears future time-off
  cover and closes pending requests; uuid validation + lowercase id; operator rows locked
  for the last-operator check; role=alert on errors; one-column layout up to 960px;
  runbook undo guard. Not fixed: focus return on Cancel, unsaved handle edits lost on
  re-render, SQL guards untested (need a real DB).

## Retries
- Bash blocked by policy 3 times: tool misuse (command text named guardrail paths or a
  human-only script). Change: read those files with Read instead.
