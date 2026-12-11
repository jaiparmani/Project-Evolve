# Project Evolve

Project Evolve is a control plane that runs budgeted LLM agents to build features into a child app (`./evolving-app`) on its own. It is a single Node 22 / TypeScript process (run with `tsx`) that serves an Express API and a dashboard (the "control room"), runs the scheduler, and stores its state in SQLite (Drizzle). All LLM traffic goes through an LLM gateway, with hard request, token and cost caps checked before every call.

A scheduled run ("iteration") succeeds only when it ships a substantial, tested and reviewed slice of a real feature. Spending alone never counts as success. Details: [docs/AUTONOMOUS_DELIVERY.md](docs/AUTONOMOUS_DELIVERY.md).

## How a daily run works

```mermaid
flowchart LR
  A[Pick feature<br/>from backlog] --> B[Plan milestones<br/>once per feature]
  B --> C[Implement in an<br/>isolated git worktree]
  C --> D{Checks}
  D -->|fail| R[Correct / recover<br/>retry with backoff]
  R --> C
  D -->|pass| E[Code review]
  E --> F[QA agent<br/>tests the running app]
  F --> G[Merge --no-ff,<br/>push, rebuild child app]
  D -.- D1[build, tests,<br/>runtime browser gate]
```

1. **Pick a feature.** The delivery engine continues the active feature across iterations, or selects a substantial one from the backlog.
2. **Plan milestones.** The Architect plans a feature once into 2-5 milestones with acceptance criteria and a test plan.
3. **Implement.** The Engineer writes code and tests in a git worktree, not in the main checkout.
4. **Checks.** Diff size and relevance, new tests, type check and build, no regression, and the runtime gate. The gate loads pages like a browser: scripts and styles must load with the right content type, ids that scripts look up must exist, plain GET APIs must answer, and new pages must be linked from the navigation.
5. **Code review.** Two reviewers on different models read the real diff and judge each acceptance criterion; both must approve. Replies from tiny models (under 20B) don't count.
6. **QA agent.** After the review approves, it checks the running app against each acceptance criterion as a user journey.
7. **Merge, push, deploy.** The merge is `--no-ff`, followed by a re-check on the main checkout (reverted on regression). With `EVOLVE_AUTO_DEPLOY=true` (the default) the child app is rebuilt and restarted.

Failures are classified. Correctable ones get a targeted correction, repeated ones go to the Recovery agent, transient ones back off with jitter, and outages become durable retries. If nothing can be done the iteration ends blocked or partial. The full flow, the ten verification checks, retries and the budget model are in [docs/AUTONOMOUS_DELIVERY.md](docs/AUTONOMOUS_DELIVERY.md). The older architecture review is in [docs/PROJECT_EVOLVE_2_ARCHITECTURE_AUDIT.md](docs/PROJECT_EVOLVE_2_ARCHITECTURE_AUDIT.md).

## Agents

| Agent | File | Role | LLM task type |
| --- | --- | --- | --- |
| Architect | [src/agents/architect.ts](src/agents/architect.ts) | Plans a feature into milestones (`planFeature`), one plan call per feature | `plan` |
| Engineer (builder) | [src/agents/builder.ts](src/agents/builder.ts) | Writes code and tests; applies create, modify, delete and patch edits | `implement` |
| Reviewer (critic) | [src/agents/critic.ts](src/agents/critic.ts) | Runs type check, build and tests; reviews the diff (`reviewDelivery`) | `review` |
| QA | [src/agents/qa.ts](src/agents/qa.ts) | Tests the running app per acceptance criterion after code review; rejects only with concrete evidence | `review` |
| Recovery | [src/agents/recovery.ts](src/agents/recovery.ts) | Diagnoses repeated failures; reduces a milestone to a smaller useful one | `analyse` |
| Strategist | [src/agents/strategist.ts](src/agents/strategist.ts) | Refills an empty backlog, at most once a day; not part of a normal iteration | `strategize` |
| Observer | [src/agents/observer.ts](src/agents/observer.ts) | Scans the app for issues (no LLM call in this file) | none (static analysis) |

Other task types in the router (`src/llm/router.ts`) are `observe`, `classify` and `summarize`. The idea queue also uses `analyse` ([src/core/idea-queue.ts](src/core/idea-queue.ts)).

## Repo layout

| Path | Contents |
| --- | --- |
| `src/agents/` | The agents above |
| `src/delivery/` | Delivery engine (`engine.ts`), state machine (`state.ts`), checks (`verify.ts`), runtime gate (`runtime.ts`), retries, backlog, sizing, metrics |
| `src/llm/` | Gateway client (`openrouter.ts`), per-task model routing (`router.ts`), budget enforcement (`budget.ts`), quota |
| `src/core/` | Config, scheduler, modes, idea queue, locks, paths, logging |
| `src/db/` | Drizzle schema, migrations, snapshots, GitHub persistence (`persist.ts`) |
| `src/deploy/` | Child app build and serving under `/app/` (`child-app.ts`), deploy gate (`update-gate.ts`), deployer |
| `src/api/routes.ts` | REST API |
| `src/web/` | Express server (`server.ts`), admin auth (`auth.ts`), dashboard (`dashboard.html`) |
| `src/worker/` | Iteration runner and the manual-run entry point (`evolve-now.ts`) |
| `src/git/` | Git helpers |
| `evolving-app/` | The child app being evolved (Express 5 + TypeScript; `src/`, `public/`, `test/`) |
| `test/control/` | Control-plane tests |
| `cloudflare/scheduler-tick/` | Cloudflare Worker that triggers the hourly tick |
| `docs/` | Design docs and evidence |
| `scripts/`, `docker/`, `roadmap/`, `data/` | Helper scripts, Dockerfiles, idea seed list, SQLite DB and its backup |

## Running locally

Prerequisites: Node 22 (`.node-version` pins 22.23.4; `engines` is `22.x`), npm, git, and a token for the LLM gateway.

```bash
npm install
cp .env.example .env        # set LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN
npm run migrate             # create/upgrade the SQLite DB (data/evolve.db)
npm start                   # or: npm run dev (watch mode)
```

The dashboard is at http://localhost:3000 (`PORT`). The child app is served at http://localhost:3000/app/ (it runs on `DEPLOY_PORT`, default 3001, and is proxied). The scheduler starts disabled; enable it from the dashboard.

Run one iteration manually:

```bash
npm run evolve              # same as scripts/evolve-now.sh
```

`scripts/start.sh` does migrate, installs `evolving-app` dependencies, and starts the server. `docker-compose.yml` and `docker/` are also provided.

## Tests

```bash
npm test                         # control plane (node --test test/control/*.test.ts)
cd evolving-app && npm test      # child app (tsc, then node --test)
```

`npm run typecheck` runs `tsc --noEmit`. `npm run test:shell` runs the older Jest tests.

## Configuration

Set values in `.env` (see [.env.example](.env.example)). The most important ones:

| Variable | Default | Meaning |
| --- | --- | --- |
| `LLM_PROVIDER` | `gateway` | `gateway` or `openrouter` (direct) |
| `LLM_GATEWAY_URL`, `LLM_GATEWAY_TOKEN` | see `.env.example` | Gateway address and client token |
| `OPENROUTER_API_KEY` | empty | Used only with the direct `openrouter` provider |
| `EVOLVE_SCHEDULER_INTERVAL_MINUTES` | 60 | Scheduler slot length |
| `EVOLVE_MAX_CYCLES_PER_DAY` | 1 | Scheduled runs per UTC day (0 = no limit); retries and manual runs don't count |
| `EVOLVE_MAX_REQUESTS_PER_CYCLE` | 40 | Gateway requests per iteration |
| `EVOLVE_MAX_TOKENS_PER_CYCLE` | 1000000 | Tokens per iteration |
| `EVOLVE_MAX_TOKENS_PER_DAY` / `_PER_MONTH` | 1200000 / 8000000 | Daily and monthly token caps |
| `EVOLVE_MAX_CALLS_PER_DAY` | 60 | Calls per day |
| `EVOLVE_DAILY_BUDGET_USD` | 0.00 | Daily spend cap |
| `EVOLVE_AUTO_DEPLOY` | `true` | Rebuild and restart the child app after each delivery (`false`: deploy from the dashboard) |
| `EVOLVE_QA_AGENT` | on | `false` skips the QA agent |
| `EVOLVE_REVIEW_CONSENSUS` | on | Two different models must both approve; `false` = one reviewer |
| `EVOLVE_RUNTIME_CHECK` | on | `false` skips the runtime browser gate |
| `EVOLVE_BROWSER_CHECK` | on | `false` skips the real-browser checks |
| `EVOLVE_EVALS` | on | `false` stops nightly agent evals |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | empty | Push the digest to Telegram after each run |
| `EVOLVE_ADMIN_TOKEN` | empty | Required for every API change in production |

Budget limits are enforced before each request; the saved policy (`PUT /api/budget/policy`) overrides env values. The full table (retries, corrections, recovery, timeouts) is in [docs/AUTONOMOUS_DELIVERY.md](docs/AUTONOMOUS_DELIVERY.md#configuration).

## Deployment

**Render.** [render.yaml](render.yaml) defines one free-plan Node web service. Build: `npm install && npx tsx src/db/migrate.ts`. Start: `npx tsx src/web/server.ts`. Set the secrets `LLM_GATEWAY_TOKEN` and `EVOLVE_ADMIN_TOKEN` in Render. Every push redeploys the service and kills a running iteration, so:
- Auto-commits carry `[skip render]` (delivery merges and DB backups) so they don't trigger a redeploy.
- To deploy between iterations, turn off Render Auto-Deploy, create a Deploy Hook and set `RENDER_DEPLOY_HOOK_URL`. The app then watches GitHub for new code commits and triggers the deploy only between runs ([src/deploy/update-gate.ts](src/deploy/update-gate.ts)). Without a hook it only reports pending updates.

**Scheduler tick (Cloudflare Worker).** The free Render plan sleeps after 15 minutes idle, so a sleeping process can't fire its own timer. [cloudflare/scheduler-tick](cloudflare/scheduler-tick/README.md) is a Worker that calls `POST /api/scheduler/tick` hourly at :05 UTC. It is idempotent per slot and skips safely when the scheduler is off or the budget is spent. Setup: set `EVOLVE_URL` in its `wrangler.toml`, `npx wrangler secret put EVOLVE_ADMIN_TOKEN`, `npx wrangler deploy`. A scheduler tick does not trigger a DB backup commit.

**App availability.** The child app is built in Render's build step and again in the background after boot; it serves its last build immediately, builds before swapping on a deploy (about 1 s of downtime, requests wait), and answers 503 rather than wrong content while starting. On Render, boot syncs `evolving-app/` from `origin/main` so deliveries survive the instance sleeping (`EVOLVE_SYNC_APP_ON_BOOT`).

**DB persistence.** Render's disk is ephemeral, so the SQLite DB is backed up to GitHub as the gzip file `data/evolve.db.gz` and restored on boot ([src/db/persist.ts](src/db/persist.ts)). It needs `GITHUB_TOKEN`. Uploads are coalesced, skipped when the DB is unchanged, and limited by `EVOLVE_BACKUP_MIN_INTERVAL_MINUTES` (default 15) because Render bills outbound bandwidth. Changes made through the API also schedule a backup.

**Admin token.** Every API request other than GET, HEAD and OPTIONS needs `EVOLVE_ADMIN_TOKEN`, sent as `Authorization: Bearer <token>` or `X-Admin-Token`. In production with no token set, changes are refused with 403. Outside production they are allowed. Extra CORS origins go in `EVOLVE_CORS_ORIGINS`.

## Mission Control, digest and evals

- **Mission Control** (first dashboard tab, `GET /api/mission-control`): what shipped, whether it's live, today's LLM calls and cost ($0), what's building, next and blocked, and agent quality from evals.
- **Digest**: `GET /api/digest` (text). Pushed to Telegram after each run when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set; `POST /telegram/brief` (Bearer admin token) returns `{text}` for telegram-router's combined morning brief; `POST /api/digest/send` sends it now.
- **Evals**: golden cases for every judgement agent, run nightly within the free budget; scorecard at `GET /api/evals/scorecard`. See [docs/EVALS.md](docs/EVALS.md).
- **Owner-only app**: `/app/*` needs a passkey (`/login`); the admin token adds the first one and works as a fallback.
- **Product loop**: usage tracking, a weekly PM agent, an unused-feature analyst and eval-based model routing. Each proposes decision briefs that you approve or skip with one tap (Telegram link or Mission Control).
- **Year plan status**: [docs/YEAR_PLAN.md](docs/YEAR_PLAN.md).

## Dashboard and API

The dashboard is a single page ([src/web/dashboard.html](src/web/dashboard.html)) served at `/`. The child app is at `/app/`, and `/health` is the health check.

Key endpoints (all under `/api`; see [src/api/routes.ts](src/api/routes.ts)):

- `GET /status`, `GET /config`, `POST /config`
- `GET /delivery/current`: active feature, milestones, latest iteration, next retry
- `GET|POST /delivery/features`, `POST /delivery/features/:id/(unblock|defer|activate)`, `POST /delivery/restructure`
- `GET /delivery/iterations`, `GET /delivery/iterations/:id`: transitions, attempts, checks, diff
- `GET /delivery/metrics`
- `POST /delivery/deploy`: rebuild and restart the child app
- `GET|PUT /scheduler`, `POST /scheduler/tick`
- `POST /iterations/run-now`, `POST /iterations/:id/cancel`
- `GET /budget`, `GET /budget/calls`, `PUT /budget/policy`, `POST /budget/breaker/open|close`
- `GET|PUT /llm/models`, `POST /llm/resume`
- `GET /backup`, `GET /commits`, `GET /deployments`
