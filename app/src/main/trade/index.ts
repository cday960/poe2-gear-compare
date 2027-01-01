import { app, session } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { CurrencyIcons } from "../currency-icons";
import { log } from "../log";
import { paths } from "../paths";
import { TradeClient } from "./client";
import { UpgradeFinder, type FinderBridge } from "./finder";
import { PriceChecker, type PriceBridge } from "./pricer";
import { RateLimiter } from "./rate-limiter";
import { Rates } from "./rates";

const SITE = "https://www.pathofexile.com";
const FILES = "https://web.poecdn.com";
const PICTURES = "https://cdn.poe2db.tw";
const USER_AGENT = "item-compare-overlay/1.0";

/** Tests point this at a mock on this PC. Never in a release, and never at another site. */
function host(): string {
  const mock = process.env.TRADE_MOCK_HOST;
  return !app.isPackaged && mock && /^http:\/\/127\.0\.0\.1:\d+$/.test(mock) ? mock : SITE;
}

export const tradeSearchUrl = (league: string, id: string) =>
  `${SITE}/trade2/search/poe2/${encodeURIComponent(league)}/${encodeURIComponent(id)}`;

/** Both go through one client, so they share the limits and never send at the same time. */
export function createTrade(bridge: FinderBridge & PriceBridge): { finder: UpgradeFinder; pricer: PriceChecker; rates: Rates; icons: CurrencyIcons } {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(paths.tradeLimitsFile, "utf8"));
  } catch {
    /* first run */
  }
  const limiter = new RateLimiter({
    // The mock site has limits of its own, and tests do far more than anyone would in 5 minutes.
    ...(host() === SITE ? {} : { overall: { max: Infinity, period: 1 } }),
    saved,
    save: (state) => {
      try {
        writeFileSync(paths.tradeLimitsFile, JSON.stringify(state));
      } catch (err) {
        log("trade: couldn't save the rate limit history", (err as Error).message);
      }
    },
  });
  // Its own session, kept in memory only: no cookies or login are ever sent.
  const fetch = async (url: string, init: RequestInit) => {
    const ses = session.fromPartition("trade");
    ses.setUserAgent(USER_AGENT);
    return (await ses.fetch(url, init as any)) as unknown as Response;
  };
  const client = new TradeClient(host(), limiter, fetch, log);
  const files = host() === SITE ? FILES : host();
  const rates = new Rates(files, fetch, log);
  return {
    rates,
    finder: new UpgradeFinder(bridge, client, log),
    pricer: new PriceChecker(bridge, client, rates, log),
    icons: new CurrencyIcons(host() === SITE ? PICTURES : host(), paths.currencyIconsDir, fetch, log),
  };
}
