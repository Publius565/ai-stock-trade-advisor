import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from "react";
import { findStocks, FUND_NAMES, stockPage, type Names } from "../shared/stocks";
import { api } from "./api";

export const NamesContext = createContext<Names>(FUND_NAMES);

/** Loads the company names once for all pages. Without them, tables still link the symbols, and texts stay as they are. */
export function NamesProvider({ children }: { children: ReactNode }) {
  const [names, setNames] = useState<Names>(FUND_NAMES);
  useEffect(() => {
    api.getNames().then((r) => setNames(r.names), () => undefined);
  }, []);
  return <NamesContext value={names}>{children}</NamesContext>;
}

/** A stock's symbol, linked to a page about the company. */
export function Symbol({ symbol }: { symbol: string }) {
  const name = useContext(NamesContext)[symbol];
  const page = stockPage(symbol, name);
  if (!page) return <>{symbol}</>;
  return (
    <a className="symbol" href={page} target="_blank" rel="noopener noreferrer" title={name && `${name}, on Stock Analysis`}>
      {symbol}
    </a>
  );
}

/** For table cells: the linked symbol with the company's name under it. */
export function Stock({ symbol }: { symbol: string }) {
  const name = useContext(NamesContext)[symbol];
  return (
    <>
      <Symbol symbol={symbol} />
      {name && <span className="company">{name}</span>}
    </>
  );
}

/** Text from Claude or a log, with the symbols in it linked and named. */
export function StockText({ text }: { text: string }) {
  const names = useContext(NamesContext);
  return findStocks(text, names).map((part, i) =>
    typeof part === "string" ? part : (
      <Fragment key={i}>
        <Symbol symbol={part.symbol} />
        {part.name && <span className="muted"> {part.name}</span>}
      </Fragment>
    ),
  );
}
