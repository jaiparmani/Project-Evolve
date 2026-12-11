/**
 * Schema DDL, applied idempotently at startup (src/db/index.ts) and by the
 * migrate script. The DB file is restored from git on boot, so every table
 * added after it was first created must be listed here as CREATE IF NOT EXISTS.
 */
export const BASE_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  app_dir TEXT NOT NULL,
  identity TEXT,
  principles TEXT,
  current_version TEXT DEFAULT '0.0.0',
  quality_score REAL DEFAULT 0,
  total_cycles INTEGER DEFAULT 0,
  successful_cycles INTEGER DEFAULT 0,
  failed_cycles INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evolution_cycles (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  cycle_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  phase TEXT DEFAULT 'pending',
  observation TEXT,
  problem_identified TEXT,
  ideas_considered TEXT,
  selected_improvement TEXT,
  selection_reason TEXT,
  implementation_plan TEXT,
  files_modified TEXT,
  commit_sha TEXT,
  push_status TEXT,
  deploy_status TEXT,
  tests_executed TEXT,
  test_results TEXT,
  quality_before REAL,
  quality_after REAL,
  model_used TEXT,
  tokens_consumed INTEGER DEFAULT 0,
  estimated_cost REAL DEFAULT 0,
  request_count INTEGER DEFAULT 0,
  lessons_learned TEXT,
  error_message TEXT,
  previous_version TEXT,
  new_version TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES evolution_cycles(id),
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  severity TEXT DEFAULT 'medium',
  details TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  cycle_id TEXT REFERENCES evolution_cycles(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  impact REAL DEFAULT 5,
  confidence REAL DEFAULT 5,
  effort REAL DEFAULT 5,
  strategic_value REAL DEFAULT 5,
  priority_score REAL DEFAULT 0,
  status TEXT DEFAULT 'proposed',
  reason TEXT,
  source TEXT DEFAULT 'system',
  analysis TEXT,
  queue_rank REAL,
  picked_cycle_id TEXT,
  updated_at TEXT,
  attempts INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES evolution_cycles(id),
  idea_id TEXT REFERENCES ideas(id),
  worktree_path TEXT,
  branch_name TEXT,
  status TEXT DEFAULT 'pending',
  implementation_log TEXT,
  files_changed TEXT,
  lines_added INTEGER DEFAULT 0,
  lines_removed INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id),
  cycle_id TEXT NOT NULL REFERENCES evolution_cycles(id),
  typescript_check TEXT,
  lint_check TEXT,
  unit_tests TEXT,
  build_check TEXT,
  overall_result TEXT DEFAULT 'pending',
  quality_score REAL,
  critic_feedback TEXT,
  rejected INTEGER DEFAULT 0,
  rejection_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES evolution_cycles(id),
  strategy TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  version TEXT,
  health_check_result TEXT,
  rollback_performed INTEGER DEFAULT 0,
  deploy_log TEXT,
  url TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS commits (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES evolution_cycles(id),
  sha TEXT NOT NULL,
  message TEXT NOT NULL,
  branch TEXT NOT NULL,
  files_changed INTEGER DEFAULT 0,
  insertions INTEGER DEFAULT 0,
  deletions INTEGER DEFAULT 0,
  pushed INTEGER DEFAULT 0,
  push_error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  importance REAL DEFAULT 5,
  access_count INTEGER DEFAULT 0,
  last_accessed TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_usage (
  id TEXT PRIMARY KEY,
  cycle_id TEXT REFERENCES evolution_cycles(id),
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  estimated_cost REAL DEFAULT 0,
  cached INTEGER DEFAULT 0,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES evolution_cycles(id),
  agent TEXT NOT NULL,
  status TEXT DEFAULT 'running',
  input TEXT,
  output TEXT,
  tokens_used INTEGER DEFAULT 0,
  duration_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS system_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  details TEXT,
  cycle_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cycles_project ON evolution_cycles(project_id);
CREATE INDEX IF NOT EXISTS idx_cycles_status ON evolution_cycles(status);
CREATE INDEX IF NOT EXISTS idx_ideas_project ON ideas(project_id);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id);
CREATE INDEX IF NOT EXISTS idx_model_usage_cycle ON model_usage(cycle_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_cycle ON agent_runs(cycle_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action);

CREATE TABLE IF NOT EXISTS version_snapshots (
  id TEXT PRIMARY KEY,
  cycle_id TEXT,
  version TEXT NOT NULL,
  file_path TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_snapshots_cycle ON version_snapshots(cycle_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_version ON version_snapshots(version);
`;

/**
 * Phase 1 (execution reliability): LLM call ledger, DB-backed locks and the
 * scheduler's per-slot run records.
 */
export const PHASE1_SQL = `
CREATE TABLE IF NOT EXISTS llm_calls (
  id TEXT PRIMARY KEY,
  iteration_id TEXT,
  agent TEXT NOT NULL,
  model TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  http_status INTEGER,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  tokens_estimated INTEGER DEFAULT 0,
  estimated_cost REAL DEFAULT 0,
  duration_ms INTEGER,
  prompt_hash TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_calls_iteration ON llm_calls(iteration_id);
CREATE INDEX IF NOT EXISTS idx_llm_calls_created ON llm_calls(created_at);

CREATE TABLE IF NOT EXISTS locks (
  name TEXT PRIMARY KEY,
  holder TEXT,
  iteration_id TEXT,
  lease_until TEXT,
  heartbeat_at TEXT
);

CREATE TABLE IF NOT EXISTS scheduler_runs (
  slot_key TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  cycle_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_scheduler_runs_started ON scheduler_runs(started_at);
`;

/** Phase 2: checkpoints for each step of an iteration (state machine history). */
export const PHASE2_SQL = `
CREATE TABLE IF NOT EXISTS iteration_steps (
  id TEXT PRIMARY KEY,
  iteration_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  llm_calls INTEGER DEFAULT 0,
  detail TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_iteration_steps_iteration ON iteration_steps(iteration_id);

CREATE TABLE IF NOT EXISTS snapshot_blobs (
  hash TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  size INTEGER
);
`;

/**
 * Feature-level delivery (src/delivery): objectives → features → milestones,
 * the iteration record with its persisted state machine, every attempt, and
 * durable retries. Old ideas stay; ideas.feature_id links them to a feature.
 */
export const DELIVERY_SQL = `
CREATE TABLE IF NOT EXISTS objectives (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS features (
  id TEXT PRIMARY KEY,
  objective_id TEXT,
  epic TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  kind TEXT DEFAULT 'feature',
  status TEXT DEFAULT 'proposed',
  size TEXT,
  value_score REAL DEFAULT 0,
  scores TEXT,
  acceptance TEXT,
  dependencies TEXT,
  estimated_iterations INTEGER,
  estimated_calls INTEGER,
  source TEXT DEFAULT 'system',
  source_idea_ids TEXT,
  blocked_reason TEXT,
  failures INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  started_at TEXT,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_features_status ON features(status);

CREATE TABLE IF NOT EXISTS milestones (
  id TEXT PRIMARY KEY,
  feature_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  layers TEXT,
  subtasks TEXT,
  acceptance TEXT,
  test_plan TEXT,
  files TEXT,
  status TEXT DEFAULT 'pending',
  attempts INTEGER DEFAULT 0,
  partial_patch TEXT,
  progress_notes TEXT,
  last_error TEXT,
  delivered_iteration_id TEXT,
  commit_sha TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  completed_at TEXT,
  UNIQUE(feature_id, seq)
);

CREATE TABLE IF NOT EXISTS delivery_iterations (
  id TEXT PRIMARY KEY,
  trigger TEXT,
  feature_id TEXT,
  milestone_id TEXT,
  status TEXT NOT NULL,
  state TEXT,
  agent TEXT,
  attempt INTEGER DEFAULT 0,
  next_retry_at TEXT,
  failure_class TEXT,
  error TEXT,
  verification TEXT,
  diff TEXT,
  commit_sha TEXT,
  tests_added INTEGER DEFAULT 0,
  tests_passed INTEGER DEFAULT 0,
  criteria_total INTEGER DEFAULT 0,
  criteria_passed INTEGER DEFAULT 0,
  regression INTEGER DEFAULT 0,
  recovered INTEGER DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_delivery_iterations_started ON delivery_iterations(started_at);

CREATE TABLE IF NOT EXISTS delivery_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iteration_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_transitions_iteration ON delivery_transitions(iteration_id);

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id TEXT PRIMARY KEY,
  iteration_id TEXT NOT NULL,
  milestone_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  failure_class TEXT,
  error TEXT,
  root_cause TEXT,
  strategy TEXT,
  change_hash TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(milestone_id, attempt, operation)
);

CREATE TABLE IF NOT EXISTS retry_schedule (
  id TEXT PRIMARY KEY,
  feature_id TEXT,
  milestone_id TEXT,
  operation TEXT NOT NULL,
  failure_class TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  due_at TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  error TEXT,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_retry_schedule_due ON retry_schedule(status, due_at);
`;

/** Run a multi-statement DDL string one statement at a time. */
/** Agent evals (src/evals) and recorded judgement calls for replay. */
export const EVAL_SQL = `
CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  git_sha TEXT,
  status TEXT NOT NULL,
  cases INTEGER DEFAULT 0,
  passed INTEGER DEFAULT 0,
  calls INTEGER DEFAULT 0,
  note TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS eval_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT,
  passed INTEGER NOT NULL,
  detail TEXT,
  model TEXT,
  duration_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eval_results_case ON eval_results(case_id, created_at);
CREATE INDEX IF NOT EXISTS idx_eval_results_run ON eval_results(run_id);
CREATE TABLE IF NOT EXISTS llm_transcripts (
  call_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  model TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_transcripts_created ON llm_transcripts(created_at);
-- Product loop: how the owner uses the app (counts only), and decisions put to the owner.
CREATE TABLE IF NOT EXISTS app_usage (
  day TEXT NOT NULL,
  area TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  actions INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, area)
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  recommendation TEXT,
  confidence INTEGER,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  telegram_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, created_at);
`;

export function applySql(sqlite: { exec(sql: string): unknown }, ddl: string) {
  for (const stmt of ddl.split(";").filter((s) => s.trim())) sqlite.exec(stmt + ";");
}
