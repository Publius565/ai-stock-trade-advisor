# Agent Green (cloud)

Paper-trading app on a Cloudflare Worker, with a React UI and a D1 database. An unattended bot invests an Alpaca **paper** account in strong and rising US stocks, updates it once a month, and scores itself. There is no live-trading mode: the app refuses to start if `ALPACA_BASE_URL` is anything but the paper endpoint.

- Strategy and scoring: [docs/BOT_STRATEGY.md](../../docs/BOT_STRATEGY.md)

## Run locally

Needs Node 22 or newer. No Cloudflare account needed.

```bash
npm install
cp -n .dev.vars.example .dev.vars   # keeps a file you already have. Then add Alpaca PAPER keys if you have them
npm run db:setup:local
npm run preview                  # http://127.0.0.1:8787
npm test
```

Without Alpaca keys the app stops, unless `.dev.vars` has `ALLOW_SIMULATED=true` as the example file does. It then uses a simulated broker with invented prices, and says so on screen. Never set that on the hosted app.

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

- `src/worker/lib/bot.ts`: the scheduled loop, orders toward the plan, start, stop and sell everything
- `src/worker/lib/strategy.ts`: the trading rule, and what it made on past prices
- `src/worker/lib/scorecard.ts`: the daily record against SPY and the whole list
- `src/worker/lib/results.ts`, `src/web/results.ts`: what the Home page charts, and the sums for each time period
- `src/worker/lib/session.ts`: overnight, pre-market, regular, after-hours
- `src/worker/lib/alpaca.ts`, `mock.ts`: real paper broker, simulated broker
- `src/worker/lib/gains.ts`: the unrealized gain on stocks still held, and the realized profit on stocks sold
- `src/worker/lib/orders.ts`: stores, sends and follows up orders
- `src/worker/lib/review.ts`: the review written by Claude
- `src/worker/lib/news.ts`, `forecast.ts`: labelled headlines, and Claude's weekly forecasts on trial
- `src/worker/lib/claude.ts`: the one place that calls Claude, with the spending limit
- `src/worker/lib/changes.ts`: the email after each monthly change
- `src/worker/lib/watch.ts`: failure alerts, and when the review and stock list run
- `src/worker/lib/security.ts`: checks on every request, input checks, the security log
- `src/worker/lib/stocklist.ts`, `market.ts`: the monthly list of most-traded stocks, and the past prices behind it
- `src/worker/lib/names.ts`, `src/shared/stocks.ts`: company names, the links on stock symbols, and finding symbols in text
- `migrations/`: database schema
- `src/web/help/`: the text of the in-app Help, its index and its search. `tests/help.test.ts` fails when a page, service, schedule, table, key or server file is missing from it
- `src/web/`: the UI. Its footer shows when it was built and from which commit; `scripts/version.ts` makes that

## Security

Rules and the frameworks behind them are in the [security standard](../../docs/SECURITY_STANDARD.md).

- **Sessions** end after 12 hours without use, and after 7 days in any case. "Log out everywhere" ends all of them. An open Bot page counts as use, a hidden tab does not.
- **Changes** are accepted only from the app's own pages. A script that calls the API needs an `Origin` header with the app's address.
- **Attempts** to sign in are limited to 10 a minute for each address. Hosted without that limit, sign-in is closed.
- **Second step:** Cloudflare Access, once it is set up as below. The app also checks Cloudflare's signed token itself, on every page and API request.
- **Each sign-in** sends the owner an email, if email is set up.
- **The log** has one line for each sign-in, failed sign-in, refusal, sign-out, profile change, bot start, stop or sell-out, and manual order. It never has passwords, tokens, keys or email addresses. Read it with `npx wrangler tail` or in the Cloudflare dashboard.

## Reviews

After the last close of each week, and on any day the bot trades, Claude reads the figures and writes a short summary for the Bot page. It is off until `ANTHROPIC_API_KEY` is set.

- **It cannot trade.** Claude gets figures the app has worked out, has no tools, and its answer is only stored and shown.
- **Its own schedule.** It runs on the watch schedule, apart from the bot's checks, so a slow or failed review does not hold up trading. A failed review is tried again, and then covered by the next one.
- **Spending limit: $10 a calendar month** (`MONTHLY_CAP_USD`), shared with the forecasts below. The most a call can cost is set aside before it is made. Prices are in `claude.ts` next to the model name: change both together.
- **What is sent:** orders, prices, counts, limits and results. No names, email addresses, account numbers or keys.

To host it, set the key with `npx wrangler secret put ANTHROPIC_API_KEY`.

Trigger it locally with:

```bash
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=7,22,37,52+*+*+*+*&time=1798235520000"
```

The time must be a weekday at 21:52 UTC, or 22:07 to 22:52. This calls Claude for real if your `.dev.vars` has a key.

## Forecasts, on trial

Each evening the app stores headlines for the 100 listed stocks from Alpaca, and a model on Cloudflare AI labels them good, bad or neutral. Each Friday, Claude says how likely each stock is to do better than the middle of the list over the next week. The app checks a week later and shows the record on the Research page.

**The bot does not use any of this.** It is there to find out whether the forecasts are worth anything.

It needs `ANTHROPIC_API_KEY`, and shares the reviews' $10 monthly limit. News labels use a small part of Cloudflare AI's free daily allowance. Cloudflare AI has no local version: in local development it runs on your Cloudflare account, but only when Alpaca keys are set.

## Email

Optional. Reviews, failure alerts and a note after each monthly change go to the owner's login address. While the bot is running, one email is sent when checks have failed for 10 minutes or have not finished for 20, and one when they recover.

1. Set up a sending domain: `npx wrangler email sending enable <subdomain>`. **Use a subdomain kept for this.** If the name has no DMARC record, Cloudflare adds one that rejects unauthenticated mail, which can block normal email sent from the same name.
2. Set `REVIEW_EMAIL_FROM` with `npx wrangler secret put` to an address on it.
3. On Cloudflare's free plan, the login address must be a verified destination address.
4. Optional: set `APP_URL` the same way to the hosted address, such as `https://<name>.<domain>`, for a button to the Bot page.

Local email is written to a file, not sent.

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

### Put Cloudflare Access in front

The second sign-in step. Do it in this order, because the two settings close the app to anyone without a Cloudflare token.

1. Deploy this version.
2. In the Cloudflare dashboard, open the `trade-advisor` Worker, then **Security**, **Enable access**, and protect **all traffic**. In the policy, allow only your own email address, and require multi-factor authentication. Register your authenticator first, at `https://<team>.cloudflareaccess.com/AddMfaDevice`, or you lock yourself out.
3. Wait a minute, then open the app in a private window. Cloudflare should ask you to sign in before the app's own page appears.
4. Copy the **Application Audience (AUD) Tag** from the application's settings in Zero Trust.
5. `npx wrangler secret put ACCESS_AUD`, then the same for `ACCESS_TEAM_DOMAIN` with `https://<team>.cloudflareaccess.com`. With only one of them set, the app stays closed.
6. Reload the app, sign in, and check that the Bot page loads. Keep the terminal open until it does.
7. Set `ACCESS_REQUIRED` to `"true"` in `wrangler.jsonc` through a pull request, and deploy. From then on a missing setting closes the app instead of switching the check off.

**Locked out?**

- **The app says** that Cloudflare Access "could not confirm who you are" or "is not set up correctly": correct the two settings. To switch the app's check off instead, set `ACCESS_REQUIRED` to `"false"`, deploy, and `npx wrangler secret delete` both settings.
- **Cloudflare's own sign-in page refuses you:** correct the policy in the dashboard. If you turn Access off there, switch the app's check off too, or it refuses everyone.
- **Stop the bot without the page:** `npx wrangler d1 execute agent-green-db --remote --command "UPDATE trade_bot_config SET enabled = 0"`, then cancel open orders on Alpaca's own site. The bot's schedule keeps running while you are locked out, so do this first if it matters.

### Update it

Migrate first, then deploy, every time: `npm run db:migrate:remote`, then `npm run deploy`. New code on an old database can break sign-in, and with it the Stop button, while the bot keeps trading. `npm run deploy` checks this and refuses if a migration is missing.
