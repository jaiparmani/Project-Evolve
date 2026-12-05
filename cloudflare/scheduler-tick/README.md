# Hourly scheduler trigger (Cloudflare Worker)

Render's free plan puts the service to sleep after 15 minutes without traffic,
and a sleeping process can't fire its own hourly timer. This Worker runs on a
Cloudflare cron every hour at :05 UTC. It wakes the service and calls
`POST /api/scheduler/tick`.

It is safe to leave running:

- **Scheduler off, or mode Paused:** the tick is recorded as skipped. No LLM calls.
- **LLM budget used up or breaker open:** skipped. No LLM calls.
- **Slot already ran** (the server's own timer got there first, or a repeat trigger): reported as a duplicate. Nothing runs.
- **An iteration starts:** the server replies `202` straight away and keeps working.

The Worker never retries the tick, so it can't start a second iteration.

## Setup (once)

1. In `wrangler.toml`, set `EVOLVE_URL` to the service address, for example
   `https://your-service.onrender.com`. Don't add a trailing slash.
2. From this folder, log in and store the admin token. Use the same value as
   `EVOLVE_ADMIN_TOKEN` on Render:

   ```bash
   npx wrangler login
   npx wrangler secret put EVOLVE_ADMIN_TOKEN
   ```

3. Deploy:

   ```bash
   npx wrangler deploy
   ```

The free Workers plan includes cron triggers.

To watch the runs, use `npx wrangler tail`, or open the Worker's logs in the
Cloudflare dashboard. The dashboard's Scheduler card on Project Evolve lists
every slot, including skipped ones.

## Notes

- Each tick keeps Render awake for about 15 minutes per hour, even when the
  scheduler is off. To stop that, pause the Worker's trigger in Cloudflare.
  Disabling the scheduler only stops the iterations.
- If you change the scheduler interval (for example to every 2 hours), the
  extra hourly ticks are reported as duplicates and do nothing.
