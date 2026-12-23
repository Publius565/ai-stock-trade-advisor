import type { OrderSide, OrderType } from "../types";
import type { Broker, BrokerPosition, PlaceOrderResult, Quote } from "./broker";
import { newId } from "./crypto";
import type { Session } from "./session";

/** Grace period before an order the broker has no record of is written off. */
const LOST_ORDER_SECONDS = 120;

export type SubmitInput = {
  userId: string;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  quantity: number;
  limitPrice: number | null;
  session: Session;
  source: "manual" | "bot";
  quote?: Quote;
  /** For a sale: what the broker held just before it. Only for the results page. */
  holding?: Pick<BrokerPosition, "quantity" | "avg_entry_price">;
  now: number; // unix seconds
};

export type SubmittedOrder = {
  id: string;
  status: PlaceOrderResult["status"] | "pending";
  broker: string;
  broker_order_id: string | null;
  filled_price: number | null;
  message?: string;
};

/** Alpaca allows 2 decimals at $1 and above, 4 below. */
export function roundPrice(price: number): number {
  const f = price >= 1 ? 100 : 10_000;
  return Math.round(price * f) / f;
}

const positive = (v: number | null | undefined) => (v != null && Number.isFinite(v) && v > 0 ? v : null);

/** Extended sessions only take limit orders; returns the problem, or null if fine. */
export function orderProblem(
  session: Session,
  orderType: OrderType,
): string | null {
  if (session === "closed") return "The market is closed";
  if (session !== "regular" && orderType !== "limit") {
    return "Only limit orders are accepted outside regular hours";
  }
  return null;
}

/**
 * Stores the order first, then sends it, so a crash or timeout in between leaves a
 * row that syncOrders can look up by client_order_id.
 */
export async function submitOrder(
  db: D1Database,
  broker: Broker,
  o: SubmitInput,
): Promise<SubmittedOrder> {
  const id = newId("ord");
  await db
    .prepare(
      `INSERT INTO trade_orders (
         id, user_id, symbol, side, order_type, quantity, limit_price, status, broker,
         source, session, bid, ask, held_before, cost_before, client_order_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      o.userId,
      o.symbol,
      o.side,
      o.orderType,
      o.quantity,
      o.limitPrice,
      broker.name,
      o.source,
      o.session,
      o.quote?.bid ?? null,
      o.quote?.ask ?? null,
      // A missing or senseless number is stored as unknown. It never holds up the order.
      positive(o.holding?.quantity),
      positive(o.holding?.avg_entry_price),
      id,
      o.now,
      o.now,
    )
    .run();

  try {
    const result = await broker.placeOrder({
      symbol: o.symbol,
      side: o.side,
      order_type: o.orderType,
      quantity: o.quantity,
      limit_price: o.limitPrice,
      extended_hours: o.session !== "regular",
      client_order_id: id,
    });
    await saveResult(db, id, result, o.now).run();
    return { id, ...result };
  } catch (e) {
    const message = `No answer from broker, will check again: ${e instanceof Error ? e.message : String(e)}`;
    await db
      .prepare(`UPDATE trade_orders SET message = ? WHERE id = ?`)
      .bind(message, id)
      .run();
    return {
      id,
      status: "pending",
      broker: broker.name,
      broker_order_id: null,
      filled_price: null,
      message,
    };
  }
}

function saveResult(
  db: D1Database,
  id: string,
  r: PlaceOrderResult,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE trade_orders
       SET status = ?, broker_order_id = ?, filled_price = ?, message = ?,
           filled_at = CASE WHEN ? > filled_quantity THEN ? ELSE filled_at END,
           filled_quantity = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      r.status,
      r.broker_order_id || null,
      r.filled_price,
      r.message ?? null,
      r.filled_quantity,
      now,
      r.filled_quantity,
      now,
      id,
    );
}

type OpenOrderRow = {
  id: string;
  symbol: string;
  side: OrderSide;
  quantity: number;
  limit_price: number | null;
  broker_order_id: string | null;
  client_order_id: string | null;
  source: string;
  created_at: number;
};

/**
 * Refreshes every open order from the broker, and cancels bot orders that have sat
 * unfilled for longer than botMaxAge seconds, set per side. One failing order does not hold up the
 * rest: it stays open, which blocks a second order for its symbol, and is returned
 * as a problem for the caller to show.
 */
export async function syncOrders(
  db: D1Database,
  broker: Broker,
  userId: string,
  now: number,
  botMaxAge: Record<OrderSide, number> = { buy: Infinity, sell: Infinity },
): Promise<string[]> {
  const open = await db
    .prepare(
      `SELECT id, symbol, side, quantity, limit_price, broker_order_id,
              client_order_id, source, created_at
       FROM trade_orders
       WHERE user_id = ? AND broker = ? AND status IN ('pending', 'submitted')
       ORDER BY created_at LIMIT 100`,
    )
    .bind(userId, broker.name)
    .all<OpenOrderRow>();

  const problems: string[] = [];
  const updates: D1PreparedStatement[] = [];
  for (const row of open.results) {
    const age = now - row.created_at;
    try {
      const latest = await broker.getOrder(row);
      if (!latest) {
        if (age < LOST_ORDER_SECONDS) continue;
        updates.push(
          db
            .prepare(
              `UPDATE trade_orders SET status = 'rejected', message = ?, updated_at = ?
               WHERE id = ?`,
            )
            .bind("Broker has no record of this order", now, row.id),
        );
        continue;
      }
      if (
        latest.status === "submitted" &&
        row.source === "bot" &&
        age >= botMaxAge[row.side]
      ) {
        await broker.cancelOrder(latest.broker_order_id);
        // Alpaca confirms cancels asynchronously; the next sync reads the outcome.
        // The simulated broker has no order book, so it is final immediately.
        if (broker.name === "mock") latest.status = "cancelled";
      }
      updates.push(saveResult(db, row.id, latest, now));
    } catch (e) {
      problems.push(`${row.symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (updates.length) await db.batch(updates);
  return problems;
}

/** Replaces stored positions with what the broker reports, and returns them. */
export async function syncPositions(
  db: D1Database,
  broker: Broker,
  userId: string,
  now: number,
): Promise<BrokerPosition[]> {
  const positions = await broker.getPositions();
  await db.batch([
    db.prepare(`DELETE FROM trade_positions WHERE user_id = ?`).bind(userId),
    ...positions.map((p) =>
      db
        .prepare(
          `INSERT INTO trade_positions
             (id, user_id, symbol, quantity, avg_entry_price, current_price, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          newId("pos"),
          userId,
          p.symbol,
          p.quantity,
          p.avg_entry_price,
          p.current_price,
          now,
        ),
    ),
  ]);
  return positions;
}
