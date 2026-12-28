// "Find upgrades" tab: pick a slot and must-have affixes, then see real listings ranked by DPS.
import type { AppState, Settings, UpgradeAffix, UpgradeOptions, UpgradeRequest, UpgradeResult, UpgradeSlot, UpgradeState } from "../shared/types";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const priceFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const CURRENCY: Record<string, string> = { divine: "divine", exalted: "exalted", chaos: "chaos", annul: "annulment", regal: "regal", mirror: "mirror", alch: "alchemy", vaal: "vaal", aug: "augmentation", transmute: "transmutation" };
const SAVED = "upgrades";
const SHOWN = 30;

type Chosen = UpgradeAffix & { want: number };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const percent = (ratio: number) => `${ratio >= 1 ? "+" : "−"}${Math.abs((ratio - 1) * 100).toFixed(1)}%`;
const signed = (n: number) => `${n > 0 ? "+" : "−"}${nf.format(Math.abs(n))}`;

/** Weapons are for damage, armour for defence, and gloves and jewellery for both. */
function defaultGoals(s: UpgradeSlot): string[] {
  if (s.weaponSet && !/Shield|Buckler/.test(s.type)) return ["damage", "ignore"];
  return [/Gloves|Ring|Amulet|Quiver/.test(s.type) ? "both" : "defence", "keep"];
}

export function initUpgrades(app: () => { settings: Settings; state: AppState }): { refresh(): void } {
  let options: UpgradeOptions | undefined;
  let optionsFor = "";
  let chosen: Chosen[] = [];
  const opened = new Set<string>();
  let result: UpgradeState = { status: "idle", message: "", sets: [], results: [] };

  const slot = $<HTMLSelectElement>("up-slot");
  const affix = $<HTMLInputElement>("up-affix");
  const suggest = $("up-suggest");
  const price = $<HTMLInputElement>("up-price");
  const goal = $<HTMLSelectElement>("up-goal");
  const resists = $<HTMLSelectElement>("up-resists");
  const attributes = $<HTMLSelectElement>("up-attributes");
  const currency = $<HTMLSelectElement>("up-currency");
  const listing = $<HTMLSelectElement>("up-listing");
  const go = $<HTMLButtonElement>("up-go");
  const more = $<HTMLButtonElement>("up-more");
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
    goals = saved.goals ?? {};
  } catch {
    /* start with the defaults */
  }
  const save = () => localStorage.setItem(SAVED, JSON.stringify({ price: price.value, currency: currency.value, listing: listing.value, goals }));
  for (const input of [price, currency, listing]) input.addEventListener("change", save);

  // --- tabs
  const show = (tab: string) => {
    for (const name of ["settings", "upgrades"]) {
      $(`page-${name}`).hidden = name !== tab;
      $(`tab-${name}`).classList.toggle("on", name === tab);
    }
    if (tab === "upgrades") refresh();
    window.scrollTo(0, 0);
  };
  $("tab-settings").addEventListener("click", () => show("settings"));
  $("tab-upgrades").addEventListener("click", () => show("upgrades"));
  $("up-skills-edit").addEventListener("click", () => {
    show("settings");
    $("skills").scrollIntoView({ block: "center" });
  });
  window.api.onShowTab(show);

  // --- form
  const current = () => options?.slots.find((s) => s.slot === slot.value);
  const affixes = () => options?.affixes[current()?.category ?? ""] ?? [];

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
    const before = slot.value;
    slot.replaceChildren(...options.slots.map((s) => new Option(`${s.label}: ${s.item}`, s.slot)));
    if (options.slots.some((s) => s.slot === before)) slot.value = before;
    onSlot();
  }

  function onSlot(): void {
    const s = current();
    if (s) [goal.value, resists.value, attributes.value = "need"] = goals[s.type] ?? defaultGoals(s);
    renderGoal();
    const ids = new Set(affixes().map((a) => a.id));
    chosen = chosen.filter((c) => ids.has(c.id));
    renderChosen();
    renderButton();
  }
  slot.addEventListener("change", onSlot);

  function renderGoal(): void {
    for (const id of ["up-skills-label", "up-skills-row"]) $(id).hidden = goal.value === "defence";
  }
  for (const input of [goal, resists, attributes]) {
    input.addEventListener("change", () => {
      const s = current();
      if (s) goals[s.type] = [goal.value, resists.value, attributes.value];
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
    const words = affix.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = words.length ? affixes().filter((a) => words.every((w) => a.text.toLowerCase().includes(w))).slice(0, 8) : [];
    suggest.hidden = !words.length;
    suggest.replaceChildren(
      ...matches.map((a) => {
        const b = el("button", "", a.text);
        b.append(el("span", "muted", `${a.min} to ${a.max}`));
        b.addEventListener("click", () => add(a));
        return b;
      }),
    );
    if (!matches.length) suggest.append(el("span", "muted", "No affix like that on this item type"));
  }
  affix.addEventListener("input", renderSuggestions);
  affix.addEventListener("keydown", (e) => {
    if (e.key === "Enter") (suggest.querySelector("button") as HTMLButtonElement | null)?.click();
    if (e.key === "Escape") suggest.hidden = true;
  });

  go.addEventListener("click", () => {
    if (result.status === "running") return void window.api.stopUpgrades();
    const max = Number(price.value);
    const req: UpgradeRequest = {
      slot: slot.value,
      goal: goal.value as UpgradeRequest["goal"],
      resists: resists.value as UpgradeRequest["resists"],
      attributes: attributes.value as UpgradeRequest["attributes"],
      mustHave: chosen.map((c) => ({ id: c.id, min: c.want })),
      maxPrice: max > 0 ? max : undefined,
      currency: currency.value,
      listing: listing.value as UpgradeRequest["listing"],
    };
    void window.api.startUpgrades(req);
  });

  more.addEventListener("click", () => window.api.moreUpgrades());
  $("up-open").addEventListener("click", () => window.api.openUpgradeSearch());

  // --- results
  // A shortage still gets a warning on the card when attributes are to be ignored.
  const canEquip = (r: UpgradeResult) => (!r.missing.length || result.attributes === "ignore") && !r.level;

  function renderButton(): void {
    const running = result.status === "running";
    go.textContent = running ? "Stop" : "Find upgrades";
    go.disabled = !running && !current();
    more.hidden = running || !result.search?.left;
  }

  function renderStatus(): void {
    const box = $("up-status");
    const left = result.waitUntil ? Math.ceil((result.waitUntil - Date.now()) / 1000) : 0;
    const { state } = app();
    box.className = result.status === "error" ? "warn" : "muted";
    box.textContent = left > 0
      ? `${result.message} waiting ${left} s to stay within the trade site's limits`
      : result.message || (!state.character ? "Import your character in Path of Building 2 first." : "");
  }
  setInterval(() => { if (result.waitUntil) renderStatus(); }, 500);

  function card(r: UpgradeResult): HTMLElement {
    const box = el("div", "up-card");
    const head = el("div", "up-head");
    const name = el("div");
    name.append(el("b", "", r.name));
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
    if (r.level) box.append(el("div", "warn", `Needs level ${r.level}`));
    if (r.missing.length) box.append(el("div", "warn", `You'd be short of ${r.missing.map((m) => `${m.short} ${m.attr}${m.set ? ` with weapon set ${m.set}` : ""}`).join(", ")}`));

    const more = el("details");
    // The list is redrawn as listings come in: keep opened ones open.
    more.open = opened.has(r.id);
    more.addEventListener("toggle", () => (more.open ? opened.add(r.id) : opened.delete(r.id)));
    more.append(el("summary", "", "Affixes"));
    for (const m of r.implicits) more.append(el("div", "muted", m));
    for (const m of r.mods) more.append(el("div", "", m));
    box.append(more);

    const foot = el("div", "row up-tight");
    foot.append(el("b", "", r.price ? `${priceFormat.format(r.price.amount)} ${CURRENCY[r.price.currency] ?? r.price.currency}` : "No price"), el("span", "muted", r.seller));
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
    $("up-searches").replaceChildren(
      ...result.sets.map((s) => {
        const row = el("div", "up-search");
        const text = el("div");
        text.append(el("b", s.predicted >= 1 ? "good" : "muted", percent(s.predicted)), ` with ${s.affixes.join(" + ")}`);
        row.append(text);
        return row;
      }),
    );

    const needs = result.needs ?? [];
    $("up-needs").textContent = needs.length ? `Searching for items with at least ${needs.map((n) => `${n.min} ${n.text}`).join(", ")}, so you don't come up short.` : "";

    const { search } = result;
    $("up-found").hidden = !search;
    if (!search) return;
    $("up-count").textContent = search.total ? `${search.total >= 10000 ? "10,000+" : nf.format(search.total)} for sale, ${search.looked} checked` : "None for sale";
    more.textContent = `Load the other ${search.left}`;
    const fit = result.results.filter((r) => r.resists.kept && r.attributesKept && (!usable.checked || canEquip(r)) && (!keepDefence.checked || r.defence > 0.9995) && (!keepDamage.checked || r.damage > 0.9995));
    const better = fit.filter((r) => r.score > 1.0005);
    const looked = result.results.length;
    $("up-found-title").textContent = better.length
      ? `${better.length} upgrade${better.length === 1 ? "" : "s"} over ${result.current ?? "your item"}`
      : !search.total ? "Nothing for sale matches" : `No upgrades among ${looked} listing${looked === 1 ? "" : "s"}`;
    const cards = better.slice(0, SHOWN).map(card);
    if (!search.total) cards.push(el("p", "muted", "Try a higher max price, fewer must-have affixes, or another resistance option."));
    if (!better.length && looked) {
      const hidden = result.results.filter((r) => r.score > 1.0005).length;
      cards.push(el("p", "muted", hidden ? `${hidden} would be better but ${hidden === 1 ? "doesn't" : "don't"} keep your resistances and attributes, or pass the filters above.` : "Try a higher max price, or fewer must-have affixes."));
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
    const drawn = (x: UpgradeState) => JSON.stringify([x.sets, x.search, x.results.map((r) => r.id)]);
    const redraw = drawn(s) !== drawn(result);
    result = s;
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
