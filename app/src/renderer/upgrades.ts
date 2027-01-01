// "Find upgrades" tab: pick a slot and must-have affixes, then see real listings ranked by DPS.
import type { AppState, Settings, UpgradeAffix, UpgradeChoice, UpgradeMarket, UpgradeOptions, UpgradeRequest, UpgradeResult, UpgradeSlot, UpgradeState, UpgradeType } from "../shared/types";

import { $, el, money, priceFormat } from "./common";

const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const SAVED = "upgrades";
const SHOWN = 30;

type Chosen = UpgradeAffix & { want: number };

const percent = (ratio: number) => `${ratio >= 1 ? "+" : "−"}${Math.abs((ratio - 1) * 100).toFixed(1)}%`;
const signed = (n: number) => `${n > 0 ? "+" : "−"}${nf.format(Math.abs(n))}`;

/** Weapons are for damage, armour for defence, and gloves and jewellery for both. */
function defaultGoals(s: UpgradeSlot, type: string): string[] {
  if (s.weaponSet && !/Shield|Buckler/.test(type)) return ["damage", "ignore"];
  return [/Gloves|Ring|Amulet|Quiver/.test(type) ? "both" : "defence", "keep"];
}

export function initUpgrades(app: () => { settings: Settings; state: AppState }, onTab: (tab: string) => void): { refresh(): void } {
  let options: UpgradeOptions | undefined;
  let optionsFor = "";
  let chosen: Chosen[] = [];
  const opened = new Set<string>();
  let result: UpgradeState = { status: "idle", message: "", sets: [], results: [] };
  /** The ranking on screen. It waits until everything is checked, or the user presses Stop. */
  let ranked: UpgradeResult[] = [];
  /** What's picked under "Affixes that help most". Unticked affixes stay so in the other sets. */
  let picked = 0;
  let unticked = new Set<string>();

  const slot = $<HTMLSelectElement>("up-slot");
  const type = $<HTMLSelectElement>("up-type");
  const defences = $<HTMLSelectElement>("up-defences");
  const base = $<HTMLSelectElement>("up-base");
  const rarity = $<HTMLSelectElement>("up-rarity");
  const unique = $<HTMLSelectElement>("up-unique");
  const affix = $<HTMLInputElement>("up-affix");
  const suggest = $("up-suggest");
  const price = $<HTMLInputElement>("up-price");
  const goal = $<HTMLSelectElement>("up-goal");
  const resists = $<HTMLSelectElement>("up-resists");
  const attributes = $<HTMLSelectElement>("up-attributes");
  const currency = $<HTMLSelectElement>("up-currency");
  const listing = $<HTMLSelectElement>("up-listing");
  const check = $<HTMLSelectElement>("up-check");
  const go = $<HTMLButtonElement>("up-go");
  const more = $<HTMLButtonElement>("up-more");
  const refine = $<HTMLButtonElement>("up-refine");
  const usable = $<HTMLInputElement>("up-only-usable");
  const keepDamage = $<HTMLInputElement>("up-keep-damage");
  const keepDefence = $<HTMLInputElement>("up-keep-defence");

  /** Goal, resistances and attributes per item type, as last chosen. */
  let goals: Record<string, string[]> = {};
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED) ?? "{}");
    if (saved.price) price.value = saved.price;
    if (saved.currency) currency.value = saved.currency;
    if (saved.listing) listing.value = saved.listing;
    if (saved.check) check.value = saved.check;
    goals = saved.goals ?? {};
  } catch {
    /* start with the defaults */
  }
  const save = () => localStorage.setItem(SAVED, JSON.stringify({ price: price.value, currency: currency.value, listing: listing.value, check: check.value, goals }));
  for (const input of [price, currency, listing, check]) input.addEventListener("change", save);

  // --- tabs
  const show = (tab: string) => {
    for (const name of ["settings", "upgrades", "price", "stash"]) {
      $(`page-${name}`).hidden = name !== tab;
      $(`tab-${name}`).classList.toggle("on", name === tab);
    }
    if (tab === "upgrades") refresh();
    onTab(tab);
    window.scrollTo(0, 0);
  };
  $("tab-settings").addEventListener("click", () => show("settings"));
  $("tab-upgrades").addEventListener("click", () => show("upgrades"));
  $("tab-price").addEventListener("click", () => show("price"));
  $("tab-stash").addEventListener("click", () => show("stash"));
  $("up-skills-edit").addEventListener("click", () => {
    show("settings");
    $("skills").scrollIntoView({ block: "center" });
  });
  window.api.onShowTab(show);

  // --- form
  const current = () => options?.slots.find((s) => s.slot === slot.value);
  const affixes = () => options?.affixes[options.types[type.value]?.category ?? ""] ?? [];

  async function loadOptions(): Promise<void> {
    const { state } = app();
    const key = `${state.characterLoadedAt}`;
    if (!state.character || state.bridge !== "ready" || key === optionsFor) return;
    optionsFor = key;
    try {
      options = await window.api.upgradeOptions();
    } catch {
      optionsFor = "";
      return;
    }
    const before = [slot.value, type.value, base.value, unique.value, defences.value];
    slot.replaceChildren(...options.slots.map((s) => new Option(`${s.label}: ${s.item}`, s.slot)));
    if (options.slots.some((s) => s.slot === before[0])) slot.value = before[0];
    onSlot();
    // Keep the choices after a sync, if they're still possible.
    if (slot.value !== before[0]) return;
    if (before[1] !== type.value && current()?.types.includes(before[1])) {
      type.value = before[1];
      onType();
    }
    if ([...defences.options].some((o) => o.value === before[4])) defences.value = before[4];
    renderBases();
    if ([...base.options].some((o) => o.value === before[2])) base.value = before[2];
    if ([...unique.options].some((o) => o.value === before[3])) unique.value = before[3];
    renderRarity();
  }

  function group(label: string, items: HTMLOptionElement[]): HTMLOptGroupElement[] {
    if (!items.length) return [];
    const g = el("optgroup");
    g.label = label;
    g.append(...items);
    return [g];
  }

  /** Option values: "" any, or [base, granted skill] as JSON. */
  function renderBases(): void {
    const info = options?.types[type.value];
    const bases = (info?.bases ?? []).filter((b) => !defences.value || b.defences === defences.value);
    const option = (b: UpgradeType["bases"][number]) =>
      new Option(b.grants ? `${b.name} (${b.grants})` : b.name, JSON.stringify([b.name, b.ambiguous ? b.grants ?? "" : ""]));
    const groups = [...new Set(bases.map((b) => b.group ?? ""))].sort();
    base.replaceChildren(
      new Option("Any base", ""),
      ...group("By granted skill", (info?.grants ?? []).map((g) => new Option(`Any that grants ${g}`, JSON.stringify(["", g])))),
      // The same name can turn up twice; the site can't tell those apart unless they grant a skill.
      ...groups.flatMap((g) => {
        const seen = new Set<string>();
        const list = bases.filter((b) => (b.group ?? "") === g).map(option).filter((o) => !seen.has(o.value) && seen.add(o.value));
        return group(g || "One base", list);
      }),
    );
    // A sceptre's aura or minions are usually why it's worn.
    const s = current();
    const same = JSON.stringify(["", s?.grants]);
    if (s && s.type === "Sceptre" && s.type === type.value && s.grants && info?.grants.includes(s.grants)) base.value = same;
  }

  /** One unique leaves no base to choose, and needs a rarity that allows it. */
  function renderRarity(): void {
    const possible = rarity.value === "any" || rarity.value === "unique";
    if (!possible) unique.value = "";
    unique.hidden = $("up-unique-label").hidden = !possible || unique.options.length < 2;
    base.disabled = defences.disabled = !!unique.value;
  }
  rarity.addEventListener("change", renderRarity);
  unique.addEventListener("change", renderRarity);

  function renderDefences(): void {
    const all = options?.types[type.value]?.defences;
    const kinds = Array.isArray(all) ? all : [];
    const named = (kind: string) => kind.split("/").join(", ").replace(/, ([^,]*)$/, " and $1");
    defences.replaceChildren(new Option("Any", ""), ...kinds.map((k) => new Option(k.includes("/") ? named(k) : `${k} only`, k)));
    defences.hidden = $("up-defences-label").hidden = kinds.length < 2;
  }
  defences.addEventListener("change", renderBases);

  function onSlot(): void {
    const s = current();
    const types = s ? [s.type, ...s.types.filter((t) => t !== s.type)] : [];
    type.replaceChildren(...types.map((t, i) => new Option(i ? t : `${t} (as now)`, t)));
    type.hidden = $("up-type-label").hidden = types.length < 2;
    onType();
  }
  slot.addEventListener("change", onSlot);

  function onType(): void {
    const s = current();
    if (s) [goal.value, resists.value, attributes.value = "need"] = goals[type.value] ?? defaultGoals(s, type.value);
    renderDefences();
    renderBases();
    const uniques = options?.types[type.value]?.uniques;
    // An empty list from the engine arrives as an object.
    unique.replaceChildren(new Option("Not a certain one", ""), ...(Array.isArray(uniques) ? uniques : []).map((u) => new Option(`${u.name} (${u.base})`, JSON.stringify(u))));
    renderRarity();
    renderGoal();
    const ids = new Set(affixes().map((a) => a.id));
    chosen = chosen.filter((c) => ids.has(c.id));
    renderChosen();
    renderButton();
  }
  type.addEventListener("change", onType);

  function renderGoal(): void {
    for (const id of ["up-skills-label", "up-skills-row"]) $(id).hidden = goal.value === "defence";
  }
  for (const input of [goal, resists, attributes]) {
    input.addEventListener("change", () => {
      const s = current();
      if (s) goals[type.value] = [goal.value, resists.value, attributes.value];
      save();
      renderGoal();
    });
  }

  function renderChosen(): void {
    $("up-chosen").replaceChildren(
      ...chosen.map((c) => {
        const row = el("div", "up-chip");
        const min = el("input", "num");
        min.type = "number";
        min.min = "0";
        min.step = "any";
        min.value = String(c.want);
        min.setAttribute("aria-label", `Minimum for ${c.text}`);
        min.addEventListener("change", () => (c.want = Math.max(0, Number(min.value) || 0)));
        const remove = el("button", "link", "remove");
        remove.addEventListener("click", () => {
          chosen = chosen.filter((x) => x !== c);
          renderChosen();
        });
        row.append(el("span", "", c.text), el("span", "muted", "at least"), min, remove);
        return row;
      }),
    );
  }

  function add(a: UpgradeAffix): void {
    if (!chosen.some((c) => c.id === a.id)) chosen.push({ ...a, want: Math.max(1, Math.floor(a.min)) });
    affix.value = "";
    suggest.hidden = true;
    renderChosen();
  }

  function renderSuggestions(): void {
    // "%life", "+5% life" and "life" are all the same.
    const words = affix.value.toLowerCase().split(/[\s\d#%+.]+/).filter(Boolean);
    const fits = (a: UpgradeAffix) => words.every((w) => a.text.toLowerCase().includes(w));
    const matches = words.length ? affixes().filter(fits) : [];
    suggest.hidden = !words.length;
    suggest.replaceChildren(
      ...matches.map((a) => {
        const b = el("button", "", a.text);
        b.append(el("span", "muted", a.total ? `pseudo, up to ${a.max}` : `${a.min} to ${a.max}`));
        if (a.total) b.title = "Everything on the item that adds to this, from any affix";
        b.addEventListener("click", () => add(a));
        return b;
      }),
    );
    if (matches.length || !words.length) return;
    // The shortest is the closest: "#% increased maximum Life", not the one for minions.
    const closest = Object.values(options?.affixes ?? {}).flat().filter(fits).sort((a, b) => a.text.length - b.text.length)[0];
    const others = Object.entries(options?.types ?? {}).filter(([, t]) => options?.affixes[t.category]?.some((a) => a.id === closest?.id)).map(([name]) => name).sort();
    suggest.append(el("span", "muted", closest ? `Not on this item type. "${closest.text}" is found on: ${others.join(", ")}` : "No affix like that"));
  }
  affix.addEventListener("input", renderSuggestions);
  affix.addEventListener("keydown", (e) => {
    if (e.key === "Enter") (suggest.querySelector("button") as HTMLButtonElement | null)?.click();
    if (e.key === "Escape") suggest.hidden = true;
  });

  function market(): UpgradeMarket {
    const max = Number(price.value);
    return { maxPrice: max > 0 ? max : undefined, currency: currency.value, listing: listing.value as UpgradeRequest["listing"], check: Number(check.value) };
  }

  go.addEventListener("click", () => {
    if (result.status === "running") return void window.api.stopUpgrades();
    const [wantBase, wantGrants] = base.value && !unique.value ? (JSON.parse(base.value) as string[]) : [];
    const req: UpgradeRequest = {
      slot: slot.value,
      itemType: type.value !== current()?.type ? type.value : undefined,
      base: wantBase || undefined,
      grants: wantGrants || undefined,
      defences: (!unique.value && defences.value) || undefined,
      rarity: rarity.value as UpgradeRequest["rarity"],
      unique: unique.value ? JSON.parse(unique.value) : undefined,
      goal: goal.value as UpgradeRequest["goal"],
      resists: resists.value as UpgradeRequest["resists"],
      attributes: attributes.value as UpgradeRequest["attributes"],
      mustHave: chosen.map((c) => ({ id: c.id, min: c.want })),
      ...market(),
    };
    void window.api.startUpgrades(req);
  });

  more.addEventListener("click", () => window.api.moreUpgrades());
  $("up-open").addEventListener("click", () => window.api.openUpgradeSearch());

  // --- which affixes to search for
  const choice = (): UpgradeChoice => ({
    set: picked,
    off: (result.sets[picked]?.affixes ?? []).flatMap((a, i) => (!a.required && unticked.has(a.name) ? [i] : [])),
  });

  function renderRefine(): void {
    const set = result.sets[picked];
    const running = result.status === "running";
    const want = choice();
    const none = !!set && want.off.length === set.affixes.length;
    const m = result.market;
    const now = market();
    const same = JSON.stringify(want) === JSON.stringify(result.choice) && m?.maxPrice === now.maxPrice && m?.currency === now.currency && m?.listing === now.listing && m?.check === now.check;
    // The same again only makes sense when it didn't get to a search.
    refine.disabled = running || !set || none || (same && !!result.search);
    $("up-refine-note").textContent = none ? "Tick at least one affix." : running || !same ? "" : "Pick another set, or untick affixes to find more items.";
  }

  function renderSets(): void {
    const running = result.status === "running";
    $("up-searches").replaceChildren(
      ...result.sets.map((s, i) => {
        const row = el("div", "up-search");
        const head = el("label");
        const radio = el("input");
        radio.type = "radio";
        radio.name = "up-set";
        radio.checked = i === picked;
        radio.disabled = running;
        radio.addEventListener("change", () => {
          picked = i;
          renderSets();
          document.querySelectorAll<HTMLInputElement>('input[name="up-set"]')[i]?.focus();
        });
        const text = el("span");
        text.append(el("b", s.predicted >= 1 ? "good" : "muted", percent(s.predicted)), i === picked ? " with all of these" : ` with ${s.affixes.map((a) => a.name).join(" + ")}`);
        head.append(radio, text);
        row.append(head);
        if (i !== picked) return row;
        const list = el("div", "up-picks");
        for (const a of s.affixes) {
          const line = el("label");
          const tick = el("input");
          tick.type = "checkbox";
          tick.checked = a.required || !unticked.has(a.name);
          tick.disabled = running || a.required;
          const name = el("span", tick.checked ? "" : "off", a.name);
          tick.addEventListener("change", () => {
            if (tick.checked) unticked.delete(a.name);
            else unticked.add(a.name);
            name.className = tick.checked ? "" : "off";
            renderRefine();
          });
          line.append(tick, name);
          if (a.required) line.append(el("small", "muted", "must have"));
          else if (a.special) line.append(el("small", "warn", "Breach items only, rarely for sale"));
          else if (a.rare) line.append(el("small", "warn", "Desecrated or corrupted items only"));
          list.append(line);
        }
        row.append(list);
        return row;
      }),
    );
    renderRefine();
  }
  refine.addEventListener("click", () => void window.api.refineUpgrades(choice(), market()));
  for (const input of [price, currency, listing, check]) input.addEventListener("input", renderRefine);

  // --- results
  // A shortage still gets a warning on the card when attributes are to be ignored.
  const canEquip = (r: UpgradeResult) => r.missing.every((m) => m.attr !== "Spirit" && result.attributes === "ignore") && !r.level;

  function renderButton(): void {
    const running = result.status === "running";
    go.textContent = running ? "Stop" : "Find upgrades";
    go.disabled = !running && !current();
    more.hidden = running || !result.search?.more;
  }

  function renderStatus(): void {
    const box = $("up-status");
    const left = result.waitUntil ? Math.ceil((result.waitUntil - Date.now()) / 1000) : 0;
    const { state } = app();
    box.className = result.status === "error" ? "warn" : "muted";
    box.textContent = left > 0
      ? `${result.message} Next request to the trade site in ${left} s, to stay within its limits`
      : result.message || (!state.character ? "Import your character in Path of Building 2 first." : "");
  }
  setInterval(() => { if (result.waitUntil) renderStatus(); }, 500);

  function card(r: UpgradeResult): HTMLElement {
    const box = el("div", "up-card");
    const head = el("div", "up-head");
    const name = el("div");
    name.append(el("b", /^(unique|magic)$/i.test(r.rarity) ? `up-${r.rarity.toLowerCase()}` : "", r.name));
    if (r.base !== r.name) name.append(el("span", "muted", ` ${r.base}`));
    if (r.corrupted) name.append(el("span", "warn", " Corrupted"));
    head.append(name, el("b", r.score >= 1 ? "good" : "bad", percent(r.score)));
    box.append(head);

    const parts = el("div", "up-changes");
    for (const [label, ratio] of [["Damage", r.skills.length ? r.damage : 1], ["Effective HP", r.defence]] as const) {
      if (Math.abs(ratio - 1) >= 0.0005) parts.append(el("b", ratio > 1 ? "good" : "bad", `${label} ${percent(ratio)}`));
    }
    box.append(parts);
    // Damage that stays the same is only worth a line when it's what was asked for.
    for (const k of r.skills.filter((x) => result.goal === "damage" || Math.round(x.after) !== Math.round(x.before))) {
      const row = el("div", "up-skill");
      row.append(el("span", "", k.label), el("span", "muted", `${nf.format(k.before)} → ${nf.format(k.after)}`));
      box.append(row);
    }
    const evened = Math.abs(r.ehp.after - r.ehp.now) >= 1;
    if (evened) {
      const row = el("div", "up-skill");
      row.append(el("span", "", "Effective HP, resistances evened out"), el("span", "muted", `${nf.format(r.ehp.before)} → ${nf.format(r.ehp.after)} (${nf.format(r.ehp.now)} before you do)`));
      box.append(row);
    }
    // Capped resistances and as-is effective HP would contradict the line above.
    const shuffled = (key: string) => evened && ["FireResist", "ColdResist", "LightningResist", "TotalEHP"].includes(key);
    const changes = r.core.filter((c) => Math.round(c.after) !== Math.round(c.before) && !shuffled(c.key));
    if (changes.length) {
      const row = el("div", "up-changes");
      for (const c of changes) row.append(el("span", c.after > c.before ? "good" : "bad", `${c.label} ${signed(Math.round(c.after) - Math.round(c.before))}`));
      box.append(row);
    }
    const elements = r.resists.changes.filter((c) => c.label !== "Chaos");
    if (evened && elements.length) {
      const net = Math.round(r.resists.net);
      const each = elements.map((c) => `${c.label} ${signed(Math.round(c.change))}`).join(", ");
      box.append(el("div", net < 0 ? "warn" : "muted", `Elemental resistance ${net ? signed(net) : "unchanged"} in total (${each})`));
    }
    if (r.loses.length) box.append(el("div", "warn", `You'd lose ${r.loses.join(", ")}`));
    if (r.gains.length) box.append(el("div", "muted", `Grants ${r.gains.join(", ")}, which these numbers don't include`));
    if (r.level) box.append(el("div", "warn", `Needs level ${r.level}`));
    if (r.missing.length) box.append(el("div", "warn", `You'd be short of ${r.missing.map((m) => `${m.short} ${m.attr}${m.set ? ` with weapon set ${m.set}` : ""}`).join(", ")}`));

    const more = el("details");
    // The list is redrawn as listings come in: keep opened ones open.
    more.dataset.id = r.id;
    more.open = opened.has(r.id);
    more.append(el("summary", "", "Affixes"));
    for (const m of r.implicits) more.append(el("div", "muted", m));
    for (const m of r.mods) more.append(el("div", "", m));
    box.append(more);

    const foot = el("div", "row up-tight");
    const price = el("b", "", r.price ? "" : "No price");
    if (r.price) price.append(money(priceFormat.format(r.price.amount), r.price.currency));
    foot.append(price, el("span", "muted", r.seller));
    if (r.seller) {
      const find = el("button", "", "Find this item");
      find.title = "Opens a trade site search for this seller's item";
      find.addEventListener("click", () => window.api.findUpgrade(r.id));
      foot.append(find);
    }
    if (r.whisper) {
      const copy = el("button", "", "Copy whisper");
      copy.addEventListener("click", async () => {
        copy.textContent = (await window.api.copyWhisper(r.id)) ? "Copied" : "Not available";
      });
      foot.append(copy);
    }
    box.append(foot);
    return box;
  }

  function renderResults(): void {
    $("up-plan").hidden = !result.sets.length;
    $("up-weights").textContent = (result.weights ?? []).map((w) => `${w.text} (${percent(1 + w.gain)})`).join(" · ");

    const needs = result.needs ?? [];
    $("up-needs").textContent = [
      result.wanted ? `Searching for: ${result.wanted}.` : "",
      needs.length ? `Searching for items with at least ${needs.map((n) => `${n.min} ${n.text}`).join(", ")}, so you don't come up short.` : "",
    ].filter(Boolean).join(" ");

    const { search } = result;
    $("up-found").hidden = !search;
    if (!search) return;
    const amount = (n: number) => (n >= 10000 ? "10,000+" : nf.format(n));
    const checked = `${search.looked} checked${search.spread ? " across the price range" : ""}`;
    $("up-count").textContent = !search.total ? "None for sale" : search.narrowed
      ? `${amount(search.total)} for sale. Narrowed to the ${amount(search.narrowed)} with the best affixes, ${checked}`
      : `${amount(search.total)} for sale, ${checked}`;
    const asks = (list: typeof search.asked.all) => list.map((a) => `${a.text} (${a.min}+)`).join(", ");
    // One of one is simply required.
    const allOf = search.asked.any.length === search.asked.least;
    const all = allOf ? [...search.asked.all, ...search.asked.any] : search.asked.all;
    const any = allOf ? [] : search.asked.any;
    $("up-asked").textContent = [
      all.length ? `Has ${asks(all)}` : "",
      any.length ? `${all.length ? "and at" : "At"} least ${["", "one", "two", "three"][search.asked.least] ?? search.asked.least} of: ${asks(any)}` : "",
      search.asked.more.length ? `plus at least ${["", "one", "two"][search.asked.moreLeast] ?? search.asked.moreLeast} of: ${asks(search.asked.more)}` : "",
    ].filter(Boolean).join(", ");
    const running = result.status === "running";
    const bar = $<HTMLProgressElement>("up-progress");
    bar.hidden = !running;
    bar.max = search.looked + search.left || 1;
    bar.value = search.looked;
    more.textContent = search.left ? `Load the other ${search.left}` : `Check ${search.more} more`;
    const waiting = running && !ranked.length;
    const fit = ranked.filter((r) => (result.unique || (r.resists.kept && r.attributesKept)) && (!usable.checked || canEquip(r)) && (!keepDefence.checked || r.defence > 0.9995) && (!keepDamage.checked || r.damage > 0.9995));
    // Of one unique, every copy: the best one can still be what's wanted when it isn't an upgrade.
    const better = result.unique ? fit : fit.filter((r) => r.score > 1.0005);
    const looked = ranked.length;
    $("up-found-title").textContent = waiting ? "Checking listings…" : result.unique && search.total
      ? `${better.length} cop${better.length === 1 ? "y" : "ies"} of ${result.unique}, best first`
      : better.length ? `${better.length} upgrade${better.length === 1 ? "" : "s"} over ${result.current ?? "your item"}`
      : !search.total ? "Nothing for sale matches" : `No upgrades among ${looked} listing${looked === 1 ? "" : "s"}`;
    for (const d of document.querySelectorAll<HTMLDetailsElement>("#up-results details")) {
      if (d.open) opened.add(d.dataset.id!);
      else opened.delete(d.dataset.id!);
    }
    const cards = better.slice(0, SHOWN).map(card);
    if (waiting) cards.push(el("p", "muted", "The ranking shows up when they're all checked. Stop shows what there is so far."));
    else if (!search.total && result.unique) cards.push(el("p", "muted", "Try a higher max price, no must-have affixes, or other listings than instant buyout."));
    else if (!search.total) {
      const searched = result.sets[result.choice?.set ?? 0]?.affixes.filter((a, i) => !a.required && !result.choice?.off.includes(i)) ?? [];
      const rare = searched.find((a) => a.special);
      const untick = rare ? `Untick “${rare.name}” above: it's rarely for sale. Or try` : searched.length > 1 ? "Untick an affix above, or try" : "Try";
      cards.push(el("p", "muted", `${untick} a higher max price, fewer must-have affixes, any ${defences.value ? "armour type" : "base"}, or another resistance option.`));
    }
    if (!better.length && looked) {
      const hidden = ranked.filter((r) => r.score > 1.0005).length;
      if (result.unique) cards.push(el("p", "muted", `${looked} hidden by the filters above.`));
      else cards.push(el("p", "muted", hidden ? `${hidden} would be better but ${hidden === 1 ? "doesn't" : "don't"} keep your resistances and attributes, or pass the filters above.` : "Try another set of affixes above, a higher max price, fewer must-have affixes, or any base."));
    }
    $("up-results").replaceChildren(...cards);
  }
  usable.addEventListener("change", renderResults);
  keepDefence.addEventListener("change", renderResults);
  keepDamage.addEventListener("change", renderResults);

  function renderSkillNames(): void {
    const { settings, state } = app();
    const picked = state.skills.filter((s) => settings.selectedSkills.includes(s.label)).map((s) => s.label);
    $("up-skills").textContent = picked.length ? picked.join(", ") : "your top 3 skills";
  }

  function update(s: UpgradeState): void {
    // Progress messages come often; redrawing for them would close opened affix lists.
    const drawn = (x: UpgradeState) => JSON.stringify([x.sets, x.choice, x.search, x.status === "running", x.status === "running" ? 0 : x.results.map((r) => r.id)]);
    const redraw = drawn(s) !== drawn(result);
    const sets = (x: UpgradeState) => JSON.stringify([x.sets, x.choice]);
    const reset = sets(s) !== sets(result);
    const resets = reset || (s.status === "running") !== (result.status === "running");
    result = s;
    // Checking more keeps the last ranking up meanwhile.
    if (s.status !== "running" || !s.results.length) ranked = s.results;
    if (reset) {
      picked = s.choice?.set ?? 0;
      unticked = new Set((s.choice?.off ?? []).flatMap((i) => s.sets[picked]?.affixes[i]?.name ?? []));
    }
    if (resets) renderSets();
    else renderRefine();
    renderButton();
    renderStatus();
    if (redraw) renderResults();
  }
  function refresh(): void {
    renderSkillNames();
    renderButton();
    renderStatus();
    void loadOptions();
  }
  window.api.onUpgrades(update);
  void window.api.upgradeState().then(update);
  refresh();
  return { refresh };
}
