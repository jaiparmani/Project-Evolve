# Project Evolve 2.0 — Architecture Audit & Migration Plan

| | |
|---|---|
| **Status** | Phase 0 (Audit) deliverable. Nothing in this repository was changed. |
| **Audited revision** | `76a7d6c` on `main` (pulled 2026-12-05; latest commit 2026-12-03 17:37 IST) |
| **Scope** | Control plane (`src/`, `scripts/`, `docker/`, `render.yaml`) and the evolved product (`evolving-app/`) |
| **Evidence sources** | Source code, the git history (2,513 commits), and the SQLite database committed at `data/evolve.db` plus older copies of it from git history. All queries ran on copies in a temp folder. |

## How to read this document

Each finding has one of these labels:

- **[VERIFIED]**: confirmed directly from code (with `file:line`), from git history, or from database rows.
- **[MEASURED]**: a number counted from git history or the database. The query or count is described.
- **[INFERRED]**: a strong conclusion from verified facts that could not be confirmed directly, usually because the production logs are not available.
- **[RECOMMENDATION]**: a proposed design. It describes nothing that exists today.
- **[UNKNOWN]**: missing telemetry. The value cannot be determined from the repository.

No consumption figures are invented. Where historical usage is missing, the document says so and gives the theoretical bound separately.

---

## 1. Executive summary

Project Evolve is one Node 22 / TypeScript process. It runs an Express "Control Room" dashboard and API, and it also runs an autonomous **evolution loop** in the same process. Each loop iteration (a "cycle") runs five LLM-backed agents in sequence: Observer → Strategist → Architect → Builder → Critic. The cycle then commits the change in a git worktree, pushes the changed files to GitHub through the Contents API, starts the evolved app as a child process, and uploads the whole 22 MB SQLite database back to GitHub. The production target is a free Render web service.

**Why the LLM gateway was exhausted:** the cause is architectural. No single bug explains it:

1. **The loop never stops by design.** It starts automatically on every boot. It runs cycles back to back with a 15-second gap and no daily cap (`EVOLVE_MAX_CYCLES_PER_DAY=0` in `render.yaml`). A keep-alive ping stops Render from putting it to sleep. [MEASURED] At least 1,326 cycles ran in production. On 2026-12-03 alone there were 279, at a pace of about one every 2.5–3 minutes, for 17 hours.
2. **Retries multiply at four nested levels.** Each step of a cycle can issue **up to 24 HTTP requests** to the gateway (3 model slots × 2 JSON attempts × 4 HTTP tries). A cycle can make up to 10 logical calls, so the worst case is **about 240 gateway requests per cycle**. One idea can take up to 3 cycles.
3. **A failed LLM call does not stop the cycle.** Every agent has a deterministic fallback, so the pipeline keeps going and calls the next agents. The cycle then commits filler changes and counts itself as "completed". The next cycle starts 15 seconds later. Only an explicit "quota exhausted" response from the gateway pauses the loop.
4. **The system repeats the same work.** [MEASURED] The improvement "Fix: No test suite configured" ran in 39 cycles, the fallback "Add new user-facing feature" in 53, and ESLint/linting variations in more than 15. Database history has been lost at least twice, so the engine forgets what it already did.
5. **Budget settings exist but nothing reads them.** `EVOLVE_MAX_REQUESTS_PER_CYCLE`, `EVOLVE_MAX_TOKENS_PER_CYCLE` and `EVOLVE_DAILY_BUDGET_USD` are parsed in `src/core/config.ts:63-65` and never used. `tokensUsed` is always 0. Failed calls are never recorded.

**Reliability findings, besides cost:**

- **The quality gate does not gate.** The Critic passes a change if the LLM reviewer approves it, even when the build, type-check or tests fail. If the reviewer call fails, the change is approved by default.
- **The agents can write outside their sandbox.** The Builder resolves LLM-supplied paths with no containment check. Auto-evolved commits by the bot have already replaced the control plane's own `package.json`: the root `package.json` is now an LLM-written "web-app-shell", and the control plane's original scripts are gone.
- **Rollback does not restore code.** `rollback()` only kills the child process.
- **Persistence loses data.** The database lives in git and is uploaded after every cycle. Its history has regressed: cycles 310–363 recorded on 2026-11-19 were later lost, and the numbering restarted from 310 on 2026-12-03.
- **The API has no authentication.** Anyone who can reach the Render URL can start or stop the loop, queue ideas or trigger deploys.

**What works and should be kept:** the idea queue and its lifecycle, the roadmap import, the quota-pause mechanism, the gateway client, cycle phase tracking in the database, worktree-based isolation (the idea, not the current implementation), the evidence-first Observer facts, the Critic's deterministic checks, the snapshot/version preview, and the dashboard's Overview, Ideas, Versions and Config views.

**Recommendation in short:** keep the codebase, framework and database, and add **reliability rails** first (Phase 1):

- an hourly scheduler that is off by default
- a database-backed lock
- a persistent iteration state machine
- a **central LLM Budget Manager** that every gateway call must pass through
- a single bounded retry policy
- making "LLM unavailable" stop an iteration instead of falling back to filler work

Feature-first orchestration (Phase 2) and safe implementation (Phase 3) build on that. The aim is 3–5 LLM calls per normal iteration, with a hard ceiling enforced in code.

---

## 2. Current architecture

### 2.1 Runtime topology [VERIFIED]

| Concern | Implementation | Evidence |
|---|---|---|
| Language/runtime | TypeScript executed directly with `tsx` on Node 22 | `render.yaml:7`, `.node-version` |
| Web server | Express 4, gzip, CORS `*`, no auth | `src/web/server.ts:15-24` |
| Dashboard | Single 1,915-line static HTML file with vanilla JS | `src/web/dashboard.html` |
| API | ~45 REST endpoints on one router | `src/api/routes.ts` |
| Orchestrator | `runCycle()` (phases: observe → strategize → plan → build/evaluate ×N → commit → push → deploy → learn) | `src/worker/cycle.ts:135-639` |
| Scheduler (production) | In-process `setTimeout` loop, auto-started on boot | `src/web/server.ts:85-88`, `src/worker/state.ts:78-136` |
| Scheduler (legacy) | `cron` job every N minutes plus an initial run 5 s after start | `src/worker/index.ts:69-84` |
| Agents | `observer`, `strategist`, `architect`, `builder`, `critic` | `src/agents/*.ts` |
| Backlog | Idea queue (`ideas` table) and `roadmap/ideas.json` import | `src/core/idea-queue.ts` |
| LLM client | Raw `fetch` to an OpenAI-compatible gateway, or to OpenRouter | `src/llm/openrouter.ts`, `src/llm/router.ts` |
| Quota handling | Gateway 429 detection, persisted pause, availability probe | `src/llm/quota.ts` |
| Persistence | SQLite (better-sqlite3 + Drizzle), WAL | `src/db/index.ts`, `src/db/schema.ts` |
| DB durability | DB file **restored from git on boot** and **uploaded to GitHub after each cycle** through the Contents API | `src/db/persist.ts` |
| Code durability | Changed files pushed one at a time to `main` through the GitHub Contents API | `src/db/persist.ts:201-255` |
| Git | `simple-git`: worktree per cycle, merge `--no-ff` into the checked-out branch | `src/git/manager.ts` |
| Deployment of evolved app | `npm install` + `npm start` child process on port 3001 (strategy `local`) | `src/deploy/deployer.ts` |
| Deployment of control plane | Render free web service; deploy hook triggered "between cycles"; keep-alive ping | `render.yaml`, `src/deploy/update-gate.ts` |
| Evolved product | `evolving-app/`: 61 KB `index.html` multi-widget page, a todos sub-app, an Express server in TS | `evolving-app/` |
| Tests | **None for the control plane.** Root `tests/server.test.js` tests the LLM-written root `server.js`. | `jest.config.js`, `tests/` |

### 2.2 Current architecture diagram

```mermaid
flowchart LR
  subgraph Render["Render free web service (one Node process)"]
    direction TB
    API["Express API<br/>src/api/routes.ts<br/>(no auth)"]
    DASH["Dashboard<br/>src/web/dashboard.html"]
    LOOP["Evolution loop<br/>state.ts startLoop()<br/>auto-starts on boot, 15s gap"]
    CYCLE["runCycle()<br/>src/worker/cycle.ts"]
    AG["Agents: Observer, Strategist,<br/>Architect, Builder, Critic"]
    IQ["Idea queue<br/>src/core/idea-queue.ts"]
    GATE["Update gate + keep-alive<br/>src/deploy/update-gate.ts"]
    DEP["Deployer: child process :3001<br/>src/deploy/deployer.ts"]
    DB[("SQLite data/evolve.db<br/>ephemeral disk")]
    WT["git worktrees<br/>./worktrees/exp-*"]
  end
  GW["LLM Gateway<br/>llm-gateway.brain-store.workers.dev"]
  OR["OpenRouter (fallback)"]
  GH["GitHub repo main<br/>(Contents API)"]
  USER((Operator))

  USER --> DASH --> API
  API --> LOOP
  API --> IQ
  LOOP --> CYCLE --> AG
  CYCLE --> IQ
  AG -->|chatForTask| GW
  AG -.->|if no gateway token| OR
  CYCLE --> WT
  CYCLE -->|pushEvolvedFiles| GH
  CYCLE -->|backupDb 22MB| GH
  GH -->|restoreDb on boot| DB
  CYCLE --> DB
  CYCLE --> DEP
  GATE -->|compare commits every 2 min| GH
  GATE -->|deploy hook| Render
  GATE -->|self-ping every 10 min| API
```

### 2.3 Environment configuration [VERIFIED]

`src/core/config.ts` reads `.env` and the environment variables below.

| Variable | Default | Actually used? |
|---|---|---|
| `LLM_PROVIDER`, `LLM_GATEWAY_URL`, `LLM_GATEWAY_TOKEN`, `OPENROUTER_API_KEY`, `LLM_MODEL` | gateway | Yes |
| `EVOLVE_INTERVAL_MINUTES` | 30 | **Only by the legacy cron worker** (`src/worker/index.ts`), which Render does not run |
| `EVOLVE_MAX_CYCLES_PER_DAY` | 0 (= unlimited) | Yes, as an in-memory counter that resets on restart. Render sets it to 0. |
| `EVOLVE_LOOP_DELAY_SECONDS` | 15 | Yes: the gap between back-to-back cycles |
| `EVOLVE_CYCLE_TIMEOUT_MINUTES` | 20 | Yes |
| `EVOLVE_BUILD_TIMEOUT_SECONDS` | 240 | Yes (Builder LLM timeout) |
| `EVOLVE_MAX_BUILD_RETRIES` | 3 | Yes |
| `EVOLVE_MAX_REQUESTS_PER_CYCLE` | 20 | **No. Never read.** |
| `EVOLVE_MAX_TOKENS_PER_CYCLE` | 50000 | **No. Never read.** |
| `EVOLVE_DAILY_BUDGET_USD` | 0 | **No. Never read.** |
| `DEPLOY_STRATEGY` / `DEPLOY_PORT` / `DEPLOY_HEALTH_URL` / `DEPLOY_COMMAND` | local / 3001 | Yes |
| `GITHUB_TOKEN` | — | Yes. Used for DB backup, file push, and commit comparison. It is also embedded into the git remote URL at boot (`persist.ts:41-46`). |
| `RENDER_DEPLOY_HOOK_URL`, `RENDER_GIT_COMMIT`, `RENDER_EXTERNAL_URL`, `EVOLVE_GITHUB_REPO` | — | Yes (update gate) |

The database also holds runtime settings in `system_config`: `evolution_mode` (current value **`polish`**), `idea_autoplan`, `idea_autoplan_depth`, `llm_quota_pause`, `boot_count`, `last_boot_at`, `roadmap_imported`.

### 2.4 External integrations [VERIFIED]

- **LLM gateway** (Cloudflare Worker): `POST /v1/chat/completions` and `GET /v1/availability`
- **OpenRouter**: `GET /api/v1/models` (model discovery, cached for 1 h) and chat completions when no gateway token is set
- **GitHub REST**: Contents API (DB and file upload), Compare API (update gate)
- **Render**: deploy hook, `RENDER_*` environment variables

### 2.5 Background jobs and timers [VERIFIED]

| Timer | Period | Location | Calls the LLM? |
|---|---|---|---|
| Evolution loop | back-to-back + 15 s; 10 s while busy; 2–15 min while quota-paused; 1 h at the daily cap | `state.ts:83-135` | **Yes**: the whole cycle |
| Update-gate commit check | every 2 min | `update-gate.ts:112` | No (GitHub API) |
| Keep-alive self-ping | every 10 min while the loop is active | `update-gate.ts:117-123` | No |
| Debounced DB backup | 15 s after idea/setting changes; 5 s after quota pause | `persist.ts:92-95` | No (GitHub API, 22 MB each) |
| Background strategist refresh | fire-and-forget inside queue-driven cycles | `cycle.ts:233-246` | **Yes** |
| Idea analysis | `setImmediate` on idea submit, edit, reanalyse, and boot recovery | `idea-queue.ts:169,290,479` | **Yes** |
| Legacy cron worker | every `EVOLVE_INTERVAL_MINUTES` + 5 s after start | `worker/index.ts` | **Yes** |
| Dashboard polling | 4 s / 10 s / 45 s | `dashboard.html:1067-1072` | No |

---

## 3. Existing functionality inventory

### 3.1 Control plane (Project Evolve itself)

| Feature | State | Evidence / notes |
|---|---|---|
| Autonomous evolution cycle (5 agents, 8 phases) | **Working, unsafe** | `cycle.ts`. Runs end to end, but its quality gate and rollback are ineffective (§8). |
| Idea queue (submit, AI analysis → brief, rank, move, dismiss, re-queue on partial delivery up to 3 attempts) | **Working; should be kept** | `idea-queue.ts`. This is the best existing component and a ready-made basis for the feature backlog. |
| Auto-planning (fill the queue from strategist suggestions, depth 1–10) | Working | `idea-queue.ts:81-130` |
| Roadmap import from `roadmap/ideas.json` (curated briefs, imported once per key) | Working | 7 keys imported (`shared-shell`, `kanban`, `habits`, `money`, `planner`, `backup-settings`, `pwa`) |
| Steered evolution ("build this next") | Working | `POST /api/evolve/steer` |
| Evolution modes (`foundation` / `features` / `quality` / `polish`) | Working, persisted in DB | `state.ts:13-46`. This is the start of "operating modes", but the modes only bias the ranking. |
| Roadmap stage gates (deterministic checks) | Working | `src/core/roadmap.ts`: tsconfig, tests, error handling, API routes, interactivity, ARIA, security headers… |
| Quota pause (persisted, availability probe, manual resume) | Working; should be kept | `quota.ts`, `POST /api/llm/resume` |
| Usage tracking | **Partial / misleading** | Records successful logical calls only. Cost is always 0. The cycle's `tokens_consumed` and `request_count` columns are never written. |
| Worktree isolation | **Partial** | A worktree is created, but a failure silently falls back to building **in place** (`cycle.ts:351-353`), and the merge goes into the live checkout. |
| Commit + push | Working, unsafe | Pushes straight to `main` file by file through the Contents API. A failed merge still pushes the main checkout's files. Deletions are never pushed. |
| Deploy evolved app (`local`, `docker`, `custom`) | Partial | `local` spawns `npm start`. The health check is advisory. **Rollback only kills the process.** |
| Update gate (deploy control-plane code between cycles) | Working | `update-gate.ts` |
| Version snapshots + live preview of past versions | Working | `version_snapshots` (2,630 rows). Stores every file of every version as text inside the DB, which is the main reason the DB is 22 MB. |
| Audit log | Minimal | Only `cycle_started` is written. |
| Memories | Write-only in practice | 191 `success`, 33 `retry`, 1 `failure` rows. Read by the Observer as raw context. Nothing summarises or retrieves them. |
| `agent_runs` table | **Unused** | 0 rows. The schema exists, but no code writes to it. |
| `deployments` table | Working (191 rows) | `deployApp` inserts and updates a row per deploy (`deployer.ts:31-79`). It can be reused for the "deployed" state. |
| Idea-bank generator (static list of 28 "tool" ideas, recycled with a "v2/v3" suffix) | Redundant | `routes.ts:288-362`. Duplicates `USEFUL_FALLBACKS` in `cycle.ts:19-65`. |
| Legacy cron worker + `evolve-now` script | Redundant / dangerous | Not used on Render, but `scripts/start.sh` and `docker-compose.yml` run it **alongside** the server's own loop, which allows two concurrent engines (§8). |
| Docker Compose Postgres service | Dead | Postgres is started, but nothing uses it (all code is SQLite). |
| `dist/` compiled output | Stale | Committed, not used by Render, and missing newer modules (`idea-queue`, `quota`, `update-gate`). |

### 3.2 Evolved product (`evolving-app/`) [VERIFIED]

- `index.html` (61 KB): multi-widget single page. 119 auto-evolved pushes to it in the last ~5.5 hours of activity on 2026-12-03.
- `public/todos/` (todo app), `src/` (TypeScript Express server with todo routes, controller, repository, model), and `test/` (one TS and one JS test).
- `package.json`: build `tsc`, start runs a build then `dist/server.js`, test `node test/todos.test.js`, lint `eslint`.
- **Symptoms of repeated work:** three competing ESLint configs (`.eslintrc.js`, `.eslintrc.cjs`, `.eslintrc.json`) and two CI workflows. These match the repeated "add ESLint" cycles.

### 3.3 Broken or regressed

1. **Root `package.json` was overwritten by the engine** [VERIFIED]. Auto-evolved bot commits `5860964`, `72bdea1` and `35bd7e8` ("test: Fix: No test suite configured…") rewrote the control plane's root `package.json` and `package-lock.json` (-6,288 lines). The original (`475a8b4`) had scripts `dev`, `worker`, `evolve`, `migrate` and `typecheck`. The current file is named `web-app-shell`, and its `build` script only checks that `index.html` exists. Root `server.js`, `index.html`, `jest.config.js` and `tests/` were also written by the engine. Render still works only because `render.yaml` calls `npx tsx` directly.
2. **DB history regression** [MEASURED]. The DB committed at `5ce91c9` (2026-11-19) holds 363 cycles. The DB at HEAD holds 316, with numbers 310–316 created on 2026-12-03 **reusing** numbers 310–363, which were lost. 54 cycle records in the older snapshot no longer exist. `model_usage` went from 130 rows → 68 → 32 across snapshots.
3. **Usage telemetry** shows 32 rows in total, all from one 7-hour window on 2026-11-18, against more than 1,300 production cycles.
4. **86 cycles failed "Orphaned by redeploy"**. Restarts killed them mid-cycle.

### 3.4 Planned but unimplemented

- Budget enforcement (configuration only)
- `agent_runs` tracking
- Lint check in evaluations (`lint_check` column exists but is never written)
- Postgres
- Per-cycle cost and token totals
- `seed` script (referenced in the original `package.json`; `src/db/seed.ts` does not exist)

### 3.5 Biggest capability gaps (against the 2.0 vision)

1. No budget enforcement or circuit breaker independent of the gateway
2. No persistent iteration state machine, lock or idempotency
3. No real quality gate (deterministic checks don't block) and no real rollback
4. No sandboxing of agent file writes
5. No durable, non-lossy persistence
6. No distinction between "implemented", "verified" and "deployed"
7. No product-level memory (vision, objectives, rejected proposals, decisions) beyond raw text memories
8. No authentication on the control API

---

## 4. Existing agent inventory

All agents are plain async functions called synchronously, in sequence, by `runCycle()`. None of them calls another agent, and none has tools or function-calling. "Tools" here means the deterministic helpers each agent runs. Each makes **one logical LLM call** through `chatForTask()`, which then multiplies (§6).

| | Observer | Strategist | Architect | Builder | Critic | Idea Analyst |
|---|---|---|---|---|---|---|
| **File** | `src/agents/observer.ts` | `src/agents/strategist.ts` | `src/agents/architect.ts` | `src/agents/builder.ts` | `src/agents/critic.ts` | `src/core/idea-queue.ts:176` (`analyseIdea`) |
| **Responsibility** | Scan app, run `tsc`, gather facts, LLM review → observations + quality score | Generate ≤5 ideas, select one | JSON implementation plan | Produce file changes (create/modify/delete/patch) and write them | Run tsc/build/test; LLM review → approved / goalMet / gaps | Turn a human idea into a brief (spec, acceptance, verdict) |
| **Trigger** | Every cycle | Cycles with no queued idea; **also** fire-and-forget in queue cycles when the suggestion pool is "thin or stale" (<8 items or >3 h old) | Every cycle | Every build attempt (≤3) | Every build attempt (≤3) | Idea submit, edit, reanalyse, boot recovery |
| **Task type / model** | `observe` | `strategize` | `plan` | `implement` | `review` | `plan` |
| **Model selection** | Gateway: `""` (gateway decides) ×3 slots, or `LLM_MODEL` + 2 defaults. OpenRouter: hard-coded `:free` list (`router.ts:17-55`), some already retired according to the code comment. | same | same | same | same | same |
| **max_tokens / timeout** | 4096 / 30 s | 4096 / 90 s | 6144 / 150 s | **32,000 / 240 s** | 4096 / 30 s | 2048 / 90 s |
| **Prompt context** | Facts + roadmap + up to 15 files (cut to 8,000 chars) + last 5 cycles + 10 memories | Observations + roadmap + recent attempts | Project tree + key files (16,000 chars) | **Full content of planned files up to 90,000 chars** + retry feedback | ≤5 changed files × 2,000 chars + check outputs | Idea + last 15 shipped titles |
| **Output persisted** | `evolution_cycles.observation`, `quality_before`; `observations` table | `ideas` rows, cycle fields | `evolution_cycles.implementation_plan` | Files on disk; `experiments` | `evaluations` | `ideas.analysis` |
| **Output consumed downstream?** | Yes, by the Strategist (but **not** when a queued idea drives the cycle, except through `appSummary` passed to the Architect) | Yes, `selectedIdea` | Yes, by the Builder | Yes, by the Critic | Yes, by the retry loop and the idea queue | Yes, by `ideaBrief()` |
| **Deterministic fallback** | Baseline observations | Fixed list of "mode" ideas | `planFromBrief()` | `getDeterministicChanges()`: canned widgets (calculator, timers, …) and finally an "evolve-stamp" version bump | Approve with `qualityScore 50` | Brief from the raw idea |
| **Persistent memory** | Reads `memories` and last cycles | Reads recent attempts | No | Retry feedback only | No | Recently shipped titles |
| **Sync/async** | Synchronous in the pipeline | Synchronous, **plus** an unawaited background run | Sync | Sync | Sync | Async (`setImmediate`) |

### 4.1 Redundancy and overlapping responsibilities [VERIFIED]

- **The Observer is mostly wasted in queue-driven cycles.** When an idea comes from the queue, the Strategist is skipped and only `appSummary` from the Observer is used (by the Architect). Every queue cycle still pays for a full Observer LLM call on large context.
- **Strategist vs Idea Analyst vs idea-bank vs `USEFUL_FALLBACKS`:** four separate sources of "what to build next", with three hard-coded lists of the same ~30 widget ideas (`cycle.ts:19-65`, `routes.ts:288-330`, `strategist.ts:238+`, plus `builder.ts` canned widgets).
- **Architect vs Idea Analyst:** both produce "spec + acceptance" for the same idea. The analyst's brief is then re-planned by the Architect.
- **The Critic has two personalities.** It runs deterministic checks and then ignores them in the verdict (§8.2).

---

## 5. Existing execution flow

### 5.1 How an iteration starts [VERIFIED]

1. **Boot** (`server.ts:52-90`): `restoreDb()` from git (at import time, `db/index.ts:14`) → mark `running` cycles as failed "Orphaned by redeploy" → load quota pause → `recoverInterrupted()`, `reopenUnverifiedShipped()`, `importRoadmap()` → **`startLoop(ensureProjectAndRunCycle)`, unconditionally**.
2. **Loop tick** (`state.ts:83-135`): daily-cap check (cap is 0 = unlimited) → busy check → update gate (maybe deploy) → `GET /v1/availability` → quota-pause check → `runOneCycle()` → schedule the next tick in **15 s**.
3. **Manual**: `POST /api/evolve`, `POST /api/evolve/steer`, `POST /api/loop/start`.
4. **Legacy**: `src/worker/index.ts` cron + initial run (only if started explicitly, e.g. by `scripts/start.sh` or docker-compose).

### 5.2 Per-cycle flow

```mermaid
sequenceDiagram
  autonumber
  participant L as Loop (state.ts)
  participant E as ensureProjectAndRunCycle (routes.ts)
  participant Q as Idea queue
  participant C as runCycle (cycle.ts)
  participant O as Observer
  participant S as Strategist
  participant A as Architect
  participant B as Builder
  participant K as Critic
  participant G as Git/GitHub
  participant D as Deployer
  L->>E: tick (15 s after previous)
  E->>Q: autoFill() + claimNext() (may wait up to 24×5 s)
  E->>C: runCycle(projectId, idea?)
  C->>O: observe()  [LLM: observe]
  alt idea from queue
    C--)S: background strategize() if pool thin/stale [LLM, unawaited]
  else no queued idea
    C->>S: strategize() [LLM: strategize]
  end
  C->>A: plan() [LLM: plan]
  loop attempt 1..3 (EVOLVE_MAX_BUILD_RETRIES)
    C->>B: build() [LLM: implement]
    C->>K: evaluate() = tsc + build + test + [LLM: review]
  end
  C->>G: commit in worktree → merge --no-ff → push files via Contents API
  C->>D: npm install + npm start (child :3001)
  C->>C: snapshot every file into DB, memory row, mark completed
  E->>Q: finishIdea() → shipped | re-queue at front (≤3 attempts) | failed
  E->>G: backupDb() — upload 22 MB DB to main
  E-->>L: done → next tick in 15 s
```

### 5.3 Orchestration properties [VERIFIED]

| Question | Answer |
|---|---|
| Can agents recursively invoke other agents? | No. The orchestrator invokes agents linearly. |
| Execution loops | Yes, three nested ones: the **process loop** (unbounded), the **build/evaluate loop** (≤3), and **idea re-queue** (≤3 cycles per idea). There is also an LLM retry stack inside each call (§6). |
| Concurrent executions possible? | **Yes.** (a) `isRunning` is an in-memory flag per process, so the legacy worker plus the server loop (`scripts/start.sh`, `docker-compose.yml`) run two engines on the same repo and DB. (b) The background strategist and `analyseIdea` run alongside the cycle. (c) Render overlap during deploys (old and new instance alive at once) is plausible [INFERRED]. (d) After a timeout, the cancelled cycle is waited on for up to 6 min, then abandoned and possibly still running. |
| Failures → retries? | Yes, at every level: HTTP, JSON, model slot, build attempt, idea attempt, and the process loop (failure → next cycle in 15 s). |
| Duplicate executions? | Yes. The same idea is re-run up to 3 times, the strategist re-proposes the same ideas, and the DB regression makes the engine forget completed work. |
| Maximum execution limit? | Per cycle: 20 min timeout. Per day: **none in production** (`EVOLVE_MAX_CYCLES_PER_DAY=0`). Per call/token/cost: **none**. |
| Does state survive restarts? | Partly. Cycles marked running become "failed" and the idea becomes "queued". **The daily counter, loop state, LLM counters and cancellation set are in memory.** The DB itself survives only if the last GitHub upload succeeded. |
| Idempotency | None. There are no iteration keys, and steps are not resumable. |
| Cancellation | Only through the timeout, and only at phase boundaries (`updatePhase` throws). An in-flight LLM call is not aborted. |

---

## 6. LLM gateway call-flow map

### 6.1 The four-level retry stack [VERIFIED]

```mermaid
flowchart TD
  A["Agent: 1 logical call<br/>chatForTask(task)"] --> B{"models = 3 slots<br/>gateway: ['', '', '']<br/>router.ts:123-133"}
  B -->|slot 1..3, next slot on ANY error<br/>+5 s pause after RateLimitError| C["client.chatJson()<br/>maxAttempts = 2<br/>openrouter.ts:212-258"]
  C -->|attempt 1..2, re-ask if JSON unparseable<br/>prompt grows by ≤1,000 chars| D["client.chat()<br/>openrouter.ts:101-210"]
  D --> E["HTTP POST /v1/chat/completions"]
  E -->|429 not quota: up to 3 retries 15/30/30 s<br/>5xx: up to 2 retries 5/10 s| E
  E -->|429 quota_exhausted| Q["QuotaExhaustedError → pause loop<br/>(the ONLY stop condition)"]
  E -->|timeout / 4xx / other| B
```

**Worst-case HTTP requests per logical call = 3 slots × 2 JSON attempts × 4 HTTP tries = 24.** A slot gets its second JSON attempt only after a *successful* response with bad JSON, so 24 is the strict upper bound. A more common bad case is gateway timeouts on all three slots: 3 requests, each billed or quota-counted by the provider even though Evolve sees a timeout [INFERRED: depends on gateway accounting].

Additional properties:

- The client-side throttle is 2 s between calls (`openrouter.ts:69-81`), and only for first attempts. The retry path bypasses it.
- `requestCount` and `totalTokens` count only successful responses, are in memory, and reset on restart.
- `recordUsage()` runs only on success (`router.ts:159,163`). **Failed, timed-out and retried requests are invisible.**
- `estimatedCost` is hard-coded to 0.

### 6.2 Logical calls per cycle [VERIFIED from code]

| Step | Calls when everything succeeds | Calls in the worst case |
|---|---|---|
| Observer | 1 | 1 |
| Background strategist (queue cycles, pool thin/stale) | 0 | 1 |
| Strategist (no queued idea) | 0–1 | 1 |
| Architect | 1 | 1 |
| Builder × attempts | 1 | 3 |
| Critic × attempts | 1 | 3 |
| **Total logical calls** | **4–5** | **10** |
| **Worst-case HTTP requests** (× 24) | — | **240** |

Outside cycles: each idea submit, edit or reanalyse adds 1 logical call (≤24 HTTP).

**Per idea:** `finishIdea` re-queues an idea that is "completed but goal not met" or "failed" up to `MAX_IDEA_ATTEMPTS = 3`, so one idea can cost **3 cycles × 10 = 30 logical calls / 720 HTTP requests** in the worst case.

**Per hour at the observed cadence:** about 20 cycles/hour on 2026-12-03 [MEASURED], so 80–200 logical calls/hour. The theoretical ceiling is ~4,800 HTTP requests/hour, although the 2-minute+ wall time of each call caps it well below that in practice.

### 6.3 Context sizes [VERIFIED from code; MEASURED where noted]

- **Builder:** up to 90,000 characters of file content (~22k tokens) plus the plan, with `max_tokens: 32000`. **Each retry resends the whole prompt.**
- **Observer:** up to 8,000 characters of code + history + memories.
- **Architect:** up to 16,000 characters.
- **Measured average** (32 recorded calls, 2026-11-18): about 3,500 tokens per successful call. Observe ≈ 6.7k, implement ≈ 1.9k, review ≈ 2.1k. Implement averaged 60 s and review 42 s. This sample is small and biased towards successes.

### 6.4 Measured consumption [MEASURED]

| Metric | Value | Source |
|---|---|---|
| Production cycles (lower bound) | **≥ 1,326** | Count of `chore: persist DB after evolution cycle` commits (one per finished `ensureProjectAndRunCycle`). An upload that failed leaves no commit, so this is a lower bound. |
| Cycles on 2026-12-03 | 279 | Same method. 14–23 per hour between 05:00 and 17:00 IST. |
| Cycle cadence on 2026-12-03 | ~2.5–3 min | `evolution_cycles` 310–316, created 11:49Z–12:05Z |
| Days with activity | 11/10–11/15, 11/17–11/19, 12/01–12/03 | git log |
| Cycles in DB at HEAD | 316 (229 completed, 86 failed "Orphaned by redeploy", 1 rejected) | `evolution_cycles` |
| Recorded LLM usage | 32 calls, 112k tokens, 2026-11-18 only | `model_usage` |
| Cycles with ≥1 recorded call in that window | 14 of 35 | `model_usage` vs `evolution_cycles` |
| Cycles whose improvement was a fallback title | 53 × "Add new user-facing feature" (= Strategist LLM failure fallback) | `evolution_cycles.selected_improvement` |
| Repeated improvement titles | "Fix: No test suite configured" × 39; ESLint/lint/Jest variants × 3 each, many times | same |
| Partial deliveries counted as completed | 16 (`lessons_learned LIKE 'Partly%'`) | same |
| Plans built from brief (planner failed) | 45 | same |

**[UNKNOWN]** Total gateway requests, tokens and provider-side cost are not in the repository. The gateway's own logs (Cloudflare Worker) are the only source. Getting those numbers is the first telemetry action in Phase 1.

---

## 7. Root causes of excessive consumption (ranked by evidence)

| # | Root cause | Evidence | Strength |
|---|---|---|---|
| 1 | **Continuous back-to-back loop, auto-started on every boot, with no daily cap, kept awake by self-pings** | `server.ts:85-88`; `state.ts:76,129-132` (15 s); `render.yaml` `EVOLVE_MAX_CYCLES_PER_DAY=0`, `EVOLVE_LOOP_DELAY_SECONDS=15`; `update-gate.ts:115-123`. **279 cycles on one day; ≥1,326 total.** | Verified + measured |
| 2 | **LLM failures degrade into deterministic fallbacks instead of stopping, so every failing cycle still calls every later agent and then loops 15 s later** | `cycle.ts:212-224, 271-289, 316-323`; `builder.ts:164-169`; `critic.ts:201-208`; only `QuotaExhaustedError` pauses (`router.ts:166-170`). **53 fallback-titled cycles; 45 planner fallbacks; only 14/35 cycles recorded any successful call in the measured window.** | Verified + measured |
| 3 | **Four-level retry multiplication (≤24 HTTP per logical call, ≤240 per cycle)** that only recognises the gateway's explicit quota code | `router.ts:123-176`; `openrouter.ts:137-184, 222-257`. Transient 429s, 5xx and timeouts all retry. | Verified (from code); real multiplier [UNKNOWN] without gateway logs |
| 4 | **Repeating the same work**: build retries ×3, idea re-queue ×3, strategist re-proposals, a "default APPROVE" critic that marks goal gaps for another round, and DB history regression erasing "already done" | `cycle.ts:338-473`; `idea-queue.ts:340-389`; `critic.ts:159-171`; repeated titles (39×, many 3× runs); DB regression 363 → 309 → 316 | Verified + measured |
| 5 | **No enforced budget, and blind telemetry**: budget variables unused, no per-cycle call/token caps, failures unrecorded, counters in memory, cost always 0 | `config.ts:63-65` (never referenced); `cycle.ts:178` `tokensUsed` never incremented; `router.ts:95-112`. 32 usage rows for ≥1,326 cycles. | Verified |

Secondary contributors:

- Large contexts (Builder 90k chars / 32k output, resent on each retry)
- The background strategist running outside the cycle's timeout and cancellation
- Every idea edit triggering a fresh LLM analysis
- Two engines able to run concurrently when started through `start.sh` / docker-compose
- Restarts orphaning cycles mid-way (86) whose work is then redone

---

## 8. Specific reliability and scalability weaknesses

### 8.1 Safety and correctness (highest severity)

1. **The Builder can write anywhere** [VERIFIED]. `resolve(workDir, change.path)` has no containment check (`builder.ts:181`), so `../package.json` or `../../src/...` paths escape the evolving-app folder. This already happened: the bot's commits replaced the control plane's root `package.json` (§3.3). Deletes (`unlinkSync`) are equally unguarded.
2. **The Critic ignores deterministic results** [VERIFIED]. `overallPassed = codeReview.approved` (`critic.ts:217`). A failing `tsc`, `npm run build` or `npm test` only appears in the rejection text if the LLM *also* rejects. The prompt tells the reviewer its "default should be to APPROVE" and not to reject incomplete work. If the reviewer call fails, `approved: true` is the default (`critic.ts:173-180`).
3. **Filler commits count as success** [VERIFIED]. When the Builder produces nothing, the cycle bumps a version stamp in `index.html` and continues to commit and deploy (`cycle.ts:376-393`). The cycle is recorded as "completed".
4. **Rollback is not a rollback** [VERIFIED]. `rollback()` kills the child process (`deployer.ts:212-218`). Code stays merged and pushed to `main`.
5. **Worktree isolation is optional** [VERIFIED]. If `createWorktree` fails, the build happens **in the live app directory** (`cycle.ts:351-353`). A rejected in-place build is never reverted.
6. **Merge failures are swallowed** [VERIFIED]. If the merge fails, the cycle still pushes and deploys (`cycle.ts:507-513`). `pushEvolvedFiles` reads files from the main checkout, which may not contain the change.
7. **Commands run unsandboxed** [VERIFIED]. `npm install`, `npm run build`, `npm test` and `npx tsc` run on LLM-written `package.json` scripts with the server's full environment, including `GITHUB_TOKEN` and `LLM_GATEWAY_TOKEN` (`critic.ts:41-52`, `deployer.ts:99`). The Critic uses `--ignore-scripts`; the deployer's `npm start` runs LLM-written code with the same environment.

### 8.2 Execution control

8. In-memory lock (`isRunning`): two processes or instances can run cycles at the same time.
9. Timeout cancellation only takes effect at phase boundaries. An abandoned cycle may keep running after the 6-minute grace period.
10. `claimNext()` can block a tick for up to 2 minutes waiting on analysis.
11. No iteration ID beyond `nanoid`, no idempotency key, and no resumable checkpoints.

### 8.3 Persistence and scalability

12. **The DB is stored in git and uploaded whole after every cycle.** 22 MB × ≥1,326 uploads, through a 1,326+-commit history on `main`, using the Contents API (which has file-size limits [UNKNOWN: exact limit for this repo]). `version_snapshots` stores every file of every version as text inside the DB.
13. **Lossy restore**: last-writer-wins between instances. The measured regression proves history loss [VERIFIED]. The exact mechanism is [INFERRED]: overlapping instances, or a boot restoring an older `origin/main` snapshot.
14. **Ephemeral disk on Render**: worktrees, the child app and the DB are all lost on restart.
15. **Every bot commit lands directly on `main`**, alongside human commits. A human `git pull` repeatedly fetches 22 MB binaries.

### 8.4 Security

16. No authentication on any `/api/*` route. CORS is `*`.
17. `POST /api/config` accepts arbitrary key/value writes, including `llm_quota_pause`, `evolution_mode` and `idea_autoplan`.
18. `GITHUB_TOKEN` is written into the git remote URL on disk (`persist.ts:41-46`).
19. The engine serves LLM-generated HTML under `/app` on the control-plane origin (same origin as the unauthenticated API).

### 8.5 Code health

20. The control plane has zero tests.
21. `dist/` is stale and committed.
22. Docker Compose has a dead Postgres service.
23. The legacy worker duplicates the loop.
24. There are three hard-coded idea lists.
25. `agent_runs` is unused.
26. `projects.app_dir` is an absolute path captured at creation (`idea-queue.ts:47` falls back to `./app`, which differs from the config default `./evolving-app`).

---

## 9. Existing functionality to preserve

| Keep | Why | Reuse in 2.0 |
|---|---|---|
| Idea queue lifecycle, ranking, attempts, `ideaBrief()` | Already a working backlog with briefs and acceptance criteria | Becomes the **Feature Backlog** (extend the schema, don't replace it) |
| `roadmap/ideas.json` import | Lets a human seed curated features | Backlog seeding |
| `quota.ts` (pause, persist, availability probe) | Correct handling of the gateway's quota signal | Becomes one input of the **Circuit Breaker** |
| `openrouter.ts` `LLMClient.chat()` + `extractJson()` | Working gateway client with `<think>`-block stripping | Wrapped by the Budget Manager; its internal retries are removed |
| `chatForTask()` entry point | Already the single funnel for all 6 call sites | Becomes `budget.call()`. All call sites already go through it. |
| Phase tracking in `evolution_cycles` | Readable history, used by the dashboard | Extended into the iteration state machine |
| Observer `gatherVerifiableFacts`, roadmap gates, Critic tsc/build/test runners | Deterministic and cheap | Deterministic collectors and quality gates |
| Worktree creation | Right idea | Made mandatory and confined |
| `planFromBrief()` | Deterministic plan from a good brief | Lets the plan step skip the LLM when the brief is complete |
| Version snapshots + preview UI | Valued feature | Keep the UI. Store snapshots as git refs instead of DB text (Phase 3/4). |
| Update gate (deploy between cycles) | Prevents mid-cycle restarts | Kept. Generalised to "deploy only while idle". |
| Dashboard Overview / Ideas / Versions / Config views, theme tokens, drawer pattern | Existing, usable UI | Evolve in place (Phase 5) |
| Everything in `evolving-app/` that works | It is the product | Never overwritten blindly. Changes go through gates. |

---

## 10. Proposed Project Evolve 2.0 architecture [RECOMMENDATION]

Principles:

- **One process, one database, no new infrastructure** (Render free tier compatible)
- **Off by default**
- **Every LLM call through one metered gate**
- **Deterministic first, LLM second**
- **Nothing reaches `main` or production without passing deterministic gates**

```mermaid
flowchart TB
  subgraph Proc["Single Node process (existing Express app)"]
    direction TB
    SCHED["Scheduler<br/>(hourly, DB-backed next_run_at,<br/>disabled by default)"]
    LOCK["Iteration Lock<br/>(DB row lease + heartbeat)"]
    ORCH["Iteration Orchestrator<br/>(explicit state machine,<br/>checkpoints per step)"]
    COLL["Deterministic Collectors<br/>(repo facts, tsc/test/build status,<br/>roadmap gates, backlog state)"]
    subgraph Roles["Agent roles (consolidated)"]
      STRAT["Strategist+Planner<br/>(1 call: select & plan)"]
      ENG["Engineer<br/>(1 call, +1 bounded fix)"]
      REV["Reviewer<br/>(1 call, only after<br/>deterministic gates pass)"]
    end
    QG["Quality Gates<br/>(deterministic, blocking)"]
    WS["Workspace Manager<br/>(confined worktree,<br/>path allow-list)"]
    BUD["LLM Budget Manager<br/>(the ONLY gateway client)"]
    MEM["Memory Service<br/>(structured state + summaries)"]
    API["API + Operations Centre"]
  end
  DB[("SQLite<br/>(persistent disk or<br/>external durable store)")]
  GW["LLM Gateway"]
  GIT["Git: evolve/* branches → PR/merge<br/>into main only after gates"]

  SCHED --> LOCK --> ORCH
  ORCH --> COLL
  ORCH --> STRAT --> ENG --> QG --> REV
  STRAT & ENG & REV --> BUD --> GW
  ENG --> WS --> GIT
  ORCH --> MEM
  ORCH & BUD & MEM & SCHED & LOCK --> DB
  API --> DB
  API --> SCHED
```

Key decisions:

1. **Keep** Express, SQLite/Drizzle, the agent files and the idea queue. **Add** five small modules: `scheduler`, `iteration-lock`, `orchestrator` (refactor of `cycle.ts`), `budget-manager`, `workspace` (confinement around the existing `git/manager.ts`). No microservices, queues or Postgres.
2. **Durable persistence is a prerequisite.** Stop restoring the DB from git and uploading it after each cycle. Options, cheapest first:
   - (a) a Render persistent disk (a paid plan)
   - (b) an external hosted SQLite/libSQL or Postgres free tier with the same Drizzle schema
   - (c) running the engine on a machine with a disk (local or VPS) while Render serves only the dashboard

   This is a decision for you (§23). Until it is made, Phase 1 can still enforce budgets, because the budget ledger is checked before every call. The ledger, though, is only as durable as the DB.
3. **Production deployment is separate from iteration success.** An iteration is "successful" when its gates pass and its commit is on the integration branch. Deployment is a separate, recorded, health-checked step with a real revert.

---

## 11. Proposed agent responsibility mapping [RECOMMENDATION]

| Logical role | 2.0 implementation | Reuses | LLM calls per iteration |
|---|---|---|---|
| Chief Orchestrator | **Deterministic code** (state machine) | `cycle.ts` phases, `ensureProjectAndRunCycle` | 0 |
| Product Strategist | Backlog scoring is **deterministic** (existing `score()` + mode weights). LLM only to (a) analyse a new human idea or (b) refill an empty backlog, at most once per day. | `idea-queue.ts`, `analyseIdea`, `strategist.ts` prompt | 0 normally; 1 when refilling |
| Planner | **Merged with selection**: one call takes the selected feature's brief plus targeted file context and returns plan + acceptance criteria + test plan. Skipped when the brief already has spec and acceptance (`planFromBrief`). | `architect.ts`, `planFromBrief` | 0–1 |
| Engineer | One implementation call. At most **one** repair call, fed with concrete deterministic failures (compiler/test output), not with LLM opinions. | `builder.ts` (patch mode, `applyEdits`) | 1–2 |
| Quality Engineer | **Deterministic**: tsc, build, tests, smoke test of the served page/routes, path and diff-size checks | `critic.ts` runners, `roadmap.ts` gates | 0 |
| Reviewer | One LLM review, **only if** the deterministic gates pass, focused on acceptance criteria and security. A rejection with specific gaps allows the single repair call. | `critic.ts` prompt (rewritten: no "default approve") | 1 |
| Memory Manager | **Deterministic** writes of structured records. An optional weekly summarisation call within budget. | `memories`, `evolution_cycles` | 0 (≤1/week) |
| Observer | **Retired as an LLM agent.** Its deterministic fact-gathering becomes the Collectors. | `observer.ts` `gatherVerifiableFacts`, `scanDirectory`, baseline score | 0 |

**Normal iteration: 3 calls** (plan, implement, review). **With repair: 4. With backlog refill: 5.** The hard ceiling in the Budget Manager is 6.

---

## 12. Proposed execution state machine [RECOMMENDATION]

```mermaid
stateDiagram-v2
  [*] --> SCHEDULED
  SCHEDULED --> SKIPPED: not due / mode=paused / budget exhausted / breaker open
  SCHEDULED --> LOCKED: lease acquired
  LOCKED --> COLLECTING
  COLLECTING --> SELECTING: facts persisted (checkpoint)
  SELECTING --> NO_WORK: backlog empty and refill not allowed
  SELECTING --> PLANNING: feature selected (checkpoint)
  PLANNING --> IMPLEMENTING: plan + acceptance persisted
  IMPLEMENTING --> VERIFYING: diff persisted in worktree branch
  VERIFYING --> REPAIRING: deterministic gate failed AND repair budget left
  REPAIRING --> VERIFYING
  VERIFYING --> REVIEWING: all deterministic gates pass
  REVIEWING --> REPAIRING: review gaps AND repair budget left
  REVIEWING --> INTEGRATING: approved
  INTEGRATING --> SUCCEEDED: merged to integration branch, recorded
  VERIFYING --> FAILED: gates fail, no repair budget
  REVIEWING --> FAILED: rejected, no repair budget
  PLANNING --> FAILED: LLM unavailable / budget hit
  IMPLEMENTING --> FAILED: LLM unavailable / budget hit / path violation
  FAILED --> ROLLED_BACK: worktree + branch discarded
  ROLLED_BACK --> [*]
  SUCCEEDED --> [*]
  NO_WORK --> [*]
  SKIPPED --> [*]
  LOCKED --> ABANDONED: lease expired (crash/restart)
  ABANDONED --> ROLLED_BACK: recovery on next boot
```

Design rules:

- **Iteration ID**: `it_<yyyyMMddHH>_<n>`, unique per scheduled slot. The slot key `yyyyMMddHH` is a **unique index**, which gives idempotency: a second trigger in the same hour cannot start a duplicate.
- **Lock**: an `iteration_lock` row `{id: 'global', holder, iteration_id, lease_until, heartbeat_at}`. It is acquired with `UPDATE … WHERE lease_until < now`, which is atomic in SQLite. The holder heartbeats every 60 s. A lease of 10 min is reclaimed on boot or by the next slot.
- **Checkpoints**: each transition writes `iteration_steps` with input hash, output, LLM call IDs, duration and error. Steps are resumable only before IMPLEMENTING. After that, recovery always rolls back. This keeps things simple and safe.
- **Timeouts**: a per-step budget (e.g. collect 2 min, LLM step 4 min, verify 6 min) plus an overall 25 min. `AbortController` is propagated into `fetch`, so a cancel actually aborts the in-flight call.
- **Cancellation**: `POST /api/iterations/:id/cancel` sets `cancel_requested`. It is checked between steps, and the abort signal is passed to the LLM call.
- **Retry limits**: none at the iteration level. A failed iteration is not retried within the hour. The feature's `attempts` increments, and after **2** failed attempts the feature becomes `blocked` with its failure reasons and needs human or strategist rework.
- **LLM unavailable ≠ degrade**: any Budget Manager refusal or gateway failure moves the step to FAILED (reason `llm_unavailable`), rolls back, and ends the iteration. **No deterministic filler changes.** The canned widgets, version-stamp bump and fallback idea lists are removed from the success path.

---

## 13. LLM budget management design [RECOMMENDATION]

### 13.1 Placement

`src/llm/budget.ts` exports `llm.call({ iterationId, agent, task, messages, maxOutputTokens, cacheKey? })`.

- `chatForTask` becomes a thin wrapper over it, so all 6 existing call sites keep working.
- `getClient()` and `LLMClient` stop being exported outside `src/llm/`. An ESLint `no-restricted-imports` rule plus a unit test that searches for `fetch(` against the gateway URL enforce that **no module can reach the gateway except through the Budget Manager**.
- Agents never call other agents, so an agent cannot bypass the budget by delegating.

### 13.2 Enforcement (checked before every HTTP request, including retries)

| Limit | Initial value (configurable in DB `budget_policy`, editable from the UI) |
|---|---|
| Calls per iteration | 6 (hard) |
| Input + output tokens per iteration | 60,000 (estimated before the call from prompt length; reconciled after) |
| HTTP attempts per logical call | 2 (one retry, only for network errors/5xx; **never** for 429) |
| Calls per day | 60 |
| Tokens per day / month | 400k / 8M (placeholder; set from gateway capacity) |
| Spend per iteration / day / month | from the gateway's reported cost, or the provider price table; free models count as $0 but still count against call/token caps |
| Per-agent daily caps | plan 24, implement 36, review 24, analyse 20, refill 2 |
| Per-model caps | optional map `{model: {calls/day}}` |

### 13.3 Circuit breaker

- **Open** on: gateway quota error, 3 consecutive failed calls (any cause), daily cap reached, or a manual kill switch.
- **Half-open** after the reset time (from the gateway) or after a cooldown of 30 min → 1 h → 2 h (exponential, max 6 h). In half-open, one `GET /v1/availability` probe (free) is allowed. The next scheduled iteration may make **one** real call.
- The breaker state is persisted in the DB (reuses the `llm_quota_pause` concept) and survives restarts.

### 13.4 Ledger and telemetry

- New `llm_calls` table: one row **per HTTP attempt**, including failures and timeouts, with `iteration_id`, agent, model, prompt hash, input/output tokens (reported or estimated), cost, status, latency and error.
- `evolution_cycles.tokens_consumed`, `request_count` and `estimated_cost` are finally written from the ledger.

### 13.5 Cost reduction

- **Dedupe/cache**: `cacheKey = hash(task, model, normalised messages)`. A cache hit within 24 h returns the stored output, for example re-analysing an unchanged idea, or a reviewer re-run on an identical diff.
- **Context compression**: send only the files in the plan plus an outline (function/section headers) of large files. Use patch mode for files >8 KB (already supported by `applyEdits`). Send compiler or test output trimmed to the first N errors. Send memory as a ≤1 KB structured summary, not raw rows.
- **Deterministic first**: selection, quality checks, observation and memory writes cost no tokens (§11).

### 13.6 Graceful degradation

When a budget is exhausted, the scheduler records `SKIPPED(budget)` and spends nothing. The dashboard shows when the budget resets. Human actions that need the LLM, such as idea analysis, are queued and run when the budget allows. Nothing falls back to filler changes.

### 13.7 LLM call flow (target)

```mermaid
flowchart LR
  AG["Agent step"] --> BM{"Budget Manager<br/>pre-check:<br/>breaker? per-iteration?<br/>daily? agent? model?<br/>estimated tokens?"}
  BM -->|refused| F["Step FAILED (llm_budget)<br/>iteration ends, rollback"]
  BM -->|cache hit| C["Return cached output<br/>(ledger: cached=1)"]
  BM -->|allowed| R["Reserve estimate<br/>in ledger"]
  R --> H["HTTP call (abortable,<br/>step timeout)"]
  H -->|ok| OK["Reconcile tokens/cost<br/>→ return"]
  H -->|429 / quota| BR["Open breaker → FAILED"]
  H -->|5xx / network, attempt 1| BM
  H -->|any error, attempt 2| BR2["Count failure →<br/>breaker if 3 in a row → FAILED"]
```

---

## 14. Feature-first operating strategy [RECOMMENDATION]

**Operating modes** are stored in DB `system_config.operating_mode` and switchable from the UI or API without code changes. They replace the current `evolution_mode`; the existing values are mapped.

| Mode | Eligible work | Selection weights |
|---|---|---|
| `paused` (default after migration) | Nothing; scheduler skips | — |
| **A `feature`** (initial) | Backlog items with `kind ∈ {feature, enhancement}`; `usability` only if it is attached to an existing feature with a stated user problem | value 0.5, user-requested 0.3, confidence 0.2 |
| B `enhancement` | + reliability, performance, accessibility | balanced |
| C `optimisation` | + refactoring, agent/self-improvement (requires `allow_self_modification=true` and **never** touches `src/` without human approval) | — |

**Backlog item contract** (extends the `ideas` table). A feature is not eligible until all of these fields are present:

- `user_problem`
- `expected_outcome`
- `acceptance_criteria[]`
- `test_plan[]`
- `definition_of_done`
- `kind`
- `status ∈ {draft, ready, in_progress, done, failed, blocked, rejected}`

The existing idea analyst already produces most of these (`spec`, `acceptance`, `verdict`).

**Anti-repetition**:

- Normalised-title similarity (reuse `keywords()` / `similar()`) against `done` and `rejected` items before anything is added.
- Rejected proposals persist with a reason and are never re-proposed.
- Cosmetic-only diffs (CSS/whitespace/stamps) are rejected by a deterministic gate while in `feature` mode.

**Selection is deterministic**: the highest-scoring `ready` item that fits the mode and is not `blocked`. The LLM is used for selection only when no item is ready.

---

## 15. Persistent memory architecture [RECOMMENDATION]

| Store | Table (new or extended) | Written by | Read by (and how much) |
|---|---|---|---|
| Product vision, principles | `projects.identity`, `principles` (existing) + `product_vision` (markdown, human-edited) | Human | Planner: ≤500 chars |
| Strategic objectives | `objectives` (id, title, metric, status) | Human / weekly strategist | Selection weights |
| Feature backlog | `ideas` (extended, §14) | Human, analyst, refill | Selection (deterministic) |
| Completed / rejected / failed features | `ideas.status` + `idea_events` (status changes with reasons) | Orchestrator | Dedupe; planner sees the last 10 titles only |
| Decisions | `decisions` (iteration_id, decision, rationale, alternatives) | Orchestrator | Drill-down UI |
| Implementation plans | `iteration_steps` (plan step output) | Planner | Engineer (same iteration only) |
| Agent execution history | `iteration_steps`, `llm_calls` | Orchestrator, Budget Manager | UI, analytics |
| Known bugs | `known_issues` (from failing gates, deduped by signature) | Collectors | Selection (Mode B+) |
| Technical constraints | `constraints` (e.g. "vanilla JS", "no new deps without approval", allowed paths) | Human | Every prompt: fixed ≤600-char block |
| Architecture snapshot | `project_facts` (deterministic: files, routes, pages, test count) | Collectors each iteration | Planner: compact outline |
| Token consumption, performance metrics | `llm_calls`, `iterations` aggregates | Budget Manager | UI |

**Context assembly rule**: every prompt is built from a fixed template, each section with a character budget:

- constraints
- vision summary
- the feature brief
- targeted file context
- last-N relevant decisions

Full conversation or history is never sent.

---

## 16. Database changes required [RECOMMENDATION]

All changes are additive migrations, using the existing pattern in `db/index.ts:20-39` until a proper migration runner replaces it.

| Change | Why | Complexity | Risk |
|---|---|---|---|
| `iterations` (or extend `evolution_cycles` with `slot_key UNIQUE`, `state`, `cancel_requested`, `lease_*`) | State machine, idempotency | M | Low |
| `iteration_lock` | DB lock | S | Low |
| `iteration_steps` | Checkpoints, per-step outputs | M | Low |
| `llm_calls` | Ledger of every attempt | S | Low |
| `budget_policy` (or `system_config` keys) | Configurable limits | S | Low |
| Extend `ideas`: `kind`, `user_problem`, `expected_outcome`, `acceptance_criteria`, `test_plan`, `definition_of_done`, `blocked_reason` | Backlog contract | S | Low |
| `idea_events`, `decisions`, `known_issues`, `constraints`, `objectives`, `project_facts` | Memory | M | Low |
| Retire `agent_runs` (unused) or repurpose it as `iteration_steps` | Avoid duplication | S | Low |
| Stop storing full file text in `version_snapshots` going forward; store the commit SHA and read files from git | DB size | M | Medium (the preview UI depends on it) |

---

## 17. API changes required [RECOMMENDATION]

| Endpoint | Purpose |
|---|---|
| **Auth middleware on all `/api/*` mutating routes** (single admin token from env, or HTTP basic) | Security (Phase 1) |
| `GET/PUT /api/scheduler` | enabled, cadence, next_run_at, operating mode |
| `POST /api/iterations/run-now` | Manual trigger (still lock- and budget-checked) |
| `GET /api/iterations`, `GET /api/iterations/:id` (+ steps, calls, diff, test output) | History and drill-down |
| `POST /api/iterations/:id/cancel` | Cancellation |
| `GET /api/budget`, `PUT /api/budget/policy`, `POST /api/budget/breaker/{open,close}` | Budget visibility and kill switch |
| `PATCH /api/ideas/:id` (extended fields), `POST /api/ideas/:id/{ready,reject,block}` | Backlog contract |
| Deprecate: `/api/loop/start|stop` (map to the scheduler), `/api/idea-bank/generate`, unrestricted `POST /api/config` | Remove the continuous loop and unsafe writes |

The existing `GET` routes stay, so the current dashboard keeps working throughout the migration.

---

## 18. Scheduler design [RECOMMENDATION]

- **Off by default.** `scheduler.enabled=false` after migration. The loop no longer auto-starts on boot (`server.ts:85-88` changes).
- **Wall-clock slots**: `next_run_at` is persisted in the DB. A single in-process `setTimeout` targets `next_run_at` (and re-arms after restart). There is no polling and no 15-second loop.
- **Zero LLM calls when nothing is due**: the slot check is a DB read. Breaker and budget checks are DB reads. The availability probe runs only when the breaker is half-open **and** a slot is due.
- **Missed slots are not replayed.** After downtime, run at most one iteration and then go back to the hourly cadence.
- **External trigger option** for Render free (which sleeps): an external cron (GitHub Actions schedule or Render Cron Job) calls `POST /api/iterations/run-now` with the admin token once per hour. The self keep-alive ping is removed. The idempotency key guarantees one run per slot even with duplicate triggers.
- The legacy `src/worker/index.ts` is deleted or repointed to the same scheduler module, so two engines can never run.

### 18.1 Proposed hourly lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant T as Trigger (timer / external cron)
  participant S as Scheduler
  participant DB as DB (lock, ledger, backlog)
  participant O as Orchestrator
  participant BM as Budget Manager
  participant W as Workspace (worktree)
  participant Q as Quality Gates
  T->>S: slot due (HH)
  S->>DB: enabled? mode != paused? breaker closed? daily budget left?
  alt any no
    S->>DB: record SKIPPED(reason) — 0 LLM calls
  else ok
    S->>DB: insert iteration(slot_key) — unique; acquire lease
    O->>DB: collectors → project_facts, gate status (0 LLM)
    O->>DB: select highest-value READY feature (0 LLM)
    O->>BM: plan (≤1 call; skipped if brief complete)
    O->>W: create confined worktree on evolve/it_<id>
    O->>BM: implement (1 call)
    O->>Q: tsc, build, tests, smoke, path/diff checks (0 LLM)
    opt deterministic failure & repair budget
      O->>BM: repair with concrete errors (1 call) → re-run gates
    end
    O->>BM: review vs acceptance criteria (1 call)
    alt approved
      O->>W: commit → merge to integration branch → record SUCCEEDED
    else rejected / failed
      O->>W: discard worktree + branch → record FAILED + reasons
    end
    O->>DB: release lease, write metrics, set next_run_at
  end
```

---

## 19. Failure recovery and rollback design [RECOMMENDATION]

1. **All work in a confined worktree on `evolve/it_<id>`.** If the worktree cannot be created, the iteration fails. There is never an in-place build.
2. **Path confinement**: every write resolves under `worktree/evolving-app/` and must match an allow-list (e.g. `evolving-app/**` minus `package-lock.json` unless dependency changes are approved). Everything else is rejected. This also enforces "no writes to `src/`, `package.json`, `render.yaml`, `.github/`".
3. **Diff limits**: maximum files and lines per iteration. Deleting a file needs an explicit plan entry.
4. **Integration branch**: successful iterations merge into `evolve/integration`, never directly into `main`. Promotion to `main` happens through (a) a human-approved PR or (b) in Mode C, an automatic fast-forward after a post-merge gate re-run and a health check.
5. **Rollback** means deleting the worktree and branch for failed iterations, and `git revert` of the merge commit for a promoted change whose deployment fails its health check. That revert is itself recorded as an iteration event.
6. **Crash recovery**: on boot, leases past `lease_until` become `ABANDONED → ROLLED_BACK`, and the worktree is removed. Their feature returns to `ready` without using an attempt if the failure was infrastructure, or with an attempt used if the code had already been produced.
7. **Deployment success ≠ iteration success**: `deployments` rows record the version, health-check result and rollback. The dashboard shows "Implemented" and "Deployed" separately.

---

## 20. Security considerations [RECOMMENDATION]

| Item | Action | Phase |
|---|---|---|
| Unauthenticated control API | Admin token / basic auth on all mutating routes; restrict CORS | 1 |
| LLM-generated code runs with production secrets | Run `npm install/test/build/start` for the evolved app with a **scrubbed environment** (no `GITHUB_TOKEN`, `LLM_GATEWAY_TOKEN`, `RENDER_*`); keep `--ignore-scripts`; timeouts; disallow new dependencies without approval | 1 (env scrub), 3 |
| Path traversal by the Builder | Confinement (§19.2) | 1 (simple guard), 3 (allow-list) |
| `GITHUB_TOKEN` written into the remote URL | Use a credential helper / `http.extraHeader` per command instead of persisting it | 3 |
| Evolved app served on the control-plane origin | Serve `/app` from a separate port or origin, or with a CSP sandbox | 5 |
| Arbitrary `POST /api/config` | Allow-list of keys with validation | 1 |
| Bot commits to `main` | Integration branch + protected `main` | 3 |
| Prompt injection via repository content | Treat file contents as data; the Reviewer checks security-sensitive diffs (auth, eval, network, storage); deterministic deny-list (`eval(`, `Function(`, `child_process` in the evolved app) | 3 |

---

## 21. Testing strategy [RECOMMENDATION]

The control plane has **no tests today**, and that has to change before the orchestrator is refactored.

1. **Restore a control-plane `package.json`** with real scripts (`typecheck`, `test`), separate from anything the engine can write. The engine must never be able to write it again (§19.2).
2. **Unit tests (Vitest or the existing Jest)**:
   - Budget Manager: limits, breaker transitions, ledger per attempt, no retry on 429, cache
   - state-machine transitions
   - lock acquisition/lease expiry under two contenders
   - path confinement (`../`, absolute paths, symlinks)
   - `applyEdits`
   - `extractJson`
   - idea-queue ranking and dedupe
3. **Fake gateway** (local HTTP stub) returning success, bad JSON, 429-quota, 429-transient, 5xx and timeout. Assert **the exact number of HTTP requests per iteration**; this is the regression test for the exhaustion bug.
4. **Integration test**: a full iteration against a fixture `evolving-app` copy in a temp repo with the fake gateway. Assert the state sequence, the commit on the integration branch, and the rollback on failure.
5. **Evolved-app gates**: its own `npm test`, `npm run build`, a smoke test (start the server, GET `/`, `/health`, each linked page returns 200, no console errors in a headless fetch of the HTML).
6. CI (GitHub Actions) runs 2–5 on every human PR.

---

## 22. Deployment considerations

- **[VERIFIED]** Render free sleeps after 15 min idle and has an ephemeral disk. The current design fights this with self-pings and git-stored DB uploads.
- **[RECOMMENDATION]** Choose one:
  - **(A) Keep Render free for the dashboard only.** Move iteration execution to a scheduled GitHub Actions job (has a disk, git and secrets, runs hourly, cost bounded by Actions minutes) that writes results to an external DB. More moving parts, but nothing runs between runs.
  - **(B) Render paid instance + persistent disk.** Smallest code change: the in-process scheduler and SQLite on disk.
  - **(C) Your own always-on machine.** Same as B with no hosting cost.

  Phase 1 is written to work with B or C directly, and with A through the `run-now` endpoint.
- Deploys of the control plane stay gated "only while idle" (reuse `update-gate.ts`).
- Evolved-app deployment is recorded separately and health-checked. A failed health check triggers `git revert` of the promoted merge.
- `[skip render]` tags stay for bot commits. Bot commits move off `main` (integration branch), so human pulls no longer fetch 22 MB DB blobs.

---

## 23. Migration risks

| Risk | Impact | Mitigation |
|---|---|---|
| Durable storage decision blocks real budget durability | Budget counters could reset with the DB | Decide in Phase 1. Until then, keep the scheduler **off** in production. |
| Turning off the auto-loop changes behaviour you rely on | No autonomous progress until the scheduler is enabled | Explicit "enable hourly" switch on the dashboard; documented |
| Refactoring `cycle.ts` breaks the dashboard's cycle views | Lost visibility | Keep `evolution_cycles` columns populated in parallel during Phases 1–3 |
| The root `package.json` is LLM-owned | Restoring it may break whatever currently depends on the "web-app-shell" scripts | Confirm Render uses only `render.yaml` commands (verified) before replacing |
| DB history already lost | Dedupe misses past work | Seed `done` titles from the git log of `feat(evolve)`/auto-evolved commits |
| Free gateway models are weaker at one-shot implementation | Fewer successful iterations at 3–5 calls | Measure the success rate before tuning; allow 1 repair; reduce feature size rather than adding calls |
| A large `index.html` (61 KB) makes every change risky | Patch failures | Phase 2 prioritises the existing "shared-shell / split into pages" roadmap items |
| Hidden consumers of removed endpoints | Breakage | Deprecate first (log usage), remove later |

---

## 24. Phased implementation roadmap [RECOMMENDATION]

Each phase is small and reversible, and ships behind a DB flag.

### Phase 0: Audit ✅ (this document)

- **Definition of done:** this document is reviewed and approved.
- **Still open:**
  - Pull the gateway's logs for the active periods (11/10–11/19, 12/01–12/03) to replace the theoretical multiplier with a measured one.
  - Decide on durable storage (§22).

### Phase 1: Execution reliability and hard budget (first milestone)

Stop uncontrolled execution, account for every call, and leave the product untouched.

| Task | Files | Reuse? | Complexity | Risk |
|---|---|---|---|---|
| 1.1 Disable auto-start of the loop on boot; loop/start maps to "enable scheduler" | `src/web/server.ts:85-88`, `src/api/routes.ts:378-387`, `src/worker/state.ts` | Yes | S | Low |
| 1.2 Budget Manager as the only gateway path: ledger per HTTP attempt, per-iteration/day caps, breaker, single retry policy (no retry on 429, max 2 attempts, no model-slot fan-out) | new `src/llm/budget.ts`; `src/llm/router.ts`, `src/llm/openrouter.ts` (strip internal retries), `src/llm/quota.ts` (breaker input) | Wraps the existing client | M | Low |
| 1.3 Stop fallback-to-filler: LLM failure → cycle FAILED, no deterministic changes, no version-stamp commits | `src/worker/cycle.ts`, `src/agents/*.ts` | Yes | S | Medium (fewer "completed" cycles: intended) |
| 1.4 Critic gate fix: deterministic failures block; reviewer failure ≠ approval | `src/agents/critic.ts:173-226` | Yes | S | Low |
| 1.5 Builder path confinement guard (reject `..`, absolute, outside app dir; protect root files) | `src/agents/builder.ts:180-228` | Yes | S | Low |
| 1.6 DB-backed lock + hourly scheduler with `slot_key` idempotency, `next_run_at`, off by default; delete or repoint the legacy worker | new `src/core/scheduler.ts`, `src/core/lock.ts`; `src/worker/index.ts`, `scripts/start.sh`, `docker-compose.yml` | Partial | M | Low |
| 1.7 Auth on mutating API routes; allow-list for `POST /api/config` | `src/web/server.ts`, `src/api/routes.ts` | — | S | Low |
| 1.8 Scrub secrets from child-process environments | `src/agents/critic.ts`, `src/deploy/deployer.ts`, `src/agents/observer.ts` | Yes | S | Low |
| 1.9 Remove the background strategist from cycles; cap idea analysis through the budget | `src/worker/cycle.ts:233-246`, `src/core/idea-queue.ts` | Yes | S | Low |
| 1.10 Control-plane test harness + fake gateway; call-count regression tests | new `test/control/**`, restored control-plane `package.json` scripts | — | M | Low |
| 1.11 Usage panel on the existing Config view (calls/tokens today, breaker state) | `src/web/dashboard.html` | Yes | S | Low |

- **Dependencies:** a storage decision for durability (the other tasks can proceed without it).
- **Definition of done:**
  - With the scheduler disabled, the server makes **0** gateway requests over 24 h (verified via the ledger and gateway logs).
  - With it enabled hourly, it makes **≤ 6** gateway HTTP requests per iteration in all fake-gateway scenarios, **0** retries after 429, and at most one iteration per hour even with duplicate triggers or two processes.
  - No file outside `evolving-app/` can be written.
  - A failing test blocks a change.
- **Verification:** unit and integration tests with the fake gateway; a 24 h staging run with the ledger compared against the gateway's own counts.

### Phase 2: Feature-first orchestration

| Task | Files | Notes |
|---|---|---|
| 2.1 Extend `ideas` into the backlog contract; `ready` gating; dedupe against done/rejected; `blocked` after 2 failures | `src/db/*`, `src/core/idea-queue.ts` | Reuses the queue |
| 2.2 Operating modes (`paused`/`feature`/`enhancement`/`optimisation`) replacing `evolution_mode` | `src/worker/state.ts`, routes, dashboard | Map the old values |
| 2.3 Deterministic selection; strategist refill ≤1/day only when the backlog is empty | `src/agents/strategist.ts`, `src/core/idea-queue.ts` | |
| 2.4 Merge Observer → deterministic collectors; retire the Observer LLM call | `src/agents/observer.ts` | Saves 1 call per iteration |
| 2.5 Merged plan step (skip if the brief is complete); explicit state machine + `iteration_steps` checkpoints | `src/worker/cycle.ts` → `src/core/orchestrator.ts`, `src/agents/architect.ts` | Keep `evolution_cycles` in sync |
| 2.6 Remove duplicate idea lists (`USEFUL_FALLBACKS`, idea-bank, builder canned widgets) | `cycle.ts`, `routes.ts`, `builder.ts` | |

- **Definition of done:** a normal iteration performs 3 LLM calls (4 with repair); every selected item has acceptance criteria and a test plan; a rejected or done item is never reselected; the mode can be switched in the UI.
- **Verification:** integration test with seeded backlogs; 48 h staging run.

### Phase 3: Safe autonomous implementation

| Task | Files |
|---|---|
| 3.1 Mandatory confined worktree, path allow-list, diff limits | `src/git/manager.ts`, `src/agents/builder.ts` |
| 3.2 Quality gate pipeline (§6 of the brief): tsc → build → existing tests → new tests → smoke → security deny-list → review → commit | `src/agents/critic.ts` → `src/core/quality-gates.ts` |
| 3.3 Integration branch; promotion to `main` through PR (human) by default | `src/git/manager.ts`, `src/db/persist.ts` (stop the Contents-API file pushes) |
| 3.4 Real rollback: discard worktree; `git revert` on a failed deploy health check | `src/deploy/deployer.ts` |
| 3.5 Separate "implemented" / "verified" / "deployed" states | schema, dashboard |
| 3.6 Durable storage migration; stop DB-in-git uploads | `src/db/persist.ts`, `src/db/index.ts` |

- **Definition of done:** no auto-evolved commit lands on `main` without passing gates; a forced failing test results in ROLLED_BACK with no trace on the integration branch; a forced unhealthy deploy is reverted automatically.

### Phase 4: Long-term intelligence

- Objectives, decisions, known issues, constraints, project facts (§15)
- Outcome tracking per feature (did it get used? did a later iteration break it?)
- Weekly summarisation within budget
- Retrieval by tag/recency instead of raw dumps
- Adaptive selection from historical success rates per feature kind

**Definition of done:** the planner's context is ≤ a fixed budget; a feature rejected 30 days ago is not re-proposed; the success rate is tracked per mode.

### Phase 5: Operations centre

Evolve the existing dashboard in place. There is no rewrite.

- **Overview:** current mission and operating mode; next scheduled iteration (countdown); current stage in the state machine; selected feature; budget utilisation (today, month) and breaker state; success rate (7 d / 30 d); shipped features over time (only verified ones).
- **Backlog:** the existing Ideas view extended with contract fields, ready/blocked/rejected lanes, and attempts with failure reasons.
- **Iterations:** a list with outcome chips. Drill-down shows the decision (why this feature), each step with duration, its LLM calls (tokens, latency, cached), the diff (from git), gate results and test output, and the deploy status.
- **Budget:** calls and tokens per day, agent and model; breaker history; policy editor.
- Keep: theme tokens, drawer pattern, Versions preview.

**Definition of done:** every number on the Overview comes from the ledger or iteration tables; no view shows raw logs by default.

---

## 25. Proposed change register

The requirement that every proposed change state *why, components affected, reuse, complexity, risk, dependencies and acceptance criteria* is met by the per-phase task tables above. This table consolidates the cross-cutting acceptance criteria.

| Change | Why | Affects | Reuse | Cx | Risk | Depends on | Acceptance criteria |
|---|---|---|---|---|---|---|---|
| Budget Manager | Root causes 2, 3, 5 | `src/llm/*`, all agents | `LLMClient.chat`, `quota.ts` | M | Low | — | Fake-gateway tests: ≤6 HTTP/iteration, 0 retries on 429, ledger row per attempt, breaker opens after 3 failures |
| Hourly scheduler + lock | Root cause 1 | `server.ts`, `state.ts`, `worker/index.ts` | `update-gate` idle logic | M | Low | DB table | 0 calls when not due; one iteration per slot under duplicate triggers |
| Fail-closed on LLM failure | Root cause 2 | `cycle.ts`, agents | — | S | Medium | Budget Manager | No commits from deterministic fallback paths |
| Critic gate | Quality | `critic.ts` | Runners | S | Low | — | A failing test leads to rejection |
| Path confinement | Safety | `builder.ts` | — | S | Low | — | Writes to `../x` are rejected and logged |
| Backlog contract + modes | Feature-first | `idea-queue.ts`, schema, UI | Queue | M | Low | Phase 1 | Only `ready` items with acceptance criteria are selected |
| Integration branch + real rollback | Safety | git, deploy, persist | Worktrees | M | Medium | Durable storage | Failed iteration leaves no commits; failed deploy auto-reverts |
| Durable storage | Data loss | `persist.ts`, `db/index.ts` | Drizzle schema | M | Medium | Your decision | No regression in cycle count across restarts |

---

## 26. Uncertainties and missing telemetry

1. **[UNKNOWN] Actual gateway request count, tokens and cost.** Only gateway-side logs can answer this. `model_usage` records successes only, and the DB has lost history.
2. **[UNKNOWN] How the DB regressed.** Candidates: overlapping instances during Render deploys writing the DB last-writer-wins; a boot whose `git fetch` failed restoring an older `origin/main`; or a manual DB push. Fixing persistence (Phase 3.6) removes all three.
3. **[UNKNOWN] Whether a local instance (`scripts/start.sh` → two engines) ran at the same time as Render.** Git authorship cannot distinguish them (same bot identity).
4. **[UNKNOWN] Gateway semantics**: whether timed-out requests are billed or quota-counted, and whether the gateway itself retries across keys (the code comment at `router.ts:117-121` says it rotates keys, which would add another hidden multiplier).
5. **[INFERRED]** About 20 cycles/hour on 2026-12-03 is derived from DB-backup commit counts and is a lower bound.
6. Production configuration beyond `render.yaml` (Render dashboard environment overrides) is not visible in the repo.

---

*End of audit. No code, configuration, dependency or data in the repository was modified to produce it; the only new file is this document.*
