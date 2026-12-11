# Year plan: status

The 12-month plan to production grade, for one user at $0 forever. This
records what is built. Some exit criteria can only be met by time passing (for
example "used daily for 30 days"), and some steps need an account only the
owner can create. Both are listed.

## Q1: Trust on free models (built)

| Item | Where |
|---|---|
| Provider rotation | llm-gateway (seven free providers) |
| Two-reviewer consensus | `src/agents/critic.ts` `reviewDeliveryConsensus` |
| Real-browser page checks and QA journeys | `src/delivery/browser.ts` |
| Accessibility (axe-core, WCAG A/AA, serious and critical) and performance (slow load, layout shift) gates | `src/delivery/browser.ts` `pageQuality` |
| Small milestones, enforced in code (one corrective re-ask) | `src/agents/architect.ts` `planLimitProblems` |
| Agent evals, nightly runs, scorecard, replay | `src/evals/`, [EVALS.md](EVALS.md) |
| Project memory: lessons kept once the fix ships | `src/delivery/lessons.ts` |
| Mission Control and the Telegram digest | `src/notify/` |
| No day lost to quota replies or fetch timeouts | `src/llm/budget.ts`, `src/llm/openrouter.ts` |
| Design system and Today screen | Queued first in the engine's backlog |

**Exit criteria:** no broken deliveries for 30 days, and no day lost to one
provider. These can only be measured as the days pass; Mission Control and
the evals track them.

## Q2: Your data (built, except steps that need your own accounts)

| Item | Status |
|---|---|
| Owner-only app with passkeys (`/login`) | Built: `src/web/owner.ts`. The admin token adds the first passkey and is the fallback. |
| Agent-written code never sees secrets or credentials | Built: `src/core/child-env.ts`, plus header stripping in `src/deploy/child-app.ts`. |
| apple-health: habits fill in from Health data; owner-only summary | Built: `src/integrations/health.ts`. Needs `APPLE_HEALTH_URL` and `APPLE_HEALTH_TOKEN` on Render, then habit links (`PUT /api/integrations/health/links`). |
| finance-mf read-only view | Not possible from a server by design: its data is encrypted in the browser (cloud mode) or behind a password session. It stays a separate app. |
| Always-on free VM (Oracle Always Free) and Litestream to R2 | Needs accounts only you can create. Render free plus the self-ping and the git DB backup covers it until then. |

## Q3: Daily driver (built)

| Item | Where |
|---|---|
| Usage tracking (counts per area per day) | `src/product/usage.ts`, `GET /api/app-usage` |
| Decision briefs: Telegram one-tap links and Mission Control | `src/product/decisions.ts`, `/decide/:id` |
| PM agent: weekly proposals from your usage | `src/product/loop.ts` `proposeFeatures` |
| Offline PWA, money tracker (integer paise), health page, calendar planner, what's new | Re-ranked to the top of the backlog (`queueYearPlanFeatures`); the engine ships them |

**Exit criterion:** you use the app daily for 30 days. Mission Control shows
"Days you used the app".

## Q4: Compounding (built)

| Item | Where |
|---|---|
| Evals pick the best free model per task (proposed, you approve) | `src/product/loop.ts` `proposeModelSwitches` |
| Unused areas proposed for retirement | `src/product/loop.ts` `proposeRetirements` |
| Monthly report: shipped, usage, calls per milestone, $0 | `src/product/loop.ts` `monthlyReportText`, `GET /api/report/monthly` |

Delivery cadence: 3 runs a day, every 8 hours (00:00, 08:00 and 16:00 UTC; `src/core/cadence.ts`), within raised free-model limits (110 calls and 2.5M tokens a day, 30M a month, $0).

All of these run from `src/core/hourly.ts` after every scheduler slot. Each one
decides for itself whether it is due, and only proposes changes.
