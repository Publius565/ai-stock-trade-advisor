import type { Results } from "./api";

export const PERIODS = [
  { key: "week", name: "1 week" },
  { key: "month", name: "1 month" },
  { key: "quarter", name: "3 months" },
  { key: "year", name: "1 year" },
  { key: "run", name: "Whole run" },
] as const;
export type Period = (typeof PERIODS)[number]["key"];

export type Tally = { good: number; bad: number; even: number };
/** One close on the line chart. The first point is where the period starts, always at zero. */
export type Point = { day: string | null; run: number; spy: number | null; list: number | null };
export type Group = {
  key: string;
  /** Null until the first close in the group. */
  profit: number | null;
  run_pct: number | null;
  spy_pct: number | null;
  days: Tally;
  trades: Tally;
  forecasts: Tally;
};

const DAY_MS = 86_400_000;
const date = (day: string) => new Date(`${day}T12:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
/** Less than half a cent either way is no gain and no loss. */
const sign = (v: number) => (Math.abs(v) < 0.005 ? 0 : Math.sign(v));
/** Percent change between two results that both count from the start of the run. */
const between = (from: number | null, to: number | null) =>
  from == null || to == null ? null : ((1 + to / 100) / (1 + from / 100) - 1) * 100;

const tally = (values: number[]): Tally => ({
  good: values.filter((v) => sign(v) > 0).length,
  bad: values.filter((v) => sign(v) < 0).length,
  even: values.filter((v) => sign(v) === 0).length,
});

const sumForecasts = (rows: Results["forecasts"]): Tally => ({
  good: rows.reduce((t, f) => t + f.right, 0),
  bad: rows.reduce((t, f) => t + f.wrong, 0),
  even: 0,
});

/** The last day before the period. Anything after it counts. */
function cutoff(period: Period, newest: string): string | null {
  if (period === "run") return null;
  const d = date(newest);
  if (period === "week") return iso(new Date(d.getTime() - 7 * DAY_MS));
  const months = { month: 1, quarter: 3, year: 12 }[period];
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() - months;
  // 31 March less a month is the last day of February.
  const lastOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return iso(new Date(Date.UTC(year, month, Math.min(d.getUTCDate(), lastOfMonth), 12)));
}

function monday(day: string): string {
  const d = date(day);
  return iso(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS));
}

/** Everything on the Home page for one time period, so the charts and tables always agree. */
export function summarize(data: Results, period: Period) {
  const { capital } = data.run;
  const newest = [data.days.at(-1)?.day, data.trades.at(-1)?.day, data.forecasts.at(-1)?.day]
    .filter((d): d is string => d != null)
    .sort()
    .at(-1);
  const after = newest ? cutoff(period, newest) : null;
  const inside = <T extends { day: string }>(rows: T[]) => (after == null ? rows : rows.filter((r) => r.day > after));

  type Close = Point & { value: number };
  const start: Close = { day: null, value: capital, run: 0, spy: 0, list: 0 };
  const closes = data.days.map((d): Close => ({
    day: d.day, value: d.value, run: (d.value / capital - 1) * 100, spy: d.spy_pct, list: d.list_pct,
  }));
  const first = closes.length - inside(data.days).length;
  // Each close next to the one before it. The run's first day is measured from its start.
  const steps = closes.slice(first).map((close, i) => {
    const before = closes[first + i - 1] ?? start;
    const run = between(before.run, close.run)!;
    const spy = between(before.spy, close.spy);
    return { day: close.day!, close, before, usd: close.value - before.value, beat_spy: spy == null ? null : run > spy };
  });
  const base = closes[first - 1] ?? start;
  const points = [base, ...closes.slice(first)].map((c): Point => ({
    day: c.day, run: between(base.run, c.run)!, spy: between(base.spy, c.spy), list: between(base.list, c.list),
  }));
  const trades = inside(data.trades);
  const forecasts = inside(data.forecasts);

  // Rows by day for about a month, by week for a few months, then by month.
  const events = [...steps, ...trades, ...forecasts].map((r) => r.day).sort();
  const span = events.length ? (date(events.at(-1)!).getTime() - date(events[0]!).getTime()) / DAY_MS : 0;
  const unit: "day" | "week" | "month" = span <= 31 ? "day" : span <= 100 ? "week" : "month";
  const keyOf = (day: string) => (unit === "day" ? day : unit === "week" ? monday(day) : day.slice(0, 7));
  const groups = [...new Set(events.map(keyOf))].reverse().map((key): Group => {
    const own = steps.filter((s) => keyOf(s.day) === key);
    const from = own[0]?.before;
    const to = own.at(-1)?.close;
    return {
      key,
      profit: from && to ? to.value - from.value : null,
      run_pct: from && to ? between(from.run, to.run) : null,
      spy_pct: from && to ? between(from.spy, to.spy) : null,
      days: tally(own.map((s) => s.usd)),
      trades: tally(trades.filter((t) => keyOf(t.day) === key).map((t) => t.profit)),
      forecasts: sumForecasts(forecasts.filter((f) => keyOf(f.day) === key)),
    };
  });

  const last = steps.length ? points.at(-1)! : null;
  const compared = steps.filter((s) => s.beat_spy != null);
  return {
    unit,
    points,
    groups,
    newest_close: closes.at(-1)?.day ?? null,
    profit: steps.length ? steps.at(-1)!.close.value - base.value : null,
    run_pct: last?.run ?? null,
    spy_pct: last?.spy ?? null,
    list_pct: last?.list ?? null,
    days: tally(steps.map((s) => s.usd)),
    beat_spy: { days: compared.filter((s) => s.beat_spy).length, of: compared.length },
    /** Newest day first, then the ones that mattered most, so a big loss is never below the fold. */
    trades: [...trades].sort((a, b) => b.day.localeCompare(a.day) || Math.abs(b.profit) - Math.abs(a.profit)),
    trade_tally: tally(trades.map((t) => t.profit)),
    trade_profit: trades.reduce((t, x) => t + x.profit, 0),
    forecasts: sumForecasts(forecasts),
  };
}

/** What is held now against what it cost, best first. Stocks without a price are left out. */
export function heldNow(holdings: NonNullable<Results["holdings"]>) {
  const rows = holdings
    .flatMap((h) => (h.price == null ? [] : [{ ...h, price: h.price, profit: h.quantity * (h.price - h.paid) }]))
    .sort((a, b) => b.profit - a.profit);
  return { rows, tally: tally(rows.map((r) => r.profit)), profit: rows.reduce((t, r) => t + r.profit, 0) };
}

/** Round axis values that cover the data and always include zero. */
export function axisTicks(values: number[]): number[] {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values) || (low === 0 ? 1 : 0);
  const rough = (high - low) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough)!;
  const ticks: number[] = [];
  for (let i = Math.floor(low / step + 1e-9); i <= Math.ceil(high / step - 1e-9); i++) {
    ticks.push(Number((i * step).toFixed(6)));
  }
  return ticks;
}
