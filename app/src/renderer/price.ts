// "Price check" tab: what to ask for, similar items for sale and what they suggest it's worth.
import { addedTrait, findStats, STAT_KINDS } from "../shared/price-stats";
import { convert, fitting } from "../shared/money";
import type { PriceDiff, PriceEstimate, PriceListing, PriceResult, PriceStat, PriceState, PriceTrait, PriceWish, Settings } from "../shared/types";
import { $, CURRENCY, el, money, priceFormat } from "./common";

const valueFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const SAVED = "price-listing";
const RELATION: Record<PriceResult["relation"], [string, string]> = {
  same: ["As good", "good"],
  better: ["Better", "good"],
  worse: ["Weaker", "muted"],
  mixed: ["Different", "muted"],
};

const amount = (n: number) => (n >= 10000 ? "10,000+" : valueFormat.format(n));
const rounded = (n: number) => priceFormat.format(n >= 20 ? Math.round(n) : Math.round(n * 10) / 10 || Math.round(n * 100) / 100);
/** For conversions, where a price can be a tiny part of a Divine Orb. */
const smallFormat = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2 });
const converted = (n: number) => (n < 1 ? smallFormat.format(n) : rounded(n));
/** "+120 to maximum Life" from "# to maximum Life" and 120. */
function filled(t: Pick<PriceTrait, "text" | "value" | "prop">): string {
  if (t.value === undefined) return bare(t.text);
  const value = valueFormat.format(t.value);
  if (/# to #/.test(t.text)) return `${t.text.replace("# to #", "#").replace("#", value)} (average)`;
  return t.text.includes("#") ? t.text.replace("#", value) : /\d/.test(t.text) ? t.text : `${value}${/Resistance/.test(t.text) ? "%" : ""} ${t.text}`;
}
/** The same as in the app's price-query. */
const searchable = (t: PriceTrait) => (t.ids.length > 0 || !!t.prop) && !t.negative && !((t.value ?? 1) < 0);
/** Without the number, for "40 less maximum Life". */
const bare = (text: string) => text.replace(/^Adds # to # /, "").replace(/^#%? ?(to |increased |of )?/, "").replace(/#/g, "").trim();

function ago(ms: number): string {
  const h = (Date.now() - ms) / 3_600_000;
  return h < 1 ? "now" : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`;
}

export function initPrice(app: () => Settings, save: (patch: Partial<Settings>) => Promise<void>): { refresh(): void } {
  let state: PriceState = { status: "idle", message: "", wishes: [], results: [] };
  /** Edited here until "Search". */
  let wishes: PriceWish[] = [];
  /** Stats the user added, along with their wishes. */
  let added: PriceTrait[] = [];
  const traits = () => [...(state.item?.traits.filter((t) => !t.added) ?? []), ...added];
  let problem = "";
  const opened = new Set<string>();
  const listing = $<HTMLSelectElement>("pc-listing");
  const skip = $<HTMLInputElement>("pc-skip");
  const go = $<HTMLButtonElement>("pc-go");
  const refine = $<HTMLButtonElement>("pc-refine");
  const buttons = { closer: $<HTMLButtonElement>("pc-closer"), wider: $<HTMLButtonElement>("pc-wider"), more: $<HTMLButtonElement>("pc-more") };
  const wanted = localStorage.getItem(SAVED);
  if (wanted && [...listing.options].some((o) => o.value === wanted)) listing.value = wanted;

  go.addEventListener("click", async () => {
    problem = "";
    if (state.status === "running") return void window.api.stopPrice();
    try {
      await window.api.startPrice(listing.value as PriceListing);
    } catch (err) {
      problem = (err as Error).message.replace(/^.*?Error: /, "");
    }
    renderStatus();
  });
  listing.addEventListener("change", () => {
    localStorage.setItem(SAVED, listing.value);
    renderControls();
  });
  refine.addEventListener("click", () => void window.api.refinePrice(wishes, added, listing.value as PriceListing));
  buttons.closer.addEventListener("click", () => void window.api.movePrice(-1));
  buttons.wider.addEventListener("click", () => void window.api.movePrice(1));
  buttons.more.addEventListener("click", () => void window.api.morePrice());
  $("pc-open").addEventListener("click", () => void window.api.openPriceSearch());
  skip.addEventListener("change", async () => {
    await save({ skipCheap: skip.checked });
    renderEstimate();
  });

  function renderStatus(): void {
    const box = $("pc-status");
    const left = state.waitUntil ? Math.ceil((state.waitUntil - Date.now()) / 1000) : 0;
    box.className = problem || state.status === "error" ? "warn" : "muted";
    box.textContent = problem || (left > 0 ? `${state.message} Next request to the trade site in ${left} s, to stay within its limits` : state.message);
  }
  setInterval(() => { if (state.waitUntil) renderStatus(); }, 500);

  /** The listing type the last search used, to know whether searching again changes anything. */
  let searched = "";
  const chosen = () => JSON.stringify([wishes, listing.value]);
  function renderControls(): void {
    const running = state.status === "running";
    go.textContent = running ? "Stop" : "Check the item on my clipboard";
    const same = chosen() === searched && !!state.search;
    refine.disabled = running || !state.item;
    add.disabled = running;
    if (running) openPicker(false);
    refine.textContent = same ? "Refresh" : "Search";
    refine.title = same ? "Searches again for what's for sale now" : "";
    const s = state.search;
    buttons.closer.disabled = running || !s || s.step === 0;
    buttons.wider.disabled = running || !s || s.step >= s.steps - 1;
    buttons.more.hidden = running || !s?.more;
    buttons.more.textContent = `Compare ${s?.more} more`;
    refine.classList.toggle("primary", !refine.disabled && !same);
    renderChips();
  }

  const badge = (text: string, cls = "", title = "") => {
    const b = el("span", `pc-badge ${cls}`, text);
    b.title = title;
    return b;
  };
  function renderChips(): void {
    const { item } = state;
    if (!item) return;
    const usable = traits().filter(searchable).length;
    const ticked = wishes.filter((w) => w.use !== "off").length;
    $("pc-chips").replaceChildren(
      badge(item.type),
      ...(item.level ? [badge(`Item level ${item.level}`)] : []),
      ...(item.corrupted ? [badge("Corrupted", "bad")] : []),
      ...(usable ? [badge(`${ticked} of ${usable} affixes`)] : []),
    );
  }

  /** "68% Total Elemental Resistance" with the number standing out. The badge says that it's an implicit. */
  function label(t: PriceTrait): Array<Node | string> {
    const text = filled(t).replace(" (implicit)", "");
    const at = /[+\-]?\d[\d.,]*%?/.exec(t.value === undefined ? "" : text);
    return at ? [text.slice(0, at.index), el("b", "", at[0]), text.slice(at.index + at[0].length)] : [text];
  }
  function badges(t: PriceTrait): HTMLElement[] {
    const odds = t.oneIn && t.oneIn > 1 ? `About 1 in ${valueFormat.format(t.oneIn)} ${state.item?.rarity === "UNIQUE" ? "copies" : "affixes"} roll this well${state.item?.rarity === "UNIQUE" ? "" : " (estimated by poe2db.tw)"}` : "";
    return [
      ...(t.added ? [badge(STAT_KINDS[t.added], "", t.added === "any" ? "Explicit, implicit, fractured and so on: one of them has to be enough" : "")] : []),
      ...(t.implicit ? [badge("Implicit", "", "From the base type")] : []),
      ...(t.prop ? [badge("Total", "", "Everything on the item that adds to this")] : []),
      ...(!t.added && /^pseudo\./.test(t.ids[0] ?? "") ? [badge("Pseudo", "", "Everything on the item that adds to this")] : []),
      ...(t.tier && t.tiers && t.tiers > 1 ? [badge(`Tier ${t.tier}`, t.tier <= 2 ? "top" : "", `Of ${t.tiers}, 1 is the best. ${odds}`)]
        : odds ? [badge(`1 in ${valueFormat.format(t.oneIn!)}`, t.oneIn! >= 4 ? "top" : "", odds)] : []),
      ...(t.special ? [badge("Special", "top", "Normal affixes can't give this: corruption, Breach and so on")] : []),
    ];
  }
  function heads(): HTMLElement {
    const row = el("div", "pc-trait pc-trait-heads");
    row.append(el("span", "", "Must"), el("span", "", "Nice"), el("span"));
    return row;
  }
  function traitRow(t: PriceTrait): HTMLElement {
    const wish = wishes.find((w) => w.key === t.key)!;
    const row = el("div", "pc-trait");
    // Must, nice, or neither: ignored.
    const boxes = (["must", "nice"] as const).map((use) => {
      const box = el("input");
      box.type = "checkbox";
      box.dataset.use = use;
      box.title = use === "must" ? "Must have" : "Nice to have: the search may drop it to find enough";
      box.setAttribute("aria-label", `${use === "must" ? "Must have" : "Nice to have"}: ${filled(t)}`);
      return box;
    });
    const name = el("span", "pc-affix");
    name.append(...label(t));
    const text = el("div");
    const marks = el("div", "pc-badges");
    marks.append(...badges(t));
    if (t.added) {
      const remove = el("button", "link", "Remove");
      remove.disabled = state.status === "running";
      remove.addEventListener("click", () => {
        added = added.filter((x) => x !== t);
        wishes = wishes.filter((w) => w.key !== t.key);
        renderTraits();
      });
      marks.append(remove);
    }
    text.append(name, marks);
    row.append(...boxes, text);
    const can = searchable(t);
    const running = state.status === "running";
    for (const box of boxes) box.disabled = !can || running;
    if (!can) {
      row.classList.add("off");
      row.title = (t.value ?? 0) < 0 || t.negative ? "A drawback, so it isn't searched for" : "The trade site can't search for this";
      return row;
    }
    const limits = el("div", "pc-limits");
    // Without typed limits the app picks one, and shows it in grey.
    const draw = () => {
      for (const box of boxes) box.checked = wish.use === box.dataset.use;
      row.classList.toggle("off", wish.use === "off");
      limits.classList.toggle("own", wish.min !== undefined || wish.max !== undefined);
    };
    const settle = () => {
      draw();
      renderControls();
    };
    for (const box of boxes) {
      box.addEventListener("change", () => {
        wish.use = box.checked ? (box.dataset.use as PriceWish["use"]) : "off";
        settle();
      });
    }
    if ((t.value !== undefined || t.added) && t.key !== "skill") {
      const asked = [...(state.search?.asked.all ?? []), ...(state.search?.asked.any ?? [])].find((a) => a.key === t.key);
      for (const side of ["min", "max"] as const) {
        const box = el("input");
        box.type = "number";
        box.step = "any";
        box.disabled = running;
        box.value = wish[side] === undefined ? "" : String(wish[side]);
        box.placeholder = side === "min" && asked?.min !== undefined ? valueFormat.format(asked.min) : side;
        box.title = side === "min" ? "Left empty, the app picks one" : "Leaves out better ones";
        box.setAttribute("aria-label", `${side === "min" ? "Minimum" : "Maximum"} ${bare(t.text)}`);
        box.addEventListener("input", () => {
          const n = Number(box.value);
          if (box.value && Number.isFinite(n)) {
            wish[side] = n;
            if (wish.use === "off") wish.use = "must";
          } else delete wish[side];
          settle();
        });
        box.addEventListener("keydown", (e) => { if (e.key === "Enter" && !refine.disabled) refine.click(); });
        limits.append(box);
      }
      row.append(limits);
    }
    draw();
    return row;
  }
  function renderTraits(): void {
    const { item } = state;
    $("pc-hint").hidden = !!item;
    if (!item) return;
    $("pc-name").textContent = item.name === item.base ? item.base : `${item.name}, ${item.base}`;
    $("pc-traits").replaceChildren(...(traits().length ? [heads(), ...traits().map(traitRow)] : [el("p", "muted", "No affixes: compared by base type only.")]));
    renderControls();
  }

  // --- adding a stat
  const add = $<HTMLButtonElement>("pc-add");
  const find = $<HTMLInputElement>("pc-find");
  const kind = $<HTMLSelectElement>("pc-kind");
  let stats: PriceStat[] | undefined;
  kind.append(new Option("All", ""), ...Object.entries(STAT_KINDS).map(([value, name]) => new Option(name, value)));
  function openPicker(open: boolean): void {
    $("pc-picker").hidden = !open;
    add.setAttribute("aria-expanded", String(open));
  }
  add.addEventListener("click", async () => {
    const open = $("pc-picker").hidden === true;
    openPicker(open);
    if (!open) return;
    find.value = kind.value = "";
    find.focus();
    renderStats();
    try {
      stats ??= await window.api.priceStats();
      renderStats();
    } catch (err) {
      $("pc-stats").replaceChildren(el("p", "warn", (err as Error).message.replace(/^.*?Error: /, "")));
    }
  });
  find.addEventListener("input", () => renderStats());
  kind.addEventListener("change", () => renderStats());
  find.addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.querySelector<HTMLButtonElement>("#pc-stats .pc-stat")?.click();
    if (e.key === "Escape") {
      openPicker(false);
      add.focus();
    }
  });
  function renderStats(): void {
    if (!state.item) return;
    const hits = stats && findStats(stats, find.value, kind.value, state.item.parts);
    $("pc-stats").scrollTop = 0;
    $("pc-stats").replaceChildren(...(!hits ? [el("p", "muted", "Loading…")] : !hits.length ? [el("p", "muted", find.value ? "No stat like that" : "Type to search all stats")] : hits.map(({ stat, value }) => {
      const row = el("button", "pc-stat");
      row.append(el("span", "", stat.text), el("span", "muted", value === undefined ? "" : `yours ${valueFormat.format(value)}`), badge(STAT_KINDS[stat.kind]));
      row.addEventListener("click", () => addStat(stat));
      return row;
    })));
  }
  function addStat(stat: PriceStat): void {
    const same = traits().find((t) => t.ids.length === stat.ids.length && t.ids.every((id) => stat.ids.includes(id)));
    if (same) wishes.find((w) => w.key === same.key)!.use = "must";
    else {
      const trait = addedTrait(stat, state.item!);
      // It takes the place of the affixes it's made of. Asking for those too would keep the search narrow.
      const covered = new Set(state.item!.parts.filter((p) => p.ids.some((id) => stat.ids.includes(id))).flatMap((p) => p.keys));
      wishes = [...wishes.map((w) => (covered.has(w.key) ? { key: w.key, use: "off" as const } : w)), { key: trait.key, use: "must" }];
      added = [...added, trait];
    }
    openPicker(false);
    renderTraits();
  }

  /** In divine, or below about one in whichever of exalted and chaos the listings use more. */
  const fit = (n: number, currency: string) => fitting({ amount: n, currency }, state.worths ?? {}, state.results.flatMap((r) => r.price?.currency ?? []));
  const cost = (n: number, currency: string, mark = "") => {
    const m = fit(n, currency);
    return money(rounded(m.amount) + mark, m.currency);
  };
  const tipRow = (label: string, value?: Node | string) => {
    const row = el("div", "tip-row");
    row.append(el("span", "", label), value ?? "");
    return row;
  };
  /** The price in each main currency, and what those are worth. */
  function conversions(e: PriceEstimate): HTMLElement[] {
    const worths = state.worths ?? {};
    const known = ["divine", "exalted", "chaos"].filter((c) => convert({ amount: 1, currency: e.currency }, c, worths) !== undefined);
    if (known.length < 2) return [];
    const show = (n: number, c: string) => converted(convert({ amount: n, currency: e.currency }, c, worths)!);
    const box = el("div", "pc-rates");
    for (const c of known) {
      const [low, high] = [show(e.low, c), e.high === undefined ? undefined : show(e.high, c)];
      const single = high !== undefined && (high === low || e.high! / Math.max(e.low, 1e-9) < 1.1);
      box.append(tipRow(`In ${CURRENCY[c]}`, money(high === undefined ? `${low}+` : single ? high : `${low} – ${high}`, c)));
    }
    const [first, ...others] = known;
    const rate = el("div", "muted");
    rate.append(money("1", first), ...others.flatMap((c) => [" = ", money(converted(convert({ amount: 1, currency: first }, c, worths)!), c)]));
    box.append(rate);
    return [box];
  }
  /** 10 – 30, or 4.4+ when nothing as good is for sale. */
  function range(e: PriceEstimate): Array<Node | string> {
    if (e.high === undefined) {
      const parts: Array<Node | string> = [cost(e.low, e.currency, "+")];
      if (e.guess) {
        const guess = el("span", "pc-guess", "maybe ~");
        guess.append(cost(e.guess, e.currency));
        parts.push(guess);
      }
      return parts;
    }
    return e.high / Math.max(e.low, 1e-9) < 1.1 ? ["~", cost(e.high, e.currency)] : [cost(e.low, e.currency), " – ", cost(e.high, e.currency)];
  }
  function reasons(e: PriceEstimate): HTMLElement[] {
    const others = e.from - e.asGood;
    return [
      ...conversions(e),
      e.high === undefined ? tipRow("As good as yours: none for sale") : tipRow(`Cheapest of ${e.asGood} at least as good`, cost(e.high, e.currency)),
      ...(others ? [tipRow(`Usual price of ${others} weaker or different`, cost(e.usual, e.currency))] : []),
      ...(e.guess ? [tipRow("Guess, from how prices climb with better affixes", cost(e.guess, e.currency))] : []),
      el("div", "muted", `${e.sure ? "" : "Rough: there are few close matches. "}Asking prices, not sales.`),
    ];
  }
  function renderEstimate(): void {
    const { search, item } = state;
    skip.checked = app().skipCheap;
    $("pc-found").hidden = !item;
    $("pc-item").hidden = !search;
    $("pc-heads").hidden = !state.results.length;
    if (!item) return;
    const e = skip.checked ? state.estimate : state.estimateAll;
    const running = state.status === "running";
    $("pc-price").replaceChildren(...(e ? range(e) : [running ? "Comparing…" : !search ? "No price yet" : !search.total ? "Nothing like it for sale" : "Too few to say"]));
    $("pc-price").classList.toggle("none", !e);
    $("pc-why").replaceChildren(...(e ? reasons(e) : running || !search ? [] : ["Try Wider, or untick an affix."]));
    $("pc-rough").hidden = !e || e.sure;
    const cheap = state.results.filter((r) => r.cheap).length;
    $("pc-skip-row").hidden = !cheap;
    $("pc-skip-note").textContent = `Leave out ${cheap} unusually cheap`;
    if (!search) return;
    $("pc-count").textContent = `${amount(search.total)} for sale · ${search.compared} compared · step ${search.step + 1} of ${search.steps}`;
    const asks = (list: typeof search.asked.all) => list.map((a) => `${bare(a.text)}${a.min === undefined ? "" : ` ${valueFormat.format(a.min)}${a.max === undefined ? "+" : ""}`}${a.max === undefined ? "" : ` up to ${valueFormat.format(a.max)}`}`).join(", ");
    const { base, all, any, least, dropped } = search.asked;
    $("pc-asked").replaceChildren(...[
      `${amount(search.total)} for sale match${search.close ? `, plus ${search.close} closer` : ""}.${search.total > 50 ? " The site only names the 50 cheapest." : ""}`,
      base ? `Only ${base}` : "",
      all.length ? `Has ${asks(all)}` : "",
      any.length ? `At least ${least} of: ${asks(any)}` : "",
      dropped.length ? `Not asked for, as the trade site found that too complex: ${dropped.map(bare).join(", ")}` : "",
      "Step 1 is the same item, the last one anything like it.",
    ].filter(Boolean).map((line) => el("div", "", line)));
  }

  /** short: for the one-line rows, where the full text is a click away. */
  function chip(d: PriceDiff, short = false): HTMLElement {
    const full = bare(d.text);
    const name = short ? full.replace(/^Total | damage to Attacks$|maximum /g, "").replace(/Resistance\b/, "Res").replace("Rarity of Items found", "Rarity") : full;
    const n = valueFormat.format(Math.abs(d.change ?? 0));
    return d.kind === "missing" ? el("span", "bad", `no ${name}`)
      : d.kind === "extra" ? el("span", "good", `also ${d.change ? `${n} ` : ""}${name}`)
      : el("span", d.kind === "more" ? "good" : "bad", `${d.kind === "more" ? "+" : "−"}${n} ${name}`);
  }
  /** One line per listing. Opens to its affixes and what can be done with it. */
  function line(r: PriceResult): HTMLElement {
    const box = el("details", `pc-result${r.cheap ? " cheap" : ""}`);
    box.dataset.id = r.id;
    box.open = opened.has(r.id);
    const head = el("summary", "pc-line");
    const price = el("b", "", r.price ? "" : "No price");
    if (r.price) price.append(money(priceFormat.format(r.price.amount), r.price.currency));
    const bait = r.cheap ? (r.whisper ? "Unusually cheap: could be bait" : "Unusually cheap: a bargain, or priced by mistake") : "";
    if (bait) {
      price.append(" ?");
      price.title = bait;
    }
    const diffs = (brief: boolean) => [el("span", RELATION[r.relation][1], RELATION[r.relation][0]), ...r.diffs.map((d) => chip(d, brief))];
    const short = el("span", "pc-diffs");
    short.append(...diffs(true));
    head.append(price, el("span", "", `${Math.round(r.similarity * 100)}%`), short, el("span", "muted", r.listed ? ago(r.listed) : ""));

    const more = el("div", "pc-more");
    if (bait) more.append(el("div", "warn", bait));
    const all = el("div", "up-changes");
    all.append(...diffs(false));
    more.append(all);
    const title = el("div", "", `${r.name}${r.base !== r.name ? `, ${r.base}` : ""}${r.level ? `, item level ${r.level}` : ""}`);
    if (r.corrupted !== state.item?.corrupted) title.append(el("span", "warn", r.corrupted ? " Corrupted" : " Not corrupted"));
    more.append(title);
    for (const m of r.implicits) more.append(el("div", "muted", m));
    for (const m of r.mods) more.append(el("div", "", m));
    const foot = el("div", "row");
    if (r.price && r.worth && state.estimateAll && r.price.currency !== fit(r.worth, state.estimateAll.currency).currency) {
      const worth = el("span", "muted", "Worth ");
      worth.append(cost(r.worth, state.estimateAll.currency));
      foot.append(worth);
    }
    foot.append(el("span", "muted", r.seller));
    if (r.seller) {
      const find = el("button", "link", "Find this item");
      find.addEventListener("click", () => void window.api.findPriced(r.id));
      foot.append(find);
    }
    if (r.whisper) {
      const copy = el("button", "link", "Copy whisper");
      copy.addEventListener("click", async () => { copy.textContent = (await window.api.copyPriceWhisper(r.id)) ? "Copied" : "Not available"; });
      foot.append(copy);
    }
    more.append(foot);
    box.append(head, more);
    return box;
  }
  function renderResults(): void {
    for (const d of document.querySelectorAll<HTMLDetailsElement>("#pc-results details")) {
      if (d.open) opened.add(d.dataset.id!);
      else opened.delete(d.dataset.id!);
    }
    $("pc-results").replaceChildren(...state.results.map(line));
  }

  function update(s: PriceState): void {
    const before = state;
    state = s;
    const drawn = (x: PriceState) => JSON.stringify([x.results.map((r) => [r.id, r.cheap, r.relation]), x.item?.name]);
    const key = (x: PriceState) => JSON.stringify([x.item, x.wishes, x.status === "running", x.search?.asked]);
    if (key(before) !== key(s)) {
      if (s.status === "running") problem = "";
      // Edits made since are kept, unless there's a new search.
      if (JSON.stringify([before.item, before.wishes]) !== JSON.stringify([s.item, s.wishes])) {
        wishes = s.wishes.map((w) => ({ ...w }));
        added = s.item?.traits.filter((t) => t.added) ?? [];
      }
      if (s.status === "running") searched = chosen();
      renderTraits();
    }
    renderControls();
    renderStatus();
    renderEstimate();
    if (drawn(before) !== drawn(s)) renderResults();
  }
  window.api.onPrice(update);
  void window.api.priceState().then(update);
  return { refresh: renderEstimate };
}
