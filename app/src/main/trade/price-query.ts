// Price check searches, from "the same item" to "anything like it".
import type { PriceAsked, PriceItem, PriceListing, PriceTrait, PriceWish } from "../../shared/types";
import { minimum } from "./query";

/** With more affixes than this, the least telling ones aren't asked for unless the user wants them. */
const MOST = 6;
/** Below this an affix is too common to ask for: over one in six rolls it. */
const COMMON = 2.6;
/** Affixes and totals asked for when the site refuses more, by how far a search is simplified. 1 is without attribute requirements. */
const FEW = [Infinity, Infinity, 4, 2];
export const LEANEST = FEW.length - 1;

/** One step: how many of the wished-for traits, and at which share of the item's own values. */
export interface Rung {
  traits: number;
  share: number;
  /** The same base type too. */
  base?: boolean;
}

/** Drawbacks can't be: a minimum below zero finds what's nothing like it. */
export const searchable = (t: PriceTrait) => (t.ids.length > 0 || !!t.prop) && !t.negative && !((t.value ?? 1) < 0);

/** What to ask for unless the user says otherwise. */
export function defaultWishes(item: PriceItem): PriceWish[] {
  let left = MOST;
  // Every copy of a unique has the same affixes: all that can roll count, however common the roll.
  const from = item.rarity === "UNIQUE" ? 0.1 : COMMON;
  return item.traits.map((t) => ({ key: t.key, use: searchable(t) && t.weight >= from && left-- > 0 ? "nice" : "off" }));
}

/** The wished-for traits, most telling first. The user's own must-haves aren't part of the steps. */
export function wished(item: PriceItem, wishes: PriceWish[], use: PriceWish["use"]): PriceTrait[] {
  const keys = new Set(wishes.filter((w) => w.use === use).map((w) => w.key));
  return item.traits.filter((t) => keys.has(t.key) && searchable(t)).sort((a, b) => b.weight - a.weight);
}

/** From the strictest to the widest. Every step finds at least about as much as the one before. */
export function ladder(item: PriceItem, wishes: PriceWish[]): Rung[] {
  const n = wished(item, wishes, "nice").length;
  const rungs: Rung[] = [{ traits: n, share: 1, base: true }];
  // Nothing but the base makes a normal item what it is.
  if (item.rarity === "NORMAL") return rungs;
  if (n) {
    for (const share of [0.95, 0.85]) rungs.push({ traits: n, share });
    for (let k = n - 1; k >= 1; k--) for (const share of [0.9, 0.75]) rungs.push({ traits: k, share });
    if (n === 1) rungs.push({ traits: 1, share: 0.6 });
  }
  // Every copy of the unique, or everything with the must-haves.
  if (item.rarity === "UNIQUE" || !n || wishes.some((w) => w.use === "must")) rungs.push({ traits: 0, share: 1 });
  return rungs;
}

/** For uniques a share of the roll, not of the number: 66 of 50 to 70 is good, 60 isn't. */
function atShare(t: PriceTrait, share: number): number {
  const from = t.floor ?? 0;
  return minimum(from + (t.value! - from) * share);
}

/** Roughly how rare what a step asks for is, as log2. Only good for comparing steps. */
export function strictness(item: PriceItem, wishes: PriceWish[], rung: Rung): number {
  return wished(item, wishes, "nice").slice(0, rung.traits).reduce((sum, t) => sum + t.weight * (1 - 2 * (1 - rung.share)), 0) + (rung.base ? 1 : 0);
}

/** "Any source" is up to eight stats. The ones to keep if that's too many: what the item itself has, and the usual one. */
function likely(item: PriceItem, t: PriceTrait): string[] {
  if (!t.added) return t.ids;
  const own = t.ids.filter((id) => item.parts.some((p) => p.ids.includes(id)));
  return [...new Set([...own, ...t.ids.filter((id) => id.startsWith("explicit.")), ...t.ids])].slice(0, 2);
}

/**
 * The better half of the affixes is required, the rest are interchangeable: "these two, and any two of
 * those four". Totals (DPS, Evasion) can't be interchangeable on the site, so they are required for as
 * long as they're among the most telling ones, and then dropped.
 * lean: for when the site finds the search too complex. The user's must-haves always stay.
 */
export function buildPriceSearch(item: PriceItem, wishes: PriceWish[], rung: Rung, listing: PriceListing, lean = 0): { body: any; asked: PriceAsked } {
  const nice = wished(item, wishes, "nice");
  const musts = wished(item, wishes, "must");
  const few = FEW[lean] < Infinity;
  const wanted = nice.slice(0, Math.min(rung.traits, Math.max(0, FEW[lean] - musts.length)));
  const stats = (few ? wanted : nice).filter((t) => !t.prop);
  const count = wanted.filter((t) => !t.prop).length;
  const fixed = count === stats.length ? stats : stats.slice(0, Math.ceil(count / 2));
  const any = count === stats.length ? [] : stats.slice(fixed.length);
  const least = count - fixed.length;
  const own = new Map(wishes.map((w) => [w.key, w]));
  const limits = (t: PriceTrait, share: number): { min?: number; max?: number } => {
    const { min, max } = own.get(t.key) ?? {};
    return min === undefined && max === undefined ? { min: t.value === undefined ? undefined : atShare(t, share), max } : { min, max };
  };
  const all = [
    ...musts.map((t) => ({ trait: t, ...limits(t, 0.9) })),
    ...[...wanted.filter((t) => t.prop), ...fixed].map((t) => ({ trait: t, ...limits(t, rung.share) })),
  ];

  const value = (min?: number, max?: number) => ({ ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) });
  const filter = (id: string, min?: number, max?: number) => ({ id, ...(min === undefined && max === undefined ? {} : { value: value(min, max) }) });
  const required = all.filter((a) => !a.trait.prop);
  const groups: unknown[] = [{ type: "and", filters: required.filter((a) => a.trait.ids.length === 1).map((a) => filter(a.trait.ids[0], a.min, a.max)) }];
  // The same text can be one of several stats on the site.
  for (const a of required) if (a.trait.ids.length > 1) groups.push({ type: "count", value: { min: 1 }, filters: (few ? likely(item, a.trait) : a.trait.ids).map((id) => filter(id, a.min, a.max)) });
  if (any.length && least > 0) groups.push({ type: "count", value: { min: least }, filters: any.flatMap((t) => t.ids.map((id) => filter(id, limits(t, rung.share).min, limits(t, rung.share).max))) });
  const totals = Object.fromEntries(all.filter((a) => a.trait.prop).map((a) => [a.trait.prop!, value(a.min, a.max)]));

  const unique = item.rarity === "UNIQUE";
  const type = unique || rung.base ? { type: item.base } : {};
  // A minimum for Armour already says what kind it is. Asking for that twice makes a search too complex.
  const told = ["ar", "ev", "es"].some((prop) => prop in totals);
  const kind = !unique && !("type" in type) && !told && !lean && item.kind;
  const needs = kind ? Object.fromEntries((["str", "dex", "int"] as const).map((a) => [a, kind[a] ? { min: 1 } : { max: 1 }])) : undefined;
  const rarity = { UNIQUE: "unique", MAGIC: "magic", NORMAL: "normal" }[item.rarity] ?? "rare";
  const shown = (list: Array<{ trait: PriceTrait; min?: number; max?: number }>) => list.map((a) => ({ key: a.trait.key, text: a.trait.text, min: a.min, max: a.max }));
  return {
    asked: { base: "type" in type ? item.base : undefined, all: shown(all), any: least > 0 ? shown(any.map((t) => ({ trait: t, ...limits(t, rung.share) }))) : [], least, dropped: nice.slice(0, rung.traits).filter((t) => !wanted.includes(t)).map((t) => t.text) },
    body: {
      query: {
        status: { option: listing },
        ...(unique ? { name: item.name } : {}),
        ...type,
        stats: groups,
        filters: {
          type_filters: { filters: { category: { option: item.query }, ...(unique ? {} : { rarity: { option: rarity } }) } },
          ...(needs ? { req_filters: { filters: needs } } : {}),
          ...(Object.keys(totals).length ? { equipment_filters: { filters: totals } } : {}),
        },
      },
      sort: { price: "asc" },
    },
  };
}
