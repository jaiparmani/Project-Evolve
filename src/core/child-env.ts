/**
 * Environment for child processes that run code the agents wrote (npm install,
 * build, tests, the evolved app itself). Secrets of the control plane are
 * removed so LLM-written scripts can't read or exfiltrate them.
 */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL|DEPLOY_HOOK|DATABASE_URL)/i;
const SECRET_PREFIX = /^(RENDER_|GITHUB_|LLM_|OPENROUTER_|EVOLVE_ADMIN|AWS_|NPM_TOKEN)/i;

export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_NAME.test(k) || SECRET_PREFIX.test(k)) continue;
    // A test runner context would make the child's `node --test` report to us and exit 0.
    if (k === "NODE_TEST_CONTEXT") continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}
