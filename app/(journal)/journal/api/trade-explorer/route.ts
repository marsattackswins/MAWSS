import { readFilters } from "@journal/core";
import { accounts, db } from "@journal/db";
import { tradeExplorerPoints } from "@journal/lib/trade-explorer";
import { handler, ok } from "@journal/server/api";
import { getTimeZone } from "@journal/server/settings";
import { queryTrades } from "@journal/server/trades-query";

import { savedEstimates } from "@journal/server/market-data/estimates";

export const GET = handler((request: Request) => {
  const { trades } = queryTrades(readFilters(new URL(request.url).searchParams));
  const timeZone = getTimeZone();
  const currencies = new Map(
    db
      .select({ id: accounts.id, currency: accounts.currency })
      .from(accounts)
      .all()
      .map((account) => [account.id, account.currency]),
  );
  const estimates = savedEstimates(trades);
  return ok({
    points: tradeExplorerPoints(trades, timeZone).map((point) => ({
      ...point,
      mae: estimates.get(point.key)?.estimate.mae ?? null,
      mfe: estimates.get(point.key)?.estimate.mfe ?? null,
    })),
    currencies: [
      ...new Set(
        trades
          .filter((trade) => trade.status !== "open" && trade.closedAt)
          .map((trade) => currencies.get(trade.accountId) ?? "USD"),
      ),
    ],
    timeZone,
  });
});
