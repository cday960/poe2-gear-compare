// The stash list: what the scans of special stash tabs found, with prices from the in-game currency
// exchange. Reading a tab needs no request; prices come from the hourly file in trade/rates.ts.
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import type { StashItem, StashState, StashTab } from "../../shared/types";
import type { Rates } from "../trade/rates";
import digits from "./digits.json";
import layoutFile from "./layouts.json";
import { isSure, panelOf, readTab, whichTab, type Digits, type Layout, type Picture } from "./read";

interface NamedLayout extends Layout { label: string; slots: Array<Layout["slots"][number] & { name?: string }> }
const layouts = layoutFile as NamedLayout[];
type SavedTab = StashTab & { league: string };

export class StashError extends Error {}

export class Stash extends EventEmitter {
  private tabs: SavedTab[] = [];
  private league?: string;
  private market?: { league: string; found?: Awaited<ReturnType<Rates["hour"]>> };
  private loading = false;
  constructor(private file: string, private rates: Pick<Rates, "hour">, private log: (...parts: unknown[]) => void) {
    super();
  }

  load(): void {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"));
      if (Array.isArray(saved?.tabs)) this.tabs = saved.tabs.filter((t: SavedTab) => layouts.some((l) => l.tab === t?.tab) && Array.isArray(t.items));
    } catch {
      /* nothing scanned yet */
    }
  }

  private save(): void {
    try {
      writeFileSync(this.file, JSON.stringify({ tabs: this.tabs }));
    } catch (err) {
      this.log("stash: couldn't save", (err as Error).message);
    }
    this.emit("change", this.state);
  }

  /** Only what belongs to the character's league: elsewhere things have other prices, and it's another stash. */
  get state(): StashState {
    const found = this.market?.league === this.league ? this.market?.found : undefined;
    const tabs = this.tabs.filter((t) => t.league === this.league);
    const ids = new Set(tabs.flatMap((t) => t.items.map((i) => i.id)));
    return {
      league: this.league,
      tabs,
      prices: Object.fromEntries([...(found?.prices ?? [])].filter(([id]) => ids.has(id))),
      worths: Object.fromEntries(found?.rates ?? []),
      pricedAt: found && (found.hour + 3600) * 1000,
      loading: this.loading,
    };
  }

  setLeague(league: string | undefined): void {
    if (league === this.league) return;
    this.league = league;
    this.emit("change", this.state);
  }

  /** At most one request an hour, and none while there's nothing to price. */
  async refreshPrices(): Promise<void> {
    const league = this.league;
    if (!league || !this.tabs.some((t) => t.league === league)) return;
    this.loading = true;
    this.emit("change", this.state);
    const found = await this.rates.hour(league);
    this.loading = false;
    // Old prices are better than none.
    if (found || this.market?.league !== league) this.market = { league, found };
    this.emit("change", this.state);
  }

  /** shot: the game's window. Throws a StashError when there's no special tab to be seen. */
  scan(shot: Picture): StashTab {
    if (!this.league) throw new StashError("The stash list needs to know your league. Import your character in Path of Building 2 first.");
    const start = Date.now();
    const panel = panelOf(shot);
    const seen = whichTab(panel, layouts);
    this.log("stash: picture", `${shot.width}x${shot.height},`, seen ? `${seen.layout.tab} ${(seen.share * 100).toFixed(0)}%` : "no tab recognised");
    if (!seen) throw new StashError("No special stash tab found. Open one, like Currency, Essence or Runes, and keep the mouse off its items so that nothing covers them.");
    const layout = seen.layout as NamedLayout;
    const items: StashItem[] = [];
    let others = 0;
    for (const r of readTab(panel, layout, digits as Digits)) {
      const { id, name } = layout.slots[r.slot];
      if (id && name) items.push({ id, name, count: r.count, sure: isSure(r) });
      else others++;
    }
    const tab: SavedTab = { tab: layout.tab, label: layout.label, at: Date.now(), league: this.league, items, others, covered: seen.covered };
    this.log("stash: read", `${items.length} items in ${Date.now() - start}ms,`, "unsure:", items.filter((i) => !i.sure).map((i) => `${i.name} ${i.count}`), "others:", others, "covered:", seen.covered);
    this.tabs = [...this.tabs.filter((t) => t.tab !== tab.tab || t.league !== tab.league), tab];
    this.save();
    return tab;
  }

  /** What the user says is there. */
  correct(tab: string, id: string, count: number): void {
    const item = this.tabs.find((t) => t.tab === tab && t.league === this.league)?.items.find((i) => i.id === id);
    if (!item || !Number.isInteger(count) || count < 0 || count > 99_999) return;
    item.count = count;
    item.sure = true;
    this.save();
  }

  remove(tab: string): void {
    this.tabs = this.tabs.filter((t) => t.tab !== tab || t.league !== this.league);
    this.save();
  }
}
