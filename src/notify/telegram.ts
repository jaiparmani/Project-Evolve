/**
 * Push the digest to Telegram after each delivery run, when TELEGRAM_BOT_TOKEN
 * and TELEGRAM_CHAT_ID are set (Render env vars; free). Best effort: a failure
 * is logged and never affects the run. The token never appears in logs.
 *
 * Without them, telegram-router can still pull the same text through
 * POST /telegram/brief (see src/web/server.ts).
 */
import { childLogger } from "../core/logger.js";
import { digestText } from "./mission.js";

const log = childLogger("telegram");

export function telegramConfigured(): boolean {
  return !!(process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim());
}

export async function sendTelegram(text: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chat) return false;
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) log.warn({ status: res.status }, "Telegram did not accept the digest");
    return res.ok;
  } catch (e) {
    log.warn({ error: (e as Error).message.replace(token, "***") }, "Could not send the digest to Telegram");
    return false;
  }
}

/** After a run that did something (not "no work"), send the digest. */
export async function notifyAfterRun(status: string): Promise<boolean> {
  if (status === "NO_WORK" || process.env.EVOLVE_NOTIFY === "false" || !telegramConfigured()) return false;
  return sendTelegram(digestText());
}
