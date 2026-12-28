// Turns a set of affixes from the bridge into a trade site search.
import { gzipSync } from "node:zlib";
import type { UpgradePlan, UpgradeRequest, UpgradeSet } from "../../shared/types";

/** Ask for a bit less than the calculated (good) roll, or hardly anything is for sale. */
const ROLL = 0.6;
/** Rolls asked for, relative to ROLL. */
const STRICTNESS = { loose: 0.6, normal: 1, strict: 1.4 };
export type Strictness = keyof typeof STRICTNESS;
/** Requirement filters above this are pointless: no item asks for more. */
const MAX_ATTRIBUTE = 250;

export function minimum(value: number, loosen = 1): number {
  const v = value * ROLL * loosen;
  return value % 1 === 0 ? Math.max(1, Math.round(v)) : Math.round(v * 10) / 10;
}

/**
 * One search that covers every combination: all must-haves and needs, and as many of the other affixes as the
 * smallest combination has. Cheapest first. Sorting by our affix scores (a "weight" group) is
 * refused without a login, even with 5 affixes.
 *
 * loose is the second try when nothing was found. It uses only the plainest filters: a "count" group
 * or attribute limits the site doesn't apply as expected can't empty that one too.
 * simple: fewer filters, should this get refused too.
 */
export function buildSearch(plan: UpgradePlan, sets: UpgradeSet[], req: UpgradeRequest, strictness: Strictness = "normal", simple = false): unknown {
  const required = new Map<string, number>();
  const others = new Map<string, number>();
  for (const s of sets.flatMap((set) => set.stats)) {
    if (s.required) required.set(s.id, s.required);
    else others.set(s.id, Math.min(others.get(s.id) ?? Infinity, minimum(s.value, STRICTNESS[strictness])));
  }
  const elemental = (n: { id: string }) => /(fire|cold|lightning|elemental)_resistance$/.test(n.id);
  for (const n of plan.needs) if (!simple || !elemental(n)) required.set(n.id, n.min);
  if (simple) {
    // Any elemental resistance instead of each one. Rating still checks them one by one.
    const elements = plan.needs.filter(elemental);
    const total = elements.reduce((sum, n) => sum + n.min, 0);
    if (total) required.set("pseudo.pseudo_total_elemental_resistance", total);
    for (const id of [...others.keys()].slice(4)) others.delete(id);
  }
  const filters = (stats: Map<string, number>) => [...stats].map(([id, min]) => ({ id, value: { min } }));
  const smallest = Math.min(...sets.map((set) => set.stats.filter((s) => !s.required).length));
  const count = Math.max(1, strictness === "loose" ? smallest - 1 : smallest);
  if (strictness === "loose") {
    // The affixes that most combinations share.
    const shared = (id: string) => sets.filter((set) => set.stats.some((s) => s.id === id)).length;
    const ids = [...others.keys()].sort((a, b) => shared(b) - shared(a)).slice(0, count);
    for (const id of ids) if (!required.has(id)) required.set(id, others.get(id)!);
    others.clear();
  }
  const stats: unknown[] = [];
  if (required.size) stats.push({ type: "and", filters: filters(required) });
  if (others.size) stats.push({ type: "count", value: { min: count }, filters: filters(others) });
  const limits: Record<string, { max: number }> = { lvl: { max: plan.level } };
  // Jewellery and belts need no attributes, and limiting them seems to exclude items without any.
  // Rating checks the requirements in any case.
  const limited = strictness !== "loose" && req.attributes !== "ignore" && !plan.query.startsWith("accessory");
  for (const attr of ["str", "dex", "int"] as const) if (limited && plan.limits[attr] < MAX_ATTRIBUTE) limits[attr] = { max: plan.limits[attr] };
  return {
    query: {
      status: { option: req.listing },
      stats,
      filters: {
        type_filters: { filters: { category: { option: plan.query }, rarity: { option: "nonunique" } } },
        req_filters: { filters: limits },
        ...(req.maxPrice ? { trade_filters: { filters: { price: { option: req.currency, max: req.maxPrice } } } } : {}),
      },
    },
    sort: { price: "asc" },
  };
}

/**
 * Search id for one listing: the search that found it, limited to its seller and base type. The
 * site's search ids are the query itself (gzip, base64url), so this needs no request.
 */
export function itemSearchId(body: any, item: { seller: string; type: string }): string {
  const { query } = body;
  const { filters } = query;
  const trade = { ...filters.trade_filters?.filters, account: { input: item.seller } };
  const exact = { ...query, ...(item.type ? { type: item.type } : {}), filters: { ...filters, trade_filters: { filters: trade } } };
  return gzipSync(JSON.stringify(exact)).toString("base64url");
}
