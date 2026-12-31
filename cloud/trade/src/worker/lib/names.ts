import { FUND_NAMES, shortName, type Names } from "../../shared/stocks";
import type { Env } from "../types";
import { brokerName } from "./broker";

/** The name of every stock that has been on a monthly list. The bot buys no others. The newest list counts. */
export async function getNames(env: Env): Promise<Names> {
  const rows = await env.DB.prepare(
    // SQLite takes the name from the row that has the latest month.
    `SELECT symbol, name, MAX(as_of) FROM stock_list_items WHERE broker = ? GROUP BY symbol`,
  )
    .bind(brokerName(env))
    .all<{ symbol: string; name: string }>();
  return { ...Object.fromEntries(rows.results.map((r) => [r.symbol, shortName(r.name)])), ...FUND_NAMES };
}
