import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotStatus } from "../src/web/api";
import { Scorecard } from "../src/web/pages/BotPage";
import { createApp } from "../src/worker/app";
import { getConfig, runTick, sellOut, startBot } from "../src/worker/lib/bot";
import { createBroker } from "../src/worker/lib/broker";
import { getGains, realizedProfit, unrealizedGain, type Fill } from "../src/worker/lib/gains";
import { MockBroker } from "../src/worker/lib/mock";
import { ensureStockList } from "../src/worker/lib/stocklist";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const buy = (symbol: string, quantity: number, price: number): Fill => ({ symbol, side: "buy", quantity, price });
const sell = (symbol: string, quantity: number, price: number): Fill => ({ symbol, side: "sell", quantity, price });

describe("realized profit", () => {
  it("is zero until something is sold", () => {
    expect(realizedProfit([])).toEqual({ realized: 0, holding: false });
    expect(realizedProfit([buy("A", 10, 100), buy("B", 5, 20)])).toEqual({ realized: 0, holding: true });
  });

  it("counts only the shares sold, against the average price paid", () => {
    const fills = [buy("A", 10, 100), buy("A", 10, 110), buy("B", 5, 20), sell("A", 5, 115)];
    expect(realizedProfit(fills)).toEqual({ realized: 50, holding: true }); // 5 × (115 − 105)
    expect(realizedProfit([...fills, sell("A", 15, 95)]).realized).toBeCloseTo(-100, 10); // 50 − 15 × 10
  });

  it("starts a new cost when a stock is bought again after all of it was sold", () => {
    const r = realizedProfit([buy("A", 10, 100), sell("A", 10, 90), buy("A", 10, 50), sell("A", 10, 60)]);
    expect(r).toEqual({ realized: 0, holding: false }); // −100, then +100
  });

  it("is not affected by rounding in the share counts", () => {
    const r = realizedProfit([buy("A", 1.234567, 100), sell("A", 1.234568, 100)]);
    expect(r.holding).toBe(false);
    expect(r.realized).toBeCloseTo(0, 3);
  });

  it("is unknown once a sale's cost is not known, whatever comes after", () => {
    expect(realizedProfit([sell("A", 1, 10)]).realized).toBeNull();
    expect(realizedProfit([buy("A", 1, 100), sell("A", 10, 11), buy("B", 1, 5), sell("B", 1, 6)]).realized).toBeNull();
  });
});

describe("unrealized gain", () => {
  const held = (quantity: number, avg_entry_price: number, current_price: number | null) => ({ symbol: "A", quantity, avg_entry_price, current_price });

  it("compares what is held with what was paid for it", () => {
    const gain = unrealizedGain([held(10, 100, 103), held(5, 20, 18)])!;
    expect(gain.usd).toBe(20);
    expect(gain.pct).toBeCloseTo((20 / 1100) * 100, 10); // of what was paid, not of the whole account
    expect(unrealizedGain([])).toEqual({ usd: 0, pct: 0 });
  });

  it("is unknown when a price is missing, rather than leaving that stock out", () => {
    expect(unrealizedGain([held(10, 100, 103), held(5, 20, null)])).toBeNull();
  });
});

describe("during a run", () => {
  const USER = "user_trader_001";
  const utc = (day: string, time: string) => new Date(`${day}T${time}:00Z`);
  let env: Env;

  beforeEach(async () => {
    env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true" } as Env;
    vi.useFakeTimers({ now: utc("2026-12-01", "14:00"), toFake: ["Date"] });
    await ensureStockList(env, utc("2026-12-01", "14:00"));
    await startBot(env, USER, utc("2026-12-01", "14:00"), false);
    await trade("2026-12-01");
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function trade(day: string) {
    for (let t = utc(day, "14:00").getTime(); t < utc(day, "22:00").getTime(); t += 300_000) {
      expect((await runTick(env, USER, new Date(t))).error).toBeUndefined();
    }
  }
  const account = async (at: Date) => {
    const broker = await createBroker(env, USER, at);
    return { equity: (await broker.getAccount()).equity!, positions: await broker.getPositions() };
  };
  async function status() {
    const headers = { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" };
    const login = await createApp().request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ email: "trader@example.com", password: "password123" }) }, env);
    const Cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    return (await createApp().request("/api/bot/status", { headers: { Cookie } }, env)).json() as Promise<BotStatus>;
  }

  it("calls none of it profit while nothing has been sold", async () => {
    const at = utc("2026-12-02", "16:00");
    vi.setSystemTime(at);
    const { equity, positions } = await account(at);
    expect(positions.length).toBeGreaterThan(20);
    const { gains } = await status();
    expect(gains!.realized).toBe(0);
    expect(Math.abs(gains!.unrealized!)).toBeGreaterThan(1);
    expect(gains!.unrealized).toBeCloseTo(equity - 100_000, 1);
  });

  it("splits the account's result into the two, across a monthly change and a full sale", async () => {
    const january = "2027-01-04";
    vi.setSystemTime(utc(january, "14:00"));
    await ensureStockList(env, utc(january, "14:00"));
    await trade(january);
    let at = utc(january, "22:00");
    let { equity, positions } = await account(at);
    const middle = (await getGains(env.DB, await getConfig(env.DB, USER), positions))!;
    expect(middle.realized).not.toBe(0);
    expect(positions.length).toBeGreaterThan(0);
    expect(middle.realized! + middle.unrealized!).toBeCloseTo(equity - 100_000, 1);

    await sellOut(env, USER, utc("2027-01-05", "14:30"));
    vi.setSystemTime(utc("2027-01-05", "14:30"));
    await trade("2027-01-05");
    at = utc("2027-01-05", "22:00");
    vi.setSystemTime(at);
    ({ equity, positions } = await account(at));
    expect(positions).toEqual([]);
    const { gains } = await status(); // the run has ended, so the broker is not asked
    expect(gains).toMatchObject({ unrealized: 0, unrealized_pct: 0 });
    expect(gains!.realized).toBeCloseTo(equity - 100_000, 1);
  });

  it("still serves the page, without an unrealized gain, when the broker does not answer", async () => {
    vi.spyOn(MockBroker.prototype, "getPositions").mockRejectedValue(new Error("down"));
    expect(await status()).toMatchObject({ config: { enabled: 1 }, gains: { unrealized: null, unrealized_pct: null, realized: 0 } });
  });

  it("leaves out sales from before the run and from another broker", async () => {
    const insert = (broker: string, at: number) => env.DB.prepare(
      `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, status, broker, filled_quantity, filled_price, created_at)
       VALUES (?, ?, 'OLD', 'sell', 'limit', 1, 'filled', ?, 1, 500, ?)`,
    ).bind(`o-${broker}-${at}`, USER, broker, at).run();
    const config = await getConfig(env.DB, USER);
    await insert("mock", config.run_started_at! - 1);
    await insert("alpaca", config.run_started_at! + 1);
    expect(await getGains(env.DB, config, [])).toMatchObject({ realized: 0 });
  });
});

describe("the scorecard on the Bot page", () => {
  const card: NonNullable<BotStatus["scorecard"]> = {
    started_at: 1_797_865_200, risk: "moderate", capital: 100_000, value: 100_300, last_day: null, close_pct: null, spy_pct: null, list_pct: null,
    ahead_of_spy: null, max_drawdown_pct: 0, trading_days: 0, normal: null, past_test: { per_year_pct: 16.7, worst_drop_pct: 37.4 }, change: null,
  };
  const stats = (gains: BotStatus["gains"]) => {
    const html = renderToStaticMarkup(createElement(Scorecard, { card, gains }));
    return Object.fromEntries([...html.matchAll(/<div class="stat"><span class="muted">(.*?)<\/span><strong(?: class="(\w+)")?>(.*?)<\/strong>/g)].map((m) => [m[1], [m[3], m[2]]]));
  };

  it("shows the two figures under their own names, and nothing called just Profit", () => {
    const shown = stats({ unrealized: 300, unrealized_pct: 0.423, realized: 0 });
    expect(shown).toMatchObject({ "Unrealized gain": ["$300.00 (+0.42%)", "gain"], "Realized profit": ["$0.00", undefined] });
    expect(Object.keys(shown)).toEqual(["Value now", "Unrealized gain", "Realized profit", "Largest fall"]);
  });

  it("shows losses as losses, and a dash for what is not known", () => {
    expect(stats({ unrealized: -12.5, unrealized_pct: -0.1, realized: -3 })).toMatchObject({ "Unrealized gain": ["−$12.50 (−0.10%)", "loss"], "Realized profit": ["−$3.00", "loss"] });
    expect(stats({ unrealized: null, unrealized_pct: null, realized: null })).toMatchObject({ "Unrealized gain": ["—", undefined], "Realized profit": ["—", undefined] });
  });
});
