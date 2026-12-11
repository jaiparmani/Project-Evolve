# Agent evals

Every agent is measured against golden cases: frozen inputs with a known correct
outcome. Models and prompts should change only when these numbers improve. It all
runs on free models, at $0.

## Cases

JSON arrays in `evals/cases/*.json`, typed in `src/evals/types.ts`:

| Agent | Case | Passes when |
| --- | --- | --- |
| review | A real merged diff (`kind: good`) or one with a real or planted bug (`kind: bug`) | It approves the good ones, and rejects the bad ones **for the real problem** (`mustMention`) |
| qa | A snapshot of the running app (`RuntimeProbe`), working or broken | It passes working apps and names the breakage in broken ones |
| recovery | A real repeated failure with a known root cause | Its diagnosis names the cause |
| plan | A real feature | Every milestone is small: 2–6 milestones, ≤ 4 files, 2–4 criteria, a test plan |

`mustMention` is a list of groups of regex alternatives (case-insensitive); every
group must match the agent's explanation. A rejection for the wrong reason counts
as a miss.

The planner's size rules are also enforced in code (`planLimitProblems` in
`src/agents/architect.ts`): a plan with a milestone over 4 files, over 6
milestones, over 4 criteria or no test plan is sent back once with the list of
problems, and the plan with fewer problems is kept. Plan evals score the final
plan, so they measure the planner with this correction in place.

The real reviewer miss of Dec 2026 (the `/tools/:tool/` route that swallowed every
script, approved and merged) is one of the cases.

## Runs

- **Nightly** (`src/evals/nightly.ts`): after any scheduler slot at or after
  `EVOLVE_EVAL_HOUR` (default 12 UTC), once a day, `EVOLVE_EVAL_CASES_PER_NIGHT`
  cases (default 12), least recently run first. It waits while an iteration runs
  or a retry is due, and only starts if `EVOLVE_EVAL_RESERVE` calls (default 15)
  stay free for delivery. The first run after deploy is a baseline at any hour.
- **Manual**: `POST /api/evals/run {maxCases, agents, ids}` (admin), or
  `npm run eval -- --agent review --max 6` locally (needs the gateway token).

Eval calls are logged as `eval:<agent>` under iteration id `eval-<runId>`: they
count toward the daily totals but never use a delivery agent's caps. Timeouts and
outages are recorded as errors and not scored; a budget, breaker or quota stop ends
the run.

## Scorecard

`GET /api/evals/scorecard?days=30` (public): per agent pass rate, bugs caught,
false rejections and errors; per **served model** pass rate (the gateway rotates
providers, so this doubles as a free-model leaderboard); cases failing now; the
last run. `GET /api/evals/runs`, `GET /api/evals/runs/:id` give the details.

## Replay

Judgement calls (review, analyse, plan, strategize) are recorded, gzip-compressed,
last 150 kept (`llm_transcripts`). `GET /api/evals/transcripts` lists them;
`POST /api/evals/replay/:callId {model?}` (admin) or
`npm run eval -- --replay <callId> --model some/model:free` re-sends the same
messages and shows both answers. Only free model ids (`:free`) may be requested.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `EVOLVE_EVALS` | on | `false` stops nightly runs |
| `EVOLVE_EVAL_HOUR` | 12 | UTC hour from which the nightly run may start |
| `EVOLVE_EVAL_CASES_PER_NIGHT` | 12 | Cases per nightly run |
| `EVOLVE_EVAL_RESERVE` | 15 | Daily calls always left for delivery |
| `EVOLVE_TRANSCRIPTS` | on | `false` stops recording judgement calls |
