import { app, session } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { log } from "../log";
import { paths } from "../paths";
import { TradeClient } from "./client";
import { UpgradeFinder, type FinderBridge } from "./finder";
import { RateLimiter } from "./rate-limiter";

const SITE = "https://www.pathofexile.com";
const USER_AGENT = "item-compare-overlay/1.0";

/** Tests point this at a mock on this PC. Never in a release, and never at another site. */
function host(): string {
  const mock = process.env.TRADE_MOCK_HOST;
  return !app.isPackaged && mock && /^http:\/\/127\.0\.0\.1:\d+$/.test(mock) ? mock : SITE;
}

export const tradeSearchUrl = (league: string, id: string) =>
  `${SITE}/trade2/search/poe2/${encodeURIComponent(league)}/${encodeURIComponent(id)}`;

export function createFinder(bridge: FinderBridge): UpgradeFinder {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(paths.tradeLimitsFile, "utf8"));
  } catch {
    /* first run */
  }
  const limiter = new RateLimiter({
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
  return new UpgradeFinder(bridge, new TradeClient(host(), limiter, fetch, log), log);
}
