import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const TRADING: Section = {
  title: "How the bot trades",
  about: "How it picks stocks, places orders and stays inside its limits",
  topics: [
    {
      id: "stock-list",
      title: "The monthly stock list",
      terms: ["most traded stocks", "100 stocks", "how stocks are picked", "funds", "ETF", "ranking"],
      body: [
        `The bot only ever buys from one list: the ${F.listSize} US stocks with the most dollars traded last month. It is made again at the start of every month and shown on the Research page.`,
        "Left out:",
        {
          list: [
            "Funds, such as ETFs, including leveraged and inverse ones. Alpaca does not mark them, so the app recognises them by name.",
            "Stocks with less than a year of prices.",
            "Stocks that are not on a main exchange, or that stopped trading before the month ended.",
          ],
        },
        "For each stock the list holds two figures that the rule needs:",
        {
          list: [
            "**Past year** (its strength, or momentum): how far the price moved over the past year, leaving out the latest month.",
            `**Trend:** "Rising" when the month's last price is above its average over the last ${F.trendDays} trading days, otherwise "Falling".`,
          ],
        },
        `If the list cannot be made, the app tries again after ${F.listRetryMinutes} minutes, and the bot changes nothing until it is ready.`,
      ],
    },
    {
      id: "the-rule",
      title: "The momentum and trend rule",
      terms: ["strategy", "momentum", "trend", "200-day average", "moving average", "how it decides", "why it bought", "why it sold"],
      body: [
        "The rule has two parts. Your [risk profile](risk-profiles) sets how much money goes to each.",
        {
          list: [
            `**Momentum part:** hold the ${F.strongest} strongest stocks of the past year, in equal amounts.`,
            `**Trend part:** give every stock on the list an equal ${F.listSize}th. Hold the ones that are rising. The share of the ones that are falling stays in cash.`,
          ],
        },
        "Once a month the bot works out what it should hold, compares that with what it does hold, and trades the difference. It sells a stock that has dropped off the list, or that no longer fits a part your profile uses.",
        `A holding within ${F.nearTargetPct}% or $${F.nearTargetUsd} of its target is left alone, to save trading costs. About ${F.cashBufferPct}% is kept in cash, so that small price moves never lead to borrowing.`,
        `The reasons are under Decisions on the Bot page, for stocks it left alone too. Only the newest ${F.decisionsShown} are shown, and one plan can have more. Tick "Trades only" to see just what it bought and sold.`,
        "The rule stays the same during a run. Changing it means testing it again on past prices and starting a new run.",
      ],
    },
    {
      id: "risk-profiles",
      title: "Risk profiles",
      terms: ["conservative", "moderate", "aggressive", "risk tolerance", "settings", "amount to invest", "most in one stock", "worst fall"],
      body: [
        "Set on the Profile page. A run keeps the settings it started with, so a change only counts from the next new run.",
        {
          table: {
            head: ["Profile", "Momentum part", "Trend part", "Per year in the past test", "Worst fall in that test"],
            rows: [
              ["Conservative", "0%", "100%", "10.3%", "19%"],
              ["Moderate", "50%", "50%", "16.7%", "37%"],
              ["Aggressive", "100%", "0%", "22.0%", "55%"],
            ],
          },
        },
        "Future falls can be larger. What the test does and does not show is in [The normal range and the past test](past-test).",
        {
          list: [
            "**Most in one stock:** no holding is planned above this share of the money.",
            "**Amount to invest:** from $1,000 to $1,000,000. If the account holds less, the bot uses what is there.",
            "**Investment goals:** a note for yourself. The bot does not read it.",
          ],
        },
      ],
    },
    {
      id: "orders",
      title: "How orders are placed",
      terms: ["limit order", "fill", "price", "spread", "retry", "delayed prices", "15 minutes old", "sell first", "why it did not buy"],
      body: [
        `The bot trades only in regular hours, from ${F.tradeFromHour} AM until ${F.stopBeforeCloseMinutes} minutes before the close. It sells first, and buys only when every sale is finished or given up on.`,
        {
          list: [
            `**Limit orders only.** The limit is up to ${F.priceRoomPct}% past the latest price. The order still fills at the market price. The limit only stops a wild one.`,
            "**Prices can be 15 minutes old.** That is what Alpaca's free plan gives.",
            `**An order that does not fill** within ${F.staleOrderMinutes} minutes is cancelled and tried again, up to ${F.maxTries} times for each stock.`,
            `**A wide gap** between buying and selling prices, more than ${F.maxSpreadPct}%, makes the bot wait up to ${F.patienceHours} hours for a better one. After that it sells anyway, but does not buy.`,
            `**A missing price** at ${F.tradeFromHour} AM holds up the whole plan until noon. The page does not say so. A price more than ${F.oldestPriceMinutes} minutes old counts as missing.`,
            `**At most ${F.ordersPerCheck} orders go out in one check.** The rest follow 5 minutes later, so a first purchase takes a few checks.`,
          ],
        },
        "Every order is stored before it is sent. If the broker does not answer, the app looks the order up instead of sending it twice.",
      ],
    },
    {
      id: "limits",
      title: "Limits on every purchase",
      terms: ["safety limit", "maximum", "cap", "250 purchases", "no borrowing", "margin", "short selling", "position size"],
      body: [
        "These are checked again just before every purchase, apart from the rule, so that a mistake in the rule cannot place one huge order or an endless stream of them. They are for the bot's orders. Orders you place by hand on the Trade page do not have them.",
        {
          list: [
            `**Most in one stock:** the share set on the Profile page, with ${F.positionRoomPct}% room for price moves.`,
            `**Purchases in a day:** ${F.buysPerDay}.`,
            "**Cash:** only what the account has and has not promised to other orders. The bot never borrows and never sells short.",
          ],
        },
        "Sales are never blocked by these limits.",
      ],
    },
    {
      id: "start-stop",
      title: "Start, Stop and Sell everything",
      terms: ["kill switch", "pause", "resume", "new run", "end the run", "turn off", "stop the bot", "liquidate", "keep the stocks", "emergency"],
      body: [
        "All on the Bot page.",
        {
          table: {
            head: ["Button", "What it does"],
            rows: [
              ["Start", "Begins a run with your Profile settings. The account must be empty, because its value is the score. The first purchases come soon after, in trading hours."],
              ["Stop trading now", "Blocks new orders at once and cancels the bot's open ones. The stocks stay."],
              ["Resume run", "Carries on with the same run, settings and score. A run that has ended by selling everything cannot be resumed: start a new one."],
              ["Start a new run", "Starts the score again. It needs a stopped bot and an empty account."],
              ["Sell everything", "Asks once more, then sells all stocks in trading hours, ends the run and turns the bot off. It appears once there has been a run."],
              ["Keep the stocks and continue the run", "Changes your mind before everything is sold. The bot is turned on again, and this month's portfolio is planned and bought again."],
            ],
          },
        },
        "A stop in the middle of Sell everything also holds. **Carry on selling** picks it up again.",
        `**Check that nothing is left.** A stock that could not be sold (no price, or ${F.maxTries} failed tries) is kept, and the run still ends with the bot turned off. The Bot page then says "not finished". Press Sell everything again to try once more.`,
        "If the page itself does not work, see [Stopping without the page](stop-without-page).",
      ],
    },
  ],
};
