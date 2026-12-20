import type { Env, Mover } from "../types";
import { AlpacaBroker } from "./alpaca";
import { createBroker } from "./broker";
import { latestStockList } from "./stocklist";

const MOCK_MOVERS: Mover[] = [
  { symbol: "NVDA", change_pct: 4.2, price: 875.1, volume: 42_000_000, overnight_tradable: null },
  { symbol: "TSLA", change_pct: 3.1, price: 248.5, volume: 88_000_000, overnight_tradable: null },
  { symbol: "AAPL", change_pct: 1.4, price: 198.2, volume: 55_000_000, overnight_tradable: null },
  { symbol: "AMD", change_pct: -2.3, price: 162.4, volume: 61_000_000, overnight_tradable: null },
  { symbol: "META", change_pct: -1.1, price: 512.8, volume: 18_000_000, overnight_tradable: null },
];

/**
 * With Alpaca keys: the most-traded stocks on the monthly list, biggest move first, real prices only.
 * Otherwise Alpha Vantage's market movers if keyed, else invented sample data.
 * A failing real source is an error; it never falls back to invented prices.
 */
export async function fetchMovers(
  env: Env,
  userId: string,
): Promise<{ source: "alpaca" | "alpha_vantage" | "mock"; movers: Mover[] }> {
  const now = new Date();
  const broker = await createBroker(env, userId, now);
  if (broker instanceof AlpacaBroker) {
    const list = await latestStockList(env.DB, broker.name);
    const symbols = (list?.items ?? []).slice(0, 12).map((x) => x.symbol);
    if (!symbols.length) return { source: "alpaca", movers: [] };
    const [snapshots, assets] = await Promise.all([
      broker.getSnapshots(symbols),
      Promise.all(symbols.map((s) => broker.getAsset(s))),
    ]);
    const movers = symbols.flatMap((symbol, i): Mover[] => {
      const snap = snapshots[symbol];
      const price = snap?.latestTrade?.p;
      const previous = snap?.prevDailyBar?.c;
      if (!price || !previous) return [];
      return [
        {
          symbol,
          price,
          change_pct: (price / previous - 1) * 100,
          volume: snap.dailyBar?.v ?? 0,
          overnight_tradable: assets[i]!.overnight_tradable,
        },
      ];
    });
    movers.sort((a, b) => Math.abs(b.change_pct) - Math.abs(a.change_pct));
    return { source: "alpaca", movers };
  }

  const key = env.ALPHA_VANTAGE_API_KEY;
  if (!key) return { source: "mock", movers: MOCK_MOVERS };

  const res = await fetch(
    `https://www.alphavantage.co/query?function=TOP_GAINERS_LOSERS&apikey=${encodeURIComponent(key)}`,
    { redirect: "manual" },
  );
  if (!res.ok) throw new Error(`Alpha Vantage error ${res.status}`);
  const data = (await res.json()) as {
    top_gainers?: Array<Record<string, string>>;
    top_losers?: Array<Record<string, string>>;
  };
  const movers = [
    ...(data.top_gainers || []).slice(0, 5),
    ...(data.top_losers || []).slice(0, 5),
  ]
    .map(mapAv)
    .filter((m) => m.symbol);
  if (!movers.length) {
    throw new Error("Alpha Vantage returned no movers (daily limit reached?)");
  }
  return { source: "alpha_vantage", movers };
}

function mapAv(row: Record<string, string>): Mover {
  return {
    symbol: row.ticker || row.symbol || "",
    change_pct: Number(row.change_percentage?.replace("%", "") || 0),
    price: Number(row.price || 0),
    volume: Number(row.volume || 0),
    overnight_tradable: null,
  };
}
