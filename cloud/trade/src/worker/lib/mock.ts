import { INVENTED } from "../../shared/stocks";
import type { BrokerAccount } from "../types";
import type {
  AssetInfo,
  Broker,
  BrokerPosition,
  OrderRef,
  PlaceOrderInput,
  PlaceOrderResult,
  Quote,
} from "./broker";
import { newId } from "./crypto";
import {
  addDays,
  classifySession,
  type CalendarDay,
  type Session,
} from "./session";

const START_CASH = 100_000;

/**
 * Simulated broker for running without Alpaca keys. Prices are invented (a smooth
 * wave per symbol), so profits made against it mean nothing.
 */
export class MockBroker implements Broker {
  name = "mock";
  private positions = new Map<
    string,
    { quantity: number; avg_entry_price: number }
  >();

  constructor(
    private now: Date = new Date(),
    private cash = START_CASH,
  ) {}

  /** Replays a past fill so state survives between requests. */
  applyFill(
    symbol: string,
    side: "buy" | "sell",
    quantity: number,
    price: number,
  ): void {
    const held = this.positions.get(symbol);
    if (side === "buy") {
      this.cash -= quantity * price;
      const total = (held?.quantity ?? 0) + quantity;
      const cost =
        (held?.quantity ?? 0) * (held?.avg_entry_price ?? 0) + quantity * price;
      this.positions.set(symbol, {
        quantity: total,
        avg_entry_price: cost / total,
      });
      return;
    }
    this.cash += quantity * price;
    const left = (held?.quantity ?? 0) - quantity;
    if (left <= 0) this.positions.delete(symbol);
    else this.positions.set(symbol, { ...held!, quantity: left });
  }

  async connect(): Promise<BrokerAccount> {
    return this.getAccount();
  }

  async getAccount(): Promise<BrokerAccount> {
    let equity = this.cash;
    for (const [symbol, p] of this.positions) {
      equity += p.quantity * mockMid(symbol, this.now);
    }
    return {
      broker: this.name,
      connected: true,
      account_id: "mock-paper-001",
      status: "ACTIVE",
      buying_power: this.cash,
      cash: this.cash,
      portfolio_value: equity,
      equity,
    };
  }

  async placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult> {
    return this.tryFill(newId("mock"), {
      ...input,
      symbol: input.symbol.toUpperCase(),
      limit_price: input.limit_price ?? null,
    });
  }

  async getOrder(ref: OrderRef): Promise<PlaceOrderResult | null> {
    if (!ref.broker_order_id) return null;
    return this.tryFill(ref.broker_order_id, ref);
  }

  private tryFill(
    id: string,
    o: Pick<OrderRef, "symbol" | "side" | "quantity" | "limit_price">,
  ): PlaceOrderResult {
    const result = (
      status: PlaceOrderResult["status"],
      filled_quantity = 0,
      filled_price: number | null = null,
      message?: string,
    ): PlaceOrderResult => ({
      broker: this.name,
      broker_order_id: id,
      status,
      filled_quantity,
      filled_price,
      message,
    });

    const quote = this.quote(o.symbol);
    const price = o.side === "buy" ? quote.ask : quote.bid;
    if (
      o.limit_price != null &&
      (o.side === "buy" ? o.limit_price < price : o.limit_price > price)
    ) {
      return result("submitted");
    }
    if (o.side === "buy" && price * o.quantity > this.cash) {
      return result("rejected", 0, null, "Insufficient buying power");
    }
    if (
      o.side === "sell" &&
      (this.positions.get(o.symbol)?.quantity ?? 0) < o.quantity
    ) {
      return result("rejected", 0, null, "Insufficient position");
    }
    this.applyFill(o.symbol, o.side, o.quantity, price);
    return result("filled", o.quantity, price);
  }

  async cancelOrder(): Promise<void> {}

  async getPositions(): Promise<BrokerPosition[]> {
    return [...this.positions].map(([symbol, p]) => ({
      symbol,
      ...p,
      current_price: mockMid(symbol, this.now),
    }));
  }

  async getQuotes(symbols: string[]): Promise<Record<string, Quote>> {
    return Object.fromEntries(symbols.map((s) => [s, this.quote(s)]));
  }

  private quote(symbol: string): Quote {
    const { session } = classifySession(this.now, mockCalendar(this.now));
    const mid = mockMid(symbol, this.now);
    const half = (mid * SPREAD[session]) / 2;
    return {
      bid: cents(mid - half),
      ask: cents(mid + half),
      at: this.now.getTime(),
    };
  }

  async getAsset(): Promise<AssetInfo> {
    return { tradable: true, overnight_tradable: true, overnight_halted: false };
  }

  async getCalendar(): Promise<CalendarDay[]> {
    return mockCalendar(this.now);
  }
}

const SPREAD: Record<Session, number> = {
  regular: 0.0002,
  pre_market: 0.0008,
  after_hours: 0.0008,
  overnight: 0.0015,
  closed: 0.0015,
};

/** Every weekday trades; holidays are not simulated. */
function mockCalendar(now: Date): CalendarDay[] {
  const days: CalendarDay[] = [];
  const start = now.toISOString().slice(0, 10);
  for (let i = -2; i <= 2; i++) {
    const date = addDays(start, i);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    days.push({
      date,
      open: "09:30",
      close: "16:00",
      session_open: "0400",
      session_close: "2000",
    });
  }
  return days;
}

/** Invented companies for the monthly list. Their prices drift enough for trends to appear. */
export const MOCK_STOCKS = Array.from({ length: 170 }, (_, i) => {
  const letter = (n: number) => String.fromCharCode(65 + (n % 26));
  const symbol = `Z${letter(Math.floor(i / 26))}${letter(i)}`;
  return { symbol, name: `${INVENTED} ${symbol}`, fractionable: i % 10 !== 0 };
});

/** The invented price at the 4 PM Eastern close, near enough. */
export function mockClose(symbol: string, date: string): number {
  return cents(mockMid(symbol, new Date(`${date}T21:00:00Z`)));
}

function mockMid(symbol: string, now: Date): number {
  let hash = 0;
  for (let i = 0; i < symbol.length; i++) {
    hash = (hash * 31 + symbol.charCodeAt(i)) >>> 0;
  }
  const base = 50 + (hash % 400) + (hash % 100) / 100;
  const hours = now.getTime() / 3_600_000;
  const phase = (hash % 628) / 100;
  const wave =
    0.008 * Math.sin((hours / 5) * 2 * Math.PI + phase) +
    0.003 * Math.sin((hours / 1.3) * 2 * Math.PI + phase * 2);
  const days = hours / 24;
  const drift = 0.3 * Math.sin((days / (250 + (hash % 400))) * 2 * Math.PI + phase * 3);
  return base * (1 + drift) * (1 + wave);
}

function cents(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Rebuilds the simulated account from the orders already stored. */
export async function loadMockBroker(
  db: D1Database,
  userId: string,
  now: Date,
): Promise<MockBroker> {
  const broker = new MockBroker(now);
  const rows = await db
    .prepare(
      `SELECT symbol, side, filled_quantity, filled_price FROM trade_orders
       WHERE user_id = ? AND broker = 'mock' AND filled_quantity > 0
       ORDER BY filled_at, rowid`,
    )
    .bind(userId)
    .all<{
      symbol: string;
      side: "buy" | "sell";
      filled_quantity: number;
      filled_price: number;
    }>();
  for (const r of rows.results) {
    broker.applyFill(r.symbol, r.side, r.filled_quantity, r.filled_price);
  }
  return broker;
}
