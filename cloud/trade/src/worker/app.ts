import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { Context } from "hono";
import type { AuthUser, Env, TradeProfile } from "./types";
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
import { assertPaperOnly, brokerName, createBroker } from "./lib/broker";
import { newId } from "./lib/crypto";
import {
  orderProblem,
  roundPrice,
  submitOrder,
  syncOrders,
  syncPositions,
} from "./lib/orders";
import { getReviews } from "./lib/review";
import { getForecasts } from "./lib/forecast";
import { getResearch } from "./lib/stocklist";
import { fetchMovers } from "./lib/scanner";

type Variables = { user: AuthUser };
type AppEnv = { Bindings: Env; Variables: Variables };

export function createApp() {
  const app = new Hono<AppEnv>();

  // Pages and assets get their headers from src/web/public/_headers.
  app.use(
    "/api/*",
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      strictTransportSecurity: "max-age=15552000",
    }),
    async (c, next) => {
      await next();
      c.header("Cache-Control", "no-store");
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

  app.onError((e, c) => {
    console.error(JSON.stringify({ event: "api_error", path: c.req.path, message: e.message }));
    // Details only for someone signed in; anyone else could be probing.
    return c.json({ error: c.get("user") ? e.message : "Something went wrong" }, 500);
  });

  app.get("/api/health", (c) =>
    c.json({ ok: true, app: "trade-advisor" }),
  );

  app.post("/api/auth/login", async (c) => {
    const body = await c.req.json<{ email?: string; password?: string }>();
    if (!body.email || !body.password) {
      return c.json({ error: "email and password required" }, 400);
    }
    if (c.env.LOGIN_LIMITER) {
      const { success } = await c.env.LOGIN_LIMITER.limit({
        key: c.req.header("CF-Connecting-IP") ?? "local",
      });
      if (!success) {
        return c.json({ error: "Too many attempts. Try again in a minute." }, 429);
      }
    }
    const auth = new AuthService(c.env);
    const result = await auth.login(body.email, body.password);
    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }
    const host = new URL(c.req.url).hostname;
    const secure = host !== "localhost" && host !== "127.0.0.1";
    const cookie = [
      `trade_session=${result.token}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${result.maxAge}`,
      ...(secure ? ["Secure"] : []),
    ].join("; ");
    c.header("Set-Cookie", cookie);
    return c.json({ user: result.user });
  });

  app.post("/api/auth/logout", async (c) => {
    const auth = new AuthService(c.env);
    const token = auth.readCookie(c.req.header("Cookie") ?? null);
    await auth.logout(token);
    c.header(
      "Set-Cookie",
      "trade_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    );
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
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    c.set("user", user);
    return next();
  });

  app.get("/api/profile", async (c) => c.json({ profile: await getProfile(c.env.DB, c.get("user").id) }));

  app.put("/api/profile", async (c) => {
    const user = c.get("user");
    const body = await c.req.json<Partial<TradeProfile>>();
    const risk = body.risk_tolerance ?? "moderate";
    if (!["conservative", "moderate", "aggressive"].includes(risk)) {
      return c.json({ error: "invalid risk_tolerance" }, 400);
    }
    const maxPosition = body.max_position_pct ?? 0.1;
    if (!(typeof maxPosition === "number" && maxPosition >= 0.01 && maxPosition <= 1)) {
      return c.json({ error: "The most in one stock must be 1% to 100%" }, 400);
    }
    const portfolio = body.portfolio_value ?? 100000;
    if (!(typeof portfolio === "number" && portfolio >= 1000 && portfolio <= 1_000_000)) {
      return c.json({ error: "The amount to invest must be $1,000 to $1,000,000" }, 400);
    }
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
        body.investment_goals ?? null,
        maxPosition,
        body.stop_loss_pct ?? 0.05,
        body.take_profit_pct ?? 0.15,
        portfolio,
      )
      .run();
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
    const body = await c.req.json<{ name?: string; description?: string }>();
    if (!body.name?.trim()) return c.json({ error: "name required" }, 400);
    const id = newId("wl");
    await c.env.DB.prepare(
      `INSERT INTO trade_watchlists (id, user_id, name, description, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, unixepoch(), unixepoch())`,
    )
      .bind(id, user.id, body.name.trim(), body.description ?? null)
      .run();
    return c.json({ id }, 201);
  });

  app.post("/api/watchlists/:id/symbols", async (c) => {
    const user = c.get("user");
    const watchlistId = c.req.param("id");
    const body = await c.req.json<{ symbol?: string; notes?: string }>();
    if (!body.symbol?.trim()) return c.json({ error: "symbol required" }, 400);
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
          body.symbol.trim().toUpperCase(),
          body.notes ?? null,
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
    const symbol = c.req.param("symbol").toUpperCase();
    const broker = await createBroker(c.env, c.get("user").id, now);
    const { session } = await currentSession(broker, now);
    const quote = (await broker.getQuotes([symbol], session))[symbol] ?? null;
    return c.json({ symbol, session, quote, source: broker.name });
  });

  app.get("/api/orders", async (c) => {
    const user = c.get("user");
    const broker = await createBroker(c.env, user.id);
    let warning: string | undefined;
    try {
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
    if (!requirePermission(user, "paper_trade")) {
      return c.json({ error: "Missing permission: paper_trade" }, 403);
    }
    const body = await c.req.json<{
      symbol?: string;
      side?: "buy" | "sell";
      order_type?: "market" | "limit";
      quantity?: number;
      limit_price?: number;
    }>();
    const symbol = body.symbol?.trim().toUpperCase();
    if (!symbol || !body.side || !Number.isInteger(body.quantity) || body.quantity! <= 0) {
      return c.json(
        { error: "symbol, side, and a whole positive quantity required" },
        400,
      );
    }
    if (!["buy", "sell"].includes(body.side)) {
      return c.json({ error: "side must be buy or sell" }, 400);
    }
    const orderType = body.order_type || "market";
    if (!["market", "limit"].includes(orderType)) {
      return c.json({ error: "order_type must be market or limit" }, 400);
    }
    if (
      orderType === "limit" &&
      (typeof body.limit_price !== "number" || !(body.limit_price > 0))
    ) {
      return c.json({ error: "limit_price required for limit orders" }, 400);
    }

    const now = new Date();
    const broker = await createBroker(c.env, user.id, now);
    const { session } = await currentSession(broker, now);
    const problem = orderProblem(session, orderType);
    if (problem) return c.json({ error: problem }, 400);

    const order = await submitOrder(c.env.DB, broker, {
      userId: user.id,
      symbol,
      side: body.side,
      orderType,
      quantity: body.quantity!,
      limitPrice: orderType === "limit" ? roundPrice(body.limit_price!) : null,
      session,
      source: "manual",
      now: unixNow(),
    });
    if (order.status === "rejected") {
      return c.json({ error: order.message ?? "Order rejected", order }, 400);
    }
    return c.json({ order }, 201);
  });

  app.get("/api/positions", async (c) => {
    const user = c.get("user");
    const broker = await createBroker(c.env, user.id);
    let source = broker.name;
    try {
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

  app.use("/api/bot/*", async (c, next) => {
    if (!requirePermission(c.get("user"), "paper_trade")) {
      return c.json({ error: "Missing permission: paper_trade" }, 403);
    }
    return next();
  });

  app.get("/api/bot/status", async (c) => {
    const user = c.get("user");
    const config = await getConfig(c.env.DB, user.id);
    const broker = brokerName(c.env);
    // The live value is a bonus: without it the page shows the last close.
    let equity: number | null = null;
    if (config.run_capital != null && config.run_broker === broker && !(await hasEnded(c.env.DB, config))) {
      equity = await createBroker(c.env, user.id)
        .then((b) => b.getAccount())
        .then((a) => a.equity ?? null, () => null);
    }
    const [scorecard, decisions, profile] = await Promise.all([
      getScorecard(c.env.DB, config, equity),
      recentDecisions(c.env.DB, user.id, c.req.query("trades") === "1"),
      getProfile(c.env.DB, user.id),
    ]);
    return c.json({ config, broker, profile, scorecard, decisions });
  });

  app.get("/api/bot/reviews", async (c) => c.json(await getReviews(c.env, c.get("user").id)));

  app.post("/api/bot/start", async (c) => {
    const body = await c.req.json<{ new_run?: boolean }>().catch(() => ({ new_run: false }));
    const result = await startBot(c.env, c.get("user").id, new Date(), body.new_run === true);
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });

  app.post("/api/bot/sell-out", async (c) => {
    const result = await sellOut(c.env, c.get("user").id, new Date());
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });

  app.post("/api/bot/keep-stocks", async (c) => {
    const result = await keepStocks(c.env, c.get("user").id, new Date());
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });

  app.post("/api/bot/stop", async (c) => {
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
  const auth = new AuthService(c.env);
  const token = auth.readCookie(c.req.header("Cookie") ?? null);
  return auth.resolveSession(token);
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

export default createApp();
