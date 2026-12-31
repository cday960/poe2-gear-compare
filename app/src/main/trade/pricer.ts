// The price check: finds the strictest search that still has enough for sale, and compares what it finds.
import { EventEmitter } from "node:events";
import { withAdded } from "../../shared/price-stats";
import type { PriceAsked, PriceItem, PriceListing, PricePart, PriceResult, PriceState, PriceTrait, PriceWish } from "../../shared/types";
import { all, FETCH_SIZE, TradeError, type TradeClient } from "./client";
import { cheapOnes, compare, estimate, inOneCurrency } from "./estimate";
import { list, listingInfo, spread } from "./finder";
import { buildPriceSearch, defaultWishes, LEANEST, ladder, strictness, wished, type Rung } from "./price-query";
import { itemSearchId } from "./query";
import type { RateList, Rates } from "./rates";

/** Enough to say something about the price. */
const ENOUGH = 10;
/** The site names the 50 cheapest. With more for sale, the most similar ones could be missing: they cost more. */
const TOO_MANY = 50;
/** Searches in one check, at most. */
const SEARCHES = 3;
/** Listings to compare in one check. The user can ask for more. */
const CHECK = 20;
/** How many times fewer a search finds per bit of strictness, as log2: affixes go together more than chance has it. */
const SLOPE = 0.6;
const AIM = Math.log2(Math.sqrt(ENOUGH * TOO_MANY));
const MORE = 20;
const CACHE_MS = 10 * 60 * 1000;

/** Lua's empty lists arrive as {}. */
const partsOf = (parts?: PricePart[]): PricePart[] => list(parts).map((p) => ({ ...p, ids: list(p.ids), keys: list(p.keys) }));

export interface PriceBridge {
  priceItem(itemText: string): Promise<PriceItem>;
  priceListings(listings: unknown[]): Promise<Array<{ traits?: PriceTrait[]; parts?: PricePart[]; error?: string }>>;
}

interface Found {
  at: number;
  step: number;
  body: any;
  asked: PriceAsked;
  id: string;
  total: number;
  named: string[];
}

/** Emits "change" with every new state. */
export class PriceChecker extends EventEmitter {
  private abort?: AbortController;
  private searches = new Map<string, Found>();
  private entries = new Map<string, { at: number; entry: any; traits?: PriceTrait[]; parts: PricePart[] }>();
  private known?: RateList;
  private run?: { league: string; listing: PriceListing; rungs: Rung[]; main: Found; close?: Found; asked: Set<string>; check: number };
  /** A check that came in while another one was running. */
  private next?: () => Promise<void>;
  state: PriceState = { status: "idle", message: "", wishes: [], results: [] };

  private bridge: PriceBridge;
  private client: TradeClient;
  private rates: Rates;
  private log: (...parts: unknown[]) => void;
  constructor(bridge: PriceBridge, client: TradeClient, rates: Rates, log: (...parts: unknown[]) => void) {
    super();
    this.bridge = bridge;
    this.client = client;
    this.rates = rates;
    this.log = log;
  }

  stop(): void {
    this.next = undefined;
    this.abort?.abort();
  }

  /** Another item. Replaces a check that's still running. */
  async start(itemText: string, listing: PriceListing, league: string): Promise<void> {
    if (this.state.status === "running") {
      this.next = () => this.start(itemText, listing, league);
      this.abort?.abort();
      return;
    }
    this.run = undefined;
    this.state = { status: "running", message: "Reading the item…", wishes: [], results: [] };
    await this.work(async (signal) => {
      const read = await this.bridge.priceItem(itemText);
      const item: PriceItem = { ...read, traits: list(read.traits).map((t) => ({ ...t, ids: list(t.ids) })), parts: partsOf(read.parts) };
      this.log("price:", item.rarity, item.name, "/", item.base, item.traits.map((t) => `${t.value ?? ""} ${t.text} (${t.weight.toFixed(1)})`).join(", "));
      this.set({ item, wishes: defaultWishes(item) });
      await this.find(listing, league, signal);
    });
  }

  /** The same item with other wishes, and stats the user added. With the same ones: what's for sale now, from the step it's at. */
  async refine(wishes: PriceWish[], added: PriceTrait[], listing: PriceListing, league: string): Promise<void> {
    if (this.state.status === "running" || !this.state.item) return;
    const last = this.run;
    if (last && last.league === league && last.listing === listing && JSON.stringify(wishes) === JSON.stringify(this.state.wishes)) {
      this.searches.clear();
      this.entries.clear();
      return this.move(0);
    }
    this.run = undefined;
    const item = { ...this.state.item, traits: [...this.state.item.traits.filter((t) => !t.added), ...added] };
    this.set({ status: "running", message: "Searching…", item, wishes, results: [], search: undefined, estimate: undefined, estimateAll: undefined });
    await this.work((signal) => this.find(listing, league, signal));
  }

  /** One step wider (1) or closer to the item (-1), or the same one again. */
  async move(by: 1 | 0 | -1): Promise<void> {
    const run = this.run;
    const step = (run?.main.step ?? 0) + by;
    if (this.state.status === "running" || !run?.rungs[step]) return;
    this.set({ status: "running", message: "Searching…" });
    await this.work(async (signal) => {
      const main = await this.search(step, run.rungs, run.listing, run.league, signal);
      this.run = { ...run, main, close: undefined, asked: new Set(), check: CHECK };
      this.set({ results: [], estimate: undefined, estimateAll: undefined });
      await this.look(signal);
    });
  }

  /** Continues a stopped check, or compares more listings. */
  async more(): Promise<void> {
    if (this.state.status === "running" || !this.run || !this.left().length) return;
    if (this.run.asked.size >= this.run.check) this.run.check = this.run.asked.size + MORE;
    this.set({ status: "running", message: "Loading listings…" });
    await this.work((signal) => this.look(signal));
  }

  /** Trade site search id that shows just this listing. */
  searchIdFor(listing: string): string | undefined {
    const result = this.state.results.find((r) => r.id === listing);
    if (!result?.seller || !this.run) return undefined;
    const { close, main } = this.run;
    return itemSearchId((close?.named.includes(listing) ? close : main).body, result);
  }

  private async work(job: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const abort = (this.abort = new AbortController());
    this.set({});
    try {
      await job(abort.signal);
      if (abort.signal.aborted) throw new TradeError("stopped", "Stopped.");
      this.set({ status: "done", message: "", waitUntil: undefined });
    } catch (err) {
      const stopped = abort.signal.aborted;
      this.log("price:", stopped ? "stopped" : `failed: ${(err as Error).message}`);
      this.set({ status: stopped ? "done" : "error", message: stopped ? "Stopped." : (err as Error).message, waitUntil: undefined });
    }
    const next = this.next;
    this.next = undefined;
    if (next) await next();
  }

  private waiting = (message: string) => (ms: number) => this.set({ message, waitUntil: ms > 1500 ? Date.now() + ms : undefined });

  private async search(step: number, rungs: Rung[], listing: PriceListing, league: string, signal: AbortSignal): Promise<Found> {
    const leaner = Array.from({ length: LEANEST + 1 }, (_, lean) => buildPriceSearch(this.state.item!, this.state.wishes, rungs[step], listing, lean));
    return this.client.complexity.first(leaner.map((s) => s.body), (body) => this.send(body, leaner.find((s) => s.body === body)!.asked, step, rungs.length, league, signal));
  }

  private async send(body: any, asked: PriceAsked, step: number, steps: number, league: string, signal: AbortSignal): Promise<Found> {
    const key = JSON.stringify([league, body]);
    const hit = this.searches.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit, step, asked };
    const reply = await this.client.search(league, body, signal, this.waiting("Searching…"));
    this.log("price: step", step + 1, "of", steps, "total", reply.total, "named", reply.result.length, JSON.stringify(body));
    const found: Found = { at: Date.now(), step, body, asked, id: reply.id, total: reply.total, named: reply.result };
    this.searches.set(key, found);
    if (this.searches.size > 30) this.searches.delete(this.searches.keys().next().value!);
    return found;
  }

  /**
   * Starts halfway, then goes to the step that should have 10 to 50 for sale, going by how many the
   * ones before had. Uniques start with the strictest: there are often plenty, and that settles it.
   */
  private async find(listing: PriceListing, league: string, signal: AbortSignal): Promise<void> {
    for (const [id, e] of this.entries) if (Date.now() - e.at > CACHE_MS) this.entries.delete(id);
    const rates = this.rates.get(league);
    const rungs = ladder(this.state.item!, this.state.wishes);
    const tried: Found[] = [];
    const strict = rungs.map((r) => strictness(this.state.item!, this.state.wishes, r));
    const next = (low: number, high: number): number => {
      if (!tried.length) return this.state.item!.rarity === "UNIQUE" ? 0 : (low + high) >> 1;
      const known = tried.map((f) => ({ x: strict[f.step], y: Math.log2(f.total || 0.5) })).sort((a, b) => Math.abs(a.y - AIM) - Math.abs(b.y - AIM));
      const [a, b] = known;
      const slope = b && a.x !== b.x ? Math.max(0.1, (a.y - b.y) / (b.x - a.x)) : SLOPE;
      const off = (step: number) => Math.abs(a.y - slope * (strict[step] - a.x) - AIM);
      let best = low;
      for (let step = low; step <= high; step++) if (off(step) < off(best)) best = step;
      return best;
    };
    for (let low = 0, high = rungs.length - 1; low <= high && tried.length < SEARCHES; ) {
      const step = next(low, high);
      const found = await this.search(step, rungs, listing, league, signal);
      tried.push(found);
      if (found.total > TOO_MANY) high = step - 1;
      else if (found.total < ENOUGH) low = step + 1;
      else break;
    }
    const byStep = [...tried].sort((a, b) => a.step - b.step);
    // The strictest with enough. If none has, the one with the most.
    const main = byStep.find((f) => f.total >= ENOUGH) ?? [...tried].sort((a, b) => b.total - a.total)[0];
    const close = byStep.filter((f) => f.step < main.step && f.total).at(-1);
    this.known = await rates;
    this.run = { league, listing, rungs, main, close, asked: new Set(), check: CHECK };
    await this.look(signal);
  }

  /** What's still to be compared: the closest matches, the cheapest, then spread over the prices. */
  private left(asked = this.run!.asked): string[] {
    const { main, close } = this.run!;
    const close10 = (close?.named ?? []).filter((id) => !asked.has(id));
    // Usually the wider search named them too. Then they can share a request with others.
    if (close10.some((id) => !main.named.includes(id))) return close10;
    return [...close10, ...main.named.filter((id) => !asked.has(id) && !close10.includes(id))];
  }

  private async look(signal: AbortSignal): Promise<void> {
    const run = this.run!;
    this.show();
    // Which ones doesn't depend on what the others turn out to be, so they're all requested at once.
    const planned = new Set(run.asked);
    const batches: string[][] = [];
    while (planned.size < run.check) {
      const left = this.left(planned);
      if (!left.length) break;
      const first = run.close?.named.includes(left[0]) || !run.main.named.some((id) => planned.has(id) && !run.close?.named.includes(id));
      const ids = first ? left.slice(0, FETCH_SIZE) : spread(left, FETCH_SIZE);
      for (const id of ids) planned.add(id);
      batches.push(ids);
    }
    await all(batches.map((ids) => this.load(ids, signal)));
    const { results, estimate: e } = this.state;
    this.log("price: compared", results.map((r) => `${r.price ? `${r.price.amount} ${r.price.currency}` : "?"} ${Math.round(r.similarity * 100)}% ${r.relation}${r.cheap ? " cheap" : ""}`).join(", "), "=>", JSON.stringify(e));
  }

  private async load(ids: string[], signal: AbortSignal): Promise<void> {
    const run = this.run!;
    const missing = ids.filter((id) => !this.entries.has(id));
    if (missing.length) {
      const source = ids.every((id) => run.main.named.includes(id)) ? run.main : run.close!;
      const listings = await this.client.listings(missing, source.id, signal, this.waiting("Loading listings…"));
      const read = listings.length ? await this.bridge.priceListings(listings) : [];
      const failed = read.filter((r) => r.error);
      if (failed.length) this.log("price: unreadable listings", failed.length, failed[0].error);
      for (const id of missing) {
        const i = listings.findIndex((l) => String(l.id) === id);
        this.entries.set(id, { at: Date.now(), entry: listings[i] ?? null, traits: read[i]?.error ? undefined : list(read[i]?.traits), parts: partsOf(read[i]?.parts) });
      }
    }
    for (const id of ids) run.asked.add(id);
    this.show();
  }

  /** Works everything out again from the listings loaded so far. */
  private show(): void {
    const { main, close, asked, rungs } = this.run!;
    const { item, wishes } = this.state;
    // An added stat this item doesn't have only narrows the search: there's nothing to compare.
    const used = [...wished(item!, wishes, "must"), ...wished(item!, wishes, "nice")].filter((t) => !t.added || t.value !== undefined);
    const ignored = item!.traits.filter((t) => !used.includes(t));
    const results: PriceResult[] = [];
    const prices = new Map<string, { amount: number; currency: string }>();
    for (const id of asked) {
      const known = this.entries.get(id);
      if (!known?.entry || !known.traits) continue;
      const info = listingInfo(known.entry);
      results.push({ ...info, ...compare(used, ignored, withAdded(known.traits, known.parts, used)), level: Number(known.entry.item?.ilvl) || undefined, listed: Date.parse(known.entry.listing?.indexed) || undefined });
      if (info.price) prices.set(id, info.price);
    }
    const { currency, values, worths } = inOneCurrency([main.named, ...(close ? [close.named] : [])], prices, this.known);
    const cheap = cheapOnes(results, values);
    for (const r of results) {
      r.cheap = cheap.has(r.id) || undefined;
      r.worth = values.get(r.id);
    }
    results.sort((a, b) => b.similarity - a.similarity || (a.worth ?? Infinity) - (b.worth ?? Infinity));
    this.set({
      results,
      worths,
      estimate: estimate(results.filter((r) => !r.cheap), values, currency),
      estimateAll: estimate(results, values, currency),
      search: { id: main.id, total: main.total, close: close?.total, compared: asked.size, more: Math.min(MORE, this.left().length), step: main.step, steps: rungs.length, asked: main.asked },
    });
  }

  private set(patch: Partial<PriceState>): void {
    this.state = { ...this.state, ...patch };
    this.emit("change", this.state);
  }
}
