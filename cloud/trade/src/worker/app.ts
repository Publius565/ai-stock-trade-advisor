import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import type { Context } from "hono";
import type { AuthUser, Env } from "./types";
import { AuthService, requirePermission } from "./lib/auth";
import {
  currentSession,
  getConfig,
  getProfile,
  getScorecard,
  hasEnded,
  keepStocks,
  recentDecisions,
  sellOut,
  startBot,
  stopBot,
} from "./lib/bot";
import { assertPaperOnly, brokerName, createBroker, type BrokerPosition } from "./lib/broker";
import { newId } from "./lib/crypto";
import {
  orderProblem,
  roundPrice,
  submitOrder,
  syncOrders,
  syncPositions,
} from "./lib/orders";
import { getResults } from "./lib/results";
import { getReviews } from "./lib/review";
import { getForecasts } from "./lib/forecast";
import { getGains } from "./lib/gains";
import { getNames } from "./lib/names";
import { getResearch } from "./lib/stocklist";
import { fetchMovers } from "./lib/scanner";
import {
  audit,
  BadInput,
  fromOwnPages,
  isLocal,
  number,
  optionalText,
  readBody,
  signInMail,
  tellOwner,
  text,
  ticker,
} from "./lib/security";
import { readable } from "./lib/watch";

type Variables = { user: AuthUser };
type AppEnv = { Bindings: Env; Variables: Variables };

const MAX_BODY_BYTES = 16 * 1024;
/** Everything that shows or touches the trading account. */
const TRADING_ROUTES = ["/api/bot/*", "/api/broker/*", "/api/orders", "/api/positions", "/api/quote/*", "/api/scanner/*"];

export function createApp() {
  const app = new Hono<AppEnv>();

  // Pages and assets get their headers from src/web/public/_headers.
  app.use(
    "/api/*",
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      strictTransportSecurity: "max-age=31536000; includeSubDomains",
    }),
    async (c, next) => {
      await next();
      c.header("Cache-Control", "no-store");
      c.header("X-Agent-Green", "1"); // so the page can tell the app's answers from Cloudflare Access's
    },
  );

  // Nothing works, not even login, if the broker is pointed at real money.
  app.use("/api/*", async (c, next) => {
    try {
      assertPaperOnly(c.env);
    } catch (e) {
      console.error(JSON.stringify({ event: "startup_refused", message: (e as Error).message }));
      return c.json({ error: (e as Error).message }, 500);
    }
    return next();
  });

  app.use("/api/*", async (c, next) => {
    if (!fromOwnPages(c.req.raw)) {
      audit(c, "refused", { reason: "not_from_own_pages", path: c.req.path });
      return c.json({ error: "This request did not come from the app" }, 403);
    }
    return next();
  });
  app.use(
    "/api/*",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "The request is too large" }, 413) }),
  );

  app.onError((e, c) => {
    if (e instanceof BadInput) return c.json({ error: e.message }, 400);
    console.error(JSON.stringify({ event: "api_error", path: c.req.path, message: e.message }));
    // Details only for someone signed in; anyone else could be probing.
    return c.json({ error: c.get("user") ? e.message : "Something went wrong" }, 500);
  });

  app.get("/api/health", (c) =>
    c.json({ ok: true, app: "trade-advisor" }),
  );

  app.post("/api/auth/login", async (c) => {
    const local = isLocal(new URL(c.req.url).hostname);
    const body = await readBody(c);
    const email = text(body.email, "email", 254);
    const password = text(body.password, "password", 1024);
    if (c.env.LOGIN_LIMITER) {
      const { success } = await c.env.LOGIN_LIMITER.limit({
        key: c.req.header("CF-Connecting-IP") ?? "local",
      });
      if (!success) {
        audit(c, "sign_in_limited");
        return c.json({ error: "Too many attempts. Try again in a minute." }, 429);
      }
    } else if (!local) {
      // Without the limit, passwords could be guessed at full speed.
      console.error(JSON.stringify({ event: "login_limiter_missing" }));
      return c.json({ error: "Sign-in is not available" }, 503);
    }
    const auth = new AuthService(c.env, !local);
    const result = await auth.login(email, password);
    if (!result.ok) {
      audit(c, "sign_in_failed", { reason: result.reason });
      return c.json({ error: result.error }, result.status);
    }
    c.set("user", result.user);
    audit(c, "sign_in");
    const told = tellOwner(c.env, result.user.email, signInMail(readable(unixNow()), c.req.raw));
    if (local) await told;
    else c.executionCtx.waitUntil(told);
    c.header("Set-Cookie", auth.cookieHeader(result.token, result.maxAge));
    return c.json({ user: result.user });
  });

  app.post("/api/auth/logout", async (c) => {
    const auth = authFor(c);
    const token = auth.readCookie(c.req.header("Cookie") ?? null);
    const user = await auth.resolveSession(token);
    await auth.logout(token);
    if (user) {
      c.set("user", user);
      audit(c, "sign_out");
    }
    c.header("Set-Cookie", auth.clearCookieHeader());
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => {
    const user = await resolveUser(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ user });
  });

  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/auth/") || c.req.path === "/api/health") {
      return next();
    }
    const user = await resolveUser(c);
    if (!user) {
      audit(c, "refused", { reason: "not_signed_in", path: c.req.path });
      return c.json({ error: "Unauthorized" }, 401);
    }
    c.set("user", user);
    return next();
  });

  for (const path of TRADING_ROUTES) {
    app.use(path, async (c, next) => {
      if (!requirePermission(c.get("user"), "paper_trade")) {
        audit(c, "refused", { reason: "no_permission", path: c.req.path });
        return c.json({ error: "Missing permission: paper_trade" }, 403);
      }
      return next();
    });
  }

  app.delete("/api/sessions", async (c) => {
    const auth = authFor(c);
    await auth.logoutEverywhere(c.get("user").id);
    audit(c, "sign_out_everywhere");
    c.header("Set-Cookie", auth.clearCookieHeader());
    return c.json({ ok: true });
  });

  app.get("/api/profile", async (c) => c.json({ profile: await getProfile(c.env.DB, c.get("user").id) }));

  app.put("/api/profile", async (c) => {
    const user = c.get("user");
    const body = await readBody(c);
    const risk = body.risk_tolerance ?? "moderate";
    if (typeof risk !== "string" || !["conservative", "moderate", "aggressive"].includes(risk)) {
      return c.json({ error: "invalid risk_tolerance" }, 400);
    }
    const goals = optionalText(body.investment_goals, "investment_goals", 2000);
    const maxPosition = number(body.max_position_pct ?? 0.1, "The most in one stock", 0.01, 1);
    const portfolio = number(body.portfolio_value ?? 100000, "The amount to invest", 1000, 1_000_000);
    const stopLoss = number(body.stop_loss_pct ?? 0.05, "stop_loss_pct", 0.001, 1);
    const takeProfit = number(body.take_profit_pct ?? 0.15, "take_profit_pct", 0.001, 10);
    await c.env.DB.prepare(
      `INSERT INTO trade_profiles (
         user_id, risk_tolerance, investment_goals, max_position_pct,
         stop_loss_pct, take_profit_pct, portfolio_value, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch())
       ON CONFLICT(user_id) DO UPDATE SET
         risk_tolerance = excluded.risk_tolerance,
         investment_goals = excluded.investment_goals,
         max_position_pct = excluded.max_position_pct,
         stop_loss_pct = excluded.stop_loss_pct,
         take_profit_pct = excluded.take_profit_pct,
         portfolio_value = excluded.portfolio_value,
         updated_at = unixepoch()`,
    )
      .bind(
        user.id,
        risk,
        goals,
        maxPosition,
        stopLoss,
        takeProfit,
        portfolio,
      )
      .run();
    audit(c, "profile_saved", { risk, maxPosition, portfolio }); // the bot trades by these
    return c.json({ ok: true });
  });

  app.get("/api/watchlists", async (c) => {
    const user = c.get("user");
    const lists = await c.env.DB.prepare(
      `SELECT id, user_id, name, description, is_default
       FROM trade_watchlists WHERE user_id = ? ORDER BY is_default DESC, name`,
    )
      .bind(user.id)
      .all<{
        id: string;
        user_id: string;
        name: string;
        description: string | null;
        is_default: number;
      }>();

    const result = [];
    for (const list of lists.results || []) {
      const symbols = await c.env.DB.prepare(
        `SELECT id, watchlist_id, symbol, notes FROM trade_watchlist_symbols
         WHERE watchlist_id = ? ORDER BY symbol`,
      )
        .bind(list.id)
        .all();
      result.push({ ...list, symbols: symbols.results || [] });
    }
    return c.json({ watchlists: result });
  });

  app.post("/api/watchlists", async (c) => {
    const user = c.get("user");
    const body = await readBody(c);
    const name = text(body.name, "name", 100).trim();
    const description = optionalText(body.description, "description", 500);
    const id = newId("wl");
    await c.env.DB.prepare(
      `INSERT INTO trade_watchlists (id, user_id, name, description, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, unixepoch(), unixepoch())`,
    )
      .bind(id, user.id, name, description)
      .run();
    return c.json({ id }, 201);
  });

  app.post("/api/watchlists/:id/symbols", async (c) => {
    const user = c.get("user");
    const watchlistId = c.req.param("id");
    const body = await readBody(c);
    const symbol = ticker(body.symbol);
    const notes = optionalText(body.notes, "notes", 500);
    const owned = await c.env.DB.prepare(
      `SELECT id FROM trade_watchlists WHERE id = ? AND user_id = ?`,
    )
      .bind(watchlistId, user.id)
      .first();
    if (!owned) return c.json({ error: "watchlist not found" }, 404);
    const id = newId("wls");
    try {
      await c.env.DB.prepare(
        `INSERT INTO trade_watchlist_symbols (id, watchlist_id, symbol, notes, added_at)
         VALUES (?, ?, ?, ?, unixepoch())`,
      )
        .bind(
          id,
          watchlistId,
          symbol,
          notes,
        )
        .run();
    } catch {
      return c.json({ error: "symbol already on watchlist" }, 409);
    }
    return c.json({ id }, 201);
  });

  app.delete("/api/watchlists/:id/symbols/:symbol", async (c) => {
    const user = c.get("user");
    const watchlistId = c.req.param("id");
    const symbol = c.req.param("symbol").toUpperCase();
    const owned = await c.env.DB.prepare(
      `SELECT id FROM trade_watchlists WHERE id = ? AND user_id = ?`,
    )
      .bind(watchlistId, user.id)
      .first();
    if (!owned) return c.json({ error: "watchlist not found" }, 404);
    await c.env.DB.prepare(
      `DELETE FROM trade_watchlist_symbols WHERE watchlist_id = ? AND symbol = ?`,
    )
      .bind(watchlistId, symbol)
      .run();
    return c.json({ ok: true });
  });

  app.delete("/api/watchlists/:id", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const result = await c.env.DB.prepare(
      `DELETE FROM trade_watchlists WHERE id = ? AND user_id = ?`,
    )
      .bind(id, user.id)
      .run();
    if (!result.meta.changes) return c.json({ error: "not found" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/scanner/movers", async (c) => {
    try {
      return c.json(await fetchMovers(c.env, c.get("user").id));
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "scan failed" },
        502,
      );
    }
  });

  app.post("/api/broker/connect", async (c) => {
    const broker = await createBroker(c.env, c.get("user").id);
    try {
      const account = await broker.connect();
      return c.json({ account });
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "connect failed" },
        502,
      );
    }
  });

  app.get("/api/broker/account", async (c) => {
    const broker = await createBroker(c.env, c.get("user").id);
    try {
      const account = await broker.getAccount();
      return c.json({ account });
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "account failed" },
        502,
      );
    }
  });

  app.get("/api/quote/:symbol", async (c) => {
    const now = new Date();
    const symbol = ticker(c.req.param("symbol"));
    const broker = await createBroker(c.env, c.get("user").id, now);
    const { session } = await currentSession(broker, now);
    const quote = (await broker.getQuotes([symbol], session))[symbol] ?? null;
    return c.json({ symbol, session, quote, source: broker.name });
  });

  app.get("/api/orders", async (c) => {
    const user = c.get("user");
    let warning: string | undefined;
    try {
      const broker = await createBroker(c.env, user.id);
      const problems = await syncOrders(c.env.DB, broker, user.id, unixNow());
      if (problems.length) warning = `Some orders could not be refreshed: ${problems.join("; ")}`;
    } catch (e) {
      warning = `Showing stored orders: ${e instanceof Error ? e.message : "broker unavailable"}`;
    }
    const rows = await c.env.DB.prepare(
      `SELECT id, user_id, symbol, side, order_type, quantity, limit_price, status,
              broker, broker_order_id, filled_price, filled_quantity, filled_at,
              created_at, source, session, message
       FROM trade_orders WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100`,
    )
      .bind(user.id)
      .all();
    return c.json({ orders: rows.results, warning });
  });

  app.post("/api/orders", async (c) => {
    const user = c.get("user");
    const body = await readBody(c);
    const symbol = ticker(body.symbol);
    const { side, quantity } = body;
    if (side !== "buy" && side !== "sell") return c.json({ error: "side must be buy or sell" }, 400);
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0 || quantity > 1_000_000) {
      return c.json({ error: "quantity must be a whole number from 1 to 1,000,000" }, 400);
    }
    const orderType = body.order_type ?? "market";
    if (orderType !== "market" && orderType !== "limit") {
      return c.json({ error: "order_type must be market or limit" }, 400);
    }
    const limitPrice = orderType === "limit" ? roundPrice(number(body.limit_price, "limit_price", 0.0001, 1_000_000)) : null;

    const now = new Date();
    const broker = await createBroker(c.env, user.id, now);
    const { session } = await currentSession(broker, now);
    const problem = orderProblem(session, orderType);
    if (problem) return c.json({ error: problem }, 400);

    const order = await submitOrder(c.env.DB, broker, {
      userId: user.id,
      symbol,
      side,
      orderType,
      quantity,
      limitPrice,
      session,
      source: "manual",
      now: unixNow(),
    });
    audit(c, "manual_order", { order: order.id, symbol, side, quantity, status: order.status });
    if (order.status === "rejected") {
      return c.json({ error: order.message ?? "Order rejected", order }, 400);
    }
    return c.json({ order }, 201);
  });

  app.get("/api/positions", async (c) => {
    const user = c.get("user");
    let source: string;
    try {
      const broker = await createBroker(c.env, user.id);
      source = broker.name;
      await syncPositions(c.env.DB, broker, user.id, unixNow());
    } catch {
      source = "last stored copy, broker unavailable";
    }
    const rows = await c.env.DB.prepare(
      `SELECT id, user_id, symbol, quantity, avg_entry_price, current_price
       FROM trade_positions WHERE user_id = ? ORDER BY symbol`,
    )
      .bind(user.id)
      .all();
    return c.json({ positions: rows.results, source });
  });

  app.get("/api/research", async (c) => {
    const [research, forecasts] = await Promise.all([getResearch(c.env), getForecasts(c.env)]);
    return c.json({ ...research, claude: forecasts });
  });

  app.get("/api/names", async (c) => c.json({ names: await getNames(c.env) }));

  app.get("/api/bot/status", async (c) => {
    const user = c.get("user");
    const config = await getConfig(c.env.DB, user.id);
    // Keys may be gone on purpose. The page, and its Stop button, must still work.
    let broker: string | null = null;
    let setupProblem: string | undefined;
    try {
      broker = brokerName(c.env);
    } catch (e) {
      setupProblem = (e as Error).message;
    }
    // The live figures are a bonus: without them the page shows the last close, and no unrealized gain.
    let equity: number | null = null;
    let positions: BrokerPosition[] | null = null;
    if (config.run_capital != null && config.run_broker === broker) {
      // An ended run keeps its final value, but can still hold a stock that could not be sold.
      const [live, ended] = await Promise.all([createBroker(c.env, user.id).catch(() => null), hasEnded(c.env.DB, config)]);
      [equity, positions] = await Promise.all([
        ended ? null : (live?.getAccount().then((a) => a.equity ?? null, () => null) ?? null),
        live?.getPositions().catch(() => null) ?? null,
      ]);
    }
    const [scorecard, gains, decisions, profile] = await Promise.all([
      getScorecard(c.env.DB, config, equity),
      getGains(c.env.DB, config, positions),
      recentDecisions(c.env.DB, user.id, c.req.query("trades") === "1"),
      getProfile(c.env.DB, user.id),
    ]);
    return c.json({ config, broker, setup_problem: setupProblem, profile, scorecard, gains, decisions });
  });

  app.get("/api/bot/results", async (c) => c.json(await getResults(c.env, c.get("user").id, new Date())));

  app.get("/api/bot/reviews", async (c) => c.json(await getReviews(c.env, c.get("user").id)));

  app.post("/api/bot/start", async (c) => {
    // The page always sends a body, but Start without one means "continue this run".
    const body = await c.req.json<{ new_run?: unknown } | null>().catch(() => null);
    const newRun = body?.new_run === true;
    const result = await startBot(c.env, c.get("user").id, new Date(), newRun).catch((e) => {
      audit(c, "bot_start", { new_run: newRun, ok: false });
      throw e;
    });
    audit(c, "bot_start", { new_run: newRun, ok: result.ok });
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });

  app.post("/api/bot/sell-out", async (c) => {
    const result = await sellOut(c.env, c.get("user").id, new Date());
    audit(c, "bot_sell_out", { ok: result.ok });
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });

  app.post("/api/bot/keep-stocks", async (c) => {
    const result = await keepStocks(c.env, c.get("user").id, new Date());
    audit(c, "bot_keep_stocks", { ok: result.ok });
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });

  app.post("/api/bot/stop", async (c) => {
    audit(c, "bot_stop"); // first, because stopping can end in an error
    await stopBot(c.env, c.get("user").id, new Date());
    return c.json({ ok: true });
  });

  app.notFound(async (c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "Not found" }, 404);
    }
    return c.env.ASSETS.fetch(c.req.raw);
  });

  return app;
}

async function resolveUser(c: Context<AppEnv>): Promise<AuthUser | null> {
  const auth = authFor(c);
  return auth.resolveSession(auth.readCookie(c.req.header("Cookie") ?? null));
}

function authFor(c: Context<AppEnv>): AuthService {
  return new AuthService(c.env, !isLocal(new URL(c.req.url).hostname));
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

export default createApp();
