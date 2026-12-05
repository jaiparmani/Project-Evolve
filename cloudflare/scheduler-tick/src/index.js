/**
 * Hourly trigger for Project Evolve on a host that sleeps (Render free plan).
 *
 *  1. Wake the service: GET /health until it answers (cold starts take ~1 min).
 *  2. POST /api/scheduler/tick with the admin token.
 *
 * The server decides everything else: it does nothing (and makes no LLM
 * calls) when the scheduler is off, the mode is paused, the LLM budget or
 * breaker says no, or this slot already ran. This Worker never retries the
 * tick itself, so it can't cause a second iteration.
 */

const WAKE_ATTEMPTS = 8;
const WAKE_TIMEOUT_MS = 20_000;
const WAKE_PAUSE_MS = 10_000;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Exported for tests: fetchImpl and sleep can be replaced. */
export async function tick(env, { fetchImpl = fetch, sleep = defaultSleep, log = console.log } = {}) {
  const base = String(env.EVOLVE_URL || "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("EVOLVE_URL is not set (wrangler.toml [vars])");
  if (!env.EVOLVE_ADMIN_TOKEN) throw new Error("EVOLVE_ADMIN_TOKEN secret is not set (npx wrangler secret put EVOLVE_ADMIN_TOKEN)");

  let awake = false;
  for (let i = 1; i <= WAKE_ATTEMPTS && !awake; i++) {
    try {
      const r = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) });
      awake = r.ok;
      if (!awake) log(`wake attempt ${i}: HTTP ${r.status}`);
    } catch (e) {
      log(`wake attempt ${i}: ${e && e.message}`);
    }
    if (!awake && i < WAKE_ATTEMPTS) await sleep(WAKE_PAUSE_MS);
  }
  if (!awake) throw new Error(`Service did not wake after ${WAKE_ATTEMPTS} attempts`);

  const res = await fetchImpl(`${base}/api/scheduler/tick`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.EVOLVE_ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  log(`tick: HTTP ${res.status} ${JSON.stringify(body).slice(0, 500)}`);
  if (res.status === 401 || res.status === 403) throw new Error(`Tick refused (HTTP ${res.status}): check EVOLVE_ADMIN_TOKEN`);
  if (!res.ok) throw new Error(`Tick failed: HTTP ${res.status}`);
  return { status: res.status, body };
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
  // No HTTP trigger: an open URL would let anyone wake the service.
  async fetch() {
    return new Response("evolve-scheduler-tick runs on a cron schedule only.\n", { status: 404 });
  },
};
