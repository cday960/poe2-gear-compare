// Compares listings with the item being priced, and turns their prices into a range.
import type { Money, Worths } from "../../shared/money";
import type { PriceDiff, PriceEstimate, PriceRelation, PriceResult, PriceTrait } from "../../shared/types";

/** Affixes more common than this on a listing don't make it better. */
const NOTABLE = 2.6;
/** Differences up to this share of the item don't count. */
const SAME = 0.04;
/** Less alike than this says nothing about the price. */
const ALIKE = 0.5;
const FEWEST = 3;
/** A trend needs this many listings. */
const TREND_FROM = 10;
/** Unusually cheap: at least this many no better listings, whose middle price is this many times higher. */
const CHEAP_PEERS = 4;
const CHEAP_TIMES = 3;

export interface Compared {
  /** 0 to 1. */
  similarity: number;
  relation: PriceRelation;
  /** 1 = worth as much as the item, going by its affixes. */
  quality: number;
  diffs: PriceDiff[];
}

/** used: the item's traits that count. ignored: those it has too, but that were switched off. */
export function compare(used: PriceTrait[], ignored: PriceTrait[], listing: PriceTrait[]): Compared {
  const has = new Map(listing.map((t) => [t.key, t]));
  const known = new Set([...used, ...ignored].map((t) => t.key));
  const total = used.reduce((sum, t) => sum + t.weight, 0) || 1;
  let alike = used.length ? 0 : 1, lacks = 0, gains = 0;
  const diffs: PriceDiff[] = [];
  for (const t of used) {
    const other = has.get(t.key);
    // A unique's rolls are measured from about the worst one.
    const from = t.floor ?? 0;
    const mine = Math.abs((t.value ?? 1) - from);
    const theirs = other ? Math.max(0, Math.abs(other.value ?? 1) - from) : 0;
    const high = Math.max(mine, theirs);
    const ratio = mine ? theirs / mine : 1;
    alike += t.weight * (high ? Math.min(mine, theirs) / high : 1);
    if (ratio < 1) lacks += t.weight * (1 - ratio);
    else gains += t.weight * Math.min(1, ratio - 1);
    if (!other) diffs.push({ text: t.text, kind: "missing" });
    else if (Math.abs(ratio - 1) >= 0.02) diffs.push({ text: t.text, kind: ratio > 1 ? "more" : "less", change: Math.round((theirs - mine) * 10) / 10 });
  }
  let extra = 0;
  for (const t of listing) {
    if (known.has(t.key) || t.weight < NOTABLE) continue;
    extra += t.weight;
    diffs.push({ text: t.text, kind: "extra", change: t.value });
  }
  gains += extra;
  const relation: PriceRelation = lacks <= SAME * total ? (gains <= SAME * total ? "same" : "better") : gains <= SAME * total ? "worse" : "mixed";
  return { similarity: alike / (total + extra / 2), relation, quality: 1 + (gains - lacks) / total, diffs };
}

/**
 * Every listing's price in the currency most of them are in. known: what currencies are worth in divine.
 * Without that: the site sorts by price whatever the currency, so the order shows what its rates are.
 * worths: what one of each currency comes to in that currency, as far as known.
 */
export function inOneCurrency(orders: string[][], prices: Map<string, Money>, known?: Map<string, number>): { currency: string; values: Map<string, number>; worths: Worths } {
  const uses = new Map<string, number>();
  for (const p of prices.values()) uses.set(p.currency, (uses.get(p.currency) ?? 0) + 1);
  const currency = [...uses].sort((a, b) => b[1] - a[1] || Number(b[0] === "divine") - Number(a[0] === "divine"))[0]?.[0] ?? "divine";
  const values = new Map<string, number>();
  const rates = new Map<string, number>();
  const bounds = new Map<string, { low: number; high: number }>();
  const around = new Map<string, { below: number; above: number }>();
  for (const order of orders) {
    const ids = order.filter((id) => prices.has(id));
    const above: number[] = [];
    let next = Infinity;
    for (let i = ids.length - 1; i >= 0; i--) {
      above[i] = next;
      const p = prices.get(ids[i])!;
      if (p.currency === currency) next = Math.min(next, p.amount);
    }
    let below = 0;
    ids.forEach((id, i) => {
      const p = prices.get(id)!;
      if (p.currency === currency) { below = Math.max(below, p.amount); values.set(id, p.amount); return; }
      const b = bounds.get(p.currency) ?? { low: 0, high: Infinity };
      bounds.set(p.currency, { low: Math.max(b.low, below / p.amount), high: Math.min(b.high, above[i] / p.amount) });
      const a = around.get(id) ?? { below: 0, above: Infinity };
      around.set(id, { below: Math.max(a.below, below), above: Math.min(a.above, above[i]) });
    });
  }
  for (const [other, { low, high }] of bounds) if (low > 0 && high < Infinity && high / low < 2) rates.set(other, Math.sqrt(low * high));
  if (known?.has(currency)) for (const [other, worth] of known) rates.set(other, worth / known.get(currency)!);
  for (const [id, { below, above }] of around) {
    const p = prices.get(id)!;
    const rate = rates.get(p.currency);
    // Without a rate: somewhere between its neighbours.
    if (rate) values.set(id, p.amount * rate);
    else if (below && above < Infinity) values.set(id, Math.sqrt(below * above));
    else if (below || above < Infinity) values.set(id, below || above);
  }
  return { currency, values, worths: { ...Object.fromEntries(rates), [currency]: 1 } };
}

/**
 * What the item would cost if prices keep climbing with better affixes the way they do among the
 * listings: a straight line through log(price) by quality. Undefined if they don't clearly climb.
 */
function trend(comps: Array<{ value: number; weight: number; quality: number }>): number | undefined {
  const list = comps.filter((c) => c.value > 0).map((c) => ({ x: c.quality, y: Math.log(c.value), w: c.weight }));
  if (list.length < TREND_FROM) return undefined;
  const mean = (f: (p: (typeof list)[number]) => number) => list.reduce((sum, p) => sum + p.w * f(p), 0) / list.reduce((sum, p) => sum + p.w, 0);
  const [mx, my] = [mean((p) => p.x), mean((p) => p.y)];
  const [xx, yy, xy] = [mean((p) => (p.x - mx) ** 2), mean((p) => (p.y - my) ** 2), mean((p) => (p.x - mx) * (p.y - my))];
  // How much of the differences in price it explains.
  if (xx < 1e-6 || xy <= 0 || (xy * xy) / (xx * yy) < 0.3) return undefined;
  return Math.min(Math.exp(my + (xy / xx) * (1 - mx)), 2 * Math.max(...list.map((p) => Math.exp(p.y))));
}

/** The price where half the weight is below it. */
function middle(list: Array<{ value: number; weight: number }>): number {
  const sorted = [...list].sort((a, b) => a.value - b.value);
  const half = sorted.reduce((sum, x) => sum + x.weight, 0) / 2;
  let seen = 0;
  for (const x of sorted) if ((seen += x.weight) >= half) return x.value;
  return sorted.at(-1)?.value ?? 0;
}

/** Listings that cost far less than others that are no better. */
export function cheapOnes(results: PriceResult[], values: Map<string, number>): Set<string> {
  const priced = results.filter((r) => values.has(r.id) && r.similarity >= ALIKE);
  return new Set(priced.filter((r) => {
    const peers = priced.filter((o) => o !== r && o.quality <= r.quality + 0.02).map((o) => ({ value: values.get(o.id)!, weight: 1 }));
    return peers.length >= CHEAP_PEERS && middle(peers) > CHEAP_TIMES * values.get(r.id)!;
  }).map((r) => r.id));
}

/**
 * Nobody pays more for the item than for a listing that's at least as good, so the cheapest of those is
 * the upper end. It's worth no less than the ones that are weaker or merely different usually cost.
 */
export function estimate(results: PriceResult[], values: Map<string, number>, currency: string): PriceEstimate | undefined {
  const comps = results.filter((r) => values.has(r.id) && r.similarity >= ALIKE).map((r) => ({ r, value: values.get(r.id)!, weight: r.similarity ** 4 }));
  if (comps.length < FEWEST) return undefined;
  const good = comps.filter((c) => c.r.relation === "same" || c.r.relation === "better");
  const rest = comps.filter((c) => !good.includes(c));
  const high = good.length ? Math.min(...good.map((c) => c.value)) : undefined;
  const usual = rest.length ? middle(rest) : high!;
  const alike = comps.reduce((sum, c) => sum + c.r.similarity, 0) / comps.length;
  const low = high === undefined ? usual : Math.min(usual, high);
  const guess = high === undefined ? trend(comps.map((c) => ({ value: c.value, weight: c.weight, quality: c.r.quality }))) : undefined;
  return { low, usual, high, guess: guess && guess > low * 1.1 ? guess : undefined, currency, from: comps.length, asGood: good.length, sure: comps.length >= 10 && alike >= 0.75 && good.length !== 1 };
}
