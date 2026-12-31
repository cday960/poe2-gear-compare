// Turns a set of affixes from the bridge into a trade site search.
import { gzipSync } from "node:zlib";
import type { UpgradeFocus, UpgradePlan, UpgradeRequest } from "../../shared/types";

/** Second try, when nothing is for sale: this share of the rolls PoB asked for. */
const LOOSE = 0.6;
/** What another affix that helps has to reach, of the roll PoB scored it with. */
const DECENT = 0.6;
/**
 * loose: see buildSearch. Otherwise the affixes and rolls to use, how many of the interchangeable ones
 * to demand, and how many of all the others that help.
 */
export type Strictness = "loose" | { focus?: UpgradeFocus; any: number; more?: number };

/** Affixes that help but aren't part of the focus. */
function others(plan: UpgradePlan, focus?: UpgradeFocus): Array<{ id: string; min: number }> {
  const used = new Set([...(focus?.core ?? []), ...(focus?.any ?? [])].map((s) => s.id));
  return plan.weights.filter((w) => !used.has(w.id) && !plan.off?.includes(w.text)).map((w) => ({ id: w.id, min: minimum(Math.round((w.gain * 1000) / w.weight), DECENT) }));
}

/** From what beats the current item to what's as good as it gets. Every step finds fewer, better items. */
export function levels(plan: UpgradePlan): Exclude<Strictness, "loose">[] {
  // One affix: demanding two of its sources would find nothing.
  if (plan.focus?.sources) return [{ focus: plan.focus, any: 1 }];
  const better = plan.strict ?? plan.focus;
  const best = plan.top ?? better;
  const all = [{ focus: plan.focus, any: 1 }, { focus: better, any: 1 }, { focus: better, any: 2 }, { focus: best, any: 2 }, { focus: best, any: 3 }];
  const steps: Exclude<Strictness, "loose">[] = all.filter((l, i) => !i || ((l.focus?.any.length ?? 0) >= l.any && !all.slice(0, i).some((x) => x.focus === l.focus && x.any === l.any)));
  // Beating very good gear takes the best rolls to begin with. Then it's the other affixes that count.
  const last = steps.at(-1)!;
  for (const more of [1, 2]) if (others(plan, last.focus).length > more) steps.push({ ...last, more });
  return steps;
}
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
 * The levels above demand more, for when there's plenty for sale.
 * loose: the second try when nothing was found. It uses only the plainest filters: a "count" group
 * or attribute limits the site doesn't apply as expected can't empty that one too.
 * lean: for when the site finds the search too complex. 1 has fewer filters, 2 hardly more than the must-haves.
 */
export function buildSearch(plan: UpgradePlan, req: UpgradeRequest, strictness: Strictness, lean = 0): unknown {
  const simple = lean > 0;
  const required = new Map<string, number>();
  const anyOf = new Map<string, number>();
  const focus = strictness === "loose" ? plan.focus : strictness.focus;
  const share = strictness === "loose" ? LOOSE : 1;
  for (const s of focus?.core ?? []) required.set(s.id, minimum(s.min, share));
  if (strictness !== "loose" || focus?.sources) for (const s of focus?.any ?? []) anyOf.set(s.id, minimum(s.min, share));
  // Must-haves with the user's own minimum.
  for (const s of plan.sets.flatMap((set) => set.stats)) if (s.required) required.set(s.id, s.required);
  if (plan.plain) for (const m of req.mustHave) if (m.min) required.set(m.id, m.min);
  for (const id of required.keys()) anyOf.delete(id);
  // The only affix there is to ask for.
  if (strictness === "loose" && !required.size && focus?.any.length && !focus.sources) required.set(focus.any[0].id, minimum(focus.any[0].min, share));
  const elemental = (n: { id: string }) => /(fire|cold|lightning|elemental)_resistance$/.test(n.id);
  if (plan.grants) required.set(plan.grants.id, 1);
  // A must-have can be about the same total.
  const atLeast = (id: string, min: number) => required.set(id, Math.max(min, required.get(id) ?? 0));
  for (const n of plan.needs) if (!simple || !elemental(n)) atLeast(n.id, n.min);
  if (simple) {
    // Any elemental resistance instead of each one. Rating still checks them one by one.
    const elements = plan.needs.filter(elemental);
    const total = elements.reduce((sum, n) => sum + n.min, 0);
    if (total) atLeast("pseudo.pseudo_total_elemental_resistance", total);
    for (const id of [...anyOf.keys()].slice(lean > 1 ? 2 : 4)) anyOf.delete(id);
  }
  const filters = (stats: Map<string, number>) => [...stats].map(([id, min]) => ({ id, value: { min } }));
  const stats: unknown[] = [];
  if (required.size) stats.push({ type: "and", filters: filters(required) });
  if (anyOf.size) stats.push({ type: "count", value: { min: Math.min(anyOf.size, strictness === "loose" ? 1 : strictness.any) }, filters: filters(anyOf) });
  if (strictness !== "loose" && strictness.more && lean < 2) {
    const more = new Map(others(plan, focus).filter((s) => !required.has(s.id)).slice(0, simple ? 4 : undefined).map((s) => [s.id, s.min]));
    if (more.size) stats.push({ type: "count", value: { min: Math.min(more.size, strictness.more) }, filters: filters(more) });
  }
  // A certain unique is worth seeing even if it can't be worn yet: rating says so.
  // The site's own page always sends a group, empty or not.
  if (!stats.length) stats.push({ type: "and", filters: [] });
  const limits: Record<string, { min?: number; max?: number }> = plan.unique ? {} : { lvl: { max: plan.level } };
  // Jewellery and belts need no attributes, and limiting them seems to exclude items without any.
  // Rating checks the requirements in any case.
  const limited = !plan.unique && strictness !== "loose" && lean < 2 && req.attributes !== "ignore" && !plan.query.startsWith("accessory");
  for (const attr of ["str", "dex", "int"] as const) if (limited && plan.limits[attr] < MAX_ATTRIBUTE) limits[attr] = { max: plan.limits[attr] };
  // The kind of armour, by the attributes it needs. No base needs just 1, so that's as good as none.
  if (plan.defences) {
    const has = plan.defences.split("/");
    for (const [attr, name] of [["str", "Armour"], ["dex", "Evasion"], ["int", "Energy Shield"]]) limits[attr] = has.includes(name) ? { min: 1, ...limits[attr] } : { max: 1 };
  }
  return {
    query: {
      status: { option: req.listing },
      ...(plan.unique ? { name: plan.unique.name, type: plan.unique.base } : plan.baseType ? { type: plan.baseType } : {}),
      stats,
      filters: {
        type_filters: { filters: { category: { option: plan.query }, ...(plan.unique || req.rarity === "any" ? {} : { rarity: { option: req.rarity } }) } },
        ...(Object.keys(limits).length ? { req_filters: { filters: limits } } : {}),
        ...(req.maxPrice ? { trade_filters: { filters: { price: { ...(req.currency === "any" ? {} : { option: req.currency }), max: req.maxPrice } } } } : {}),
      },
    },
    sort: { price: "asc" },
  };
}

/**
 * The same search from a price on, for the listings after those the site named. In that price's own
 * currency: the site then leaves out items priced in others, except for exalted ("worth" that many).
 */
export function pricedFrom(body: any, min: number, currency: string): unknown {
  const { filters } = body.query;
  const { option, max } = filters.trade_filters?.filters.price ?? {};
  const unit = option ?? (currency === "exalted" ? undefined : currency);
  const price = { ...(unit ? { option: unit } : {}), min, ...(max ? { max } : {}) };
  return { ...body, query: { ...body.query, filters: { ...filters, trade_filters: { filters: { ...filters.trade_filters?.filters, price } } } } };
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
