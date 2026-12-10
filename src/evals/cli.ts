/**
 * npm run eval -- [--agent review,qa] [--max 6] [--case id,id] [--scorecard]
 * Runs golden cases against the configured gateway (LLM_GATEWAY_URL/TOKEN in .env).
 * npm run eval -- --replay <callId> [--model some/model:free]
 */
import { runEvals, scorecard } from "./runner.js";
import { replayCall } from "./replay.js";

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

async function main() {
  if (args.includes("--scorecard")) { console.log(JSON.stringify(scorecard(), null, 2)); return; }
  const replay = opt("replay");
  if (replay) { console.log(JSON.stringify(await replayCall(replay, opt("model") ?? ""), null, 2)); return; }
  const r = await runEvals({
    trigger: "cli",
    maxCases: Number(opt("max") ?? 6),
    agents: opt("agent")?.split(",") as never,
    ids: opt("case")?.split(","),
  });
  console.log(JSON.stringify(r, null, 2));
  const sc = scorecard(1);
  for (const a of sc.agents) console.log(`${a.agent.padEnd(9)} ${a.passed}/${a.scored} passed${a.bugs ? `, caught ${a.caught}/${a.bugs} bugs` : ""}${a.errors ? `, ${a.errors} errors` : ""}`);
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
