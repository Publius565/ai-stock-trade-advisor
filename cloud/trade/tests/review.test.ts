/// <reference types="node" />
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/worker/app";
import worker from "../src/worker/index";
import { getConfig, getScorecard, runTick, startBot, stopBot } from "../src/worker/lib/bot";
import { getReviews, MONTHLY_CAP_USD, parseReview, reviewDay, runReviews } from "../src/worker/lib/review";
import { findProblem, isReviewTime, WATCH_CRON } from "../src/worker/lib/watch";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const USER = "user_trader_001";
// Monday 21 December 2026, 4:22 PM ET.
const AT = new Date("2026-12-21T21:22:00Z");
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const START = sec("2026-12-21T01:00:00Z");

const GOOD = {
  headline: "A quiet day.",
  what_it_did: ["Bought and sold AAPL once."],
  why_it_held_back: ["Mostly no dip."],
  anything_odd: [],
};

type Reply = { status?: number; body?: unknown; fail?: boolean };
let calls: Array<{ url: string; headers: Headers; body: any }>;
let reply: Reply;
const message = (text: string, extra: object = {}) => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
  content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text }],
  stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 5000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  calls = [];
  reply = { body: message(JSON.stringify(GOOD)) };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    if (reply.fail) throw new TypeError("network down");
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200, headers: { "content-type": "application/json" },
    });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setUp(extra: Partial<Env> = {}): Promise<Env> {
  const env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ANTHROPIC_API_KEY: "test-key", ALLOW_SIMULATED: "true", ...extra } as Env;
  await getConfig(env.DB, USER);
  await env.DB.prepare(`UPDATE trade_bot_config SET enabled = 1, run_broker = 'mock', run_started_at = ? WHERE user_id = ?`)
    .bind(START, USER).run();
  await addDay(env, START);
  return env;
}

/** Three checks of two symbols, with one AAPL round trip that made $4 before costs. */
async function addDay(env: Env, from: number) {
  const db = env.DB;
  for (const [i, side, price] of [[1, "buy", 100], [2, "sell", 102]] as const) {
    await db.prepare(
      `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, limit_price, status, broker, broker_order_id,
         filled_price, filled_quantity, filled_at, created_at, updated_at, source, session, bid, ask)
       VALUES (?, ?, 'AAPL', ?, 'limit', 2, ?, 'filled', 'mock', 'b', ?, 2, ?, ?, ?, 'bot', 'overnight', 99.95, 100.05)`,
    ).bind(`o${from}-${i}`, USER, side, price, price, from + i * 300, from + i * 300, from + i * 300).run();
  }
  for (const i of [1, 2, 3]) {
    const at = from + i * 300;
    for (const [symbol, action, reason, order] of [
      ["SPY", "hold", `no dip (-0.1${i}%)`, null],
      ["AAPL", i === 1 ? "buy" : i === 2 ? "sell" : "hold", i === 3 ? "no dip (0.01%)" : "traded", i === 3 ? null : `o${from}-${i}`],
    ] as const) {
      await db.prepare(
        `INSERT INTO trade_decisions (user_id, broker, decided_at, session, symbol, action, reason, bid, ask, mid, order_id)
         VALUES (?, 'mock', ?, 'overnight', ?, ?, ?, 99.95, 100.05, 100, ?)`,
      ).bind(USER, at, symbol, action, reason, order).run();
    }
    await db.prepare(
      `INSERT INTO trade_bot_equity (user_id, broker, at, session, net_pnl, benchmark_price) VALUES (?, 'mock', ?, 'overnight', ?, 600)`,
    ).bind(USER, at, i === 3 ? 3.8 : 0).run();
  }
}

const rows = async (env: Env) =>
  (await env.DB.prepare(`SELECT * FROM trade_reviews ORDER BY rowid`).all<Record<string, any>>()).results;

describe("daily review", () => {
  it("summarises the period and works out the figures itself", async () => {
    const env = await setUp();
    expect(await reviewDay(env, USER, AT)).toBe("written");
    const { reviews, spent_usd, problem } = await getReviews(env, USER);
    expect(problem).toBeNull();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      trade_date: "2026-12-21", simulated: true, review: GOOD,
      figures: { checks: 3, buys: 1, sells: 1, net_change: 3.8, run_net: 3.8 },
    });
    // 5,000 tokens in at $4 and 1,000 out at $20 per million.
    expect(spent_usd).toBeCloseTo(0.04, 6);

    const sent = JSON.parse(calls[0]!.body.messages[0].content.split("\n\n")[1]);
    expect(sent.broker).toContain("SIMULATED");
    expect(sent.orders).toHaveLength(2);
    // Figures in the reasons do not split one reason into many.
    expect(sent.reasons_for_not_trading).toEqual([
      { session: "overnight", action: "hold", times: 4, symbols: 2, why: "no dip" },
    ]);
  });

  it("gives Claude no tools, and no names, addresses, ids or keys", async () => {
    const env = await setUp({ ALPACA_BASE_URL: "https://paper-api.alpaca.markets" });
    await reviewDay(env, USER, AT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer test-key");
    expect(calls[0]!.body.tools).toBeUndefined();
    const body = JSON.stringify(calls[0]!.body);
    for (const secret of [USER, "trader@example.com", "Demo Trader", "test-key", `o${START}-1`]) {
      expect(body, secret).not.toContain(secret);
    }
  });

  it("changes nothing about the bot, its orders or its log", async () => {
    const env = await setUp();
    const snapshot = async () =>
      JSON.stringify(await Promise.all(
        ["trade_bot_config", "trade_orders", "trade_positions", "trade_decisions", "trade_bot_equity"].map(
          async (t) => (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results),
      ));
    const before = await snapshot();
    await runReviews(env, AT);
    expect(await rows(env)).toHaveLength(1);
    expect(await snapshot()).toBe(before);
  });

  it("runs once per trading day, then starts where the last one ended", async () => {
    const env = await setUp();
    await reviewDay(env, USER, AT);
    expect(await reviewDay(env, USER, new Date(AT.getTime() + 1800_000))).toBe("already reviewed");
    expect(calls).toHaveLength(1);

    const next = new Date("2026-12-22T21:17:00Z");
    vi.setSystemTime(next);
    expect(await reviewDay(env, USER, next)).toBe("nothing to review");
    await addDay(env, sec("2026-12-22T02:00:00Z"));
    expect(await reviewDay(env, USER, next)).toBe("written");
    const { reviews } = await getReviews(env, USER);
    // The same $3.80 again at the end of day two is no change.
    expect(reviews[0]).toMatchObject({ trade_date: "2026-12-22", figures: { checks: 3, net_change: 0, run_net: 3.8 } });
  });

  it("does nothing without a key, a run, or any checks", async () => {
    const off = await setUp({ ANTHROPIC_API_KEY: undefined });
    await runReviews(off, AT);
    expect(await getReviews(off, USER)).toMatchObject({ enabled: false, reviews: [] });
    const idle = await setUp();
    await idle.DB.prepare(`DELETE FROM trade_decisions`).run();
    expect(await reviewDay(idle, USER, AT)).toBe("nothing to review");
    expect(calls).toHaveLength(0);
  });

  it("stops before a call that could pass the monthly limit, and starts again next month", async () => {
    const env = await setUp();
    const spend = (at: string, cost: number) =>
      env.DB.prepare(
        `INSERT INTO trade_reviews (id, user_id, broker, trade_date, created_at, period_start, period_end, status, model, cost_usd)
         VALUES (?, ?, 'mock', '2026-12-01', ?, 0, 0, 'failed', 'm', ?)`,
      ).bind(at, USER, sec(at), cost).run();
    await spend("2026-11-30T23:00:00Z", 500); // last month does not count
    await spend("2026-12-01T01:00:00Z", MONTHLY_CAP_USD - 0.05);
    expect(await reviewDay(env, USER, AT)).toMatch(/monthly limit is reached/);
    expect(await reviewDay(env, USER, AT)).toMatch(/monthly limit is reached/);
    expect(calls).toHaveLength(0);
    expect(await rows(env)).toHaveLength(3); // one note, not two
    expect((await getReviews(env, USER)).problem).toMatch(/monthly limit/);

    vi.setSystemTime(new Date("2027-01-04T21:17:00Z"));
    expect(await reviewDay(env, USER, AT)).toBe("written");
  });

  it("sets aside more than the call can cost, before making it", async () => {
    const env = await setUp();
    let during = 0;
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      during = (await getReviews(env, USER)).spent_usd;
      expect(await reviewDay(env, USER, AT)).toBe("another review is already running");
      return answer(...args);
    });
    await reviewDay(env, USER, AT);
    const { body } = calls[0]!;
    expect(calls).toHaveLength(1);
    expect(during).toBeGreaterThan((body.max_tokens * 20) / 1e6);
    expect(during).toBeLessThan(0.5);
  });

  it("keeps counting the full amount when Claude never answers, and does not retry by itself", async () => {
    const env = await setUp();
    reply = { fail: true };
    expect(await reviewDay(env, USER, AT)).toMatch(/No answer/);
    expect(calls).toHaveLength(1);
    expect((await getReviews(env, USER)).spent_usd).toBeGreaterThan(0.16);
  });

  it("counts an error reply as free, reports it, and succeeds at the next time slot", async () => {
    const env = await setUp();
    reply = { status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } };
    expect(await reviewDay(env, USER, AT)).toMatch(/not accepted/);
    expect(await getReviews(env, USER)).toMatchObject({ spent_usd: 0, reviews: [], problem: expect.stringMatching(/401/) });
    reply = { body: message(JSON.stringify(GOOD)) };
    vi.setSystemTime(AT.getTime() + 1800_000);
    expect(await reviewDay(env, USER, AT)).toBe("written");
    expect((await getReviews(env, USER)).problem).toBeNull();
  });

  it.each([
    ["cut off", message('{"headline": "A', { stop_reason: "max_tokens" })],
    ["refused", message("", { stop_reason: "refusal", content: [] })],
    ["malformed", message('{"headline": 5}')],
  ])("rejects an answer that was %s, and still counts its cost", async (_, body) => {
    const env = await setUp();
    reply = { body };
    expect(await reviewDay(env, USER, AT)).toMatch(/^failed/);
    expect(await getReviews(env, USER)).toMatchObject({ reviews: [], spent_usd: expect.closeTo(0.04, 6) });
  });

  it("accepts only the expected form", () => {
    expect(parseReview(JSON.stringify(GOOD))).toEqual(GOOD);
    for (const bad of ["", "null", "[]", "{}", JSON.stringify({ ...GOOD, anything_odd: [1] }), JSON.stringify({ ...GOOD, headline: " " })]) {
      expect(parseReview(bad), bad).toBeNull();
    }
  });

  it("needs a login and the trading permission", async () => {
    const env = await setUp();
    const get = async (email?: string) => {
      const login = email && (await createApp().request("/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ email, password: "password123" }),
      }, env));
      const Cookie = (login && login.headers.get("Set-Cookie")?.split(";")[0]) || "";
      return (await createApp().request("/api/bot/reviews", { headers: { Cookie } }, env)).status;
    };
    expect(await get()).toBe(401);
    expect(await get("trader@example.com")).toBe(200);
    await env.DB.prepare(`UPDATE app_memberships SET permissions_json = '{"paper_trade":false}' WHERE user_id = ?`).bind(USER).run();
    expect(await get("trader@example.com")).toBe(403);
  });
});

const run = (env: Env, cron: string, at: Date) =>
  worker.scheduled({ cron, scheduledTime: at.getTime(), noRetry() {} } as ScheduledController, env);

describe("watch schedule", () => {
  it("matches wrangler.jsonc, and leaves the bot's own schedule alone", async () => {
    const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    expect(config).toContain(`"crons": ["*/5 * * * *", "${WATCH_CRON}"]`);
    const env = await setUp();
    await run(env, WATCH_CRON, AT);
    expect(await rows(env)).toHaveLength(1);
    expect((await getConfig(env.DB, USER)).last_tick_at).toBeNull();
    await run(env, "*/5 * * * *", AT);
    expect(calls).toHaveLength(1);
    expect((await getConfig(env.DB, USER)).last_tick_at).not.toBeNull();
  });

  it("reviews four times at most, after the close, on weekdays, in winter and summer", () => {
    const minutes = WATCH_CRON.split(" ")[0]!.split(",").map(Number);
    for (const [date, slots] of [["2026-12-21", 4], ["2026-07-06", 4], ["2026-12-19", 0], ["2026-12-20", 0]] as const) {
      const due = [];
      for (let h = 0; h < 24; h++) for (const m of minutes) {
        const at = new Date(Date.parse(`${date}T00:00:00Z`) + (h * 60 + m) * 60_000);
        if (isReviewTime(at)) due.push(Number(at.toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" })));
      }
      expect(due, date).toHaveLength(slots);
      for (const hour of due) expect(hour >= 16 && hour < 20, `${date} ${hour}h`).toBe(true);
    }
  });
});

describe("failure alerts", () => {
  const T0 = Date.parse("2026-12-22T15:00:00Z"); // Tuesday 10 AM ET
  const later = (minutes: number) => new Date(T0 + minutes * 60_000);
  let sent: any[];
  let mailWorks: boolean;

  async function running() {
    sent = [];
    mailWorks = true;
    const env = await setUp({
      ANTHROPIC_API_KEY: undefined,
      REVIEW_EMAIL: { send: async (m: any) => {
        if (!mailWorks) throw new Error("mail is down");
        sent.push(m);
      } } as unknown as SendEmail,
      REVIEW_EMAIL_FROM: "bot@example.com",
    });
    await startBot(env, USER, later(0), false);
    return env;
  }
  /** One check that works or fails. Failing means the run no longer matches the broker. */
  const check = async (env: Env, minute: number, ok: boolean) => {
    await env.DB.prepare(`UPDATE trade_bot_config SET run_broker = ? WHERE user_id = ?`).bind(ok ? "mock" : "alpaca", USER).run();
    await runTick(env, USER, later(minute));
  };
  const watch = (env: Env, minute: number) => run(env, WATCH_CRON, later(minute));

  it("stays quiet while checks work, and through one or two failures", async () => {
    const env = await running();
    await check(env, 5, true);
    await watch(env, 7);
    await check(env, 10, false);
    await check(env, 15, false);
    await watch(env, 17);
    await check(env, 20, true);
    await watch(env, 22);
    expect(sent).toEqual([]);
  });

  it("emails the owner once when checks keep failing, and once when they recover", async () => {
    const env = await running();
    for (const m of [5, 10, 15, 20]) await check(env, m, false);
    await watch(env, 22);
    await check(env, 25, false);
    await watch(env, 37);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "trader@example.com", subject: "Problem: checks are failing · Agent Green" });
    expect(sent[0].text).toContain("failing since Tue, Dec 22, 10:05 AM ET");
    expect(sent[0].text).toContain("Press Start to begin a new run");

    await check(env, 40, true);
    await watch(env, 52);
    await check(env, 60, true);
    await watch(env, 67);
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toBe("Recovered: checks are working again · Agent Green");
  });

  it("notices when checks stop running at all", async () => {
    const env = await running();
    await check(env, 5, true);
    await watch(env, 22);
    expect(sent).toHaveLength(0);
    await watch(env, 37);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("Problem: checks have stopped · Agent Green");
    expect(sent[0].text).toContain("since Tue, Dec 22, 10:05 AM ET");
  });

  it("tries again when the alert itself could not be sent", async () => {
    const env = await running();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mailWorks = false;
    await watch(env, 37);
    mailWorks = true;
    await watch(env, 52);
    await watch(env, 67);
    expect(sent).toHaveLength(1);
  });

  it("says nothing about a stopped bot, and starts fresh when it is started again", async () => {
    const env = await running();
    for (const m of [5, 10, 15, 20]) await check(env, m, false);
    await watch(env, 22);
    await env.DB.prepare(`UPDATE trade_bot_config SET run_broker = 'mock' WHERE user_id = ?`).bind(USER).run();
    await stopBot(env, USER, later(25));
    await watch(env, 37);
    await watch(env, 600);
    expect(sent).toHaveLength(1);
    await startBot(env, USER, later(601), false);
    await watch(env, 607);
    expect(sent).toHaveLength(1);
    await watch(env, 622);
    expect(sent).toHaveLength(2); // a new problem after the restart is reported
  });

  it("sends nothing when email is not set up, and never stops the review", async () => {
    const env = await setUp();
    await run(env, WATCH_CRON, AT);
    const broken = await setUp({ REVIEW_EMAIL: { send: async () => { throw new Error("down"); } } as unknown as SendEmail, REVIEW_EMAIL_FROM: "bot@example.com" });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await run(broken, WATCH_CRON, AT);
    expect(await rows(env)).toHaveLength(1);
    expect(await rows(broken)).toHaveLength(1);
  });

  it("uses the stated limits", () => {
    const now = 1_000_000;
    const bot = { last_tick_at: now, updated_at: 0, last_error: "x", failing_since: null };
    expect(findProblem(bot, now)).toBeNull();
    expect(findProblem({ ...bot, failing_since: now - 599 }, now)).toBeNull();
    expect(findProblem({ ...bot, failing_since: now - 600 }, now)?.title).toMatch(/failing/);
    expect(findProblem({ ...bot, last_tick_at: now - 1199 }, now)).toBeNull();
    expect(findProblem({ ...bot, last_tick_at: now - 1200 }, now)?.title).toMatch(/stopped/);
  });
});

describe("planned length of a run", () => {
  it("is reached after six weeks of checks, not before", async () => {
    const env = await setUp();
    const at = async (days: number) => {
      await env.DB.prepare(`INSERT INTO trade_bot_equity (user_id, broker, at, session, net_pnl) VALUES (?, 'mock', ?, 'regular', 0)`)
        .bind(USER, START + days * 86400).run();
      return (await getScorecard(env.DB, await getConfig(env.DB, USER)))!.complete;
    };
    expect(await at(41)).toBe(false);
    expect(await at(42)).toBe(true);
  });
});

describe("review email", () => {
  const mail = (send: (m: any) => Promise<unknown>) =>
    ({ REVIEW_EMAIL: { send } as unknown as SendEmail, REVIEW_EMAIL_FROM: "bot@example.com" });

  it("goes once, only to the account's own address, with the result first", async () => {
    const sent: any[] = [];
    const env = await setUp(mail(async (m) => { sent.push(m); return { messageId: "1" }; }));
    await runReviews(env, AT);
    await runReviews(env, AT);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("trader@example.com");
    expect(sent[0].subject).toBe("+$3.80 today · Agent Green, Dec 21 (simulated)");
    expect(sent[0].html).toContain("these prices are invented");
    expect(sent[0].text).toContain("SIMULATED");
    expect(sent[0].text).toContain("Bought and sold AAPL once.");
    expect((await getReviews(env, USER)).reviews[0]!.emailed).toBe(true);
  });

  it("keeps the review when sending fails, and tries again without asking Claude twice", async () => {
    let works = false;
    const sent: any[] = [];
    const env = await setUp(mail(async (m) => {
      if (!works) throw Object.assign(new Error("not set up"), { code: "E_SENDER_DOMAIN_NOT_AVAILABLE" });
      sent.push(m);
      return { messageId: "1" };
    }));
    await runReviews(env, AT);
    expect(await getReviews(env, USER)).toMatchObject({
      reviews: [{ emailed: false }], problem: expect.stringMatching(/Could not email.*E_SENDER_DOMAIN/),
    });
    works = true;
    await runReviews(env, AT);
    expect(sent).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect((await getReviews(env, USER)).problem).toBeNull();
  });

  it("is skipped when no sender is set", async () => {
    const env = await setUp({ ...mail(async () => { throw new Error("should not send"); }), REVIEW_EMAIL_FROM: undefined });
    await runReviews(env, AT);
    expect(await getReviews(env, USER)).toMatchObject({ email_enabled: false, problem: null, reviews: [{ emailed: false }] });
  });
});
