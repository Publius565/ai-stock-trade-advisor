import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const PROBLEMS: Section = {
  title: "When something goes wrong",
  about: "What messages mean, and what to do about them",
  topics: [
    {
      id: "messages",
      title: "Messages, and what to do",
      terms: ["error", "last check failed", "not finished", "did not fill", "troubleshooting", "warning", "broken"],
      body: [
        "One failed check is usually nothing: the next one is 5 minutes later. Look closer when a message stays.",
        {
          table: {
            head: ["Message", "What it means", "What to do"],
            rows: [
              ["The stock list for a month is not ready", "Alpaca's past prices could not be read, so the bot has not changed anything", `Wait. It is tried again after ${F.listRetryMinutes} minutes. The Research page shows the reason`],
              ["No price for SPY", "The fund the run is compared with has no recent price, so the bot has not planned the month yet", "Wait. It tries again every 5 minutes"],
              ["A number of stocks not finished", "The month's change is over, but some orders did not go through. The reason is beside each stock", "After a monthly change, usually nothing: the next one looks at every stock again. After Sell everything there is no next one, so press it once more"],
              ["Could not follow up some orders", "Alpaca did not answer about an order", "Look at the order on Alpaca's paper dashboard if it stays"],
              ["The bot is stopped, but some open orders could not be cancelled", "The bot sends nothing new, but an old order may still fill", "Cancel it on Alpaca's paper dashboard"],
              ["A new run needs an empty account", "The account still holds stocks or has an open order", "For stocks, use Sell everything on the Bot page if it is there, or sell them on Alpaca's paper dashboard. Cancel an open order on that dashboard. Then start again"],
              ["This run has ended", "Everything was sold, so there is nothing to resume", "Start a new run"],
              ["Not done: your Cloudflare sign-in has ended", "**What you pressed did not happen, Stop included**", "Reload the page, sign in, and press it again. Check that the Status changes"],
              ["Simulated broker", "The prices are invented", "Expected on your own computer. It should never show on the hosted app"],
              [`The $${F.monthlyCapUsd} monthly limit is reached`, "Claude has used its budget", "Nothing. It starts again next month"],
              ["The API key was not accepted", "The Claude key is wrong or no longer valid", "Set a new one. See [Keys and settings](keys)"],
            ],
          },
        },
      ],
    },
    {
      id: "alerts",
      title: "Emails the app sends",
      terms: ["alert email", "notification", "checks have stopped", "checks are failing", "recovered"],
      body: [
        "They go to your login address, and only if email is set up. See `REVIEW_EMAIL_FROM` in [Keys and settings](keys).",
        {
          list: [
            `**Problem:** while the bot is running, when its checks have failed for ${F.failingMinutes} minutes, or have not finished for ${F.silentMinutes}. The app looks every 15 minutes, so the email can come a little later.`,
            "**Recovered:** one email when it works again.",
            "**Review:** Claude's review, when there is one.",
            "**New sign-in:** after every sign-in. If it was not you: sign in, stop the bot, choose Log out everywhere, and change the password.",
          ],
        },
        "While checks fail, the bot may not be able to sell what it holds.",
      ],
    },
    {
      id: "locked-out",
      title: "Locked out",
      terms: ["cannot sign in", "forgot password", "Access could not confirm who you are", "closed", "403", "too many attempts"],
      body: [
        "**The bot keeps running while you are locked out.** If that matters, [stop it without the page](stop-without-page) first.",
        {
          table: {
            head: ["What you see", "What to do"],
            rows: [
              ["Too many attempts", "Wait a minute and try again."],
              ["Invalid email or password", "Set a new password with `npm run user:create` in `cloud/trade`. Use the same email: another one makes a second login."],
              ["Cloudflare's own page refuses you", "Correct the policy for the app in the Cloudflare dashboard, under Access."],
              ["Access could not confirm who you are", "Reload the page. If that does not help, check `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`."],
              ["Access is not set up correctly, so the app is closed", "One of those two settings is missing or wrong. Set it again."],
            ],
          },
        },
        "The full steps are under \"Locked out?\" in `cloud/trade/README.md`.",
      ],
    },
    {
      id: "stop-without-page",
      title: "Stopping without the page",
      terms: ["emergency stop", "kill switch", "app is down", "stop from Alpaca", "command line"],
      body: [
        "**1. Turn the bot off in the database.** In a terminal, in `cloud/trade`. If it says you are not signed in, run `npx wrangler login` first.",
        { code: `npx wrangler d1 execute agent-green-db --remote --command "UPDATE trade_bot_config SET enabled = 0"` },
        "**2. Cancel its open orders** on Alpaca's paper dashboard. You can sell the stocks there too.",
        "**Without a terminal:** make new API keys on Alpaca's paper dashboard. The old ones stop working at once, so the app can no longer trade. Then cancel the open orders there. The bot still counts as running, so it trades again as soon as the app gets the new keys, unless you press Stop first.",
        "This keeps the stocks and the score. If you turned the bot off, press Resume run on the Bot page when the app works again. If you sold stocks at Alpaca, start a new run instead, because the score no longer says anything about the rule.",
        "**If you think someone else has the Alpaca keys,** make new ones at Alpaca first. That ends the old ones at once. Then give the app the new pair: see [Keys and settings](keys).",
      ],
    },
  ],
};
