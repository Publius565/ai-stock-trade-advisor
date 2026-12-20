import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlpacaBroker } from "../src/worker/lib/alpaca";
import { AlpacaMarket, MockMarket, nextMonth, type Close, type Market } from "../src/worker/lib/market";
import { addDays } from "../src/worker/lib/session";
import { ensureStockList, getResearch, isFund, lastFullMonth, latestStockList, rankStocks } from "../src/worker/lib/stocklist";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const env = () => ({ DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true" }) as Env;
const NOW = new Date("2026-12-21T15:00:00Z");
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** 300 weekdays ending 30 November 2026, priced by a function of days before the end. */
const series = (price: (daysAgo: number) => number, length = 300): Close[] => {
  const days: string[] = [];
  for (let d = "2026-11-30"; days.length < length; d = addDays(d, -1)) {
    if (![0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) days.unshift(d);
  }
  return days.map((date, i) => ({ date, close: price(length - 1 - i) }));
};
const symbol = (i: number) => `S${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`;

function market(changes: Partial<Record<string, Close[]>> = {}, extra: Array<{ symbol: string; name: string }> = []): Market {
  const stocks = [...Array.from({ length: 110 }, (_, i) => ({ symbol: symbol(i), name: `Company ${i}` })), ...extra];
  return {
    name: "mock",
    getStocks: async () => stocks.map((s) => ({ ...s, fractionable: true })),
    // The first is the most traded.
    getDollarsTraded: async (list) => Object.fromEntries(list.map((s) => [s, 1e9 - stocks.findIndex((x) => x.symbol === s)])),
    getCloses: async (list) => Object.fromEntries(list.map((s) => [s, changes[s] ?? series(() => 100)])),
  };
}

describe("monthly stock list", () => {
  it("uses the last month that is over, in Eastern Time", () => {
    expect(lastFullMonth(new Date("2026-12-21T15:00:00Z"))).toBe("2026-11");
    expect(lastFullMonth(new Date("2027-01-01T04:59:00Z"))).toBe("2026-11"); // still 31 December in New York
    expect(lastFullMonth(new Date("2027-01-01T05:01:00Z"))).toBe("2026-12");
    expect(nextMonth("2026-12")).toBe("2027-01-01");
  });

  it("takes the 100 most traded, in order", async () => {
    const list = await rankStocks(market(), "2026-11");
    expect(list.items.map((x) => x.symbol)).toEqual(Array.from({ length: 100 }, (_, i) => symbol(i)));
    expect(list.last_day).toBe("2026-11-30");
  });

  it("measures the past year without the latest month, and the 200-day average", async () => {
    // Doubled in the year to a month ago, then collapsed: still strong, no longer rising.
    const fell = series((ago) => (ago >= 252 ? 50 : ago >= 21 ? 100 : 10));
    const list = await rankStocks(market({ [symbol(3)]: fell }), "2026-11");
    const x = list.items[3]!;
    expect(x.momentum).toBeCloseTo(1, 10);
    expect(x.momentum_rank).toBe(1);
    expect(x.close).toBe(10);
    expect(x.average_200).toBeCloseTo((21 * 10 + 179 * 100) / 200, 10);
  });

  it("leaves out funds, new listings and stocks that stopped trading", async () => {
    const list = await rankStocks(
      market({ [symbol(0)]: series(() => 100, 252), [symbol(1)]: series(() => 100).slice(0, -1) }, [{ symbol: "SPY", name: "SPDR S&P 500 ETF Trust" }]),
      "2026-11",
    );
    const names = list.items.map((x) => x.symbol);
    for (const s of [symbol(0), symbol(1), "SPY"]) expect(names).not.toContain(s);
    expect(names).toHaveLength(100);
    expect(list.items[0]).toMatchObject({ rank: 1, symbol: symbol(2) });
  });

  it.each([
    ["Direxion Daily Semiconductor Bull 3X ETF", true], ["iShares Bitcoin Trust ETF", true], ["Invesco QQQ Trust, Series 1", true],
    ["ProShares UltraPro Short QQQ", true], ["Vanguard S&P 500 ETF", true], ["", true],
    ["Apple Inc. Common Stock", false], ["Eaton Corporation, plc Ordinary Shares", false], ["Northern Trust Corporation", false],
    ["Arm Holdings plc American Depositary Shares", false], ["Ulta Beauty, Inc.", false],
  ])("%s is a fund: %s", (name, fund) => expect(isFund(name)).toBe(fund));

  it("stops rather than use a short list or an unfinished month", async () => {
    await expect(rankStocks(market(), "2026-12")).rejects.toThrow(/No SPY prices for 2026-12/);
    const few = market(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [symbol(i), series(() => 1, 50)])));
    await expect(rankStocks(few, "2026-11")).rejects.toThrow(/Only 90 stocks/);
  });
});

describe("building the list", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));

  it("builds once a month and keeps the last good list", async () => {
    const e = env();
    expect(await ensureStockList(e, NOW)).toBe("built 2026-11");
    expect(await ensureStockList(e, NOW)).toBe("nothing to do");
    const list = (await latestStockList(e.DB, "mock"))!;
    expect(list.items).toHaveLength(100);
    expect(list.items[0]!.fractionable).toBeTypeOf("boolean");

    const broken = { ...new MockMarket(), name: "mock", getStocks: async () => { throw new Error("Alpaca 503"); } } as unknown as Market;
    const january = new Date("2027-01-04T15:00:00Z");
    vi.setSystemTime(january);
    expect(await ensureStockList(e, january, broken)).toBe("failed: Alpaca 503");
    expect(await getResearch(e)).toMatchObject({ list: { as_of: "2026-11" }, newest: { as_of: "2026-12", status: "failed", error: "Alpaca 503" } });
    expect(await ensureStockList(e, january)).toBe("nothing to do"); // not straight away
    vi.setSystemTime(january.getTime() + 31 * 60_000);
    expect(await ensureStockList(e, january)).toBe("built 2026-12");
  });

  it("does not build twice at once, and recovers from one that was cut off", async () => {
    const e = env();
    await e.DB.prepare(`INSERT INTO stock_lists (broker, as_of, status, updated_at) VALUES ('mock', '2026-11', 'building', ?)`)
      .bind(NOW.getTime() / 1000).run();
    expect(await ensureStockList(e, NOW)).toBe("nothing to do");
    vi.setSystemTime(NOW.getTime() + 21 * 60_000);
    expect(await ensureStockList(e, NOW)).toBe("built 2026-11");
  });
});

describe("past prices from Alpaca", () => {
  it("reads every page, splits long lists, and sends no orders", async () => {
    const calls: URL[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const u = new URL(url);
      calls.push(u);
      expect(init.method ?? "GET").toBe("GET");
      const first = u.searchParams.get("symbols")!.split(",")[0]!;
      const page = u.searchParams.get("page_token");
      return Response.json({ bars: { [first]: [{ t: "2026-11-30T05:00:00Z", c: page ? 12 : 10, v: 5, vw: 9 }] }, next_page_token: page ? null : "more" });
    });
    const m = new AlpacaMarket(new AlpacaBroker("k", "s"), 0);
    const symbols = Array.from({ length: 250 }, (_, i) => `A${i}`);
    expect(await m.getDollarsTraded(symbols, "2026-11")).toEqual({ A0: 90, A200: 90 });
    expect(calls).toHaveLength(4);
    expect(calls.every((u) => u.hostname === "data.alpaca.markets" && u.searchParams.get("feed") === "sip")).toBe(true);
    expect(calls[0]!.searchParams.get("end")).toBe("2026-12-01T03:59:59.000Z");
    expect(await m.getCloses(["A0"], "2026-11-01", "2026-11-30", "all")).toEqual({
      A0: [{ date: "2026-11-30", close: 10 }, { date: "2026-11-30", close: 12 }],
    });
  });
});
