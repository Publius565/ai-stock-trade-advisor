import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const STACK: Section = {
  title: "What it uses and where",
  about: "Every service, schedule, table, key and code file",
  topics: [
    {
      id: "services",
      title: "Outside services",
      terms: ["Alpaca", "Cloudflare", "Claude API", "Anthropic", "Alpha Vantage", "Google Fonts", "GitHub", "hosting", "vendors", "API", "what we use", "D1", "Workers"],
      body: [
        "Everything the app talks to or links to. The code names are the ones in `wrangler.jsonc` and the code.",
        {
          table: {
            head: ["Service", "What it does", "Where it is used", "Code name"],
            rows: [
              ["Alpaca, paper account", "Holds the practice money and stocks, and takes the orders", "Bot, Home, Trade, Positions", "`paper-api.alpaca.markets`"],
              ["Alpaca, market data", "Latest and past prices, and headlines", "Bot, Home, Trade, Research", "`data.alpaca.markets`"],
              ["Cloudflare Workers", "Runs the app and its two schedules", "Everything", "Worker `trade-advisor`"],
              ["Cloudflare static assets", "Holds the built pages, this one included", "Every page", "`ASSETS`"],
              ["Cloudflare D1", "The database", "Every page, if only to check that you are signed in", "`DB`, named `agent-green-db`"],
              ["Cloudflare Access", "The first sign-in step, in front of the app", "Signing in", "`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`"],
              ["Cloudflare rate limiting", `Allows ${F.signInsPerMinute} sign-in attempts a minute from one address`, "Signing in", "`LOGIN_LIMITER`"],
              ["Cloudflare Workers AI", "Labels headlines", "Research", "`AI`"],
              ["Cloudflare Email", "Sends reviews, alerts and sign-in notices", "Your inbox", "`REVIEW_EMAIL`"],
              ["Claude API, by Anthropic", "Writes reviews and forecasts", "Bot, Research, Home", "`claude.ts`"],
              ["Google Fonts", "The two typefaces", "Every page", "`fonts.googleapis.com`, `fonts.gstatic.com`"],
              ["Stock Analysis", "Has a page about each company. The app only links to it, and never contacts it", "Every page and email that shows a stock", "`stockanalysis.com`"],
              ["Alpha Vantage", "A second source for the Scanner page, when running the app locally without Alpaca keys", "Never on the live app", "`www.alphavantage.co`"],
              ["GitHub", "Keeps the code, and tests every change before it is merged", "Not used by the running app", "`ai-stock-trade-advisor`"],
            ],
          },
        },
        `The models are \`${F.claudeModel}\` for Claude and \`${F.newsModel}\` for headlines.`,
        "What you manage on each service's own site: orders and positions at Alpaca's paper dashboard, the app and its logs in the Cloudflare dashboard, and Claude's credits in the Claude Console.",
      ],
    },
    {
      id: "schedules",
      title: "Schedules",
      terms: ["cron", "timer", "background jobs", "every 5 minutes", "how often it checks", "automation"],
      body: [
        "Cloudflare starts both, whether or not the app is open. They are set in `wrangler.jsonc`, in UTC.",
        {
          table: {
            head: ["Schedule", "When", "What it runs"],
            rows: [
              ["`*/5 * * * *`", "Every 5 minutes", "The bot's check, in `bot.ts`. It does nothing outside trading hours but follow up its orders."],
              ["`7,22,37,52 * * * *`", "Every 15 minutes", "The watch, in `watch.ts`: failure alerts, old sign-ins, the scorecard, reviews, the stock list, headlines and forecasts, each at its own time."],
            ],
          },
        },
        "They are kept apart on purpose, so a slow review cannot hold up trading, and the watch still works when the bot's checks fail.",
        "The times in Eastern Time are in [What happens each day, week and month](calendar).",
      ],
    },
    {
      id: "database",
      title: "What each database table holds",
      terms: ["D1", "SQL", "storage", "data", "tables", "migrations", "history"],
      body: [
        "All in Agent Green's own database, `agent-green-db` on Cloudflare D1. The layout comes from the files in `migrations/`.",
        {
          table: {
            head: ["Table", "What it holds"],
            rows: [
              ["`users`", "Who can sign in"],
              ["`user_credentials`", "Passwords, only in scrambled (hashed) form"],
              ["`sessions`", "Who is signed in now, and until when"],
              ["`app_memberships`", "What each user may do, such as paper trading"],
              ["`trade_profiles`", "The Profile page"],
              ["`trade_bot_config`", "Whether the bot is on, the current run's settings, and the last check"],
              ["`trade_decisions`", "Every decision and its reason"],
              ["`trade_orders`", "Every order, the bot's and yours"],
              ["`trade_positions`", "A copy of what the account holds"],
              ["`strategy_changes`", "Each monthly plan, and how far it got"],
              ["`strategy_days`", "The run's result after each close"],
              ["`stock_lists`, `stock_list_items`", `The monthly lists of ${F.listSize} stocks`],
              ["`trade_reviews`", "Claude's reviews, and what each cost"],
              ["`research_news`", "Headlines and their labels"],
              ["`research_forecasts`", "Claude's forecasts, and how they turned out"],
              ["`claude_calls`", "Every other call to Claude, and what it cost"],
              ["`trade_watchlists`, `trade_watchlist_symbols`", "The Watchlist page"],
              ["`trade_bot_equity`", "Results of the first rule, which is retired. No longer used"],
            ],
          },
        },
        "Alpaca's records count. When the two differ, the app replaces its own copy of the positions with Alpaca's.",
      ],
    },
    {
      id: "keys",
      title: "Keys and settings",
      terms: ["API key", "secrets", "password", "environment variables", "wrangler secret", "ANTHROPIC_API_KEY", "configuration"],
      body: [
        "Names only. The values are never shown in the app, in its logs or in the code. When hosted, keys live only in Cloudflare.",
        {
          table: {
            head: ["Name", "What it is for", "Without it"],
            rows: [
              ["`ALPACA_API_KEY`, `ALPACA_SECRET_KEY`", "The paper account", "Every check fails, so the bot cannot trade, and trading pages show an error. The Bot page can still say Running"],
              ["`ANTHROPIC_API_KEY`", "Claude's reviews and forecasts", "Both are off"],
              ["`REVIEW_EMAIL_FROM`", "The address emails are sent from", "No emails"],
              ["`APP_URL`", "The button in emails", "Emails have no button"],
              ["`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`", "Checking Cloudflare Access's answer", "The app is closed"],
              ["`ALPACA_DATA_PLAN`", "`basic` (free) or `plus`: which prices Alpaca gives", "`basic`"],
              ["`ALPHA_VANTAGE_API_KEY`", "The Scanner page, when running locally without Alpaca keys", "Nothing changes on the live app"],
              ["`ALPACA_BASE_URL`", "Only Alpaca's paper address is accepted", "The paper address is used"],
            ],
          },
        },
        "Set a key with `npx wrangler secret put` and its name, in `cloud/trade`. Type the value yourself when it asks, and never put it in a chat or a file in the repository.",
        "Ordinary settings are in `wrangler.jsonc`: `ACCESS_REQUIRED`, `SESSION_TTL_SECONDS` and `APP_ID`. `ALLOW_SIMULATED` turns on invented prices, and is only for running the app on your own computer.",
      ],
    },
    {
      id: "code-map",
      title: "Which code file does what",
      terms: ["source code", "files", "repository", "React", "Hono", "TypeScript", "libraries", "packages", "architecture"],
      body: [
        "The app is in `cloud/trade`. The older desktop program in the same repository is frozen and not part of it.",
        "**Pages** are in `src/web`: one file for each page in `pages/`, and Help's text in `help/`. They are built with `react`, `react-dom` and `react-router-dom`. `scripts/version.ts` writes the version at the bottom of every page.",
        "**The server** is in `src/worker`. `index.ts` receives every request and both schedules. `app.ts` holds the API, built with `hono`. The rest is in `lib/`:",
        {
          table: {
            head: ["File", "What it does"],
            rows: [
              ["`bot.ts`", "The bot's check, orders toward the plan, start, stop and sell everything"],
              ["`strategy.ts`", "The rule, and what it made on past prices"],
              ["`stocklist.ts`, `market.ts`", "The monthly list, and the past prices behind it"],
              ["`names.ts`", "Company names, from the monthly lists. `src/shared/stocks.ts` shortens them, makes the links and finds symbols in text, for pages and emails alike"],
              ["`orders.ts`", "Stores, sends and follows up orders"],
              ["`broker.ts`, `alpaca.ts`, `mock.ts`", "The paper-only check, Alpaca, and the simulated broker"],
              ["`session.ts`", "Eastern Time and trading hours"],
              ["`scorecard.ts`", "The result after each close"],
              ["`results.ts`, `gains.ts`", "Closed trades, realized profit and unrealized gain"],
              ["`claude.ts`", "The one place that calls Claude, through `@anthropic-ai/sdk`, with the spending limit"],
              ["`review.ts`, `forecast.ts`, `news.ts`", "Reviews, forecasts, and labelled headlines"],
              ["`watch.ts`", "What the 15-minute schedule runs, and failure alerts"],
              ["`email.ts`", "What emails look like, and sending them"],
              ["`auth.ts`, `crypto.ts`", "Sign-in, sessions and passwords"],
              ["`access.ts`", "Checks Cloudflare Access's token, with `jose`"],
              ["`security.ts`", "Checks on every request, and the security log"],
              ["`scanner.ts`", "The Scanner page"],
            ],
          },
        },
      ],
    },
  ],
};
