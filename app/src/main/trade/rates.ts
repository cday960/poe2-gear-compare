// Exchange rates between currencies, from the hourly file Path of Building uses too. It's on GGG's file
// server, so it doesn't count towards the trade site's limits. One request an hour at most.
import type { Fetch } from "./client";

const HOUR = 3600;
const TIMEOUT_MS = 15_000;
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

/** Prices against the Divine Orb where there's a market for it, otherwise by way of another currency. */
export function ratesFrom(markets: any[], league: string): RateList {
  const direct: Array<{ from: string; to: string; rate: number; stock: number }> = [];
  for (const m of markets) {
    if (m?.league !== league || !Array.isArray(m.market_pair)) continue;
    const [a, b] = m.market_pair;
    const [from, to] = [short(a), short(b)];
    const [low, high] = [m.lowest_ratio, m.highest_ratio].map((r) => (r?.[a] > 0 && r?.[b] > 0 ? r[b] / r[a] : 0));
    const known = [low, high].filter((x) => x > 0);
    if (!from || !to || !known.length) continue;
    // Halfway between the hour's lowest and highest.
    direct.push({ from, to, rate: Math.exp(known.reduce((sum, x) => sum + Math.log(x), 0) / known.length), stock: Number(m.highest_stock?.[a]) || 0 });
  }
  const rates: RateList = new Map([["divine", 1]]);
  for (let round = 0; round < 3; round++) {
    const next = new Map(rates);
    for (const { from, to, rate } of direct) {
      if (!next.has(from) && rates.has(to)) next.set(from, rate * rates.get(to)!);
      if (!next.has(to) && rates.has(from)) next.set(to, rates.get(from)! / rate);
    }
    for (const [k, v] of next) rates.set(k, v);
  }
  return rates;
}

export class Rates {
  private known = new Map<string, Promise<RateList | undefined>>();
  private base: string;
  private fetch: Fetch;
  private log: (...parts: unknown[]) => void;
  constructor(base: string, fetch: Fetch, log: (...parts: unknown[]) => void) {
    this.base = base;
    this.fetch = fetch;
    this.log = log;
  }

  /** Undefined when they can't be had. Then not asked for again until the next hour. */
  get(league: string): Promise<RateList | undefined> {
    // The last full hour. Its file never changes.
    const hour = (Math.floor(Date.now() / 1000 / HOUR) - 1) * HOUR;
    const key = `${hour} ${league}`;
    let rates = this.known.get(key);
    if (!rates) {
      this.known.clear();
      rates = this.load(hour, league);
      this.known.set(key, rates);
    }
    return rates;
  }

  private async load(hour: number, league: string): Promise<RateList | undefined> {
    try {
      const res = await this.fetch(`${this.base}/api/currency-exchange/poe2/${hour}`, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      const body = (await res.json()) as any;
      const rates = ratesFrom(Array.isArray(body?.markets) ? body.markets : [], league);
      if (rates.size < 2) throw new Error("nothing for this league");
      this.log("rates:", [...rates].map(([k, v]) => `${k} ${v.toPrecision(3)}`).join(", "));
      return rates;
    } catch (err) {
      this.log("rates: not available", (err as Error).message);
      return undefined;
    }
  }
}
