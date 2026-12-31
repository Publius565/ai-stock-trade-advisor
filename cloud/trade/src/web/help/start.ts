import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const START: Section = {
  title: "Start here",
  about: "What the app is, its pages, and what happens when",
  topics: [
    {
      id: "what-it-is",
      title: "What Agent Green is",
      terms: ["overview", "paper trading", "fake money", "experiment"],
      body: [
        `Agent Green trades US stocks on its own, on paper. "Paper" means a practice account at the broker Alpaca: the prices are real, the money is not.`,
        `A bot follows one fixed rule. Once a month it picks from the ${F.listSize} most traded US stocks, buys and sells to match, and then mostly leaves them alone. The app keeps score against SPY, a fund that follows the 500 largest US companies.`,
        "The question it is meant to answer is whether the rule does as well from now on as it did on past prices. It is an experiment, not investment advice.",
        {
          list: [
            "The rule is in [The momentum and trend rule](the-rule).",
            "What it runs on is in [Outside services](services).",
            "Why it cannot touch real money is in [Paper only](paper-only).",
          ],
        },
      ],
    },
    {
      id: "pages",
      title: "A tour of the pages",
      terms: ["menu", "navigation", "Home", "Bot page", "Research page", "Trade page", "Positions page", "Profile page", "Watchlist", "Scanner", "version", "footer", "phone", "mobile", "company names", "ticker symbols", "what a company does", "Stock Analysis"],
      body: [
        {
          table: {
            head: ["Page", "What it is for"],
            rows: [
              ["Home", "Results over time: charts, good and bad days, closed trades and what is held now. See [The Home page](home-page)."],
              ["Bot", "Start, stop, the scorecard, Claude's review and the newest decisions with their reasons. See [The scorecard](scorecard)."],
              ["Research", `This month's list of ${F.listSize} stocks, and Claude's forecasts on trial. See [The monthly stock list](stock-list).`],
              ["Trade", "Place an order by hand in the paper account, and see recent orders, the bot's included."],
              ["Positions", "The stocks in the paper account now, with the average price paid."],
              ["Profile", "The settings a run starts with: risk, the most in one stock and the amount to invest. See [Risk profiles](risk-profiles)."],
              ["Help", "This page."],
            ],
          },
        },
        "**What is this company?** Pages and emails show the company's name with its symbol. The symbol is a link to its page on Stock Analysis, a free site: \"About\" there says what the company does. The names come from the monthly stock lists, so a stock that was never on one shows only its symbol. SPY is named too. Where Claude's words or a message mention a stock, the app adds the name and the link, not Claude.",
        "**Do not trade by hand during a run.** The account's value is the scorecard, so an order on the Trade page changes the bot's result.",
        "**The version** is at the bottom of every page: when the app was built, in UTC, and the code of the commit on GitHub that it was built from. `+changes` after it means the build held edits that were not in that commit. After an update, reload a tab that was already open to see the new version.",
        "The app also works in a phone's browser. There is no separate app to install.",
        "Two older pages still open but are left out of the menu, because the bot uses neither: `/watchlist` can only fill a list that already exists, so on the live app it stays empty, and `/scanner` shows the biggest moves among the 12 most traded stocks.",
      ],
    },
    {
      id: "calendar",
      title: "What happens each day, week and month",
      terms: ["schedule", "timeline", "when does it trade", "trading hours", "daily", "weekly", "monthly", "time zone", "holiday", "weekend", "not trading", "why the bot did not trade today"],
      body: [
        "Times are Eastern Time. Where a summer time is given, it is an hour later during daylight saving, because the schedule runs on UTC.",
        {
          table: {
            head: ["When", "What happens"],
            rows: [
              ["Every 5 minutes", "The bot checks its orders. During trading hours it also continues a monthly change that is not finished."],
              ["Every 15 minutes", "The stock list is built if a new one is due. If email is set up, the app also checks that the bot's checks are working, and writes to you when they are not."],
              ["1st of the month, soon after midnight", `The new list of ${F.listSize} stocks is made from last month's trading.`],
              [`First trading day of the month, from ${F.tradeFromHour} AM`, "The bot plans the month's portfolio, sells, then buys. After you start a run, it does this the first time as soon as trading hours allow."],
              ["Trading days, after 4:30 PM", "The day's result is written down for the scorecard and the Home page."],
              ["Trading days, about 4:52 PM (5:52 PM in summer)", "Claude writes the review."],
              ["Every evening, from about 5 PM (6 PM in summer)", "Headlines are stored and labelled good, bad or neutral."],
              ["Friday evening, from about 5 PM (6 PM in summer)", "Claude makes its forecasts for next week, and last week's are checked."],
            ],
          },
        },
        "Most days the bot does not trade at all. That is how the rule is meant to work. On weekends and market holidays it never does.",
        "The two schedules behind this are in [Schedules](schedules).",
      ],
    },
  ],
};
