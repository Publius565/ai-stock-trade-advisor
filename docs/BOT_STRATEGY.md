# Bot strategy v2: momentum and trend

Paper trading only. This is an experiment, not investment advice.

The settings are in [strategy.ts](../cloud/trade/src/worker/lib/strategy.ts) and [stocklist.ts](../cloud/trade/src/worker/lib/stocklist.ts). Changing one makes the test below no longer apply: test again, update this page, and start a new run.

## Rule

Once a month, on the first trading day, from 10 AM ET:

1. **List.** Take the 100 US stocks with the most dollars traded last month. Leave out funds (leveraged and inverse ones included) and stocks with less than a year of prices.
2. **Momentum part.** Hold the 20 with the best return over the past year, leaving out the latest month, in equal amounts.
3. **Trend part.** Hold 1/100 in each stock that closed the month above its 200-day average. The rest stays in cash.
4. **Sell first, then buy,** with cash the account has. Nothing is borrowed or sold short.

Holdings within 5% of their target are left alone.

## Risk profile

Set on the Profile page and fixed when a run starts.

| Profile | Momentum part | Trend part |
|---|---|---|
| Conservative | 0% | 100% |
| Moderate | 50% | 50% |
| Aggressive | 100% | 0% |

The profile also sets the most in one stock and the amount to invest.

## Orders

Limit orders in regular hours, up to 1% past the latest price, so they fill at the market price but never at a wild one. On Alpaca's free plan that price is 15 minutes old. An order still open after 8 minutes is cancelled and tried again, up to 5 times. When the gap between buying and selling prices is more than 1%, the bot waits up to two hours for a better one. After that it sells anyway, but does not buy. If a wanted stock has no price at 10 AM, the whole plan waits for one until noon.

Two limits are checked on every purchase, apart from the strategy: the profile's most in one stock (with 5% room for price moves), and 250 purchases a day. Sales are never blocked by them.

**Stop trading now** blocks new orders and cancels open ones, but keeps the stocks. **Sell everything** ends the run, and carries on after a stop until everything is sold or you choose to keep the stocks.

Do not trade by hand in the same account during a run: the account's value is the scorecard.

## How it is scored

After each close: the run's value, SPY, and all 100 stocks held equally, since the start. Prices only, because Alpaca's paper accounts do not pay dividends. The page also shows an estimate of the range that 9 in 10 periods of the same length would end in, from the average and spread of the test's daily results.

## Test on past prices

January 2017 to December 2026, after costs of 0.03% per trade. The list is the 100 most traded as ranked each month, including stocks that later stopped trading.

| Portfolio | Per year | Worst fall |
|---|---|---|
| Conservative | 10.3% | 19% |
| Moderate | 16.7% | 37% |
| Aggressive | 22.0% | 55% |
| Holding SPY | 14.2% | 34% |
| Holding all 100 equally | 14.4% | 37% |

**None of this is proof.** Momentum's lead over SPY is small enough to be luck, and published strategies tend to do worse afterwards than before. A few months of results cannot settle it.

## Why v1 was retired

"Dip and recover" bought small dips every few minutes, day and night. On prices from January 2025 to December 2026 its average trade lost 0.03% in regular hours and made about nothing overnight, after the gap between buying and selling prices.

## Known limits of the data

- Funds are recognised by name, because Alpaca does not mark them.
- Paper orders ignore how many shares are really on offer, so real fills could be slightly worse.
