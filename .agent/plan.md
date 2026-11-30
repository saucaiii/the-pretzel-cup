# Plan — per-stop drilldown modal on ops/revenue

## Risk

Medium. Touches `api/schedule.js` (a non-`_lib` endpoint) and the operator-only
`ops/revenue/index.html`. No schema changes, no auth touching, no deploy
automation. Standard review + merge gate.

## Goal

Let an operator click any stop on the revenue page and see that one stop's
performance across W / M / Q / YTD / Annual / Lifetime in a modal pop-up, plus
a last-12-months bar chart and last-10 submissions list.

User also asked for this to work from the by-route drilldown's nested stop
rows, not just the by-stop table.

## Scope — exactly these files

- `api/schedule.js`          (add `handleStopDetailGet`, route it from `?resource=stop-detail&stop_id=<uuid>`)
- `ops/revenue/index.html`   (modal CSS, render, wire click handlers on stop rows in by-route nested table AND by-stop table)

No new files, no schema, no new serverless function (we fold into the existing
`/api/schedule` endpoint — Hobby-tier 12-function cap is respected).

## Steps

1. **API: `handleStopDetailGet(req, res, sess)`** in `api/schedule.js`.
   - Operator-only (matches handleRevenueGet).
   - Input: `stop_id` (uuid), validated.
   - Pulls the lifetime of `returns` for that one stop (paged with the same
     1000-row cap workaround already in `fetchReturnsPaged`).
   - Also pulls `stops` row for name/route/shorts flag, and the `people` names
     for the recent submissions.
   - Computes period summaries using NY-local date math (reuse the `nyNow`/
     `iso` helpers — factor them out of `handleRevenueGet` into module scope
     to avoid duplication).
   - Returns:
     ```
     {
       stop: { id, name, route_key, shorts },
       periods: {
         week:     { label, from, to, revenue_cents, units, singles, doubles, submissions, days_covered },
         month:    { ... },
         quarter:  { ... },
         ytd:      { ... },
         annual:   { ... },
         lifetime: { ... }
       },
       monthly: [{ for_date: 'YYYY-MM-01', revenue_cents, units }, ...],   // last 12 complete + current months
       recent:  [{ for_date, submitted_by_name, singles, doubles, units, revenue_cents, submitted_at }, ...]  // last 10
     }
     ```
   - Route from the existing dispatcher where the other resource keys are
     branched (`resource === 'stop-detail'` for GET).

2. **UI: modal in `ops/revenue/index.html`.**
   - Modal shell (dialog element or absolute-positioned overlay) with:
     - Title: stop name + Shorts chip + route_key
     - 6 small period cards in a grid (Week / Month / Quarter / YTD / Annual / Lifetime), each showing revenue + units + days
     - 12-month bar chart (same hover-tip pattern as the existing spark)
     - Recent submissions table
   - Click handlers:
     - By-stop table: make each row a drill-trigger (`cursor: pointer`, same chevron is fine or just underline-on-hover; row click opens modal).
     - By-route table's nested stop table: same click wiring on its rows.
   - Modal closes on backdrop click, ESC, or X.
   - Fetches on open: `GET /api/schedule?resource=stop-detail&stop_id=<id>`.
     `cache: 'no-store'` to match the rest of the page.

## Success criteria

Quantitative
- `api/schedule.js` and `ops/revenue/index.html` are the only changed files.
- `scope-check` CI step reports those two files (and CI still records "No tests configured"; nothing else here to break).
- CodeQL produces no new alerts.
- Payload for `stop-detail` stays under ~20 KB for every stop (realistic — one stop has ~130 returns a year).

Qualitative
- Click a stop on the by-stop table → modal opens, six period tiles populated, 12-month bar chart populated, last 10 submissions listed.
- Click a stop inside the by-route drilldown → same modal with same data for that stop.
- Close by X, backdrop, or ESC — all work.
- Modal numbers for the current week's period tile match the by-stop table's current-window numbers when the main window is set to Weekly (sanity check — same pipeline, same stop).
- Nothing breaks on the existing summary, by_driver, by_driver_day, daily, or Δ chips.

## Risks + mitigations

- **Per-stop lifetime pull paging.** One stop's returns history easily fits in one 1000-row page but we page anyway with the existing helper pattern, so we never have the "only 1000 rows" bug again.
- **Shared date helpers.** Moving `nyNow` / `iso` from inside `handleRevenueGet` to module scope is the one refactor. Done conservatively — same code, just moved up — so `handleRevenueGet` still behaves identically.
- **Modal click bubbling into the route drilldown row.** A nested `<tr>` click inside an already-expanded route detail must `stopPropagation` so the route row doesn't collapse when you click a stop inside it.
- **No new MCP/tools/hooks changed.** This is medium, not high — no plan approval gate needed, just scope widening + human review on the PR.

## Rollback / escalation

Revert the one PR. The new `?resource=stop-detail` branch is additive; existing clients ignore it. No data, no schema, no deploy pipeline changed.

## Agents

Just implementer. No DB, no migrations, no multi-agent handoffs. Reviewer step runs on the PR via existing CI + manual review.
