# Bot strategy v1: "dip and recover"

Written down before the paper run starts. The numbers live in `cloud/trade/src/worker/lib/strategy.ts`; change both together, and start a new run when you do.

This is an experiment to measure, not a strategy known to make money.

## Rule

Every 5 minutes, for each symbol on the list, using the middle of the bid and ask:

- **Average:** the bot's own prices for that symbol over the last 2 hours. It needs at least 12 samples, so the first hour of a run only watches.
- **Buy** when the price is 0.4% or more below the average, unless the spread is wider than 0.25%, or the bot sold that symbol in the last hour.
- **Sell** when the position is up 0.4%, down 1.5%, has been held 8 hours, or the market is 30 minutes from closing ahead of a weekend or holiday.
- Long only, whole shares, the same rule in every session.

Orders are limit orders priced to fill at once: at the ask to buy, at the bid to sell. One still unfilled about 8 minutes later is cancelled.

## Limits (set on the Bot page)

| Limit | Default |
|---|---|
| Most per position | $2,000 |
| Most open positions | 5 |
| Most orders per day | 80 |

The trading day starts at 8 PM ET. Each session may open at most an eighth of the daily orders. That stops overnight from using them all up, and keeps half for selling.

Orders that were rejected, or cancelled without filling, do not count toward the daily limit, and the limit never blocks a sale. At most 8 orders go out per check; any others wait for the next one.

Do not trade the bot's symbols by hand in the same account. The bot never sells more than the account holds, but its scorecard would be wrong.

**Stop trading now** blocks new orders and cancels open ones. It does not sell what the bot already holds.

## How it is scored

- **Net profit:** the paper fill price, minus half the bid-ask spread at decision time for every fill. Orders already pay the spread, so this is a deliberate extra charge for paper fills being too generous.
- **By session:** a trade counts toward the session it was opened in.
- **Percentages:** of the most the bot may have invested (position limit times number of positions).
- **Benchmark:** SPY's price change over the same period, without dividends.
- **Drawdown:** largest fall from a previous high, measured every 5 minutes.

## Known limits of the data

- On Alpaca's free plan, regular-hours quotes come from the IEX exchange only, and overnight quotes are indicative. Symbols with no quote from the last 10 minutes are skipped and logged as such. Expect gaps in pre-market and after-hours.
- Alpaca paper trading ignores order size against available shares, so real overnight fills would be worse.
