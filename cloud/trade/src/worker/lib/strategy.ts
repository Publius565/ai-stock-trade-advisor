import type { Quote } from "./broker";
import type { ListItem } from "./stocklist";

/**
 * Strategy v2, "momentum and trend". Once a month, from the 100 most-traded US stocks:
 *
 * Momentum part: the 20 with the best past year, leaving out the latest month, in equal amounts.
 * Trend part: each stock above its 200-day average gets 1/100; the rest stays in cash.
 *
 * Your risk profile sets how much goes to each part. Nothing is sold short or borrowed.
 * Keep docs/BOT_STRATEGY.md in step. These are the settings tested on past prices, so a
 * change means a new test and a new run.
 */
export const RULES = {
  strongest: 20,
  /** Kept back so that small price moves between planning and buying never need borrowing. */
  cashBuffer: 0.01,
  /** A holding closer than this to its target is left alone, to save trading costs. */
  minTradeUsd: 20,
  minTradeShare: 0.05,
  /** With a wider gap between buying and selling prices than this, wait for a better one. */
  maxSpread: 0.01,
  /** How long to wait for a fair price. After that, sell anyway but do not buy. */
  patienceSeconds: 2 * 3600,
} as const;

export type Risk = "conservative" | "moderate" | "aggressive";

/** Share of the money in the momentum part. The rest follows the trend part. */
export const MOMENTUM_SHARE: Record<Risk, number> = { conservative: 0, moderate: 0.5, aggressive: 1 };

/**
 * The same portfolio on past prices, January 2017 to December 2026, after costs: average and
 * spread of its daily log returns, and its worst drop. Used only to show what is normal.
 */
export const PAST_TEST: Record<Risk, { mean: number; sd: number; per_year_pct: number; worst_drop_pct: number }> = {
  conservative: { mean: 3.9016e-4, sd: 0.0089, per_year_pct: 10.3, worst_drop_pct: 18.5 },
  moderate: { mean: 6.1318e-4, sd: 0.01607, per_year_pct: 16.7, worst_drop_pct: 37.4 },
  aggressive: { mean: 7.8863e-4, sd: 0.02411, per_year_pct: 22.0, worst_drop_pct: 55.2 },
};

/** Where 9 in 10 periods of this many trading days would end, if the future were like the test. */
export function normalRange(risk: Risk, days: number): { low_pct: number; high_pct: number } {
  const { mean, sd } = PAST_TEST[risk];
  const at = (z: number) => (Math.exp(mean * days + z * sd * Math.sqrt(days)) - 1) * 100;
  return { low_pct: at(-1.645), high_pct: at(1.645) };
}

export type Target = { weight: number; reason: string };

/** The share of the portfolio each stock should have. Stocks that should not be held are left out. */
export function targetWeights(items: ListItem[], risk: Risk, maxPosition: number): Map<string, Target> {
  const momentum = MOMENTUM_SHARE[risk];
  const out = new Map<string, Target>();
  for (const x of items) {
    const strong = momentum > 0 && x.momentum_rank <= RULES.strongest;
    const rising = momentum < 1 && x.close > x.average_200;
    const weight = (strong ? momentum / RULES.strongest : 0) + (rising ? (1 - momentum) / items.length : 0);
    if (!weight) continue;
    const why = [strong ? `number ${x.momentum_rank} for strength` : "", rising ? "above its 200-day average" : ""];
    out.set(x.symbol, {
      weight: Math.min(weight, maxPosition) * (1 - RULES.cashBuffer),
      reason: why.filter(Boolean).join(", "),
    });
  }
  return out;
}

export type PlanLine = {
  symbol: string;
  action: "buy" | "sell" | "hold" | "skip";
  /** Shares to end up with. */
  quantity: number;
  reason: string;
  /** The price when it was planned, bought or not. */
  price?: number;
};

const middle = (q: Quote | undefined) => (q ? (q.bid + q.ask) / 2 : undefined);

/** Turns target shares of the portfolio into share counts, one line for every stock considered. */
export function makePlan(p: {
  items: ListItem[];
  targets: Map<string, Target>;
  held: Map<string, number>;
  quotes: Record<string, Quote>;
  value: number;
}): PlanLine[] {
  const lines: PlanLine[] = [];
  const known = new Map(p.items.map((x) => [x.symbol, x]));
  for (const symbol of new Set([...p.held.keys(), ...known.keys()])) {
    const held = p.held.get(symbol) ?? 0;
    const target = p.targets.get(symbol);
    const quote = p.quotes[symbol];
    if (!target) {
      const reason = known.has(symbol) ? "below its 200-day average, and not among the strongest" : "no longer on the list";
      lines.push({ symbol, quantity: 0, price: middle(quote), reason, action: held > 0 ? "sell" : "skip" });
      continue;
    }
    const keep = (why: string): PlanLine => ({
      symbol, quantity: held, price: middle(quote), action: held > 0 ? "hold" : "skip", reason: `${target.reason}; ${why}`,
    });
    if (!quote) {
      lines.push(keep("no price to trade at"));
      continue;
    }
    const price = middle(quote)!;
    const wanted = target.weight * p.value;
    const gap = wanted - held * price;
    if (held > 0 && Math.abs(gap) < Math.max(RULES.minTradeUsd, wanted * RULES.minTradeShare)) {
      lines.push(keep("already close to its target"));
      continue;
    }
    const step = known.get(symbol)?.fractionable ? 1000 : 1;
    const quantity = Math.floor((wanted / price) * step) / step;
    if (quantity <= 0) lines.push(keep("one share costs more than its target"));
    else lines.push({ symbol, quantity, price, reason: target.reason, action: quantity > held ? "buy" : quantity < held ? "sell" : "hold" });
  }
  return lines;
}
