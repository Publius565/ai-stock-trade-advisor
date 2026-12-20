import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MONTHLY_CAP_USD, spentThisMonth } from "../src/worker/lib/claude";
import { getForecasts, getRecord, isForecastTime, readForecasts, runForecasts, scoreForecasts } from "../src/worker/lib/forecast";
import { MockMarket, type Close, type Market } from "../src/worker/lib/market";
import { collectNews, readLabels } from "../src/worker/lib/news";
import { ensureStockList, latestStockList } from "../src/worker/lib/stocklist";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

// Friday 18 December 2026, 5:07 PM in New York.
const FRIDAY = new Date("2026-12-18T22:07:00Z");
let env: Env;
let calls: any[];
let answer: (symbols: string[]) => unknown;
const all = async (sql: string) => (await env.DB.prepare(sql).all<any>()).results;

beforeEach(async () => {
  vi.useFakeTimers({ now: FRIDAY, toFake: ["Date"] });
  env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true", ANTHROPIC_API_KEY: "test-key" } as Env;
  await ensureStockList(env, FRIDAY);
  calls = [];
  answer = (symbols) => ({ forecasts: symbols.map((symbol, i) => ({ symbol, beat_pct: 70 - (i % 41), reason: "Strong past year." })) });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push(body);
    const symbols = JSON.parse(body.messages[0].content.split("\n\n")[1]).stocks.map((x: any) => x.symbol);
    return Response.json({
      id: "m", type: "message", role: "assistant", model: body.model, stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: JSON.stringify(answer(symbols)) }], usage: { input_tokens: 10_000, output_tokens: 5_000 },
    });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("weekly forecasts", () => {
  it("makes one set a week, counts its cost, and shows Claude nothing personal and no tools", async () => {
    expect(await runForecasts(env, FRIDAY)).toBe("scored 0; made 100 for 2026-12-18");
    expect(await runForecasts(env, new Date(FRIDAY.getTime() + 900_000))).toBe("scored 0; done, running or given up on");
    expect(calls).toHaveLength(1);
    expect(calls[0].tools).toBeUndefined();
    for (const secret of ["test-key", "trader@example.com", "user_trader_001"]) expect(JSON.stringify(calls[0])).not.toContain(secret);
    expect(await spentThisMonth(env.DB)).toBeCloseTo(0.14, 6); // 10,000 in at $4 and 5,000 out at $20 per million
    const shown = await getForecasts(env);
    expect(shown).toMatchObject({ enabled: true, problem: null, made_day: "2026-12-18", record: { weeks: 0, scored: 0, right_pct: null } });
    expect(shown.forecasts).toHaveLength(100);
    expect(shown.forecasts[0]!.beat_pct).toBe(70);
  });

  it("touches nothing the bot trades on", async () => {
    const snapshot = async () => JSON.stringify(await Promise.all(
      ["trade_bot_config", "trade_orders", "trade_positions", "trade_decisions", "strategy_changes", "strategy_days", "stock_lists", "stock_list_items"]
        .map((t) => all(`SELECT * FROM ${t}`))));
    const before = await snapshot();
    await runForecasts(env, FRIDAY);
    expect(await snapshot()).toBe(before);
  });

  it("refuses an incomplete answer and says so", async () => {
    answer = (symbols) => ({ forecasts: symbols.slice(1).map((symbol) => ({ symbol, beat_pct: 50, reason: "" })) });
    expect(await runForecasts(env, FRIDAY)).toMatch(/not in the expected form/);
    expect(await all("SELECT * FROM research_forecasts")).toHaveLength(0);
    expect((await getForecasts(env)).problem).toMatch(/expected form/);
    for (let i = 0; i < 6; i++) await runForecasts(env, FRIDAY);
    expect(calls).toHaveLength(4); // then it stops paying for bad answers
    const ok = new Set(["A", "B"]);
    expect(readForecasts('{"forecasts":[{"symbol":"A","beat_pct":60,"reason":"x"},{"symbol":"B","beat_pct":101,"reason":"x"}]}', ok)).toBeNull();
    expect(readForecasts("nonsense", ok)).toBeNull();
  });

  it("shares the monthly limit with the daily review", async () => {
    await env.DB.prepare(
      `INSERT INTO trade_reviews (id, user_id, broker, trade_date, created_at, period_start, period_end, status, model, cost_usd)
       VALUES ('r', 'user_trader_001', 'mock', '2026-12-01', ?, 0, 0, 'done', 'm', ?)`,
    ).bind(FRIDAY.getTime() / 1000 - 86400, MONTHLY_CAP_USD - 0.1).run();
    expect(await runForecasts(env, FRIDAY)).toMatch(/monthly limit is reached/);
    expect(calls).toHaveLength(0);
  });

  it("does not let Claude judge Anthropic's own shares", async () => {
    await env.DB.prepare(`UPDATE stock_list_items SET symbol = 'ANT' WHERE rank = 1`).run();
    expect(await runForecasts(env, FRIDAY)).toBe("scored 0; made 99 for 2026-12-18");
    expect(JSON.stringify(calls[0].messages)).not.toContain('"ANT"');
  });

  it("scores a week later against the middle of the list, not before", async () => {
    await runForecasts(env, FRIDAY);
    const symbols = (await latestStockList(env.DB, "mock"))!.items.map((x) => x.symbol);
    // The first in the list did best and the last did worst, in even steps.
    const market: Market = {
      ...new MockMarket(), name: "mock", getStocks: async () => [], getDollarsTraded: async () => ({}),
      getCloses: async (list: string[], from: string, to: string) =>
        Object.fromEntries(list.map((s): [string, Close[]] => [s, [{ date: from, close: 100 }, { date: to, close: s === "SPY" ? 101 : 110 - symbols.indexOf(s) * 0.2 }]])),
    };
    expect(await scoreForecasts(env.DB, new Date("2026-12-25T20:00:00Z"), market)).toBe(0); // 3 PM, still trading
    expect(await scoreForecasts(env.DB, new Date("2026-12-25T22:07:00Z"), market)).toBe(100);
    expect(await scoreForecasts(env.DB, new Date("2026-12-25T22:22:00Z"), market)).toBe(0);
    const rows = await all("SELECT symbol, beat_pct, result_pct, middle_pct, result_day FROM research_forecasts");
    expect(rows[0].middle_pct).toBeCloseTo(0.1, 8);
    expect(rows[0].result_day).toBe("2026-12-25");
    // The same sums, done another way.
    const sided = rows.filter((r) => r.beat_pct !== 50);
    const right = sided.filter((r) => (r.beat_pct > 50) === (symbols.indexOf(r.symbol) < 50)).length;
    const picks = [...rows].sort((a, b) => b.beat_pct - a.beat_pct || (a.symbol < b.symbol ? -1 : 1)).slice(0, 20);
    const record = await getRecord(env.DB);
    expect(record).toMatchObject({ weeks: 1, scored: sided.length, right_pct: Math.round((right / sided.length) * 1000) / 10, list_pct: 0.1 });
    expect(record.picks_pct).toBeCloseTo(picks.reduce((t, r) => t + r.result_pct, 0) / 20, 1);
  });

  it("runs on Friday evenings only, summer and winter", () => {
    expect(isForecastTime(FRIDAY)).toBe(true);
    expect(isForecastTime(new Date("2026-07-10T22:07:00Z"))).toBe(true);
    expect(isForecastTime(new Date("2026-12-17T22:07:00Z"))).toBe(false);
    expect(isForecastTime(new Date("2026-12-18T21:52:00Z"))).toBe(false);
  });
});

describe("news", () => {
  const article = (id: number, symbols: string[], headline = `News ${id}`) => ({ id, symbols, headline, summary: "s", created_at: "2026-12-18T15:00:00Z" });
  const real = async (pages: object[], ai?: (input: any) => unknown) => {
    const e = { ...env, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s", ...(ai ? { AI: { run: async (_m: string, input: any) => ai(input) } } : {}) } as unknown as Env;
    await env.DB.prepare(`UPDATE stock_lists SET broker = 'alpaca'`).run();
    await env.DB.prepare(`UPDATE stock_list_items SET broker = 'alpaca'`).run();
    const urls: URL[] = [];
    let i = 0;
    vi.stubGlobal("fetch", async (url: string) => { urls.push(new URL(url)); return Response.json(pages[Math.min(i++, pages.length - 1)]); });
    return { e, urls };
  };

  it("stores each story once, for listed companies only, and labels it", async () => {
    const [a, b, c, d, f] = (await latestStockList(env.DB, "mock"))!.items.map((x) => x.symbol) as [string, string, string, string, string];
    const prompts: string[] = [];
    const { e, urls } = await real(
      [
        { news: [article(1, [a, "OTHER"]), article(2, [a, b])], next_page_token: "p2" },
        { news: [article(3, [a, b, c, d, f]), article(4, ["OTHER"])], next_page_token: null },
      ],
      (input) => {
        prompts.push(input.messages[1].content);
        // Without a set length the real model returns an empty list.
        const { minItems, maxItems } = input.response_format.json_schema.properties.labels;
        expect([minItems, maxItems]).toEqual(Array(2).fill(input.messages[1].content.split("\n").length - 2));
        return { response: { labels: [{ n: 1, tone: "good", importance: 3 }, { n: 2, tone: "bad", importance: 1 }, { n: 3, tone: "odd", importance: 1 }] } }; },
    );
    expect(await collectNews(e, FRIDAY)).toBe("3 stored, 2 labelled");
    expect(urls[1]!.searchParams.get("page_token")).toBe("p2");
    expect(urls[0]!.searchParams.get("start")).toBe("2026-12-11T22:07:00.000Z");
    expect(await all("SELECT COUNT(*) AS n, SUM(tone IS NULL) AS unlabelled FROM research_news")).toEqual([{ n: 3, unlabelled: 1 }]);
    expect(prompts[0]).toContain(`[${a}] News`);
    await collectNews(e, FRIDAY);
    expect((await all("SELECT COUNT(*) AS n FROM research_news"))[0].n).toBe(3);
    expect(prompts).toHaveLength(2); // only the one left over
  });

  it("keeps the stories when labelling fails, and skips invented companies", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const a = (await latestStockList(env.DB, "mock"))!.items[0]!.symbol;
    expect(await collectNews(env, FRIDAY)).toBe("not for the simulated broker");
    const { e } = await real([{ news: [article(1, [a])] }], () => { throw new Error("busy"); });
    expect(await collectNews(e, FRIDAY)).toBe("1 stored, 0 labelled");
  });

  it("keeps only sensible labels", () => {
    const ok = { n: 1, tone: "good", importance: 2 };
    expect(readLabels({ labels: [ok, { ...ok }, { ...ok, n: 9 }, { ...ok, n: 2, importance: 7 }, null] }, 3)).toEqual([ok]);
    expect(readLabels(JSON.stringify({ labels: [ok] }), 1)).toEqual([ok]);
    for (const bad of [undefined, null, "x", {}, { labels: "x" }]) expect(readLabels(bad, 3)).toEqual([]);
  });
});
