// Turns a set of affixes from the bridge into a trade site search.
import { gzipSync } from "node:zlib";
import type { UpgradePlan, UpgradeRequest } from "../../shared/types";

/** Second try, when nothing is for sale: this share of the rolls PoB asked for. */
const LOOSE = 0.6;
export type Strictness = "loose" | "normal" | "strict";
/** Requirement filters above this are pointless: no item asks for more. */
const MAX_ATTRIBUTE = 250;

/** Whole numbers stay whole. */
export function minimum(value: number, share = 1): number {
  const v = value * share;
  return value % 1 === 0 ? Math.max(1, Math.round(v)) : Math.round(v * 10) / 10;
}

/**
 * One search, cheapest first: must-haves, needs, and the affixes and rolls that PoB found to beat the
 * current item. Weaker ones would fill the first page, which is all the site names, with cheap
 * items that aren't upgrades. Sorting by our own scores (a "weight" group) is refused without a login.
 *
 * strict: better rolls, for when there's plenty for sale.
 * loose: the second try when nothing was found. It uses only the plainest filters: a "count" group
 * or attribute limits the site doesn't apply as expected can't empty that one too.
 * simple: fewer filters, should this get refused too.
 */
export function buildSearch(plan: UpgradePlan, req: UpgradeRequest, strictness: Strictness = "normal", simple = false): unknown {
  const required = new Map<string, number>();
  const others = new Map<string, number>();
  const focus = strictness === "strict" ? plan.strict ?? plan.focus : plan.focus;
  const share = strictness === "loose" ? LOOSE : 1;
  for (const s of focus?.core ?? []) required.set(s.id, minimum(s.min, share));
  if (strictness !== "loose") for (const s of focus?.any ?? []) others.set(s.id, minimum(s.min));
  // Must-haves with the user's own minimum.
  for (const s of plan.sets.flatMap((set) => set.stats)) if (s.required) required.set(s.id, s.required);
  for (const id of required.keys()) others.delete(id);
  // The only affix there is to ask for.
  if (strictness === "loose" && !required.size && focus?.any.length) required.set(focus.any[0].id, minimum(focus.any[0].min, share));
  const elemental = (n: { id: string }) => /(fire|cold|lightning|elemental)_resistance$/.test(n.id);
  if (plan.grants) required.set(plan.grants.id, 1);
  for (const n of plan.needs) if (!simple || !elemental(n)) required.set(n.id, n.min);
  if (simple) {
    // Any elemental resistance instead of each one. Rating still checks them one by one.
    const elements = plan.needs.filter(elemental);
    const total = elements.reduce((sum, n) => sum + n.min, 0);
    if (total) required.set("pseudo.pseudo_total_elemental_resistance", total);
    for (const id of [...others.keys()].slice(4)) others.delete(id);
  }
  const filters = (stats: Map<string, number>) => [...stats].map(([id, min]) => ({ id, value: { min } }));
  const stats: unknown[] = [];
  if (required.size) stats.push({ type: "and", filters: filters(required) });
  if (others.size) stats.push({ type: "count", value: { min: 1 }, filters: filters(others) });
  const limits: Record<string, { max: number }> = { lvl: { max: plan.level } };
  // Jewellery and belts need no attributes, and limiting them seems to exclude items without any.
  // Rating checks the requirements in any case.
  const limited = strictness !== "loose" && req.attributes !== "ignore" && !plan.query.startsWith("accessory");
  for (const attr of ["str", "dex", "int"] as const) if (limited && plan.limits[attr] < MAX_ATTRIBUTE) limits[attr] = { max: plan.limits[attr] };
  return {
    query: {
      status: { option: req.listing },
      ...(plan.baseType ? { type: plan.baseType } : {}),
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
