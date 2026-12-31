import { useEffect, useState } from "react";
import { shortName } from "../../shared/stocks";
import { api, type ClaudeTrial, type Research } from "../api";
import { Stock, StockText, Symbol } from "../stocks";

const month = (asOf: string) =>
  new Date(`${asOf}-15T12:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
const pct = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(0)}%`;
const billions = (v: number) => `$${(v / 1e9).toLocaleString(undefined, { maximumFractionDigits: v < 1e10 ? 1 : 0 })}B`;
const STRONGEST = 20;

export function ResearchPage() {
  const [data, setData] = useState<Research | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [byStrength, setByStrength] = useState(false);

  useEffect(() => {
    api.getResearch().then(setData, (e: Error) => setError(e.message));
  }, []);

  if (!data) return <p className={error ? "error" : "muted"}>{error ?? "Loading…"}</p>;
  const { list, newest } = data;
  const items = list ? [...list.items].sort((a, b) => (byStrength ? a.momentum_rank - b.momentum_rank : a.rank - b.rank)) : [];

  return (
    <div>
      <h2 className="page-title">Research</h2>
      <p className="page-lead">The 100 US stocks with the most money traded last month. Ranked again every month.</p>
      {data.simulated && <p className="notice">Simulated: these companies and prices are invented.</p>}
      {newest?.status === "failed" && (
        <p className="error" role="alert">The list for {month(newest.as_of)} could not be built, and will be tried again: {newest.error}</p>
      )}
      {newest?.status === "building" && <p className="muted">Building the list for {month(newest.as_of)}…</p>}
      {!list && !newest && <p className="muted">The first list appears within about 15 minutes.</p>}
      <Trial claude={data.claude} />
      {list && (
        <div className="panel">
          <div className="panel-head">
            <h3>{month(list.as_of)}</h3>
            <label className="check">
              <input type="checkbox" checked={byStrength} onChange={(e) => setByStrength(e.target.checked)} />
              Strongest first
            </label>
          </div>
          <p className="muted small">
            Prices as of {list.last_day}. "Past year" leaves out the latest month. "Rising" means above the average price of the last 200 trading days. Funds and stocks with less than a year of prices are left out.
          </p>
          <div className="stat-row">
            <div className="stat"><span className="muted">Stocks</span><strong>{items.length}</strong></div>
            <div className="stat"><span className="muted">Rising</span><strong>{items.filter((x) => x.close > x.average_200).length}</strong></div>
          </div>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr><th>#</th><th>Symbol</th><th>Company</th><th>Traded</th><th>Past year</th><th>Strength</th><th>Trend</th></tr>
              </thead>
              <tbody>
                {items.map((x) => (
                  <tr key={x.symbol}>
                    <td>{x.rank}</td>
                    <td><Symbol symbol={x.symbol} /></td>
                    <td>{shortName(x.name)}</td>
                    <td className="nowrap">{billions(x.dollars_traded)}</td>
                    <td className={x.momentum > 0 ? "gain" : "loss"}>{pct(x.momentum)}</td>
                    <td className="nowrap">{x.momentum_rank <= STRONGEST ? <strong>{x.momentum_rank} of 100</strong> : `${x.momentum_rank} of 100`}</td>
                    <td>{x.close > x.average_200 ? "Rising" : "Falling"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export function Trial({ claude }: { claude: ClaudeTrial }) {
  const { record, forecasts } = claude;
  const signed = (v: number | null) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v)}%`);
  const rows = (list: ClaudeTrial["forecasts"]) =>
    list.map((f) => (
      <tr key={f.symbol}><td><Stock symbol={f.symbol} /></td><td>{f.beat_pct}%</td><td><StockText text={f.reason} /></td></tr>
    ));
  return (
    <div className="panel">
      <h3>Claude's forecasts, on trial</h3>
      <p className="muted small">
        Each Friday Claude says how likely each stock is to do better than the middle of the list over the next week. The app checks a week later. The bot does not use these.
      </p>
      {!claude.enabled && <p className="muted">Off. It starts once a Claude API key is added.</p>}
      {claude.problem && <p className="error" role="alert">Last forecast: {claude.problem}</p>}
      {record.weeks > 0 && (
        <>
          <div className="stat-row">
            <div className="stat"><span className="muted">Right</span><strong>{record.right_pct == null ? "—" : `${record.right_pct}%`}</strong></div>
            <div className="stat"><span className="muted">It expected to be</span><strong>{record.claimed_pct == null ? "—" : `${record.claimed_pct}%`}</strong></div>
            <div className="stat"><span className="muted">Its 20 favourites</span><strong>{signed(record.picks_pct)}</strong></div>
            <div className="stat"><span className="muted">The whole list</span><strong>{signed(record.list_pct)}</strong></div>
          </div>
          <p className="muted small">
            {record.scored} forecasts over {record.weeks} week{record.weeks === 1 ? "" : "s"}, before trading costs. Guessing is right 50% of the time, and a few weeks of luck can look like skill.
          </p>
        </>
      )}
      {claude.enabled && !forecasts.length && <p className="muted">The first forecasts come on Friday evening.</p>}
      {forecasts.length > 0 && (
        <details className="review">
          <summary>Most and least likely, made {claude.made_day}</summary>
          <div className="table-scroll">
            <table className="table">
              <thead><tr><th>Stock</th><th>Chance</th><th>Reason</th></tr></thead>
              <tbody>{rows(forecasts.slice(0, 10))}{rows(forecasts.slice(10).slice(-10))}</tbody>
            </table>
          </div>
        </details>
      )}
      <p className="muted small">{claude.news.stored.toLocaleString()} news items stored, {claude.news.labelled.toLocaleString()} labelled by Cloudflare AI.</p>
    </div>
  );
}
