import { readFilters } from "@journal/core";
import { accounts, db } from "@journal/db";
import { performanceTrends } from "@journal/lib/performance-trends";
import { handler, ok } from "@journal/server/api";
import { getTimeZone } from "@journal/server/settings";
import { queryTrades } from "@journal/server/trades-query";

export const GET = handler((request: Request) => {
  const { trades } = queryTrades(readFilters(new URL(request.url).searchParams));
  const currencies = new Map(
    db
      .select({ id: accounts.id, currency: accounts.currency })
      .from(accounts)
      .all()
      .map((account) => [account.id, account.currency]),
  );
  return ok({
    trends: performanceTrends(trades),
    currencies: [
      ...new Set(
        trades
          .filter((trade) => trade.status !== "open" && trade.closedAt)
          .map((trade) => currencies.get(trade.accountId) ?? "USD"),
      ),
    ],
    timeZone: getTimeZone(),
  });
});
