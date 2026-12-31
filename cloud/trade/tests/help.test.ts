import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildIndex, linesOf, SECTIONS, topicById, TOPICS } from "../src/web/help";
import { FACTS } from "../src/web/help/facts";
import { markWords, search, searchWords } from "../src/web/help/search";
import type { Block } from "../src/web/help/types";
import { MODEL, MONTHLY_CAP_USD } from "../src/worker/lib/claude";
import { LIST_SIZE } from "../src/worker/lib/stocklist";
import { MOMENTUM_SHARE, PAST_TEST, RULES } from "../src/worker/lib/strategy";
import { WATCH_CRON } from "../src/worker/lib/watch";

const file = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const lib = (name: string) => file(`src/worker/lib/${name}`);
const all = (text: string, pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map((m) => m[1]!))];
/** The text of a topic as a reader sees it. */
const read = (id: string) => linesOf(topicById(id)!.body).join("\n");
const found = (query: string) => search(query).hits.map((h) => h.topic.id);

/** Every piece of text in a topic, with its marks for bold, code and links. */
const raw = (body: Block[]): string[] =>
  body.flatMap((b) => {
    if (typeof b === "string") return [b];
    if ("list" in b) return b.list;
    if ("steps" in b) return b.steps;
    if ("table" in b) return [...b.table.head, ...b.table.rows.flat()];
    return [];
  });

/**
 * These fail when the app gains something that Help does not mention. Add it to the topic named in
 * the test. They cannot tell when an explanation has become wrong: read the topic for that.
 */
describe("Help covers the whole app", () => {
  const missing = (names: string[], text: string) => {
    expect(names.length).toBeGreaterThan(0); // the pattern still finds something
    return names.filter((n) => !text.includes(n));
  };

  it("has every page in the menu, under pages", () => {
    expect(missing(all(file("src/web/App.tsx"), /<NavLink\b[^>]*>\s*([^<]+?)\s*<\/NavLink>/g), read("pages"))).toEqual([]);
  });

  it("has every schedule, under schedules", () => {
    const crons = JSON.parse(/"crons":\s*(\[[^\]]+\])/.exec(file("wrangler.jsonc"))![1]!) as string[];
    expect(crons).toContain(WATCH_CRON);
    expect(missing(crons, read("schedules"))).toEqual([]);
  });

  it("has every key, setting and connection, under keys or services", () => {
    const env = /interface Env \{([\s\S]*?)\n\}/.exec(file("src/worker/types.ts"))![1]!;
    expect(missing(all(env, /^\s*([A-Z][A-Z0-9_]*)\??:/gm), `${read("keys")}\n${read("services")}`)).toEqual([]);
  });

  it("has every outside address, under services", () => {
    const code = readdirSync(new URL("../src/worker/lib", import.meta.url)).map(lib).join("\n") + ["src/shared/stocks.ts", "src/web/index.html", "src/worker/app.ts", "src/worker/index.ts"].map(file).join("\n");
    const hosts = [...all(code, /["'`]https:\/\/([a-z0-9.-]+\.[a-z]+)/g), ...all(code, /HOST = "([a-z0-9.-]+)"/g)];
    expect(missing(hosts, read("services"))).toEqual([]);
  });

  it("has every database table, under database", () => {
    const sql = readdirSync(new URL("../migrations", import.meta.url)).map((f) => file(`migrations/${f}`)).join("\n");
    const names = read("database").split(/[^a-z_]+/);
    expect(all(sql, /CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g).filter((t) => !names.includes(t))).toEqual([]);
  });

  it("has every server file and package, under code-map", () => {
    const { dependencies } = JSON.parse(file("package.json")) as { dependencies: Record<string, string> };
    expect(missing(readdirSync(new URL("../src/worker/lib", import.meta.url)), read("code-map"))).toEqual([]);
    expect(missing(Object.keys(dependencies), read("code-map"))).toEqual([]);
  });
});

describe("the messages in Help", () => {
  it("are ones the app really shows", () => {
    const rows = ["messages", "locked-out"].flatMap((id) =>
      topicById(id)!.body.flatMap((b) => (typeof b !== "string" && "table" in b ? b.table.rows.map((r) => r[0]!) : [])));
    const code = [...readdirSync(new URL("../src/worker/lib", import.meta.url)).map(lib), file("src/worker/app.ts"), file("src/web/pages/BotPage.tsx"), file("src/web/api.ts")].join("\n").toLowerCase();
    // The fixed part of each message: the rest is a name, a number or a month.
    const fixed = [
      "is not ready", "no price for", "not finished", "could not follow up some orders", "some open orders could not be cancelled", "a new run needs an empty account",
      "this run has ended", "not done: your cloudflare sign-in has ended", "simulated broker", "monthly limit is reached", "the api key was not accepted", "too many attempts", "invalid email or password", "could not confirm who you are", "is not set up correctly",
    ];
    expect(fixed.filter((f) => !code.includes(f))).toEqual([]);
    const unknown = rows.filter((r) => !fixed.some((f) => r.toLowerCase().includes(f)));
    expect(unknown).toEqual(["Cloudflare's own page refuses you"]); // not one of ours
  });
});

describe("the numbers in Help", () => {
  /** A setting that is a plain sum, such as `8 * 60`, read from the code. */
  const setting = (name: string, from: string) => {
    const sum = new RegExp(`const ${name} = ([\\d ._*]+);`).exec(lib(from))?.[1];
    if (!sum) throw new Error(`${name} is no longer a plain number in ${from}`);
    return sum.split("*").reduce((t, x) => t * Number(x.replace(/_/g, "").trim()), 1);
  };

  it("are the ones the code uses", () => {
    const wrangler = file("wrangler.jsonc");
    expect(FACTS).toEqual({
      listSize: LIST_SIZE,
      strongest: RULES.strongest,
      trendDays: setting("AVERAGE_DAYS", "stocklist.ts"),
      maxSpreadPct: RULES.maxSpread * 100,
      patienceHours: RULES.patienceSeconds / 3600,
      priceRoomPct: setting("PRICE_ROOM", "bot.ts") * 100,
      nearTargetPct: RULES.minTradeShare * 100,
      nearTargetUsd: RULES.minTradeUsd,
      cashBufferPct: RULES.cashBuffer * 100,
      staleOrderMinutes: setting("STALE_ORDER_SECONDS", "bot.ts") / 60,
      maxTries: setting("MAX_TRIES", "bot.ts"),
      ordersPerCheck: setting("MAX_ORDERS_PER_TICK", "bot.ts"),
      buysPerDay: setting("MAX_BUYS_PER_DAY", "bot.ts"),
      positionRoomPct: Math.round((setting("POSITION_LIMIT_ROOM", "bot.ts") - 1) * 100),
      oldestPriceMinutes: setting("MAX_PRICE_AGE_MS", "bot.ts") / 60_000,
      tradeFromHour: setting("TRADE_FROM", "bot.ts") / 60,
      planAnywayHour: setting("PLAN_ANYWAY_FROM", "bot.ts") / 60,
      stopBeforeCloseMinutes: setting("STOP_BEFORE_CLOSE", "bot.ts"),
      monthlyCapUsd: MONTHLY_CAP_USD,
      claudeModel: MODEL,
      newsModel: /const MODEL = "([^"]+)"/.exec(lib("news.ts"))![1],
      failingMinutes: setting("FAILING_SECONDS", "watch.ts") / 60,
      silentMinutes: setting("SILENT_SECONDS", "watch.ts") / 60,
      idleHours: setting("IDLE_SECONDS", "auth.ts") / 3600,
      sessionDays: Number(/"SESSION_TTL_SECONDS": "(\d+)"/.exec(wrangler)![1]) / 86400,
      signInsPerMinute: Number(/"limit": (\d+), "period": 60/.exec(wrangler)![1]),
      newsKeptDays: setting("KEEP_SECONDS", "news.ts") / 86400,
      newsMaxStocks: setting("MAX_COMPANIES", "news.ts"),
      decisionsShown: Number(/FROM trade_decisions[\s\S]{0,160}?LIMIT (\d+)/.exec(lib("bot.ts"))![1]),
      listRetryMinutes: setting("RETRY_SECONDS", "stocklist.ts") / 60,
    });
  });

  it("show the past test for each profile", () => {
    for (const risk of ["conservative", "moderate", "aggressive"] as const) {
      const name = risk[0]!.toUpperCase() + risk.slice(1);
      const { per_year_pct, worst_drop_pct } = PAST_TEST[risk];
      const worst = `${Math.round(worst_drop_pct)}%`;
      const share = MOMENTUM_SHARE[risk] * 100;
      expect(read("past-test")).toContain(`${name} · ${per_year_pct.toFixed(1)}% · ${worst}`);
      expect(read("risk-profiles")).toContain(`${name} · ${share}% · ${100 - share}% · ${per_year_pct.toFixed(1)}% · ${worst}`);
    }
  });
});

describe("the text of Help", () => {
  it("has one address for each topic, and none that the page needs itself", () => {
    const ids = TOPICS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("index");
    expect(ids.filter((id) => !/^[a-z]+(-[a-z]+)*$/.test(id))).toEqual([]);
  });

  it("links only to topics that exist, and leaves no marks half open", () => {
    for (const t of TOPICS) {
      for (const text of raw(t.body)) {
        for (const id of all(text, /\]\(([^)]*)\)/g)) expect(topicById(id), `${t.id} links to ${id}`).toBeDefined();
        const [shown] = linesOf([text]);
        expect(shown, t.id).not.toMatch(/\*\*|`|\]\(/);
      }
    }
  });

  it("has a cell for every column, and rows that can be told apart", () => {
    for (const t of TOPICS) {
      for (const b of t.body) {
        if (typeof b === "string" || !("table" in b)) continue;
        for (const row of b.table.rows) expect(row, t.id).toHaveLength(b.table.head.length);
        expect(new Set(b.table.rows.map((r) => r[0])).size).toBe(b.table.rows.length);
      }
    }
  });

  // The repository is public. The local address and the example names are fine.
  it("holds nothing private", () => {
    const text = JSON.stringify(SECTIONS);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i); // email addresses
    expect(text).not.toMatch(/\b[0-9a-f]{32}\b|[0-9a-f]{8}-[0-9a-f]{4}-/i); // account and database IDs
    expect(text).not.toMatch(/\bsk-|\bPK[A-Z0-9]{16}/); // keys
    expect(all(text, /(https?:\/\/[^\s"`]+)/g)).toEqual(["http://127.0.0.1:8787"]);
    // Also without https in front: only the services the code already names.
    const hosts = all(text, /\b((?:[a-z0-9-]+\.)+(?:com|net|org|dev|app|io|co|markets))\b/gi);
    expect(hosts.sort()).toEqual(["data.alpaca.markets", "fonts.googleapis.com", "fonts.gstatic.com", "paper-api.alpaca.markets", "stockanalysis.com", "www.alphavantage.co"]);
  });
});

describe("the index", () => {
  const entries = buildIndex().flatMap((l) => l.entries);

  it("reaches every topic, in order and without repeats", () => {
    expect(TOPICS.filter((t) => !entries.some((e) => e.topics.includes(t)))).toEqual([]);
    const terms = entries.map((e) => e.term.toLowerCase());
    expect(new Set(terms).size).toBe(terms.length);
    const letters = buildIndex().map((l) => l.letter);
    expect(letters).toEqual([...letters].sort());
  });

  it("lists a word once, with each topic that has it", () => {
    expect(entries.find((e) => e.term === "kill switch")?.topics.map((t) => t.id)).toEqual(["start-stop", "stop-without-page"]);
  });
});

describe("search", () => {
  it("answers questions in everyday words", () => {
    expect(found("how does the bot pick stocks")).toContain("stock-list");
    expect(found("what does Claude cost")[0]).toBe("claude-cost");
    expect(found("kill switch").slice(0, 2)).toEqual(expect.arrayContaining(["start-stop", "stop-without-page"]));
    expect(found("alpaca")[0]).toBe("services");
    expect(found("where is my API key")[0]).toBe("keys");
    expect(found("trade_orders")).toEqual(["database"]);
    expect(found("what version is this")[0]).toBe("pages");
    expect(found("real money")[0]).toBe("paper-only");
    expect(found("how much does it cost")[0]).toBe("claude-cost");
    expect(found("How often does it check?")[0]).toBe("schedules");
    for (const q of ["stop", "how do I stop the bot"]) expect(found(q)[0], q).toBe("start-stop");
    expect(found("why didn't it buy anything")).toContain("orders");
    for (const q of ["why did the bot not trade today", "it isn’t trading", "holiday", "weekend"]) expect(found(q)[0], q).toBe("calendar");
    expect(found("am I beating the market")[0]).toBe("scorecard");
    expect(found("e-mail")[0]).toBe("alerts");
    expect(found("2fa")).toEqual(found("MFA"));
    expect(found("2fa")).toContain("sign-in");
    for (const q of ["phone", "mobile"]) expect(found(q)).toContain("pages");
    for (const q of ["what does this company do", "company names", "ticker"]) expect(found(q), q).toContain("pages");
    expect(found("daylight saving")).toContain("calendar");
  });

  it("finds words in any order, half typed, and in another form", () => {
    expect(found("splits stock")).toContain("gain-and-profit");
    expect(found("momen")).toContain("the-rule");
    expect(found("DRAWDOWNS")).toEqual(found("drawdown"));
    expect(searchWords("Which stocks was it picking?")).toEqual(["stock", "pick"]);
  });

  it("matches numbers whole", () => {
    expect(found("$10")[0]).toBe("claude-cost");
    expect(search("10").hits.some((h) => h.topic.id === "claude-cost")).toBe(true);
    expect(markWords("the 100 most traded, $10", "10").filter((p) => p.hit).map((p) => p.text)).toEqual(["10"]);
  });

  it("finds a code name whole, half typed or by one of its parts", () => {
    const marked = (query: string) => markWords("Copy of `trade_orders` here", query).filter((p) => p.hit).map((p) => p.text);
    expect(found("ANTHROPIC_API")).toContain("keys");
    expect(found("anthropic")).toContain("keys");
    expect(found("credentials")).toContain("database"); // only there as user_credentials
    expect(marked("trade_orders")).toEqual(["trade_orders"]);
    expect(marked("orders")).toEqual(["orders"]);
    expect(marked("trade_orders").length + marked("copy").length).toBe(2);
    expect(markWords("Copy of `trade_orders` here", "orders").map((p) => p.text).join("")).toBe("Copy of trade_orders here");
  });

  it("shows the sentence that matched", () => {
    const hit = search("borrowing").hits.find((h) => h.topic.id === "the-rule")!;
    expect(hit.line).toContain("borrowing");
    expect(markWords(hit.line, "borrowing").filter((p) => p.hit).map((p) => p.text)).toEqual(["borrowing"]);
    expect(markWords(hit.line, "borrowing").map((p) => p.text).join("")).toBe(hit.line);
  });

  it("says when no topic has every word, and finds nothing for nonsense", () => {
    expect(search("alpaca xylophone")).toMatchObject({ all: false });
    expect(found("alpaca xylophone")).toContain("services");
    expect(search("xylophone").hits).toEqual([]);
    expect(search("  ?! ").hits).toEqual([]);
  });

  it("takes any text without breaking", () => {
    for (const q of ["(", "[a", "\\", "**", "<script>", "a".repeat(5000)]) expect(() => search(q)).not.toThrow();
  });
});
