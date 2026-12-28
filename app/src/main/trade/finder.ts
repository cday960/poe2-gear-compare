// The upgrade finder: plan affix combinations with PoB, search for them, rate every listing.
import { EventEmitter } from "node:events";
import type { UpgradeAsked, UpgradeChoice, UpgradeFocus, UpgradeMarket, UpgradePlan, UpgradeRequest, UpgradeResult, UpgradeSet, UpgradeState } from "../../shared/types";
import { FETCH_SIZE, TradeError, type TradeClient } from "./client";
import { buildSearch, itemSearchId, levels, pricedFrom, type Strictness } from "./query";

/** Listings asked for right away. */
const FIRST = 20;
/** After those, one request per this long. A burst got us locked out by a limit the site doesn't list. */
const PACE_MS = 5000;
/** The site names this many at most (seen in real runs). */
const PAGE = 50;
/** It names the cheapest first. With more than this for sale, better affixes are asked for. */
const TOO_MANY = 150;
/** But not so good that fewer than this are left. */
const ENOUGH = 20;
/** Searches for better affixes in one run, at most. */
const NARROWING = 4;
/** With more than this for sale, a step on the way there is skipped. */
const FAR_TOO_MANY = 5000;
const CACHE_MS = 10 * 60 * 1000;

type Rating = Pick<UpgradeRequest, "slot" | "goal" | "resists" | "attributes" | "defences">;
type Rated = Pick<UpgradeResult, "score" | "damage" | "defence" | "ehp" | "resists" | "skills" | "core" | "missing" | "attributesKept" | "gains" | "loses" | "level">;

export interface FinderBridge {
  upgradePlan(req: UpgradeRequest, skills: string[]): Promise<UpgradePlan>;
  upgradeRefine(choice: UpgradeChoice): Promise<void>;
  upgradeStep(): Promise<{ done: boolean; phase?: string; count?: number; total?: number; sets?: UpgradeSet[]; weights?: UpgradePlan["weights"]; focus?: UpgradeFocus; strict?: UpgradeFocus; top?: UpgradeFocus }>;
  rateListings(req: Rating, skills: string[], listings: unknown[]): Promise<Array<Rated & { error?: string }>>;
}

/** Lua can't tell an empty list from an empty object. */
const list = <T>(x: T[] | undefined): T[] => (Array.isArray(x) ? x : []);

/** "[ItemStat|Shown text]" is the site's markup for keywords. */
const plain = (s: unknown) => String(s ?? "").replace(/\[(?:[^\]|]*\|)?([^\]]*)\]/g, "$1");
const modLines = (mods: unknown): string[] =>
  Array.isArray(mods) ? mods.map((m) => plain(typeof m === "string" ? m : (m as any)?.description)).filter(Boolean) : [];

const focus = (f: UpgradeFocus | undefined): UpgradeFocus | undefined => f && { ...f, core: list(f.core), any: list(f.any) };

/** The affixes in a search, by name. Totals and granted skills are shown elsewhere. */
function askedFor(body: any, plan: UpgradePlan): UpgradeAsked {
  const texts = new Map<string, string>();
  for (const s of [...plan.sets.flatMap((set) => list(set.stats)), ...[plan.focus, plan.strict, plan.top].flatMap((f) => [...(f?.core ?? []), ...(f?.any ?? [])])]) texts.set(s.id, s.text);
  for (const w of plan.weights) if (!texts.has(w.id)) texts.set(w.id, w.text.replace(/\d+(\.\d+)?/g, "#"));
  const groups = (type: string) => (body.query.stats as any[]).filter((g) => g.type === type);
  const named = (group: any) => ((group?.filters ?? []) as any[])
    .flatMap((f) => (texts.has(f.id) ? [{ text: texts.get(f.id)!, min: f.value.min as number }] : []));
  const [any, more] = groups("count");
  return { all: named(groups("and")[0]), any: named(any), least: any?.value.min ?? 1, more: named(more), moreLeast: more?.value.min ?? 1 };
}

/** The site lists granted skills apart from the other implicits. */
const grantedSkills = (item: any): string[] =>
  list<any>(item?.grantedSkills).map((g) => plain(g?.values?.[0]?.[0])).filter(Boolean).map((s) => `Grants Skill: ${s}`);

/** Evenly spread over the ids. Ends with the last, most expensive one. */
const spread = (ids: string[], size: number): string[] => {
  const count = Math.min(size, ids.length);
  return Array.from({ length: count }, (_, i) => ids[Math.ceil(((i + 1) * ids.length) / count) - 1]);
};
/** Half the cheapest ones, half spread over the rest. */
function pickListings(ids: string[], size: number): string[] {
  const cheapest = ids.slice(0, size / 2);
  return [...cheapest, ...spread(ids.slice(cheapest.length), size - cheapest.length)];
}

/** Waits, or returns early when stopped (the next request then throws). */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", done);
  });

/** A search. Kept for a while, like the listings, so nothing is requested twice. */
interface Found {
  at: number;
  body: any;
  id: string;
  total: number;
  /** Up to PAGE ids, cheapest first. */
  named: string[];
}

/** Part of the price range, in the order the site names listings. */
interface Page {
  /** The search its prices are a part of. */
  whole: Found;
  /** Undefined until it's searched for. */
  found?: Found;
  from?: Price;
  /** Where the next part starts. */
  to?: number;
  asked: number;
  /** Nothing more to find by searching on from its last price. */
  end: boolean;
}

interface Price {
  min: number;
  currency: string;
}

/** What a run looks at. */
interface Run {
  req: Rating;
  keys: string[];
  league: string;
  /** Everything that beats the current item, going by the affixes. */
  total: number;
  /** The search to look at, and the few found with even better affixes. */
  main: Found;
  best?: Found;
  affixes: UpgradeAsked;
  pages: Page[];
  /** Whether pages has the parts with higher prices yet. */
  spread: boolean;
  /** Ids requested. Some can be gone by then. */
  asked: Set<string>;
  listings: any[];
  /** How many to look at. */
  check: number;
}

type Entries = Map<string, any>;
const pageOf = (whole: Found, found?: Found): Page => ({ whole, found, asked: 0, end: !!found && found.total <= found.named.length });

/** The highest price among what a search named, in the currency a maximum price is in, if there's one. */
function lastPrice(found: Found, entries: Entries): Price | undefined {
  const wanted = found.body.query.filters.trade_filters?.filters.price;
  const only = wanted?.max ? wanted.option ?? "exalted" : undefined;
  const price = [...found.named].reverse().map((id) => entries.get(id)?.listing?.price).find((p) => p?.amount > 0 && p.currency && (!only || p.currency === only));
  return price && { min: Number(price.amount), currency: String(price.currency) };
}

/**
 * Where to go on after what a search named. Listings at its very last price come up again; if they'd
 * fill much of the next page, that starts above it instead.
 */
export function nextPrice(found: Found, entries: Entries): Price | undefined {
  const last = lastPrice(found, entries);
  if (!last) return undefined;
  const same = found.named.filter((id) => { const p = entries.get(id)?.listing?.price; return p?.amount === last.min && p.currency === last.currency; }).length;
  const min = same > PAGE / 2 ? Math.floor(last.min) + 1 : last.min;
  const max = found.body.query.filters.trade_filters?.filters.price?.max;
  return max && min > max ? undefined : { min, currency: last.currency };
}

/**
 * Prices to look from, besides the cheapest: evenly up to the maximum, or three times as much each
 * time without one. A good item is worth more than the 50 cheapest.
 */
export function higherPrices(found: Found, entries: Entries, check: number): Price[] {
  const next = found.total > found.named.length ? nextPrice(found, entries) : undefined;
  if (!next) return [];
  // The next page has all the rest.
  if (found.total <= 2 * PAGE) return [next];
  const last = lastPrice(found, entries)!;
  const max = found.body.query.filters.trade_filters?.filters.price?.max as number | undefined;
  const count = check <= PAGE ? 2 : max && check > 2 * PAGE ? 5 : 3;
  const prices = Array.from({ length: count }, (_, i) => Math.ceil(max ? last.min + ((max - last.min) * (i + 1)) / (count + 1) : last.min * 3 ** (i + 1)));
  const above = [...new Set(prices)].filter((p) => p > last.min && (!max || p <= max));
  return above.length ? above.map((min) => ({ min, currency: last.currency })) : [next];
}

/** Emits "change" with every new state. */
export class UpgradeFinder extends EventEmitter {
  private abort?: AbortController;
  private cache = new Map<string, Found>();
  /** Listings by id, null when gone. */
  private entries = new Map<string, { at: number; entry: any }>();
  private lastFetch = 0;
  /** The run that can be continued. */
  private last?: Run;
  /** The last finished plan, to search again with other affixes from it. */
  private planned?: { plan: UpgradePlan; req: UpgradeRequest; league: string };
  /** The site found our searches too complex: use fewer filters from now on. */
  private simple = false;
  state: UpgradeState = { status: "idle", message: "", sets: [], results: [] };

  private bridge: FinderBridge;
  private client: TradeClient;
  private log: (...parts: unknown[]) => void;
  constructor(bridge: FinderBridge, client: TradeClient, log: (...parts: unknown[]) => void) {
    super();
    this.bridge = bridge;
    this.client = client;
    this.log = log;
  }

  stop(): void {
    this.abort?.abort();
  }

  async start(req: UpgradeRequest, skills: string[], league: string): Promise<void> {
    if (this.state.status === "running") return;
    this.last = undefined;
    this.planned = undefined;
    for (const [id, e] of this.entries) if (Date.now() - e.at > CACHE_MS) this.entries.delete(id);
    this.state = { status: "running", message: "Scoring affixes…", sets: [], results: [] };
    await this.run(async (signal) => {
      const plan = await this.plan(req, skills, signal);
      if (plan.plain) {
        this.set({ skills: plan.skills, current: plan.current, wanted: plan.wanted, unique: plan.unique?.name, goal: req.goal, resists: req.resists, attributes: req.attributes, needs: plan.needs });
        return this.searchFor(plan, req, league, signal);
      }
      if (!plan.sets.length) throw new Error(`No affix on this item type improves your ${{ damage: "damage", defence: "effective HP", both: "damage or effective HP" }[req.goal]}.`);
      this.set({ skills: plan.skills, current: plan.current, wanted: plan.wanted, goal: req.goal, resists: req.resists, attributes: req.attributes, needs: plan.needs, weights: plan.weights.slice(0, 8).map((w) => ({ text: w.text, gain: w.gain })),
        sets: plan.sets.map((s) => ({ affixes: list(s.affixes), predicted: s.score })), choice: { set: 0, off: [] }, market: { maxPrice: req.maxPrice, currency: req.currency, listing: req.listing, check: req.check } });
      this.planned = { plan, req, league };
      await this.searchFor(plan, req, league, signal);
    });
  }

  /** Searches again with another of the sets, or without some of its affixes. */
  async refine(choice: UpgradeChoice, market: UpgradeMarket): Promise<void> {
    if (this.state.status === "running" || !this.planned) return;
    const { plan, league } = this.planned;
    const req = { ...this.planned.req, maxPrice: market.maxPrice, currency: market.currency, listing: market.listing, check: market.check };
    this.last = undefined;
    this.set({ status: "running", message: "Trying combinations…", results: [], search: undefined, choice, market });
    await this.run(async (signal) => {
      await this.bridge.upgradeRefine(choice);
      const step = await this.steps(signal);
      await this.searchFor({ ...plan, focus: focus(step.focus), strict: focus(step.strict), top: focus(step.top), off: choice.off.flatMap((i) => plan.sets[choice.set]?.affixes[i]?.name ?? []) }, req, league, signal);
    });
  }

  private async searchFor(plan: UpgradePlan, req: UpgradeRequest, league: string, signal: AbortSignal): Promise<void> {
    const search = async (strictness: Strictness): Promise<Found> => {
      try {
        return await this.search(buildSearch(plan, req, strictness, this.simple), league, signal);
      } catch (err) {
        if (this.simple || !(err instanceof TradeError) || err.code !== "rejected" || !/complex/i.test(err.message)) throw err;
        this.log("upgrades: too complex, using fewer filters");
        this.simple = true;
        return search(strictness);
      }
    };
    const steps = levels(plan);
    let main = await search(steps[0]);
    let best: Found | undefined;
    const { total } = main;
    if (!main.total) main = plan.plain ? main : await search("loose");
    else if (!plan.plain) {
      // The most demanding one that still finds enough. Fewer than that are worth a look too: they're the best there are.
      for (let low = 0, high = steps.length, n = 0; main.total > TOO_MANY && high - low > 1 && n < NARROWING; n++) {
        const step = Math.min(high - 1, low + (main.total > FAR_TOO_MANY ? 2 : 1));
        const found = await search(steps[step]);
        if (found.total >= ENOUGH) [main, low] = [found, step];
        else {
          if (found.total) best = found;
          high = step;
        }
      }
    }
    this.last = {
      req: { slot: req.slot, goal: req.goal, resists: req.resists, attributes: req.attributes, defences: plan.defences }, keys: plan.keys, league,
      total: total || main.total, main, best, affixes: askedFor(main.body, plan),
      pages: [...(best ? [pageOf(best, best)] : []), pageOf(main, main)], spread: false,
      asked: new Set(), listings: [], check: Math.max(PAGE, req.check || 0),
    };
    await this.look(signal);
  }

  /** Trade site search id that shows just this listing. */
  searchIdFor(listing: string): string | undefined {
    const result = this.state.results.find((r) => r.id === listing);
    if (!result?.seller || !this.last) return undefined;
    const { best, main } = this.last;
    return itemSearchId((best?.named.includes(listing) ? best : main).body, result);
  }

  /** Continues a stopped run, or checks more than was asked for. */
  async more(): Promise<void> {
    if (this.state.status === "running" || !this.last || !this.remaining()) return;
    if (this.last.asked.size >= this.last.check) this.last.check = this.last.asked.size + PAGE;
    this.set({ status: "running", message: "Loading listings…" });
    await this.run((signal) => this.look(signal));
  }

  private async run(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const abort = (this.abort = new AbortController());
    this.set({});
    try {
      await work(abort.signal);
      this.set({ status: "done", message: "", waitUntil: undefined });
    } catch (err) {
      const stopped = abort.signal.aborted;
      this.log("upgrades:", stopped ? "stopped" : `failed: ${(err as Error).message}`);
      this.set({ status: stopped ? "done" : "error", message: stopped ? "Stopped." : (err as Error).message, waitUntil: undefined });
    }
  }

  private async plan(req: UpgradeRequest, skills: string[], signal: AbortSignal): Promise<UpgradePlan> {
    const plan = await this.bridge.upgradePlan(req, skills);
    if (plan.plain) return { ...plan, needs: list(plan.needs), keys: list(plan.keys), skills: list(plan.skills), sets: [], weights: [] };
    const step = await this.steps(signal);
    return { ...plan, needs: list(plan.needs), keys: list(plan.keys), skills: list(plan.skills), sets: list(step.sets), weights: list(step.weights), focus: focus(step.focus), strict: focus(step.strict), top: focus(step.top) };
  }

  private async steps(signal: AbortSignal): ReturnType<FinderBridge["upgradeStep"]> {
    for (;;) {
      if (signal.aborted) throw new TradeError("stopped", "Stopped.");
      const step = await this.bridge.upgradeStep();
      if (step.done) return step;
      this.set({ message: step.phase === "affixes" ? `Scoring affixes… ${step.count ?? 0} of ${step.total ?? "?"}` : "Trying combinations…" });
    }
  }

  private waiting = (message: string) => (ms: number) =>
    this.set({ message, waitUntil: ms > 1500 ? Date.now() + ms : undefined });

  /** The same search again within 10 minutes costs no requests. */
  private async search(body: unknown, league: string, signal: AbortSignal, paced = false): Promise<Found> {
    const key = JSON.stringify([league, body]);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;
    if (paced) await this.pace(signal);
    const reply = await this.client.search(league, body, signal, this.waiting("Searching…"));
    if (paced) this.lastFetch = Date.now();
    this.log("upgrades: search total", reply.total, "named", reply.result.length, JSON.stringify(body));
    const found: Found = { at: Date.now(), body, id: reply.id, total: reply.total, named: reply.result };
    this.cache.set(key, found);
    if (this.cache.size > 30) this.cache.delete(this.cache.keys().next().value!);
    return found;
  }

  private known(): Entries {
    return new Map([...this.entries].map(([id, e]) => [id, e.entry]));
  }

  private left(page: Page): string[] {
    return page.found?.named.filter((id) => !this.last!.asked.has(id)) ?? [];
  }

  /**
   * Fetches and rates listings until there are enough: the few best, then 20 of the main search, then in
   * turn from every part of the price range. Rated after every request, so stopping halfway loses nothing.
   */
  private async look(signal: AbortSignal): Promise<void> {
    const run = this.last!;
    this.showSearch();
    while (run.asked.size < run.check) {
      if (signal.aborted) throw new TradeError("stopped", "Stopped.");
      const start = run.pages.find((p) => p.found && this.left(p).length && (p.whole === run.best || p.asked < FIRST));
      if (start && !run.spread) {
        const left = this.left(start);
        await this.fetch(start, start.whole === run.best || !start.asked ? left.slice(0, FETCH_SIZE) : spread(left, FETCH_SIZE), signal);
        continue;
      }
      if (!run.spread) {
        run.spread = true;
        const page = run.pages.at(-1)!;
        const prices = higherPrices(run.main, this.known(), run.check);
        prices.forEach((from, i) => run.pages.push({ ...pageOf(run.main), from, to: prices[i + 1]?.min }));
        page.to = prices[0]?.min;
        if (!prices.length) page.end = true;
        continue;
      }
      // A part that was just searched for gets its first listings before the next search.
      const unopened = run.pages.find((p) => !p.found);
      if (unopened && !run.pages.some((p) => p.found && !p.asked && this.left(p).length)) {
        await this.open(unopened, unopened.from!, signal);
        continue;
      }
      const open = run.pages.filter((p) => this.left(p).length).sort((a, b) => a.asked - b.asked)[0];
      if (open) {
        await this.fetch(open, pickListings(this.left(open), FETCH_SIZE), signal);
        continue;
      }
      // Everything named is checked: fill the gaps in between.
      const gap = run.pages.find((p) => !p.end);
      if (!gap) break;
      const from = nextPrice(gap.found!, this.known());
      if (!from || (gap.to && from.min >= gap.to)) gap.end = true;
      else await this.open(gap, from, signal);
    }
    this.showSearch();
  }

  private async fetch(page: Page, ids: string[], signal: AbortSignal): Promise<void> {
    const run = this.last!;
    const missing = ids.filter((id) => !this.entries.has(id));
    if (missing.length) {
      if (run.asked.size >= FIRST) await this.pace(signal);
      this.lastFetch = Date.now();
      const listings = await this.client.listings(missing, page.found!.id, signal, this.waiting("Loading listings…"));
      this.lastFetch = Date.now();
      for (const id of missing) this.entries.set(id, { at: Date.now(), entry: listings.find((l) => String(l.id) === id) ?? null });
    }
    for (const id of ids) run.asked.add(id);
    page.asked += ids.length;
    const listings = ids.map((id) => this.entries.get(id)?.entry).filter(Boolean);
    run.listings.push(...listings);
    if (listings.length) await this.rate(listings);
    else this.showSearch();
  }

  /** Searches for a part of the price range. */
  private async open(page: Page, from: Price, signal: AbortSignal): Promise<void> {
    const run = this.last!;
    const found = await this.search(pricedFrom(page.whole.body, from.min, from.currency), run.league, signal, true);
    // Nothing new here means searching on from the same price again.
    page.found = found;
    page.end = found.total <= found.named.length || !this.left(page).length;
  }

  /** One request per PACE_MS after the first listings, whatever kind it is. */
  private async pace(signal: AbortSignal): Promise<void> {
    const { asked, main, check } = this.last!;
    const next = this.lastFetch + PACE_MS;
    this.set({ message: `${asked.size} of ${Math.min(main.total, check)} listings checked.`, waitUntil: next > Date.now() ? next : undefined });
    await pause(next - Date.now(), signal);
  }

  /** How many could still be checked. */
  private remaining(): number {
    const { pages, spread, main, asked, check } = this.last!;
    if (spread && pages.every((p) => p.end && !this.left(p).length)) return 0;
    const rest = Math.max(0, main.total - asked.size);
    return asked.size < check ? Math.min(rest, check - asked.size) : Math.min(PAGE, rest);
  }

  private async rate(listings: any[]): Promise<void> {
    const { req, keys } = this.last!;
    this.set({ message: `Calculating ${listings.length} listings…`, waitUntil: undefined });
    const started = Date.now();
    const rated = await this.bridge.rateListings(req, keys, listings);
    this.log("upgrades: PoB rated", listings.length, "in", Date.now() - started, "ms");
    const results = rated.flatMap((r, i): UpgradeResult[] => (r.error ? [] : [this.result(listings[i], r)]));
    const failed = rated.filter((r) => r.error);
    if (failed.length) this.log("upgrades: unreadable listings", failed.length, failed[0].error);
    this.set({ results: [...this.state.results, ...results].sort((a, b) => b.score - a.score) });
    this.showSearch();
  }

  private showSearch(): void {
    const run = this.last!;
    const more = this.remaining();
    this.set({ search: { id: run.main.id, total: run.total, narrowed: run.main.total < run.total ? run.main.total : undefined, looked: run.asked.size, spread: run.pages.length > (run.best ? 2 : 1),
      left: run.asked.size < run.check ? more : 0, more, asked: run.affixes } });
  }

  private result(entry: any, rated: Rated): UpgradeResult {
    const { item, listing } = entry;
    const price = listing?.price;
    return {
      id: String(entry.id),
      name: plain(item.name) || plain(item.typeLine),
      base: plain(item.typeLine || item.baseType),
      type: plain(item.baseType),
      rarity: String(item.rarity ?? "Rare"),
      price: price?.amount ? { amount: Number(price.amount), currency: String(price.currency) } : undefined,
      seller: String(listing?.account?.name ?? ""),
      online: !!listing?.account?.online,
      whisper: typeof listing?.whisper === "string" ? listing.whisper : undefined,
      corrupted: !!item.corrupted,
      implicits: [...grantedSkills(item), ...modLines(item.enchantMods), ...modLines(item.runeMods), ...modLines(item.implicitMods)],
      mods: ["fracturedMods", "explicitMods", "craftedMods", "desecratedMods"].flatMap((k) => modLines(item[k])),
      score: rated.score,
      damage: rated.damage,
      defence: rated.defence,
      ehp: rated.ehp,
      resists: { ...rated.resists, changes: list(rated.resists.changes) },
      skills: list(rated.skills),
      core: rated.core,
      missing: list(rated.missing),
      attributesKept: rated.attributesKept,
      gains: list(rated.gains),
      loses: list(rated.loses),
      level: rated.level,
    };
  }

  private set(patch: Partial<UpgradeState>): void {
    this.state = { ...this.state, ...patch };
    this.emit("change", this.state);
  }
}
