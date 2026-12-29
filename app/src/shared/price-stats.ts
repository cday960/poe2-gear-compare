// Stats the user adds to a price check: what there is to pick from, and how much of it an item has.
import type { PriceItem, PricePart, PriceStat, PriceTrait } from "./types";

export const STAT_KINDS: Record<string, string> = {
  pseudo: "Pseudo", any: "Any source", explicit: "Explicit", implicit: "Implicit", fractured: "Fractured",
  crafted: "Crafted", desecrated: "Desecrated", enchant: "Enchant", rune: "Rune",
};
/** Pseudo stats of maps, logbooks and tablets. */
const NOT_GEAR = /^pseudo\.pseudo_(map|lake|logbook|ritual|temple|number_of_uses)/;
/** At least this much says something, even about what every item of the base has. */
const LEAST_WEIGHT = 3;
const SHOWN = 40;

/** The site's list, [id, text]. Stats with the same text become one, and one more for any source of it. */
export function groupStats(entries: Array<[string, string]>): PriceStat[] {
  const byText = new Map<string, Map<string, string[]>>();
  for (const [id, raw] of entries) {
    const kind = id.split(".")[0];
    if (!STAT_KINDS[kind] || NOT_GEAR.test(id)) continue;
    const text = raw.replace(/\s*\(Local\)/g, "").replace(/\s+/g, " ").replace(/^\+/, "");
    const kinds = byText.get(text) ?? new Map<string, string[]>();
    byText.set(text, kinds);
    kinds.set(kind, [...(kinds.get(kind) ?? []), id]);
  }
  const stats: PriceStat[] = [];
  for (const [text, kinds] of byText) {
    if (kinds.size > 1) stats.push({ kind: "any", ids: [...kinds.values()].flat(), text });
    for (const [kind, ids] of kinds) stats.push({ kind, ids, text });
  }
  return stats;
}

/** How much an item has of any of these stats together, and which of its traits that comes from. */
export function measure(ids: string[], parts: PricePart[]): { value?: number; keys: string[] } | undefined {
  const from = parts.filter((p) => p.ids.some((id) => ids.includes(id)));
  if (!from.length) return undefined;
  const value = from.some((p) => p.value === undefined) ? undefined : Math.round(from.reduce((sum, p) => sum + p.value!, 0) * 100) / 100;
  return { value, keys: [...new Set(from.flatMap((p) => p.keys))] };
}

export function addedTrait(stat: PriceStat, item: PriceItem): PriceTrait {
  const own = measure(stat.ids, item.parts);
  const weight = item.traits.filter((t) => own?.keys.includes(t.key)).reduce((sum, t) => sum + t.weight, 0);
  return { key: `added:${stat.kind}:${stat.ids[0]}`, ids: stat.ids, text: stat.text, value: own?.value, weight: Math.max(LEAST_WEIGHT, weight), added: stat.kind };
}

/** A listing's traits with the added ones in place of the affixes those are made of. */
export function withAdded(traits: PriceTrait[], parts: PricePart[], used: PriceTrait[]): PriceTrait[] {
  const keep = new Set(used.map((t) => t.key));
  const covered = new Set<string>();
  const more: PriceTrait[] = [];
  for (const t of used) {
    const has = t.added && measure(t.ids, parts);
    if (!has) continue;
    for (const key of has.keys) covered.add(key);
    more.push({ ...t, value: has.value });
  }
  return [...traits.filter((t) => keep.has(t.key) || !covered.has(t.key)), ...more];
}

/** What to show for a search. Nothing typed: what the item has. */
export function findStats(stats: PriceStat[], typed: string, kind: string, parts: PricePart[]): Array<{ stat: PriceStat; value?: number }> {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const merged = new Set(stats.filter((s) => s.kind === "any").map((s) => s.text));
  const hits: Array<{ stat: PriceStat; value?: number; has: boolean }> = [];
  for (const stat of stats) {
    if (kind ? stat.kind !== kind : stat.kind !== "pseudo" && stat.kind !== "any" && merged.has(stat.text)) continue;
    const text = stat.text.toLowerCase();
    if (!words.every((w) => text.includes(w))) continue;
    const own = measure(stat.ids, parts);
    if (!words.length && !kind && !own) continue;
    hits.push({ stat, value: own?.value, has: !!own });
  }
  const first = (h: (typeof hits)[number]) => (h.has ? 2 : 0) + (h.stat.kind === "pseudo" ? 1 : 0);
  return hits.sort((a, b) => first(b) - first(a) || a.stat.text.length - b.stat.text.length).slice(0, SHOWN);
}
