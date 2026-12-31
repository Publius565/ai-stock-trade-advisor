import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const AI: Section = {
  title: "Claude and AI",
  about: "What AI does here, what it costs, and what it cannot do",
  topics: [
    {
      id: "what-ai-does",
      title: "What AI does and cannot do",
      terms: ["Claude", "AI", "artificial intelligence", "does AI trade", "privacy", "what is sent"],
      body: [
        "**AI never decides a trade.** Fixed code follows the rule and enforces the limits. AI only writes things for you to read.",
        {
          table: {
            head: ["Job", "Who does it", "Where you see it"],
            rows: [
              ["[Review](reviews) of the bot's results", "Claude", "Bot page, and email if it is set up"],
              ["[Weekly forecasts](forecasts), on trial", "Claude", "Research and Home pages"],
              ["[Labels on headlines](news-labels)", "A Llama model on Cloudflare AI", "They feed the forecasts. The Research page shows how many there are"],
            ],
          },
        },
        {
          list: [
            "The models get no tools. They cannot place orders, change settings, send messages or read keys.",
            "Claude is sent figures, tickers, company names, headlines, the risk profile and the bot's last error message. It is not given your name, email address, account number or keys.",
            "Their answers must fit a fixed form, and are shown only as text. The app itself links the stock symbols in them.",
          ],
        },
        "Help uses no AI. Its search runs in your browser and costs nothing.",
      ],
    },
    {
      id: "reviews",
      title: "Claude's review",
      terms: ["daily review", "summary", "anything odd", "headline", "review email"],
      body: [
        "After the close on a trading day, Claude reads the figures the app has worked out and sums them up on the Bot page: what moved the result, what the bot did, and anything odd.",
        {
          list: [
            "The dollar figures beside a review come from the app. The words are Claude's, and can be wrong.",
            "It has no news, so it cannot say why a stock moved.",
            "If a review fails, there are more tries the same evening. After that, the next review covers the missed day.",
          ],
        },
        `Reviews are off until a Claude API key is set, and pause at the [monthly limit](claude-cost). A slow or failed review never holds up trading.`,
      ],
    },
    {
      id: "forecasts",
      title: "Weekly forecasts, on trial",
      terms: ["prediction", "chance", "favourites", "right 50% of the time", "track record"],
      body: [
        "Each Friday evening Claude says how likely each stock on the list is to do better than the middle of the list over the next week. A week later the app checks. It gives none for Anthropic, the company that makes Claude.",
        "**The bot does not use them.** They are there to find out whether they are worth anything.",
        {
          list: [
            "**Right:** how often the side it took was the right one. Guessing gives about 50%. A forecast of exactly 50% takes no side and is not counted.",
            "**It expected to be:** how sure it said it was, on average. An honest forecaster's two figures match.",
            `**Its ${F.strongest} favourites** and **The whole list:** what each would have made, before trading costs.`,
          ],
        },
        "A few weeks of luck can look like skill.",
      ],
    },
    {
      id: "news-labels",
      title: "Headlines and their labels",
      terms: ["news", "good bad neutral", "sentiment", "Llama", "Workers AI"],
      body: [
        `Every evening the app stores new headlines about the listed stocks from Alpaca. A model on Cloudflare AI labels each one good, bad or neutral, and says how much it matters.`,
        `An article that names more than ${F.newsMaxStocks} listed stocks is skipped, because it says little about any of them. Headlines are deleted after ${F.newsKeptDays} days.`,
        "The labels are only used in Claude's forecasts. They never affect a trade.",
      ],
    },
    {
      id: "claude-cost",
      title: "What Claude costs, and the limit",
      terms: ["cost", "spending limit", "budget", "tokens", "API credits", "price", "$10", "monthly cap"],
      body: [
        `The app may spend at most **$${F.monthlyCapUsd} in a calendar month** on Claude, reviews and forecasts together. The Bot page shows what has been used.`,
        {
          list: [
            "Before each call, the most it can cost is set aside. If that would pass the limit, the call is not made.",
            "At the limit, reviews and forecasts pause until the next month. Trading does not.",
            "It is paid from the credits of the Claude API account that the key belongs to, which is separate from a Claude subscription.",
          ],
        },
        "The limit is `MONTHLY_CAP_USD` in `claude.ts`, next to the model's name and prices. Labelling headlines uses a small part of Cloudflare AI's free daily allowance instead.",
      ],
    },
  ],
};
