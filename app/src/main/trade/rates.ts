// Exchange rates between currencies, from the hourly file Path of Building uses too. It's on GGG's file
// server, so it doesn't count towards the trade site's limits. One request an hour at most.
import type { Fetch } from "./client";

const HOUR = 3600;
const TIMEOUT_MS = 15_000;
/** How many hours prices are made of. One can have odd trades, or none for a rare item. */
const HOURS = 3;
/** Fewer wanted per one for sale than this, and hardly anyone is buying. */
const GLUT = 0.25;
const RETRY_MS = 10 * 60_000;
/** The game's names for what the trade site calls divine, exalted and so on. */
const NAMES: Record<string, string> = {
  CurrencyModValues: "divine",
  CurrencyAddModToRare: "exalted",
  CurrencyRerollRare: "chaos",
  CurrencyRemoveMod: "annul",
  CurrencyUpgradeMagicToRare: "regal",
  CurrencyCorrupt: "vaal",
  CurrencyDuplicate: "mirror",
  CurrencyUpgradeToRare: "alch",
  CurrencyAddModToMagic: "aug",
  CurrencyUpgradeToMagic: "transmute",
};
const short = (id: unknown) => NAMES[String(id).split("/").at(-1)!];

/** Currency -> what one is worth in Divine Orbs. */
export type RateList = Map<string, number>;

/** What one item goes for on the in-game currency exchange. */
export interface MarketPrice {
  /** In Divine Orbs. */
  worth: number;
  /** What was paid on average, for the same currency. */
  average: number;
  /** The currency it sells for soonest. */
  currency: string;
  /** How many change hands in an hour, for any currency. */
  traded: number;
}
/** By the game's id of the item ("Metadata/Items/..."). */
export type MarketPrices = Map<string, MarketPrice>;
interface Hour { hour: number; rates: RateList; prices: MarketPrices }

/** How many of the second one of the first goes for, on average over all trades of the hour. */
function ratio(m: any, a: string, b: string): number | undefined {
  const traded = [Number(m.volume_traded?.[a]), Number(m.volume_traded?.[b])];
  if (traded[0] > 0 && traded[1] > 0) return traded[1] / traded[0];
  // Without that, halfway between the lowest and highest. One odd trade can make that very wrong.
  const known = [m.lowest_ratio, m.highest_ratio].map((r) => (r?.[a] > 0 && r?.[b] > 0 ? r[b] / r[a] : 0)).filter((x) => x > 0);
  return known.length ? Math.exp(known.reduce((sum, x) => sum + Math.log(x), 0) / known.length) : undefined;
}

/** What nearly everything is traded for. The others are worked out from these. */
const MAIN = ["divine", "exalted", "chaos"];

/** Each by its biggest market with a currency that's known already. */
export function ratesFrom(markets: any[], league: string): RateList {
  const direct: Array<{ from: string; to: string; rate: number; traded: number }> = [];
  for (const m of markets) {
    if (m?.league !== league || !Array.isArray(m.market_pair)) continue;
    const [a, b] = m.market_pair;
    const [from, to] = [short(a), short(b)];
    if (!from || !to) continue;
    const rate = ratio(m, a, b);
    if (!rate) continue;
    direct.push({ from, to, rate, traded: Number(m.volume_traded?.[b]) || 0 }, { from: to, to: from, rate: 1 / rate, traded: Number(m.volume_traded?.[a]) || 0 });
  }
  const rates: RateList = new Map([["divine", 1]]);
  for (const names of [MAIN, MAIN, Object.values(NAMES), Object.values(NAMES)]) {
    const next = new Map<string, { worth: number; value: number }>();
    for (const { from, to, rate, traded } of direct) {
      const unit = rates.get(to);
      if (!unit || rates.has(from) || !names.includes(from)) continue;
      const value = traded * unit;
      if (value > (next.get(from)?.value ?? -1)) next.set(from, { worth: rate * unit, value });
    }
    for (const [name, { worth }] of next) rates.set(name, worth);
  }
  return rates;
}

const median = (values: number[]) => [...values].sort((x, y) => x - y)[(values.length - 1) >> 1];

/**
 * What yours would sell for now. The same item goes for very different prices at once: buyers with a big
 * currency overpay a lot for cheap things, but only a few of them come along, with thousands already for sale.
 * So it's the market where it sells soonest that counts. There, with more wanted than for sale, it's
 * the average. The more is for sale than wanted, the closer to the lowest price.
 * hours: the markets of the last hours, newest first.
 */
export function pricesFrom(hours: any[][], league: string, rates: RateList): MarketPrices {
  interface Market { currency: string; unit: number; sold: number; paid: number; lows: number[]; forSale?: number; offered?: number }
  const items = new Map<string, Map<string, Market>>();
  const traded = new Map<string, number>();
  for (const markets of hours) for (const m of markets) {
    if (m?.league !== league || !Array.isArray(m.market_pair)) continue;
    const [a, b] = m.market_pair.map(String);
    for (const [item, other] of [[a, b], [b, a]]) {
      const [sold, paid] = [Number(m.volume_traded?.[item]) || 0, Number(m.volume_traded?.[other]) || 0];
      traded.set(item, (traded.get(item) ?? 0) + sold);
      const currency = short(other), unit = currency && rates.get(currency);
      if (!unit || !(sold > 0) || !(paid > 0)) continue;
      let found = items.get(item);
      if (!found) items.set(item, (found = new Map()));
      let market = found.get(currency);
      if (!market) found.set(currency, (market = { currency, unit, sold: 0, paid: 0, lows: [], forSale: Number(m.highest_stock?.[item]) || 0, offered: Number(m.highest_stock?.[other]) || 0 }));
      market.sold += sold;
      market.paid += paid;
      const ends = [m.lowest_ratio, m.highest_ratio].map((r) => (r?.[item] > 0 && r?.[other] > 0 ? r[other] / r[item] : 0)).filter((x) => x > 0);
      market.lows.push(ends.length ? Math.min(...ends) : paid / sold);
    }
  }
  const prices: MarketPrices = new Map();
  for (const [item, found] of items) {
    const main = [...found.values()].filter((m) => MAIN.includes(m.currency));
    const all = main.length ? main : [...found.values()];
    const most = Math.max(...all.map((m) => m.sold));
    // Not one where hardly anything happens.
    const options = all.filter((m) => m.sold >= most / 4).map(({ currency, unit, sold, paid, lows, forSale = 0, offered = 0 }) => {
      const average = paid / sold;
      const low = Math.min(average, median(lows));
      const wanted = forSale > 0 ? Math.min(1, offered / average / forSale) : 1;
      return { currency, average: average * unit, wanted, wait: (forSale + 1) / sold, worth: low ** (1 - wanted) * average ** wanted * unit };
    });
    // Far more for sale than wanted wherever you go: then the cheapest is what buyers can have.
    const glut = options.every((o) => o.wanted < GLUT);
    const { currency, average, worth } = options.reduce((x, y) => ((glut ? y.worth < x.worth : y.wait < x.wait) ? y : x));
    prices.set(item, { worth: rates.get(MAIN.includes(short(item)) ? short(item) : "") ?? worth, average, currency, traded: traded.get(item)! / hours.length });
  }
  return prices;
}

export class Rates {
  private known = new Map<string, Promise<Hour | undefined>>();
  /** Files fetched before, by hour. They never change. */
  private files = new Map<number, Promise<any[]>>();
  private base: string;
  private fetch: Fetch;
  private log: (...parts: unknown[]) => void;
  constructor(base: string, fetch: Fetch, log: (...parts: unknown[]) => void) {
    this.base = base;
    this.fetch = fetch;
    this.log = log;
  }

  /** Undefined when they can't be had. Then not asked for again for a while. */
  async get(league: string): Promise<RateList | undefined> {
    return (await this.from(league, 1))?.rates;
  }

  /** The same with when they're from. */
  async latest(league: string): Promise<{ worths: Record<string, number>; at: number } | undefined> {
    const found = await this.from(league, 1);
    return found && { worths: Object.fromEntries(found.rates), at: (found.hour + HOUR) * 1000 };
  }

  /** With the price of every item. Files that are here already aren't asked for again. */
  hour(league: string): Promise<Hour | undefined> {
    return this.from(league, HOURS);
  }

  private from(league: string, hours: number): Promise<Hour | undefined> {
    // The last full hour. Its file never changes.
    const hour = (Math.floor(Date.now() / 1000 / HOUR) - 1) * HOUR;
    const key = `${hour} ${hours} ${league}`;
    let rates = this.known.get(key);
    if (!rates) {
      for (const old of this.known.keys()) if (!old.startsWith(`${hour} `)) this.known.delete(old);
      rates = this.load(hour, hours, league);
      this.known.set(key, rates);
      void rates.then((found) => {
        if (!found) setTimeout(() => this.known.delete(key), RETRY_MS).unref();
      });
    }
    return rates;
  }

  private file(hour: number): Promise<any[]> {
    let file = this.files.get(hour);
    if (!file) {
      file = (async () => {
        const res = await this.fetch(`${this.base}/api/currency-exchange/poe2/${hour}`, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) throw new Error(`answered ${res.status}`);
        const body = (await res.json()) as any;
        return Array.isArray(body?.markets) ? body.markets : [];
      })();
      this.files.set(hour, file);
      file.catch(() => this.files.delete(hour));
    }
    return file;
  }

  private async load(hour: number, count: number, league: string): Promise<Hour | undefined> {
    for (const old of this.files.keys()) if (old <= hour - HOURS * HOUR) this.files.delete(old);
    try {
      const newest = (await this.file(hour)).filter((m) => m?.league === league);
      const rates = ratesFrom(newest, league);
      if (rates.size < 2) throw new Error("nothing for this league");
      const hours = [newest];
      for (let back = 1; back < count; back++) {
        const markets = await this.file(hour - back * HOUR).catch(() => undefined);
        if (markets) hours.push(markets);
      }
      const prices = pricesFrom(hours, league, rates);
      // The smaller currencies the same way as any other item.
      for (const [item, { worth }] of prices) if (short(item)) rates.set(short(item), worth);
      this.log("rates:", [...rates].map(([k, v]) => `${k} ${v.toPrecision(3)}`).join(", "), `(${hours.length} hours)`);
      return { hour, rates, prices };
    } catch (err) {
      this.log("rates: not available", (err as Error).message);
      return undefined;
    }
  }
}
