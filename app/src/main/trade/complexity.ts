// The site refuses searches it finds too complex, and allows less without a login. It doesn't say how
// much, and that changes: what was fine one day was refused the next. So: try, and remember what was too much.
import { TradeError } from "./client";

const FORGET_MS = 60 * 60 * 1000;

/**
 * Roughly what a search costs. The numbers are PoB's (4 per affix or group, 3 per other filter), except for
 * totals like Armour: a search with one was refused moments after a bigger one without it went through.
 */
export function cost(body: any): number {
  const { stats, filters } = body.query;
  const affixes = stats.reduce((sum: number, g: any) => sum + (g.filters.length ? 4 + 4 * g.filters.length : 0), 0);
  return Object.entries<any>(filters).reduce((sum, [name, group]) => sum + Object.keys(group.filters).length * (name === "equipment_filters" ? 6 : 3), affixes);
}

export class Complexity {
  private refused?: { cost: number; at: number };
  private log: (...parts: unknown[]) => void;
  constructor(log: (...parts: unknown[]) => void) {
    this.log = log;
  }

  private tooMuch(body: unknown): boolean {
    if (this.refused && Date.now() - this.refused.at > FORGET_MS) this.refused = undefined;
    return !!this.refused && cost(body) >= this.refused.cost;
  }

  /** The first of these searches the site accepts, from the full one to the simplest. Skips what's as big as one it refused. */
  async first<T>(bodies: unknown[], search: (body: any) => Promise<T>): Promise<T> {
    let error: unknown;
    for (const [i, body] of bodies.entries()) {
      // The simplest one gets its chance, unless it's what was just refused.
      if (this.tooMuch(body) && (error || i < bodies.length - 1)) continue;
      try {
        return await search(body);
      } catch (err) {
        if (!(err instanceof TradeError) || err.code !== "rejected" || !/complex/i.test(err.message)) throw err;
        error = err;
        this.log("trade: too complex,", cost(body), JSON.stringify(body));
        this.refused = { cost: Math.min(cost(body), this.refused?.cost ?? Infinity), at: Date.now() };
      }
    }
    this.log("trade: nothing simpler to try");
    throw new TradeError("rejected", "The trade site refused this search as too complex, even with fewer filters. Try fewer must-haves.");
  }
}
