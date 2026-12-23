import type { Section } from "./types";

export const RUNNING: Section = {
  title: "Running it",
  about: "Updating the live app, and trying it on your own computer",
  topics: [
    {
      id: "deploy",
      title: "Updating the live app",
      terms: ["deploy", "release", "publish", "merge", "pull request", "database update", "migrate", "go live"],
      body: [
        "Merging a change on GitHub does not make it live. Someone has to deploy it, from `cloud/trade` on an up-to-date copy of the code:",
        { code: "npm run db:migrate:remote\nnpm run deploy -- --domain <address of the app>" },
        "Always in that order. New code on an old database can break sign-in, and with it the Stop button, while the bot keeps trading. The deploy checks this and refuses if a database update is missing. It also runs every test first.",
        "The address is not in the code, because the repository is public. Use the one you open the app at, without `https://`.",
        "Afterwards, reload the app and check that [the version](pages) at the bottom of the page is new.",
        "Avoid the first trading day of the month, when the bot is busiest.",
        "Help changes with the app: the tests fail when a page, service, schedule, table or key is missing from it.",
      ],
    },
    {
      id: "run-locally",
      title: "Running it on your own computer",
      terms: ["local", "development", "test", "simulated", "demo", "localhost"],
      body: [
        "It needs Node 22 or newer, and no Cloudflare account. In `cloud/trade`:",
        { code: "npm install\ncp -n .dev.vars.example .dev.vars\nnpm run db:setup:local\nnpm run preview" },
        "The second line makes a settings file, and leaves one you already have as it is. Yours holds your Alpaca keys, so never copy over it.",
        "Then open `http://127.0.0.1:8787`. The sign-in page fills in the demo user.",
        "Without Alpaca keys it uses a simulated broker with invented prices, and says so on screen. The schedules do not run by themselves there. `cloud/trade/README.md` shows how to start one check by hand.",
      ],
    },
  ],
};
