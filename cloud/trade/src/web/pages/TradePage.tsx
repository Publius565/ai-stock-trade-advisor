import { FormEvent, useEffect, useState } from "react";
import { api } from "../api";
import { Stock } from "../stocks";

export function TradePage() {
  const [account, setAccount] = useState<Record<string, unknown> | null>(null);
  const [orders, setOrders] = useState<Array<Record<string, unknown>>>([]);
  const [symbol, setSymbol] = useState("AAPL");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [quantity, setQuantity] = useState(1);
  const [orderType, setOrderType] = useState<"limit" | "market">("limit");
  const [limitPrice, setLimitPrice] = useState("");
  const [quoteNote, setQuoteNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = async () => {
    const [acct, ord] = await Promise.all([api.connectBroker(), api.getOrders()]);
    setAccount(acct.account);
    setOrders(ord.orders);
  };

  useEffect(() => {
    void refresh().catch((e) => setError(e.message));
  }, []);

  const loadQuote = async () => {
    setError(null);
    try {
      const { quote, session } = await api.getQuote(symbol);
      if (!quote) {
        setQuoteNote(`No live quote for ${symbol} right now (${session.replace("_", "-")}).`);
        return;
      }
      setLimitPrice(String(side === "buy" ? quote.ask : quote.bid));
      setQuoteNote(
        `Bid ${quote.bid} / ask ${quote.ask} at ${new Date(quote.at).toLocaleTimeString()} (${session.replace("_", "-")})`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Quote failed");
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setMessage(null);
    try {
      const { order } = await api.placeOrder({
        symbol,
        side,
        quantity,
        order_type: orderType,
        ...(orderType === "limit" ? { limit_price: Number(limitPrice) } : {}),
      });
      setMessage(
        `Order ${String(order.status)} @ ${order.filled_price ?? "n/a"} (${String(order.broker)})`,
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Order failed");
    }
  };

  return (
    <div>
      <h2 className="page-title">Paper trade</h2>
      <p className="page-lead">
        Orders go to your Alpaca paper account, or to the simulated broker when no keys are set. Outside regular hours, only limit orders are accepted.
      </p>
      {account && (
        <div className="panel stat-row">
          <div className="stat">
            <span className="muted">Broker</span>
            <strong>{String(account.broker)}</strong>
          </div>
          <div className="stat">
            <span className="muted">Buying power</span>
            <strong>
              $
              {Number(account.buying_power ?? 0).toLocaleString(undefined, {
                maximumFractionDigits: 0,
              })}
            </strong>
          </div>
          <div className="stat">
            <span className="muted">Equity</span>
            <strong>
              $
              {Number(account.equity ?? 0).toLocaleString(undefined, {
                maximumFractionDigits: 0,
              })}
            </strong>
          </div>
        </div>
      )}
      <form className="panel" onSubmit={(e) => void submit(e)}>
        <div className="grid-2">
          <div>
            <label htmlFor="symbol">Symbol</label>
            <input
              id="symbol"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
            />
          </div>
          <div>
            <label htmlFor="side">Side</label>
            <select
              id="side"
              value={side}
              onChange={(e) => setSide(e.target.value as "buy" | "sell")}
            >
              <option value="buy">Buy</option>
              <option value="sell">Sell</option>
            </select>
          </div>
        </div>
        <label htmlFor="qty">Quantity</label>
        <input
          id="qty"
          type="number"
          min={1}
          step={1}
          value={quantity}
          onChange={(e) => setQuantity(Number(e.target.value))}
        />
        <div className="grid-2">
          <div>
            <label htmlFor="order-type">Order type</label>
            <select
              id="order-type"
              value={orderType}
              onChange={(e) => setOrderType(e.target.value as "limit" | "market")}
            >
              <option value="limit">Limit</option>
              <option value="market">Market (regular hours only)</option>
            </select>
          </div>
          {orderType === "limit" && (
            <div>
              <label htmlFor="limit">Limit price</label>
              <input
                id="limit"
                type="number"
                min="0"
                step="any"
                required
                value={limitPrice}
                onChange={(e) => setLimitPrice(e.target.value)}
              />
            </div>
          )}
        </div>
        {quoteNote && <p className="muted">{quoteNote}</p>}
        {error && <p className="error">{error}</p>}
        {message && <p className="muted">{message}</p>}
        <div className="actions">
          <button type="submit">Submit {orderType} order</button>
          <button type="button" className="secondary" onClick={() => void loadQuote()}>
            Get quote
          </button>
        </div>
      </form>
      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Recent orders</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Stock</th>
              <th>Side</th>
              <th>Qty</th>
              <th>Status</th>
              <th>Fill</th>
              <th>Session</th>
              <th>Placed by</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={String(o.id)}>
                <td><Stock symbol={String(o.symbol)} /></td>
                <td>{String(o.side)}</td>
                <td>{String(o.quantity)}</td>
                <td>{String(o.status)}</td>
                <td>
                  {o.filled_price != null
                    ? `$${Number(o.filled_price).toFixed(2)}`
                    : "—"}
                </td>
                <td>{String(o.session ?? "—").replace("_", "-")}</td>
                <td>{o.source === "bot" ? "Bot" : "You"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
