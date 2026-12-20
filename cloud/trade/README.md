# Agent Green (cloud)

Paper-trading app on a Cloudflare Worker, with a React UI and a D1 database. An unattended bot trades around the clock on an Alpaca **paper** account and scores itself. There is no live-trading mode: the app refuses to start if `ALPACA_BASE_URL` is anything but the paper endpoint.

- Strategy and scoring: [docs/BOT_STRATEGY.md](../../docs/BOT_STRATEGY.md)

## Run locally

Needs Node 22 or newer. No Cloudflare account needed.

```bash
npm install
cp .dev.vars.example .dev.vars   # optional: add Alpaca PAPER keys
npm run db:setup:local
npm run preview                  # http://127.0.0.1:8787
npm test
```

Without Alpaca keys the app uses a simulated broker with invented prices, and says so on screen.

| Local demo user | Password | Access |
|---|---|---|
| `trader@example.com` | `password123` | Yes |
| `noaccess@example.com` | `password123` | No (403) |

Local development does not run the schedule by itself. Trigger one bot check:

```bash
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=*/5+*+*+*+*"
```

With Alpaca keys the bot always uses the real time. On the simulated broker you can pass any time.

## Layout

- `src/worker/lib/bot.ts`: the scheduled loop, limits, kill switch
- `src/worker/lib/strategy.ts`: the trading rule
- `src/worker/lib/scorecard.ts`: profit after costs, by session
- `src/worker/lib/session.ts`: overnight, pre-market, regular, after-hours
- `src/worker/lib/alpaca.ts`, `mock.ts`: real paper broker, simulated broker
- `src/worker/lib/orders.ts`: stores, sends and follows up orders
- `src/worker/lib/review.ts`: the daily review written by Claude
- `migrations/`: database schema
- `src/web/`: the UI

## Daily review

After the 4 PM ET close, Claude reads the day's log and writes a short summary for the Bot page. It is off until `ANTHROPIC_API_KEY` is set.

- **It cannot trade.** Claude gets figures the app has worked out, has no tools, and its answer is only stored and shown.
- **Its own schedule.** It runs apart from the bot's checks, so a slow or failed review does not hold up trading. Days without checks are skipped, and a failed day is covered by the next review.
- **Spending limit: $10 a calendar month** (`MONTHLY_CAP_USD`). The most a call can cost is set aside before it is made. Prices are in `review.ts` next to the model name: change both together.
- **What is sent:** orders, prices, counts, limits and results. No names, email addresses, account numbers or keys.

To host it, set the key with `npx wrangler secret put ANTHROPIC_API_KEY`. For email as well, set up a sending domain with `npx wrangler email sending enable <domain>`, then set `REVIEW_EMAIL_FROM` the same way to an address on it. Reviews go to the owner's login address; on Cloudflare's free plan that must be a verified destination address.

Trigger it locally with:

```bash
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=17,47+21,22+*+*+MON-FRI"
```

This calls Claude for real if your `.dev.vars` has a key. Local email is written to a file, not sent.

## Host it

The app has its own database, `agent-green-db`. It no longer uses Publiusly's.

1. `npx wrangler login`
2. `npx wrangler d1 create agent-green-db`, then add the `database_id` it prints to `wrangler.jsonc`.
3. Add the hostname to `wrangler.jsonc`: `"routes": [{ "pattern": "<name>.<domain>", "custom_domain": true }]`
4. `npm run db:migrate:remote`
5. `npm run deploy`
6. `npx wrangler secret put ALPACA_API_KEY`, then the same for `ALPACA_SECRET_KEY`
7. `npm run user:create` to make your login. Never run the local seed file against the hosted database.

The bot stays off until someone presses Start on the Bot page.
