import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, type Results } from "../api";
import { useAuth } from "../auth";
import { Donut, ReturnLines } from "../charts";
import { day, pct, signedUsd, tone, usd } from "../format";
import { heldNow, PERIODS, summarize, type Group, type Period, type Tally } from "../results";
import { Stock, Symbol } from "../stocks";

const ROWS = 15;
const UNITS = { day: "Day", week: "Week of", month: "Month" };

export function DashboardPage() {
  const { user } = useAuth();
  const allowed = Boolean(user?.permissions.paper_trade);
  const [data, setData] = useState<Results | { run: null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!allowed) return;
    const load = () => {
      if (document.hidden) return;
      api.getResults().then(
        (r) => {
          setData(r);
          setError(null);
        },
        (e: Error) => setError(e.message),
      );
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => document.removeEventListener("visibilitychange", load);
  }, [allowed]);

  return (
    <div>
      <h2 className="page-title">Results</h2>
      <p className="page-lead">What the bot got right and wrong on paper money.</p>
      {error && <p className="error" role="alert">Results could not load: {error}</p>}
      {!allowed && <p className="muted">Your account does not have paper trading turned on.</p>}
      {allowed && !data && !error && <p className="muted">Loading…</p>}
      {data && !data.run && (
        <div className="panel">
          <p className="muted">No results yet. They start after the first close of a run. Start one on the <Link to="/bot"><u>Bot page</u></Link>.</p>
        </div>
      )}
      {data?.run && <RunResults data={data} />}
    </div>
  );
}

export function RunResults({ data }: { data: Results }) {
  const [period, setPeriod] = useState<Period>("month");
  const s = useMemo(() => summarize(data, period), [data, period]);
  const held = useMemo(() => data.holdings && heldNow(data.holdings), [data]);
  const unpriced = (data.holdings?.length ?? 0) - (held?.rows.length ?? 0);
  const ahead = s.run_pct != null && s.spy_pct != null ? s.run_pct - s.spy_pct : null;

  return (
    <>
      {data.run.simulated && (
        <p className="notice">Simulated broker: prices are invented, so these results mean nothing.</p>
      )}
      <div className="periods" role="group" aria-label="Time period">
        {PERIODS.map((p) => (
          <button key={p.key} type="button" className="secondary" aria-pressed={p.key === period} onClick={() => setPeriod(p.key)}>
            {p.name}
          </button>
        ))}
      </div>
      <p className="muted small">
        Run started {day(data.run.started_day, { month: "short", day: "numeric", year: "numeric" })} with ${data.run.capital.toLocaleString()}.
        {s.newest_close && ` Latest close: ${day(s.newest_close)}.`} Dividends are not counted.
      </p>

      <div className="panel">
        <div className="stat-row">
          <Stat label="Change in value" value={s.profit == null ? "—" : signedUsd(s.profit)} tone={tone(s.profit)} />
          <Stat label="Return" value={pct(s.run_pct)} tone={tone(s.run_pct)} />
          <Stat
            label={ahead != null && ahead < 0 ? "Behind SPY by" : "Ahead of SPY by"}
            value={ahead == null ? "—" : `${Math.abs(ahead).toFixed(2)} points`}
            tone={tone(ahead)}
          />
        </div>
        <p className="muted small">The change in value counts stocks still held as well as sales, so not all of it is realized profit.</p>
      </div>

      <div className="panel">
        <h3>Return over time</h3>
        {s.points.length > 1 ? <ReturnLines points={s.points} /> : <p className="muted">No closes in this period yet. The line starts after the first one.</p>}
      </div>

      <div className="donuts">
        <Donut
          title="Days" tally={s.days} good="Up" bad="Down" empty="No closes in this period."
          note={s.beat_spy.of ? `Beat SPY on ${s.beat_spy.days} of ${s.beat_spy.of} days.` : undefined}
        />
        <Donut
          title="Closed trades" tally={s.trade_tally} good="Won" bad="Lost" even="Broke even" empty="Nothing sold in this period."
          note={s.trades.length ? `Realized profit in this period: ${signedUsd(s.trade_profit)}${data.sales_left_out ? ", without the sales left out below" : ""}. A few big losses can outweigh many wins.` : undefined}
        />
        <Donut
          title="Stocks held now" tally={held?.tally ?? { good: 0, bad: 0, even: 0 }} good="Up" bad="Down" even="At cost"
          empty={held ? "Nothing held." : "The broker could not be reached."} note={held?.rows.length ? `Unrealized gain: ${signedUsd(held.profit)} against what was paid, whatever the period.${unpriced ? ` ${unpriced} without a price left out.` : ""}` : undefined}
        />
        <Donut title="Claude's forecasts" tally={s.forecasts} good="Right" bad="Wrong" empty="None checked in this period." note={s.forecasts.good + s.forecasts.bad ? "On trial. The bot does not use them." : undefined} />
      </div>

      <div className="panel">
        <h3>By {s.unit}</h3>
        <Groups groups={s.groups} unit={s.unit} />
      </div>

      <div className="panel">
        <h3>Closed trades</h3>
        {data.sales_left_out > 0 && (
          <p className="muted small">
            {data.sales_left_out} {data.sales_left_out === 1 ? "sale" : "sales"} in this run left out, because what was paid is not known.
          </p>
        )}
        <Trades
          empty="Nothing sold in this period."
          columns={["Stock", "Sold on", "Shares", "Paid", "Sold at"]}
          rows={s.trades.map((t) => ({
            key: `${t.day} ${t.symbol}`, cells: [<Stock symbol={t.symbol} />, day(t.day), shares(t.quantity), usd(t.paid), usd(t.sold)], profit: t.profit, cost: t.paid * t.quantity,
          }))}
        />
      </div>

      {held && (
        <div className="panel">
          <h3>Stocks held now</h3>
          <Trades
            empty="Nothing held."
            columns={["Stock", "Shares", "Paid", "Now"]}
            rows={held.rows.map((h) => ({
              key: h.symbol, cells: [<Stock symbol={h.symbol} />, shares(h.quantity), usd(h.paid), usd(h.price)], profit: h.profit, cost: h.paid * h.quantity,
            }))}
          />
        </div>
      )}
    </>
  );
}

const shares = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });
const record = (t: Tally) => (t.good + t.bad + t.even === 0 ? "—" : `${t.good} / ${t.bad}`);

function Groups({ groups, unit }: { groups: Group[]; unit: "day" | "week" | "month" }) {
  const name = (key: string) =>
    unit === "month" ? day(`${key}-15`, { month: "long", year: "numeric" }) : day(key, unit === "day" ? { weekday: "short", month: "short", day: "numeric" } : undefined);
  if (!groups.length) return <p className="muted">Nothing in this period yet.</p>;
  return (
    <div className="table-scroll">
      <table className="table numeric">
        <thead>
          <tr>
            <th>{UNITS[unit]}</th><th>Change in value</th><th>Return</th><th><Symbol symbol="SPY" /></th>
            {unit !== "day" && <th>Days up / down</th>}
            <th>Trades won / lost</th><th>Forecasts right / wrong</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.key}>
              <td className="nowrap">{name(g.key)}</td>
              <td className={tone(g.profit)}>{g.profit == null ? "—" : signedUsd(g.profit)}</td>
              <td className={tone(g.run_pct)}>{pct(g.run_pct)}</td>
              <td>{pct(g.spy_pct)}</td>
              {unit !== "day" && <td>{record(g.days)}</td>}
              <td>{record(g.trades)}</td>
              <td>{record(g.forecasts)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type Row = { key: string; cells: ReactNode[]; profit: number; cost: number };

function Trades({ columns, rows, empty }: { columns: string[]; rows: Row[]; empty: string }) {
  const [all, setAll] = useState(false);
  if (!rows.length) return <p className="muted">{empty}</p>;
  return (
    <>
      <div className="table-scroll">
        <table className="table numeric">
          <thead>
            <tr>{columns.map((c) => <th key={c}>{c}</th>)}<th>Result</th><th>%</th></tr>
          </thead>
          <tbody>
            {(all ? rows : rows.slice(0, ROWS)).map((r) => (
              <tr key={r.key}>
                {r.cells.map((c, i) => <td key={columns[i]} className="nowrap">{c}</td>)}
                <td className={tone(r.profit)}>{signedUsd(r.profit)}</td>
                <td className={tone(r.profit)}>{pct((r.profit / r.cost) * 100)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > ROWS && (
        <button type="button" className="secondary more" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="stat">
      <span className="muted">{label}</span>
      <strong className={tone}>{value}</strong>
    </div>
  );
}
