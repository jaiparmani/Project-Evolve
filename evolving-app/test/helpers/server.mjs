// Starts the built app (dist/server.js) on a free port for a test file and
// stops it afterwards. Tests run after `tsc`, so dist/ is current.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function startServer() {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, ["dist/server.js"], { cwd: root, env: { ...process.env, PORT: String(port), NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  proc.stdout.on("data", (d) => { output += d; });
  proc.stderr.on("data", (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) return { base, stop: () => proc.kill() }; } catch { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error(`Server did not start:\n${output}`);
}
