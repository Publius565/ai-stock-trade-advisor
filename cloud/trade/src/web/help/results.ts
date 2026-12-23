import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const RESULTS: Section = {
  title: "Reading the results",
  about: "What each figure on the Home and Bot pages means",
  topics: [
    {
      id: "scorecard",
      title: "The scorecard",
      terms: ["SPY", "benchmark", "value now", "largest fall", "drawdown", "performance", "ahead of SPY", "beating the market", "dividends"],
      body: [
        "On the Bot page. It compares this run with two simple choices, since the day the run started.",
        {
          list: [
            "**Value now:** what the run's money is worth right now, or at the last close when the broker cannot be reached.",
            "**Unrealized gain** and **Realized profit:** see [Gain and profit](gain-and-profit).",
            "**Largest fall:** the furthest the run has dropped from its highest close so far.",
            "**Holding SPY instead:** the same period in a fund that follows the 500 largest US companies.",
            `**Holding all ${F.listSize} stocks equally:** the whole list, with no picking. It shows whether the choosing helps.`,
            "**Normal range:** see [The normal range and the past test](past-test).",
          ],
        },
        "The table is as of the last close, so every line covers the same days. Dividends are left out for the run and for SPY, because Alpaca's paper accounts do not pay them.",
      ],
    },
    {
      id: "home-page",
      title: "The Home page",
      terms: ["charts", "analytics", "dashboard", "graph", "period", "closed trades", "won and lost", "up and down days", "change in value"],
      body: [
        "The buttons at the top choose the period: 1 week, 1 month, 3 months, 1 year or the whole run. Almost everything on the page follows it.",
        {
          list: [
            "**Change in value:** how much more or less the run is worth over the period. It counts stocks still held, so it is not all realized profit.",
            "**Return over time:** the run, SPY and the whole list, all starting at zero.",
            "**Days:** how many closes were up or down on the day before, and how often the run beat SPY.",
            "**Closed trades:** sales that made or lost money. Several orders for one stock on one day count once.",
            "**Stocks held now:** the ones above and below what was paid, whatever the period.",
            "**Claude's forecasts:** right and wrong ones. They are on trial, and the bot does not use them.",
          ],
        },
        "The table under the charts goes by day, week or month, depending on how long the period is. A sale is left out when what was paid for the stock is not known, and the page says how many.",
      ],
    },
    {
      id: "gain-and-profit",
      title: "Gain and profit",
      terms: ["unrealized gain", "realized profit", "profit", "loss", "stock split", "average price paid", "cost"],
      body: [
        {
          list: [
            "**Unrealized gain:** on stocks the bot still holds, against what it paid. It moves with the price, and is not a profit until they are sold.",
            "**Realized profit:** from stocks the bot has sold in this run. It is $0.00 until the first sale.",
          ],
        },
        "The Bot page counts the whole run. On the Home page the realized profit follows the period you choose, so the two only match for the whole run.",
        "Both use the average price paid. A stock split changes the number of shares but not the money, and the app allows for it. One case stays approximate: a split that comes after part of a holding was sold. Sales made by hand are not counted.",
        "A dash means the figure is not known. For the unrealized gain, the broker's prices are missing. For the realized profit, what was paid for a stock that was sold is not known.",
      ],
    },
    {
      id: "past-test",
      title: "The normal range and the past test",
      terms: ["backtest", "normal range", "past prices", "is it working", "proof", "luck", "expected return"],
      body: [
        "Before the first run, the rule was tried on real prices from January 2017 to December 2026, with trading costs of 0.03%.",
        {
          table: {
            head: ["Portfolio", "Per year", "Worst fall"],
            rows: [
              ["Conservative", "10.3%", "19%"],
              ["Moderate", "16.7%", "37%"],
              ["Aggressive", "22.0%", "55%"],
              ["Holding SPY", "14.2%", "34%"],
              [`Holding all ${F.listSize} equally`, "14.4%", "37%"],
            ],
          },
        },
        "**The normal range** on the scorecard is an estimate of where 9 in 10 periods of this length would end, worked out from how much the test went up and down each day. A result outside it can still be chance, but it is a reason to look for something that is not working as it should.",
        "**None of this is proof.** The lead over SPY is small enough to be luck, and published rules tend to do worse afterwards than before. A few months cannot settle it.",
      ],
    },
  ],
};
