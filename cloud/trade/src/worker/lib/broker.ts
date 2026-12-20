import type { BrokerAccount, Env, OrderSide, OrderType } from "../types";
import { AlpacaBroker } from "./alpaca";
import { loadMockBroker } from "./mock";
import { ALL_SESSIONS, type CalendarDay, type Session } from "./session";

export type PlaceOrderInput = {
  symbol: string;
  side: OrderSide;
  order_type: OrderType;
  quantity: number;
  limit_price?: number | null;
  extended_hours?: boolean;
  client_order_id?: string;
};

export type PlaceOrderResult = {
  broker: string;
  broker_order_id: string;
  status: "submitted" | "filled" | "cancelled" | "rejected";
  filled_quantity: number;
  filled_price: number | null;
  message?: string;
};

export type OrderRef = {
  broker_order_id: string | null;
  client_order_id: string | null;
  symbol: string;
  side: OrderSide;
  quantity: number;
  limit_price: number | null;
};

export type Quote = { bid: number; ask: number; at: number };

export type AssetInfo = {
  tradable: boolean;
  overnight_tradable: boolean;
  overnight_halted: boolean;
};

export type BrokerPosition = {
  symbol: string;
  quantity: number;
  avg_entry_price: number;
  current_price: number | null;
};

export interface Broker {
  name: string;
  connect(): Promise<BrokerAccount>;
  getAccount(): Promise<BrokerAccount>;
  placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult>;
  /** Latest state of an order, or null if the broker never received it. */
  getOrder(ref: OrderRef): Promise<PlaceOrderResult | null>;
  cancelOrder(brokerOrderId: string): Promise<void>;
  getPositions(): Promise<BrokerPosition[]>;
  /** Symbols without a usable two-sided quote are left out. */
  getQuotes(
    symbols: string[],
    session: Session,
  ): Promise<Record<string, Quote>>;
  getAsset(symbol: string): Promise<AssetInfo>;
  getCalendar(start: string, end: string): Promise<CalendarDay[]>;
}

const PAPER_HOST = "paper-api.alpaca.markets";
export const PAPER_URL = `https://${PAPER_HOST}`;

/** Paper trading only: anything but Alpaca's paper endpoint is refused. */
export function assertPaperOnly(env: Pick<Env, "ALPACA_BASE_URL">): void {
  if (!env.ALPACA_BASE_URL) return;
  let url: URL | null = null;
  try {
    url = new URL(env.ALPACA_BASE_URL);
  } catch {
    /* handled below */
  }
  if (
    url?.protocol !== "https:" ||
    url.host !== PAPER_HOST ||
    url.pathname !== "/"
  ) {
    throw new Error(
      `Refusing to start: ALPACA_BASE_URL must be ${PAPER_URL} (paper trading only)`,
    );
  }
}

/**
 * Which broker the keys select. The simulated broker, whose prices are invented, has to be
 * asked for. Missing keys, or half a pair, are a mistake and stop everything.
 */
export function brokerName(env: Pick<Env, "ALPACA_API_KEY" | "ALPACA_SECRET_KEY" | "ALLOW_SIMULATED">): "alpaca" | "mock" {
  if (!env.ALPACA_API_KEY !== !env.ALPACA_SECRET_KEY) {
    throw new Error("Set both ALPACA_API_KEY and ALPACA_SECRET_KEY, or neither");
  }
  if (env.ALPACA_API_KEY) return "alpaca";
  if (env.ALLOW_SIMULATED !== "true") {
    throw new Error("No Alpaca keys are set. For invented prices on this computer, set ALLOW_SIMULATED=true in .dev.vars");
  }
  return "mock";
}

/**
 * Sessions the bot may trade. Alpaca's free plan has an overnight feed and IEX, and
 * IEX has almost no quotes before 9 AM or after 4 PM. Without a quote the bot cannot
 * sell, so it stays out of those hours. The simulated broker follows the same rule.
 */
export function tradedSessions(env: Pick<Env, "ALPACA_DATA_PLAN">): Session[] {
  return env.ALPACA_DATA_PLAN === "plus" ? ALL_SESSIONS : ["overnight", "regular"];
}

export async function createBroker(
  env: Env,
  userId: string,
  now: Date = new Date(),
): Promise<Broker> {
  assertPaperOnly(env);
  if (brokerName(env) === "alpaca") {
    return new AlpacaBroker(
      env.ALPACA_API_KEY!,
      env.ALPACA_SECRET_KEY!,
      env.ALPACA_DATA_PLAN === "plus" ? "plus" : "basic",
    );
  }
  return loadMockBroker(env.DB, userId, now);
}
