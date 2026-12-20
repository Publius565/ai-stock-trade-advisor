import type { Session } from "./session";

export type FillRow = {
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  bid: number | null;
  ask: number | null;
  session: Session;
  at: number;
};

export type Lot = {
  symbol: string;
  quantity: number;
  price: number;
  session: Session;
  /** Half-spread per share charged on the entry. */
  cost: number;
  at: number;
};

export type SessionScore = {
  session: Session;
  round_trips: number;
  wins: number;
  gross_pnl: number;
  cost: number;
  net_pnl: number;
};

const SESSIONS: Session[] = [
  "overnight",
  "pre_market",
  "regular",
  "after_hours",
];

/**
 * Matches sells to the oldest buys (first in, first out). Profit and cost count
 * toward the session the position was OPENED in, so overnight stands on its own.
 * Cost is half the bid-ask spread at decision time, per fill, on top of the price
 * the paper account already filled at.
 */
export function scoreFills(fills: FillRow[], marks: Record<string, number>) {
  const scores = Object.fromEntries(
    SESSIONS.map((session) => [
      session,
      { session, round_trips: 0, wins: 0, gross_pnl: 0, cost: 0, net_pnl: 0 },
    ]),
  ) as Record<Session, SessionScore>;
  const open = new Map<string, Lot[]>();

  for (const f of fills) {
    const cost =
      f.bid != null && f.ask != null ? Math.max(0, f.ask - f.bid) / 2 : 0;
    const lots = open.get(f.symbol) ?? [];
    open.set(f.symbol, lots);
    if (f.side === "buy") {
      lots.push({
        symbol: f.symbol,
        quantity: f.quantity,
        price: f.price,
        session: f.session,
        cost,
        at: f.at,
      });
      continue;
    }
    let left = f.quantity;
    while (left > 0 && lots.length) {
      const lot = lots[0]!;
      const quantity = Math.min(left, lot.quantity);
      const s = scores[lot.session];
      const gross = quantity * (f.price - lot.price);
      const charged = quantity * (cost + lot.cost);
      s.gross_pnl += gross;
      s.cost += charged;
      s.round_trips += 1;
      if (gross - charged > 0) s.wins += 1;
      lot.quantity -= quantity;
      left -= quantity;
      if (lot.quantity <= 0) lots.shift();
    }
  }

  const openLots = [...open.values()].flat();
  for (const lot of openLots) {
    const s = scores[lot.session];
    s.gross_pnl += lot.quantity * ((marks[lot.symbol] ?? lot.price) - lot.price);
    s.cost += lot.quantity * lot.cost;
  }

  const sessions = SESSIONS.map((k) => {
    const s = scores[k];
    return { ...s, net_pnl: s.gross_pnl - s.cost };
  });
  const sum = (key: "round_trips" | "wins" | "gross_pnl" | "cost" | "net_pnl") =>
    sessions.reduce((t, s) => t + s[key], 0);
  return {
    sessions,
    openLots,
    total: {
      round_trips: sum("round_trips"),
      wins: sum("wins"),
      gross_pnl: sum("gross_pnl"),
      cost: sum("cost"),
      net_pnl: sum("net_pnl"),
    },
  };
}

export type Drawdown = { peak_pnl: number; max_drawdown: number };

/** Largest fall from a previous high, in dollars, updated one check at a time. A run starts at zero profit. */
export function nextDrawdown(previous: Drawdown | null, netPnl: number): Drawdown {
  const peak_pnl = Math.max(previous?.peak_pnl ?? 0, netPnl);
  return { peak_pnl, max_drawdown: Math.max(previous?.max_drawdown ?? 0, peak_pnl - netPnl) };
}
