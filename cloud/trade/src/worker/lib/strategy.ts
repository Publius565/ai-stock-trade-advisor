import type { Quote } from "./broker";

/**
 * Strategy v1, "dip and recover". Long only, same rule in every session.
 *
 * Average = mean of the bot's own mid prices over the last 2 hours.
 * Buy  when the mid price is at least 0.4% below that average.
 * Sell when it is 0.4% above the entry price (the dip has recovered), or 1.5% below
 *      it, or held 8 hours, or trading or usable quotes are about to stop, or the
 *      run is over.
 *
 * Keep docs/BOT_STRATEGY.md in step with these numbers. Changing them mid-run
 * makes the scorecard meaningless, so start a new run when you do.
 */
export const RULES = {
  averageWindowSeconds: 2 * 3600,
  minSamples: 12,
  entryDip: 0.004,
  exitGain: 0.004,
  stopLoss: 0.015,
  maxHoldSeconds: 8 * 3600,
  cooldownSeconds: 3600,
  maxSpread: 0.0025,
  maxQuoteAgeSeconds: 10 * 60,
} as const;

export type StrategyInput = {
  now: number; // unix seconds
  quote: Quote | undefined;
  average: number | null;
  samples: number;
  position: { quantity: number; entryPrice: number; openedAt: number } | null;
  lastSellAt: number | null;
  closingSoon: boolean;
  /** The run has reached its planned end: sell what is held and buy nothing more. */
  runOver?: boolean;
};

export type Signal = {
  action: "buy" | "sell" | "hold" | "skip";
  reason: string;
  /** Null when the quote is missing or stale, so it never feeds the average. */
  mid: number | null;
};

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

export function evaluate(i: StrategyInput): Signal {
  if (!i.quote) return { action: "skip", reason: "no quote", mid: null };
  const age = i.now - i.quote.at / 1000;
  if (age > RULES.maxQuoteAgeSeconds) {
    return {
      action: "skip",
      reason: `stale quote (${Math.round(age / 60)} min old)`,
      mid: null,
    };
  }

  const mid = (i.quote.bid + i.quote.ask) / 2;
  const out = (action: Signal["action"], reason: string): Signal => ({
    action,
    reason,
    mid,
  });

  if (i.position) {
    const change = mid / i.position.entryPrice - 1;
    if (i.runOver) return out("sell", "the run is over");
    if (i.closingSoon) return out("sell", "trading or quotes about to stop");
    if (change <= -RULES.stopLoss) {
      return out("sell", `stop loss (${pct(change)})`);
    }
    if (i.now - i.position.openedAt >= RULES.maxHoldSeconds) {
      return out("sell", "held for the maximum time");
    }
    if (change >= RULES.exitGain) {
      return out("sell", `recovered (${pct(change)} from entry)`);
    }
    return out("hold", `holding (${pct(change)} from entry)`);
  }

  if (i.runOver) return out("hold", "the run is over");
  if (i.average == null || i.samples < RULES.minSamples) {
    return out("hold", `warming up (${i.samples}/${RULES.minSamples} samples)`);
  }
  const dip = mid / i.average - 1;
  if (dip > -RULES.entryDip) return out("hold", `no dip (${pct(dip)})`);
  if (i.closingSoon) return out("skip", "trading or quotes about to stop");
  if (i.lastSellAt != null && i.now - i.lastSellAt < RULES.cooldownSeconds) {
    return out("skip", "cooling down after last sell");
  }
  const spread = (i.quote.ask - i.quote.bid) / mid;
  if (spread > RULES.maxSpread) {
    return out("skip", `spread too wide (${pct(spread)})`);
  }
  return out("buy", `dip of ${pct(dip)} against 2h average`);
}
