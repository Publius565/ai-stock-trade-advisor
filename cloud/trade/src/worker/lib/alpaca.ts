import type { BrokerAccount } from "../types";
import {
  PAPER_URL,
  type AssetInfo,
  type Broker,
  type BrokerPosition,
  type OrderRef,
  type PlaceOrderInput,
  type PlaceOrderResult,
  type Quote,
} from "./broker";
import type { CalendarDay, Session } from "./session";

const DATA_URL = "https://data.alpaca.markets";
const TIMEOUT_MS = 10_000;

type AlpacaOrder = {
  id: string;
  status: string;
  filled_qty?: string | null;
  filled_avg_price?: string | null;
};

type AlpacaQuote = { t: string; bp: number; ap: number };

class AlpacaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Alpaca paper account. The trading URL is fixed on purpose: there is no live mode. */
export class AlpacaBroker implements Broker {
  name = "alpaca";

  constructor(
    private apiKey: string,
    private secretKey: string,
    private dataPlan: "basic" | "plus" = "basic",
  ) {}

  async request<T>(url: string, init: RequestInit = {}, timeoutMs = TIMEOUT_MS): Promise<T> {
    const res = await fetch(url, {
      ...init,
      // A redirect is an error here: never send the keys to another address.
      redirect: "manual",
      headers: {
        "APCA-API-KEY-ID": this.apiKey,
        "APCA-API-SECRET-KEY": this.secretKey,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      const detail = (data as { message?: string } | null)?.message;
      throw new AlpacaError(
        res.status,
        `Alpaca ${new URL(url).pathname} ${res.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    return data as T;
  }

  async connect(): Promise<BrokerAccount> {
    return this.getAccount();
  }

  async getAccount(): Promise<BrokerAccount> {
    const a = await this.request<Record<string, string>>(
      `${PAPER_URL}/v2/account`,
    );
    return {
      broker: this.name,
      connected: true,
      account_id: a.id,
      status: a.status,
      buying_power: Number(a.buying_power),
      cash: Number(a.cash),
      portfolio_value: Number(a.portfolio_value),
      equity: Number(a.equity),
    };
  }

  async placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult> {
    const body: Record<string, unknown> = {
      symbol: input.symbol.toUpperCase(),
      // Up to 9 decimals, and never in the 1e-7 form.
      qty: input.quantity.toFixed(9).replace(/\.?0+$/, ""),
      side: input.side,
      type: input.order_type,
      time_in_force: "day",
    };
    if (input.order_type === "limit" && input.limit_price != null) {
      body.limit_price = String(input.limit_price);
    }
    if (input.extended_hours) body.extended_hours = true;
    if (input.client_order_id) body.client_order_id = input.client_order_id;
    try {
      const order = await this.request<AlpacaOrder>(`${PAPER_URL}/v2/orders`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return this.toResult(order);
    } catch (e) {
      // Alpaca answered and said no. Anything else (timeout, 5xx) may still have
      // been accepted, so let the caller keep the order open and look it up later.
      if (e instanceof AlpacaError && [400, 403, 422].includes(e.status)) {
        return {
          broker: this.name,
          broker_order_id: "",
          status: "rejected",
          filled_quantity: 0,
          filled_price: null,
          message: e.message,
        };
      }
      throw e;
    }
  }

  async getOrder(ref: OrderRef): Promise<PlaceOrderResult | null> {
    const url = ref.broker_order_id
      ? `${PAPER_URL}/v2/orders/${encodeURIComponent(ref.broker_order_id)}`
      : `${PAPER_URL}/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(ref.client_order_id ?? "")}`;
    try {
      return this.toResult(await this.request<AlpacaOrder>(url));
    } catch (e) {
      if (e instanceof AlpacaError && e.status === 404) return null;
      throw e;
    }
  }

  async cancelOrder(brokerOrderId: string): Promise<void> {
    try {
      await this.request(
        `${PAPER_URL}/v2/orders/${encodeURIComponent(brokerOrderId)}`,
        { method: "DELETE" },
      );
    } catch (e) {
      // 404/422: already filled or cancelled. The next sync records which.
      if (e instanceof AlpacaError && [404, 422].includes(e.status)) return;
      throw e;
    }
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const rows = await this.request<Array<Record<string, string>>>(
      `${PAPER_URL}/v2/positions`,
    );
    return rows.map((p) => ({
      symbol: p.symbol,
      quantity: Number(p.qty),
      avg_entry_price: Number(p.avg_entry_price),
      current_price: p.current_price == null ? null : Number(p.current_price),
    }));
  }

  private feed(session: Session): string {
    if (session === "overnight") {
      return this.dataPlan === "plus" ? "boats" : "overnight";
    }
    // One exchange's quotes (iex) can be far from the real price. This is all of them, 15 minutes late.
    return this.dataPlan === "plus" ? "sip" : "delayed_sip";
  }

  async getQuotes(
    symbols: string[],
    session: Session,
  ): Promise<Record<string, Quote>> {
    const params = new URLSearchParams({
      symbols: symbols.join(","),
      feed: this.feed(session),
    });
    const data = await this.request<{ quotes: Record<string, AlpacaQuote> }>(
      `${DATA_URL}/v2/stocks/quotes/latest?${params}`,
    );
    const out: Record<string, Quote> = {};
    for (const [symbol, q] of Object.entries(data.quotes ?? {})) {
      // A zero price means there is no active bid or ask.
      if (q.bp > 0 && q.ap >= q.bp) {
        out[symbol] = { bid: q.bp, ask: q.ap, at: Date.parse(q.t) };
      }
    }
    return out;
  }

  /** Latest price and previous close, for the scanner page. */
  async getSnapshots(symbols: string[]) {
    const params = new URLSearchParams({
      symbols: symbols.join(","),
      feed: this.dataPlan === "plus" ? "sip" : "iex",
    });
    return this.request<
      Record<
        string,
        {
          latestTrade?: { p: number };
          dailyBar?: { v: number };
          prevDailyBar?: { c: number };
        } | null
      >
    >(`${DATA_URL}/v2/stocks/snapshots?${params}`);
  }

  async getAsset(symbol: string): Promise<AssetInfo> {
    const a = await this.request<{ tradable: boolean; attributes?: string[] }>(
      `${PAPER_URL}/v2/assets/${encodeURIComponent(symbol)}`,
    );
    const attributes = a.attributes ?? [];
    return {
      tradable: a.tradable,
      overnight_tradable: attributes.includes("overnight_tradable"),
      overnight_halted: attributes.includes("overnight_halted"),
    };
  }

  async getCalendar(start: string, end: string): Promise<CalendarDay[]> {
    const params = new URLSearchParams({ start, end });
    return this.request<CalendarDay[]>(`${PAPER_URL}/v2/calendar?${params}`);
  }

  private toResult(order: AlpacaOrder): PlaceOrderResult {
    return {
      broker: this.name,
      broker_order_id: order.id,
      status: mapStatus(order.status),
      filled_quantity: Number(order.filled_qty ?? 0),
      filled_price:
        order.filled_avg_price == null ? null : Number(order.filled_avg_price),
    };
  }
}

function mapStatus(status: string): PlaceOrderResult["status"] {
  switch (status) {
    case "filled":
      return "filled";
    case "canceled":
    case "expired":
    case "done_for_day": // we only send day orders, so it will not fill any more
    case "replaced":
      return "cancelled";
    case "rejected":
      return "rejected";
    default:
      return "submitted";
  }
}
