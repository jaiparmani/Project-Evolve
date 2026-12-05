// Manual smoke test of the LLM gateway. Goes through the budget manager like
// every other call, so it is counted and limited (1 request, no retries).
import { config } from "../src/core/config.js";
import { budgetedCall, getPolicy } from "../src/llm/budget.js";

async function test() {
  console.log("LLM Provider:", config.llm.provider);
  console.log("Gateway URL:", config.llm.gateway.url);
  console.log("Token present:", !!config.llm.gateway.token);
  console.log("Budget policy:", JSON.stringify(getPolicy()));
  try {
    const res = await budgetedCall("classify", [{ role: "user", content: "Reply with only the words: hello world" }], { maxTokens: 50 });
    console.log("LLM Response:", res.content.slice(0, 200));
    console.log("Model used:", res.meta.model);
    console.log("Tokens:", res.meta.inputTokens, "+", res.meta.outputTokens);
    console.log("SUCCESS: LLM gateway is working!");
  } catch (e: unknown) {
    console.error("LLM Error:", (e as Error).message);
  }
}
test();
