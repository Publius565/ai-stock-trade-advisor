import type { Env } from "../types";
import { AlpacaBroker } from "./alpaca";
import { brokerName } from "./broker";
import { mockClose, MOCK_STOCKS } from "./mock";
import { addDays } from "./session";

export type Stock = { symbol: string; name: string; fractionable: boolean };
export type Close = { date: string; close: number };

/** Past prices and the list of stocks. Reads only; orders go through Broker. */
export interface Market {
  name: string;
  /** Every US-listed stock and fund that can be traded now. */
  getStocks(): Promise<Stock[]>;
  /** Dollars traded per symbol in one calendar month, YYYY-MM. */
  getDollarsTraded(symbols: string[], month: string): Promise<Record<string, number>>;
  /** Daily closes, oldest first, adjusted for splits and, if asked, dividends. */
  getCloses(symbols: string[], from: string, to: string, adjust: "all" | "split"): Promise<Record<string, Close[]>>;
}

const DATA_URL = "https://data.alpaca.markets";
const ASSETS_URL = "https://paper-api.alpaca.markets/v2/assets?asset_class=us_equity&status=active";
/** The free plan allows 200 requests a minute, and the bot shares it. */
const PAUSE_MS = 350;
const SYMBOLS_PER_REQUEST = 200;
const DELAY_MS = 16 * 60_000;

type Bar = { t: string; c: number; v: number; vw?: number };

export class AlpacaMarket implements Market {
  name = "alpaca";
  constructor(
    private broker: AlpacaBroker,
    private pauseMs = PAUSE_MS,
  ) {}

  async getStocks(): Promise<Stock[]> {
    const rows = await this.broker.request<
      Array<{ symbol: string; name?: string; exchange: string; tradable: boolean; fractionable?: boolean }>
    >(ASSETS_URL, {}, 60_000);
    return rows
      .filter((a) => a.tradable && a.exchange !== "OTC" && /^[A-Z]{1,5}(\.[A-Z])?$/.test(a.symbol))
      .map((a) => ({ symbol: a.symbol, name: a.name ?? "", fractionable: a.fractionable === true }));
  }

  async getDollarsTraded(symbols: string[], month: string) {
    const out: Record<string, number> = {};
    const last = addDays(nextMonth(month), -1);
    await this.bars(symbols, { timeframe: "1Month", start: `${month}-01`, adjustment: "split" }, last, (s, bars) => {
      for (const b of bars) out[s] = (out[s] ?? 0) + b.v * (b.vw ?? b.c);
    });
    return out;
  }

  async getCloses(symbols: string[], from: string, to: string, adjust: "all" | "split") {
    const out: Record<string, Close[]> = {};
    await this.bars(symbols, { timeframe: "1Day", start: from, adjustment: adjust }, to, (s, bars) => {
      (out[s] ??= []).push(...bars.map((b) => ({ date: b.t.slice(0, 10), close: b.c })));
    });
    return out;
  }

  private async bars(symbols: string[], query: Record<string, string>, to: string, each: (symbol: string, bars: Bar[]) => void) {
    for (let i = 0; i < symbols.length; i += SYMBOLS_PER_REQUEST) {
      let token: string | null = null;
      do {
        const params = new URLSearchParams({
          ...query,
          symbols: symbols.slice(i, i + SYMBOLS_PER_REQUEST).join(","),
          // All exchanges. Free for anything older than 15 minutes, so never ask for later than that.
          feed: "sip",
          // Bars are stamped midnight in New York, so this ends just before the next one.
          end: new Date(Math.min(Date.now() - DELAY_MS, Date.parse(`${addDays(to, 1)}T03:59:59Z`))).toISOString(),
          limit: "10000",
          ...(token ? { page_token: token } : {}),
        });
        const page: { bars?: Record<string, Bar[]>; next_page_token?: string | null } = await this.broker.request(
          `${DATA_URL}/v2/stocks/bars?${params}`,
          {},
          30_000,
        );
        for (const [symbol, bars] of Object.entries(page.bars ?? {})) each(symbol, bars);
        token = page.next_page_token ?? null;
        if (this.pauseMs) await new Promise((r) => setTimeout(r, this.pauseMs));
      } while (token);
    }
  }
}

/** Invented stocks and prices, matching the simulated broker's. */
export class MockMarket implements Market {
  name = "mock";
  async getStocks() {
    return MOCK_STOCKS;
  }
  async getDollarsTraded(symbols: string[]) {
    return Object.fromEntries(symbols.map((s) => [s, mockClose(s, "2026-01-02") * 1e6]));
  }
  async getCloses(symbols: string[], from: string, to: string) {
    const days: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (![0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) days.push(d);
    }
    return Object.fromEntries(symbols.map((s) => [s, days.map((date) => ({ date, close: mockClose(s, date) }))]));
  }
}

export function createMarket(env: Env): Market {
  if (brokerName(env) === "mock") return new MockMarket();
  return new AlpacaMarket(new AlpacaBroker(env.ALPACA_API_KEY!, env.ALPACA_SECRET_KEY!));
}

export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}
