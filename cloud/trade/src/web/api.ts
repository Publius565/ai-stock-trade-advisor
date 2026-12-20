export type AuthUser = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  permissions: Record<string, boolean | undefined>;
};

export type SessionScore = {
  session: string;
  round_trips: number;
  wins: number;
  gross_pnl: number;
  cost: number;
  net_pnl: number;
};

export type BotStatus = {
  broker: string;
  /** Sessions the bot trades; the free data plan leaves two out. */
  traded_sessions: string[];
  config: {
    enabled: number;
    symbols: string[];
    max_position_usd: number;
    max_open_positions: number;
    max_orders_per_day: number;
    pass_mark_pct: number | null;
    last_tick_at: number | null;
    last_session: string | null;
    last_error: string | null;
  };
  scorecard: {
    started_at: number;
    /** The run has reached its planned six weeks: the bot sells up and turns itself off. */
    complete: boolean;
    capital: number;
    open_positions: number;
    total: Omit<SessionScore, "session">;
    net_pct: number;
    benchmark_pct: number | null;
    max_drawdown: number;
    sessions: SessionScore[];
    /** Null means the run has to beat holding SPY. */
    pass_mark_pct: number | null;
    passing: boolean | null;
  } | null;
  decisions: Array<{
    decided_at: number;
    session: string;
    symbol: string;
    action: string;
    reason: string;
    bid: number | null;
    ask: number | null;
  }>;
};

export type Research = {
  simulated: boolean;
  newest: { as_of: string; status: "building" | "ready" | "failed"; error: string | null } | null;
  list: {
    as_of: string;
    last_day: string;
    items: Array<{
      rank: number;
      symbol: string;
      name: string;
      dollars_traded: number;
      close: number;
      average_200: number;
      momentum: number;
      momentum_rank: number;
    }>;
  } | null;
};

export type BotReviews = {
  enabled: boolean;
  email_enabled: boolean;
  spent_usd: number;
  cap_usd: number;
  problem: string | null;
  reviews: Array<{
    id: string;
    trade_date: string;
    simulated: boolean;
    emailed: boolean;
    figures: { checks: number; buys: number; sells: number; net_change: number; run_net: number };
    review: { headline: string; what_it_did: string[]; why_it_held_back: string[]; anything_odd: string[] };
  }>;
};

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || res.statusText);
  }
  return data;
}

export const api = {
  async login(email: string, password: string) {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ email, password }),
    });
    return parseJson<{ user: AuthUser }>(res);
  },
  async logout() {
    const res = await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async me() {
    const res = await fetch("/api/auth/me", { credentials: "include" });
    return parseJson<{ user: AuthUser }>(res);
  },
  async getProfile() {
    const res = await fetch("/api/profile", { credentials: "include" });
    return parseJson<{ profile: Record<string, unknown> }>(res);
  },
  async putProfile(profile: Record<string, unknown>) {
    const res = await fetch("/api/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(profile),
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async getWatchlists() {
    const res = await fetch("/api/watchlists", { credentials: "include" });
    return parseJson<{ watchlists: Array<Record<string, unknown>> }>(res);
  },
  async addSymbol(watchlistId: string, symbol: string) {
    const res = await fetch(`/api/watchlists/${watchlistId}/symbols`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ symbol }),
    });
    return parseJson<{ id: string }>(res);
  },
  async removeSymbol(watchlistId: string, symbol: string) {
    const res = await fetch(
      `/api/watchlists/${watchlistId}/symbols/${encodeURIComponent(symbol)}`,
      { method: "DELETE", credentials: "include" },
    );
    return parseJson<{ ok: boolean }>(res);
  },
  async scanMovers() {
    const res = await fetch("/api/scanner/movers", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{
      source: string;
      movers: Array<{
        symbol: string;
        change_pct: number;
        price: number;
        volume: number;
        overnight_tradable: boolean | null;
      }>;
    }>(res);
  },
  async connectBroker() {
    const res = await fetch("/api/broker/connect", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{ account: Record<string, unknown> }>(res);
  },
  async getAccount() {
    const res = await fetch("/api/broker/account", { credentials: "include" });
    return parseJson<{ account: Record<string, unknown> }>(res);
  },
  async getOrders() {
    const res = await fetch("/api/orders", { credentials: "include" });
    return parseJson<{ orders: Array<Record<string, unknown>> }>(res);
  },
  async placeOrder(body: {
    symbol: string;
    side: "buy" | "sell";
    quantity: number;
    order_type?: "market" | "limit";
    limit_price?: number;
  }) {
    const res = await fetch("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
    return parseJson<{ order: Record<string, unknown> }>(res);
  },
  async getPositions() {
    const res = await fetch("/api/positions", { credentials: "include" });
    return parseJson<{
      positions: Array<Record<string, unknown>>;
      source: string;
    }>(res);
  },
  async getQuote(symbol: string) {
    const res = await fetch(`/api/quote/${encodeURIComponent(symbol)}`, {
      credentials: "include",
    });
    return parseJson<{
      session: string;
      quote: { bid: number; ask: number; at: number } | null;
    }>(res);
  },
  async getBot(tradesOnly: boolean) {
    const res = await fetch(`/api/bot/status${tradesOnly ? "?trades=1" : ""}`, {
      credentials: "include",
    });
    return parseJson<BotStatus>(res);
  },
  async getResearch() {
    const res = await fetch("/api/research", { credentials: "include" });
    return parseJson<Research>(res);
  },
  async getReviews() {
    const res = await fetch("/api/bot/reviews", { credentials: "include" });
    return parseJson<BotReviews>(res);
  },
  async saveBotSettings(settings: Record<string, unknown>) {
    const res = await fetch("/api/bot/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(settings),
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async startBot(newRun: boolean) {
    const res = await fetch("/api/bot/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ new_run: newRun }),
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async stopBot() {
    const res = await fetch("/api/bot/stop", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{ ok: boolean }>(res);
  },
};
