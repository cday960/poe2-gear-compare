// The upgrade finder: plan affix combinations with PoB, search for them, rate every listing.
import { EventEmitter } from "node:events";
import type { UpgradeFocus, UpgradePlan, UpgradeRequest, UpgradeResult, UpgradeSet, UpgradeState } from "../../shared/types";
import { FETCH_SIZE, TradeError, type TradeClient } from "./client";
import { buildSearch, itemSearchId, type Strictness } from "./query";

/** Listings looked at right away: half the cheapest ones, half spread over the rest. */
const FIRST = 20;
/** After those, one request per this long. A burst got us locked out by a limit the site doesn't list. */
const PACE_MS = 8000;
/** The site names 50 at most (seen in real runs), cheapest first. With far more for sale the good ones are never seen. */
const TOO_MANY = 150;
const ENOUGH = 20;
const CACHE_MS = 10 * 60 * 1000;

type Rating = Pick<UpgradeRequest, "slot" | "goal" | "resists" | "attributes">;
type Rated = Pick<UpgradeResult, "score" | "damage" | "defence" | "ehp" | "resists" | "skills" | "core" | "missing" | "attributesKept" | "gains" | "loses" | "level">;

export interface FinderBridge {
  upgradePlan(req: UpgradeRequest, skills: string[]): Promise<UpgradePlan>;
  upgradeStep(): Promise<{ done: boolean; phase?: string; count?: number; total?: number; sets?: UpgradeSet[]; weights?: UpgradePlan["weights"]; focus?: UpgradeFocus; strict?: UpgradeFocus }>;
  rateListings(req: Rating, skills: string[], listings: unknown[]): Promise<Array<Rated & { error?: string }>>;
}

/** Lua can't tell an empty list from an empty object. */
const list = <T>(x: T[] | undefined): T[] => (Array.isArray(x) ? x : []);

/** "[ItemStat|Shown text]" is the site's markup for keywords. */
const plain = (s: unknown) => String(s ?? "").replace(/\[(?:[^\]|]*\|)?([^\]]*)\]/g, "$1");
const modLines = (mods: unknown): string[] =>
  Array.isArray(mods) ? mods.map((m) => plain(typeof m === "string" ? m : (m as any)?.description)).filter(Boolean) : [];

const focus = (f: UpgradeFocus | undefined): UpgradeFocus | undefined => f && { ...f, core: list(f.core), any: list(f.any) };

/** The site lists granted skills apart from the other implicits. */
const grantedSkills = (item: any): string[] =>
  list<any>(item?.grantedSkills).map((g) => plain(g?.values?.[0]?.[0])).filter(Boolean).map((s) => `Grants Skill: ${s}`);

/** The site sends up to 50 ids, cheapest first. */
export function pickListings(ids: string[], size: number): string[] {
  const cheapest = Math.min(size / 2, ids.length);
  const rest = ids.slice(cheapest);
  const count = Math.min(size - cheapest, rest.length);
  // Ends with the most expensive one.
  return [...ids.slice(0, cheapest), ...Array.from({ length: count }, (_, i) => rest[Math.ceil(((i + 1) * rest.length) / count) - 1])];
}

/** Waits, or returns early when stopped (the next request then throws). */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", done);
  });

/** A search and the listings fetched for it so far. Kept, so nothing is requested twice. */
interface Found {
  at: number;
  body: unknown;
  id: string;
  total: number;
  left: string[];
  listings: any[];
}

/** Emits "change" with every new state. */
export class UpgradeFinder extends EventEmitter {
  private abort?: AbortController;
  private cache = new Map<string, Found>();
  private lastFetch = 0;
  /** The run that can be continued. */
  private last?: { found: Found; req: Rating; keys: string[] };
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
    this.state = { status: "running", message: "Scoring affixes…", sets: [], results: [] };
    await this.run(async (signal) => {
      const plan = await this.plan(req, skills, signal);
      if (!plan.sets.length) throw new Error(`No affix on this item type improves your ${{ damage: "damage", defence: "effective HP", both: "damage or effective HP" }[req.goal]}.`);
      this.set({ skills: plan.skills, current: plan.current, wanted: plan.wanted, goal: req.goal, resists: req.resists, attributes: req.attributes, needs: plan.needs, weights: plan.weights.slice(0, 8).map((w) => ({ text: w.text, gain: w.gain })),
        sets: plan.sets.map((s) => ({ affixes: s.affixes, predicted: s.score })) });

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
      let found = await search("normal");
      // One more search at most: with lower rolls if nothing is for sale, or better ones if there's
      // so much that the site would only name the cheapest.
      if (!found.total) found = await search("loose");
      else if (plan.strict && found.total > TOO_MANY) {
        const better = await search("strict");
        if (better.total >= ENOUGH) found = better;
      }
      this.last = { found, req: { slot: req.slot, goal: req.goal, resists: req.resists, attributes: req.attributes }, keys: plan.keys };
      if (found.listings.length) await this.rate(found.listings);
      await this.look(signal);
    });
  }

  /** Trade site search id that shows just this listing. */
  searchIdFor(listing: string): string | undefined {
    const result = this.state.results.find((r) => r.id === listing);
    return result?.seller && this.last ? itemSearchId(this.last.found.body, result) : undefined;
  }

  /** Continues a stopped run. */
  async more(): Promise<void> {
    if (this.state.status === "running" || !this.last?.found.left.length) return;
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
    for (;;) {
      if (signal.aborted) throw new TradeError("stopped", "Stopped.");
      const step = await this.bridge.upgradeStep();
      if (step.done) return { ...plan, needs: list(plan.needs), keys: list(plan.keys), skills: list(plan.skills), sets: list(step.sets), weights: list(step.weights), focus: focus(step.focus), strict: focus(step.strict) };
      this.set({ message: step.phase === "affixes" ? `Scoring affixes… ${step.count ?? 0} of ${step.total ?? "?"}` : "Trying combinations…" });
    }
  }

  private waiting = (message: string) => (ms: number) =>
    this.set({ message, waitUntil: ms > 1500 ? Date.now() + ms : undefined });

  /** The same search again within 10 minutes costs no requests. */
  private async search(body: unknown, league: string, signal: AbortSignal): Promise<Found> {
    const key = JSON.stringify([league, body]);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;
    const reply = await this.client.search(league, body, signal, this.waiting("Searching…"));
    this.log("upgrades: search total", reply.total, "named", reply.result.length, JSON.stringify(body));
    const found: Found = { at: Date.now(), body, id: reply.id, total: reply.total, left: reply.result, listings: [] };
    this.cache.set(key, found);
    if (this.cache.size > 30) this.cache.delete(this.cache.keys().next().value!);
    return found;
  }

  /**
   * Fetches and rates everything the search named (up to 50): the first 20 right away, the rest
   * slowly. Rated after every request, so stopping halfway loses nothing.
   */
  private async look(signal: AbortSignal): Promise<void> {
    const { found } = this.last!;
    this.showSearch();
    const all = found.listings.length + found.left.length;
    let first = found.listings.length ? [] : pickListings(found.left, FIRST);
    while (found.left.length) {
      const part = first.length ? first.slice(0, FETCH_SIZE) : pickListings(found.left, FETCH_SIZE);
      if (!first.length) {
        this.set({ message: `${found.listings.length} of ${all} listings checked, loading the rest slowly…`, waitUntil: undefined });
        await pause(this.lastFetch + PACE_MS - Date.now(), signal);
      }
      first = first.slice(FETCH_SIZE);
      this.lastFetch = Date.now();
      const listings = await this.client.listings(part, found.id, signal, this.waiting("Loading listings…"));
      this.lastFetch = Date.now();
      found.left = found.left.filter((id) => !part.includes(id));
      found.listings.push(...listings);
      await this.rate(listings);
    }
  }

  private async rate(listings: any[]): Promise<void> {
    const { req, keys } = this.last!;
    this.set({ message: `Calculating ${listings.length} listings…`, waitUntil: undefined });
    const rated = listings.length ? await this.bridge.rateListings(req, keys, listings) : [];
    const results = rated.flatMap((r, i): UpgradeResult[] => (r.error ? [] : [this.result(listings[i], r)]));
    const failed = rated.filter((r) => r.error);
    if (failed.length) this.log("upgrades: unreadable listings", failed.length, failed[0].error);
    this.set({ results: [...this.state.results, ...results].sort((a, b) => b.score - a.score) });
    this.showSearch();
  }

  private showSearch(): void {
    const { id, total, listings, left } = this.last!.found;
    this.set({ search: { id, total, looked: listings.length, left: left.length } });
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
