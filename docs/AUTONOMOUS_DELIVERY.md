# Autonomous feature delivery

This document covers the delivery engine that replaced the one-idea-per-cycle loop
as the default (`EVOLVE_ENGINE=delivery`). A scheduled iteration now succeeds only
when it ships a substantial, tested and reviewed slice of a real feature. Spend
alone is never counted as a success.

## What changed (gap map)

| Before | Now |
| --- | --- |
| A flat list of ideas, many of them trivial (lint, README, aria labels) | Objectives → features → 2–5 milestones, each with acceptance criteria and a test plan (`features`, `milestones` tables) |
| Each cycle picked a new idea | The active feature continues across iterations until all its milestones are done |
| "Success" meant the LLM returned files | Ten verification checks must pass before anything is committed |
| A failure ended the cycle | Failures are classified; correctable ones get a targeted correction, transient ones back off with jitter, and outages become durable retries |
| Cycle state lived in memory | A persisted state machine (`delivery_iterations`, `delivery_transitions`) recovers after a restart |
| One per-cycle budget | Per-call, per-agent-per-iteration, per-iteration, daily and monthly caps, checked before each request |
| Changes were written straight to the app | An isolated git worktree, baseline checks, merge only after acceptance, post-merge regression check with rollback |

## Flow

```
QUEUED → FEATURE_SELECTED → FEATURE_PLANNED (once per feature; never replanned)
       → MILESTONE_SELECTED → IMPLEMENTATION_STARTED → IMPLEMENTATION_COMPLETED
       → TESTING → CODE_REVIEW → ACCEPTANCE_CHECK → COMMIT → ITERATION_SUCCEEDED
on failure: VALIDATION_FAILED → FAILURE_ANALYSIS → CORRECTION → RETRY → IMPLEMENTATION_STARTED …
ends: ITERATION_SUCCEEDED | ITERATION_PARTIAL | ITERATION_FAILED | RETRY_SCHEDULED
      | BUDGET_EXHAUSTED | CANCELLED | NO_WORK
```

Each transition is validated against an edge list (`src/delivery/state.ts`) and stored with
its payload. Iteration statuses shown in the dashboard: QUEUED, PLANNING, IMPLEMENTING,
TESTING, REVIEWING, RETRYING, SUCCEEDED, PARTIALLY_SUCCEEDED, FAILED, BUDGET_EXHAUSTED,
CANCELLED.

## Modules

| File | Role |
| --- | --- |
| `src/delivery/backlog.ts` | Features and milestones, `selectFeature`, `restructureBacklog` (folds queued ideas into features, groups trivial items into buckets, never deletes) |
| `src/delivery/sizing.ts` | Trivial-task detection, value score (0–100), size; only substantial or large features are selectable |
| `src/delivery/engine.ts` | `runDelivery` (orchestrator), git worktree handling, commit and merge, rollback, `recoverDelivery` |
| `src/delivery/verify.ts` | Diff analysis and the verification checks |
| `src/delivery/retry.ts` | Failure classification, backoff, durable retry schedule |
| `src/delivery/state.ts` | State machine and transition log |
| `src/delivery/context.ts` | Cached repository index so prompts don't resend the whole app |
| `src/delivery/metrics.ts` | Delivery metrics, all computed from stored records |
| `src/agents/architect.ts` `planFeature` | Architect: one plan call per feature |
| `src/agents/builder.ts` | Engineer: writes code and tests (`requireTests`) |
| `src/agents/critic.ts` `reviewDelivery` | Reviewer: reads the real diff and judges each acceptance criterion |

## Verification checks

All ten must pass for SUCCEEDED:

1. **Source code changed:** at least `EVOLVE_MIN_SOURCE_LINES` meaningful lines. Whitespace, docs, lockfiles and formatting don't count.
2. **Relevant to the feature:** planned files or feature terms appear in the diff.
3. **Tests added:** new test cases.
4. **Tests pass:** the test count must grow.
5. **Type check and build:** only *new* error lines block, so pre-existing errors don't stop work.
6. **No regression:** everything that passed at baseline still passes.
7. **Diff reviewed and approved:** a superficial change is rejected.
8. **Acceptance criteria satisfied.**
9. **Committed:** merged with `--no-ff`.
10. **Results persisted.**

**Runs and works in a browser** (runtime gate) loads each page the way a browser does: every `<script src>` and
stylesheet must load with the right content type, element ids a script looks up (`getElementById`, `querySelector("#x")`)
must exist in the page, GET APIs a script calls with a fixed URL must answer, and a page the milestone adds must be
linked from the navigation or home page. Pages linked from the home page's navigation are probed too, so breaking
another page counts. Problems that existed before the change don't block. (Added after every tool page shipped
with scripts that 404'd: `/tools/:tool/` matched `/tools/x.js` in Express 5. Unit tests and the diff review both passed.)

**In a real browser** (`src/delivery/browser.ts`, headless Chromium via playwright-core). While the runtime
probe has the app running, each page is loaded in Chromium: uncaught JavaScript errors, console errors and
failed requests become page problems, compared with the baseline like the rest. The QA agent also writes 1–3
user journeys (goto, fill, click, expect…) that the engine runs in the browser: a failed expectation or a page
error is a blocker with the step as evidence; a journey whose own selector doesn't exist ("setup") isn't held
against the change. If the browser can't be installed or launched (512 MB host), the check reports itself
unavailable and never blocks. `EVOLVE_BROWSER_CHECK=false` turns it off.

**Works for a user (QA agent, `src/agents/qa.ts`)** runs after the code review approves. It reads the *running* app
(served HTML, loaded scripts with their status, API responses), walks each acceptance criterion as a user journey and
rejects only with concrete, quoted evidence (`user_acceptance` failure → correction). One `review`-budget request;
an unreadable reply does not block. `EVOLVE_QA_AGENT=false` turns it off.

**Two reviewers must agree** (`reviewDeliveryConsensus` in `src/agents/critic.ts`). Free models are individually
unreliable but make different mistakes, so after the first review approves, a second one is asked for; the gateway
rotates keys and providers per request, so it usually lands on a different model. Both must approve, and a criterion
passes only if both pass it. A rejection decides in one call; an approval costs two (three if the same model answers
twice). `EVOLVE_REVIEW_CONSENSUS=false` returns to a single reviewer.

**Replies from tiny models don't count.** The gateway's free pool sometimes answers with a 1–2B model (a review in
production came from a 1.7B one). For plan, implement, review, analyse and strategize calls, a reply from a model
smaller than 20B (read off the model id; `MIN_PARAMS_B` in `src/llm/router.ts`) is discarded and the call retried.
Review is pinned to a strong free model on OpenRouter keys; other providers use their own large defaults. All of this
costs $0: the project uses free models only.

There is also an extra static check, **Works under the /app mount**: added client-side code must not use
root-absolute URLs (`fetch("/api/x")`, `href="/todos"`). The child app runs behind `/app/`, so those would
reach the control room instead of the child's own server.

## How the running app reflects a delivery

The control room builds the child app (`npm install --include=dev`, `npm run build`) and runs its own server
(`dist/server.js`) on `DEPLOY_PORT`, with `BASE_PATH=/app/` (`src/deploy/child-app.ts`). `/app/*` is proxied to it,
including its `/api/*`. Pages get `<base href="/app/">`, so their relative URLs resolve under the mount. The child
starts at boot from its last build and rebuilds in the background, restarts after a crash (at most 5 times in 10
minutes), and is built *before* the running version is stopped, so a deploy costs about a second. While it starts or
swaps, `/app` requests wait (up to 25 s); if it is still down they get a 503 (a self-refreshing "Starting" page, or
JSON), never another page's HTML. On Render, boot also syncs `evolving-app/` from `origin/main`: a free instance that
sleeps comes back with the code of its last deploy, and deliveries since then would otherwise vanish. A delivery merges, pushes, then rebuilds and restarts the running child (`EVOLVE_AUTO_DEPLOY`, on by
default: a delivery that isn't live hasn't reached users; set `false` to gate it). **Delivery → Deploy** (`POST /api/delivery/deploy`) rebuilds and restarts it.
Set `EVOLVE_CHILD_SERVER=false` to keep the old static-only serving.

When the code gates pass but review or acceptance keeps failing, the result is
PARTIALLY_SUCCEEDED. The work is saved as a patch on the milestone and resumed next time;
it is never committed.

## Retries

- **Transient** (429, 5xx, timeouts): backoff with full jitter,
  `delay = random(0, min(max, initial × multiplier^attempt))`. Defaults are 30 s, ×2, 15 min cap, 4 attempts.
  Long waits, or an open breaker or quota reset, become a durable `retry_schedule` row. The
  scheduler wakes for it, and it survives restarts.
- **Correctable** (compile, test, missing tests, runtime, review): a targeted correction strategy goes to the
  Engineer with the error output, including the error the app itself logged (a crashed test file,
  a page that answered 500).
- **Non-retryable** (auth, invalid request, refused paths): stop.

### Recovery loop

A failed attempt does not fail the iteration. The engine keeps going until the milestone is
delivered, reduced to a smaller useful milestone, or truly blocked:

1. **Correct.** The Engineer gets the exact failure and a strategy for its class.
2. **Escalate.** When the same failure comes back twice (same code and first line, ignoring line
   numbers), or after 3 rejected review rounds, the **Recovery agent** (`src/agents/recovery.ts`)
   reads the attempt history and the actual source of the files involved. It returns a diagnosis and
   a different approach, which the next attempt must follow (state `RECOVERY`).
3. **Reduce scope.** After 5 engineering attempts in a run, the Recovery agent reduces the milestone,
   once, to its smallest part that is still useful (real code and data, tested). The rest becomes the
   next milestone, with its acceptance criteria (state `SCOPE_REDUCED`). The reduced milestone gets
   fresh attempts.
4. **Block.** When the corrections run out after all of that, the iteration ends `ITERATION_BLOCKED`
   (status `BLOCKED`). The milestone and feature are blocked with the evidence: attempts, last error,
   diagnosis, and how to unblock. Budget exhaustion is never reported as a block: it checkpoints the
   partial work and resumes on the next eligible run.

The recovery agent's requests are ordinary budgeted `analyse` calls (at most 3 per run). If it
returns nothing usable, the loop continues with the deterministic correction.

### Runtime evidence

Before a change can merge, the built app is started the way production runs it (`dist/server.js`,
`BASE_PATH=/app/`). The engine then requests `/`, `/health` and every page path the milestone
names, such as `/tools/overview/`. A new 5xx, a missing page, or an app that won't start fails the
attempt (`runtime`). The server's own output goes to the Engineer with the failure. Paths that were
already broken before the change don't block. Route patterns such as `/notes/:id` are not
requested.

Every attempt is recorded in `delivery_attempts` with a unique key (milestone, attempt,
operation), so a duplicate trigger can't run the same attempt twice. A milestone that already has a
commit is never committed again.

## Budget

Each request is checked before it is sent (`src/llm/budget.ts`):

- per-call attempts;
- per-agent caps per iteration (`plan 3, implement 20, review 10, strategize 2, observe 2, analyse 6`), so one phase can use many requests. Change them with `PUT /api/budget/policy {"agentIterationCaps": {...}}`;
- per-iteration requests and tokens;
- daily and monthly caps.

An iteration starts only if at least an implement call and a review call are affordable. When
the budget runs out mid-milestone, the result is BUDGET_EXHAUSTED and the partial work is saved,
never reported as success.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `EVOLVE_ENGINE` | `delivery` | `legacy` restores the old idea cycle |
| `EVOLVE_MAX_REQUESTS_PER_CYCLE` | **40** (was 6) | Requests per iteration |
| `EVOLVE_MAX_TOKENS_PER_CYCLE` | **1000000** (was 60000) | Tokens per iteration |
| `EVOLVE_MAX_TOKENS_PER_DAY` | 1200000 | Tokens per UTC day |
| `EVOLVE_RETRY_INITIAL_SECONDS` | 30 | Backoff start |
| `EVOLVE_RETRY_MULTIPLIER` | 2 | Backoff growth |
| `EVOLVE_RETRY_MAX_SECONDS` | 900 | Backoff cap |
| `EVOLVE_RETRY_MAX_ATTEMPTS` | 4 | Transient retries |
| `EVOLVE_MAX_CORRECTIONS` | 8 | Correction attempts per milestone per run (compile, test, review failures) |
| `EVOLVE_SCOPE_REDUCE_AFTER` | 5 | Engineering attempts in a run before the milestone is reduced (once) |
| `EVOLVE_MAX_REVIEW_ROUNDS` | 3 | Rejected review rounds before the Recovery agent is brought in |
| `EVOLVE_MAX_RECOVERIES` | 3 | Recovery-agent requests per run |
| `EVOLVE_ATTEMPTS_AFTER_REDUCE` | 4 | Fresh attempts a reduced milestone gets |
| `EVOLVE_RUNTIME_CHECK` | on | `false` skips the runtime evidence gate |
| `EVOLVE_MIN_SOURCE_LINES` | 15 | Smallest change that counts |
| `EVOLVE_VERIFY_AFTER_MERGE` | `true` | Re-test main after merge; revert on regression |
| `EVOLVE_AUTO_DEPLOY` | `true` | Rebuild and restart the child app after each delivery. `false` gates it behind Delivery → Deploy |
| `EVOLVE_REVIEW_CONSENSUS` | on | `false` uses a single reviewer instead of two agreeing models |
| `EVOLVE_QA_AGENT` | on | `false` skips the QA agent (the runtime gate still runs) |
| `EVOLVE_ITERATION_MINUTES` | 90 | Wall-clock limit per iteration |
| `EVOLVE_MAX_CYCLES_PER_DAY` | 1 | Scheduled runs per UTC day (0 = no limit). Retries of that run and manual runs don't count. Change it live with `PUT /api/scheduler {"maxRunsPerDay": n}` |
| `EVOLVE_AGENT_TIMEOUT_SECONDS` | 300 | Timeout for plan and review calls |
| `EVOLVE_BUILD_TIMEOUT_SECONDS` | 600 | Timeout for each implement call |

The model is one large run a day: a run may use up to 40 requests and 1M tokens, and the
scheduler starts at most one scheduled run per UTC day. The live values are kept in the saved budget
policy (`PUT /api/budget/policy`), which overrides env values.

## API

- `GET /api/delivery/current`: the active feature, its milestones, the latest iteration, the next retry
- `GET|POST /api/delivery/features`, `GET /api/delivery/features/:id`
- `POST /api/delivery/features/:id/(unblock|defer|activate)`
- `POST /api/delivery/restructure`
- `GET /api/delivery/iterations`, `GET /api/delivery/iterations/:id`: transitions, attempts, checks, diff
- `GET /api/delivery/metrics`: primary is verified improvements in the last 7 days; secondary is LLM spend per delivery
- `POST /api/delivery/deploy`: the gated child-app deploy

## Tests

`test/control/delivery.test.ts` drives the real engine, real git and real child processes with a
fake LLM gateway:

1. success;
2. compile error fixed;
3. test failure fixed;
4. 429 backoff;
5. outage turned into a durable resume;
6. budget exhaustion;
7. restart recovery;
8. duplicate triggers;
9. duplicate invocation;
10. failed commit;
11. failed acceptance giving a partial result;
12. regression rolled back;
13. durable retry;
14. continuation across iterations;
15. trivial-task prevention and restructure.

There are also unit tests for the backoff formula, classification, the state machine,
non-substantive diffs and pre-existing type errors. Run them with `npm test`.

## Controlled end-to-end run (2026-12-05)

The run used an isolated clone of this repository with no remote, a copy of the production
database, the real child app, `npm`, `tsc` and `node --test`. Agent replies were scripted, so
no gateway credits were spent.

1. **Selection:** the restructure ranked Kanban, Habit tracker, Expense tracker and Settings at
   value 75. The engine selected *Kanban board with drag-and-drop*.
2. **Plan:** two milestones: *Board persistence and REST API* and *Kanban board page with drag and drop*.
3. **Controlled failure:** attempt 1 called a repository method that doesn't exist. `tsc` reported
   TS2339, so the result was VALIDATION_FAILED, then FAILURE_ANALYSIS, then a CORRECTION
   ("fix the type errors listed").
4. **Recovery:** attempt 2 fixed the call. The run also found a real bug: a resent insert-style
   edit was applied twice. Edits are now idempotent (`applyEdits`).
5. **Validation:** all ten checks passed:
   - 98 meaningful source lines in 4 files;
   - 5 new tests, taking the suite from 3 to 8 passing;
   - `tsc` clean;
   - no regression;
   - review approved;
   - 4/4 acceptance criteria.
6. **Commit:** `feat(kanban-board-with-drag-and-dro): Board persistence and REST API` was merged
   `--no-ff` into the clone's main branch. It touched 5 files with +167 lines.
7. **Record:** the iteration, 19 transitions, both attempts and the verification report were stored.
   Milestone 1 is `done`, milestone 2 is `pending`, and the feature stays `active` for the next iteration.

The run took 14 s and made 4 scripted LLM requests.
