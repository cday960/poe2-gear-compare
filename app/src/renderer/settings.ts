import type { Api } from "../preload/preload";
import type { AddonState, AppState, Settings } from "../shared/types";
import { hotkeyLabel, hotkeyParts, keyFrom, types } from "../shared/keys";
import { el, showPictures } from "./common";
import { initPrice } from "./price";
import { initStash } from "./stash";
import { initTopRates } from "./top-rates";
import { initUpgrades } from "./upgrades";

declare global {
  interface Window { api: Api }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

let settings: Settings;
let state: AppState;

// Combos the game (or Windows) already uses; warn rather than forbid.
const RESERVED = new Set(["Ctrl+C", "Ctrl+V", "Ctrl+A", "Ctrl+F", "Alt+F4", "Ctrl+Alt+C"]);

function row(label: string, value: string | Node): Node[] {
  const k = document.createElement("div");
  k.className = "k";
  k.textContent = label;
  const v = document.createElement("div");
  v.append(value);
  return [k, v];
}

let updateError = "";

/** Notice shown while the overlay's PoB copy is older than the installed one, with the update button. */
function renderOutdated(): void {
  const box = $("pob-outdated");
  const { ours, installed, outdated, updating } = state.pob;
  box.hidden = !outdated && !updating;
  box.replaceChildren();
  if (box.hidden) return;
  const title = document.createElement("b");
  title.textContent = `The overlay is using an older Path of Building (${ours}) than yours (${installed}).`;
  const button = document.createElement("button");
  button.id = "pob-update";
  button.textContent = updating ? "Updating…" : `Update to ${installed}`;
  button.disabled = updating;
  button.addEventListener("click", async () => {
    updateError = "";
    const r = await window.api.updatePob();
    if (!r.ok) updateError = r.error ?? "Unknown error";
    renderOutdated();
  });
  const line = document.createElement("div");
  line.className = "row";
  const hint = document.createElement("span");
  hint.className = "muted";
  hint.textContent = "Takes a few seconds. Comparing is paused meanwhile.";
  line.append(button, hint);
  box.append(title, " Its numbers may be wrong until it's updated.", line);
  if (updateError && !updating) {
    const err = document.createElement("pre");
    err.className = "build-err";
    err.textContent = `Update failed, still using ${ours}.\n${updateError}`;
    box.append(err);
  }
}

function renderStatus(): void {
  renderOutdated();
  const box = $("status");
  box.replaceChildren();

  const bridge = document.createElement("span");
  const dot = document.createElement("span");
  const map: Record<string, [string, string]> = {
    starting: ["busy", "Starting Path of Building…"],
    loading: ["busy", "Loading character…"],
    ready: ["ok", "Ready"],
    error: ["bad", state.bridgeError ?? "Error"],
    stopped: ["bad", "Stopped"],
  };
  const [cls, text] = map[state.bridge] ?? ["bad", state.bridge];
  dot.className = `dot ${cls}`;
  bridge.append(dot, text);
  box.append(...row("PoB engine", bridge));
  const { ours, installed } = state.pob;
  if (ours) box.append(...row("PoB version", ours === installed ? `${ours} (same as your PoB2)` : ours));

  if (state.character) {
    const c = state.character;
    box.append(...row("Character", `${c.name} · level ${c.level} ${c.class}`));
    box.append(...row("League", c.league));
    if (state.characterImportedAt) box.append(...row("Imported in PoB2", new Date(state.characterImportedAt).toLocaleString()));
    if (state.characterLoadedAt) box.append(...row("Loaded", new Date(state.characterLoadedAt).toLocaleTimeString()));
  }
  if (state.characterError) {
    const e = document.createElement("span");
    e.className = "warn";
    e.textContent = state.characterError;
    box.append(...row("Problem", e));
  }
}

function renderSkills(): void {
  const box = $("skills");
  box.replaceChildren();
  if (!state.skills.length) {
    box.textContent = "Load a character to see its skills.";
    return;
  }
  const selected = new Set(settings.selectedSkills);
  // A group name saved before stat sets were listed ("Firebolt") ticks that group's default entry.
  const isTicked = (s: (typeof state.skills)[number]) =>
    selected.has(s.label) || (s.isDefault && s.label !== s.groupLabel && selected.has(s.groupLabel));

  let prevGroup = -1;
  for (const s of state.skills) {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = isTicked(s);
    cb.addEventListener("change", async () => {
      const next = new Set(settings.selectedSkills);
      // Turn an old group-name tick into an explicit tick on its default entry first.
      if (s.label !== s.groupLabel && next.has(s.groupLabel)) {
        next.delete(s.groupLabel);
        const def = state.skills.find((x) => x.index === s.index && x.isDefault);
        if (def) next.add(def.label);
      }
      cb.checked ? next.add(s.label) : next.delete(s.label);
      settings = await window.api.updateSettings({ selectedSkills: [...next] });
      renderSkills();
    });
    const name = document.createElement("label");
    name.textContent = s.label;
    // Further entries of the same skill group (other stat sets / granted skills) are indented.
    if (s.index === prevGroup) name.className = "sub";
    prevGroup = s.index;
    name.addEventListener("click", () => cb.click());
    if (s.isMain) {
      const tag = document.createElement("span");
      tag.className = "main-tag";
      tag.textContent = "PoB main";
      name.append(tag);
    }
    const dps = document.createElement("div");
    dps.className = "dps";
    dps.textContent = s.dps > 0 ? `${nf.format(s.dps)} DPS` : "–";
    box.append(cb, name, dps);
  }
}

const PENALTIES: Array<[number, string]> = [
  [-60, "Endgame (−60%)"],
  [0, "Act 1 (0%)"],
  [-10, "Act 2 (−10%)"],
  [-20, "Act 3 (−20%)"],
  [-30, "Act 4 (−30%)"],
  [-40, "Act 5 (−40%)"],
  [-50, "Act 6 (−50%)"],
];

function renderResists(): void {
  const box = $("resists");
  box.replaceChildren();
  const d = state.defence;
  if (!d) {
    box.textContent = "Load a character to see its resistances.";
    return;
  }
  for (const el of ["fire", "cold", "lightning", "chaos"] as const) {
    const r = d.resists[el];
    const cell = document.createElement("div");
    const name = document.createElement("div");
    name.className = "el";
    name.textContent = el[0].toUpperCase() + el.slice(1);
    const v = document.createElement("span");
    v.className = `v res-${el}`;
    v.textContent = `${Math.round(r.value)}%`;
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = `(${Math.round(r.total)}%)`;
    cell.append(name, v, t);
    box.append(cell);
  }
}

function renderPenalty(): void {
  const sel = $<HTMLSelectElement>("pen-select");
  const custom = $<HTMLInputElement>("pen-custom");
  const p = settings.resistancePenalty;
  const preset = PENALTIES.some(([v]) => v === p);
  sel.value = preset ? String(p) : "custom";
  custom.style.display = preset ? "none" : "";
  custom.value = String(p);
}

function renderPosition(): void {
  const p = settings.popupPosition;
  $("pos-text").textContent = p ? `custom (${p.x}, ${p.y})` : "automatic (opposite side from the cursor)";
  $<HTMLButtonElement>("pos-reset").disabled = !p;
}

type HotkeyField = "hotkey" | "priceHotkey" | "stashHotkey" | "syncHotkey" | "settingsHotkey";
const HOTKEY_ROWS: Array<[HotkeyField, string]> = [
  ["hotkey", "Compare item"],
  ["priceHotkey", "Price check"],
  ["stashHotkey", "Scan stash tab"],
  ["syncHotkey", "Sync character"],
  ["settingsHotkey", "Settings overlay"],
];
/** The row that's waiting for keys, with what's held so far. */
let choosing: { field: HotkeyField; held: string[]; problem?: string } | undefined;

function warning(field: HotkeyField): string {
  const h = settings[field];
  const label = hotkeyLabel(h);
  const other = HOTKEY_ROWS.find(([f]) => f !== field && hotkeyLabel(settings[f]) === label);
  return RESERVED.has(label) ? `${label} is already used by the game`
    : other ? `Same as ${other[1]}`
    : types(h) ? "Also goes off when you type it in chat" : "";
}

function renderHotkey(): void {
  for (const [field] of HOTKEY_ROWS) {
    const button = $(`set-${field}`);
    const on = choosing?.field === field;
    const keys = on ? choosing!.held : hotkeyParts(settings[field]);
    button.classList.toggle("on", on);
    button.replaceChildren(...(on && !keys.length ? ["Press your keys…"] : [...keys.map((k) => el("kbd", "", k)), ...(on ? ["…"] : [])]));
    const note = $(`warn-${field}`);
    note.textContent = on ? (choosing!.problem ?? "Esc to cancel") : warning(field);
    note.className = on && !choosing!.problem ? "muted" : "warn";
  }
}

function choose(field?: HotkeyField): void {
  if (choosing?.field === field) return;
  choosing = field && { field, held: [] };
  window.api.choosingHotkey(!!field);
  renderHotkey();
}

function initHotkeys(): void {
  for (const [field, name] of HOTKEY_ROWS) {
    const row = el("div", "row");
    const button = el("button", "hk-set");
    button.id = `set-${field}`;
    button.setAttribute("aria-label", `${name} hotkey`);
    button.addEventListener("click", () => choose(choosing?.field === field ? undefined : field));
    button.addEventListener("blur", () => { if (choosing?.field === field) choose(); });
    const note = el("span", "warn");
    note.id = `warn-${field}`;
    note.setAttribute("role", "status");
    row.append(el("span", "hk-name", name), button, note);
    $("hotkeys").append(row);
  }
  const mods = (e: KeyboardEvent) => ({ ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
  // Before anything else on the page sees the keys: Esc would close the overlay, Ctrl+R reload.
  window.addEventListener("keydown", (e) => {
    if (!choosing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (e.key === "Escape") return choose();
    const key = keyFrom(e.keyCode);
    choosing.held = hotkeyParts(mods(e));
    choosing.problem = key || ["Control", "Shift", "Alt"].includes(e.key) ? undefined : "That key can't be used, try another";
    if (!key) return renderHotkey();
    const { field } = choosing;
    void window.api.updateSettings({ [field]: { key, ...mods(e) } }).then((s) => {
      settings = s;
      choose();
    });
  }, true);
  window.addEventListener("keyup", (e) => {
    if (!choosing) return;
    e.preventDefault();
    choosing.held = hotkeyParts(mods(e));
    renderHotkey();
  }, true);
  window.addEventListener("blur", () => choose());
}

async function init(): Promise<void> {
  [settings, state] = await Promise.all([window.api.getSettings(), window.api.getState()]);

  initHotkeys();

  const restore = $<HTMLInputElement>("opt-restore");
  const cache = $<HTMLInputElement>("opt-cache");
  const sets = $<HTMLSelectElement>("weapon-sets");
  sets.value = settings.weaponSets;
  sets.addEventListener("change", async () => (settings = await window.api.updateSettings({ weaponSets: sets.value as Settings["weaponSets"] })));
  restore.checked = settings.restoreClipboard;
  cache.value = settings.pobCachePath;
  restore.addEventListener("change", async () => (settings = await window.api.updateSettings({ restoreClipboard: restore.checked })));
  const currencies = $<HTMLSelectElement>("opt-currency");
  currencies.value = settings.currencyStyle;
  showPictures(settings.currencyStyle === "icons");
  currencies.addEventListener("change", async () => {
    settings = await window.api.updateSettings({ currencyStyle: currencies.value as Settings["currencyStyle"] });
    showPictures(settings.currencyStyle === "icons");
  });
  cache.addEventListener("change", async () => (settings = await window.api.updateSettings({ pobCachePath: cache.value.trim() })));

  $("reload").addEventListener("click", () => window.api.reloadCharacter());
  void initRestart();
  void initAddon();
  initOverlay();
  const stash = initStash(() => settings);
  const upgrades = initUpgrades(() => ({ settings, state }), (tab) => {
    stash.shown(tab === "stash");
    window.api.tabShown(tab);
    overlayHint();
  });
  const price = initPrice(() => settings, async (patch) => { settings = await window.api.updateSettings(patch); });

  const topRates = initTopRates();
  $(`tab-${(await window.api.wantedTab()) ?? "stash"}`).click();
  document.body.dataset.ready = "yes";

  const penSel = $<HTMLSelectElement>("pen-select");
  for (const [v, label] of PENALTIES) penSel.append(new Option(label, String(v)));
  penSel.append(new Option("Custom…", "custom"));
  const setPenalty = async (v: number) => {
    settings = await window.api.updateSettings({ resistancePenalty: Math.max(-100, Math.min(0, Math.round(v))) });
    renderPenalty();
  };
  penSel.addEventListener("change", () => {
    if (penSel.value === "custom") {
      $<HTMLInputElement>("pen-custom").style.display = "";
      $<HTMLInputElement>("pen-custom").focus();
    } else void setPenalty(Number(penSel.value));
  });
  $<HTMLInputElement>("pen-custom").addEventListener("change", (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    if (Number.isFinite(v)) void setPenalty(v);
  });
  $("cal-go").addEventListener("click", async () => {
    const msg = $("cal-msg");
    const typed = Number($<HTMLInputElement>("cal-fire").value);
    const d = state.defence;
    if (!d || $<HTMLInputElement>("cal-fire").value === "" || !Number.isFinite(typed)) {
      msg.textContent = "Load a character and type the bracketed fire resistance from your character sheet.";
      return;
    }
    // Penalty applies 1:1 to the uncapped total, so the difference is exactly what to add.
    const next = settings.resistancePenalty + (typed - d.resists.fire.total);
    if (next > 0 || next < -100) {
      msg.textContent = `That would need a penalty of ${next}%, which doesn't look right. Is the character up to date in PoB2?`;
      return;
    }
    await setPenalty(next);
    msg.textContent = `Penalty set to ${Math.round(next)}%. Remember to switch back to Endgame once you finish the campaign.`;
  });
  $("pos-reset").addEventListener("click", async () => {
    settings = await window.api.updateSettings({ popupPosition: null });
    renderPosition();
  });
  window.api.onSettings((s) => {
    settings = s;
    renderPosition();
    renderPenalty();
    upgrades.refresh();
    price.refresh();
    stash.refresh();
  });

  window.api.onState((s) => {
    state = s;
    topRates.refresh();
    renderStatus();
    renderSkills();
    renderResists();
    upgrades.refresh();
  });

  renderStatus();
  renderSkills();
  renderHotkey();
  renderPosition();
  renderResists();
  renderPenalty();
}

void init();

async function initRestart(): Promise<void> {
  const info = await window.api.appInfo();
  const btn = $("restart") as HTMLButtonElement;
  const err = $("restart-err");
  btn.textContent = info.canRebuild ? "Rebuild & restart" : "Restart";
  $("restart-hint").textContent = info.canRebuild
    ? `v${info.version} (dev) · recompiles your code changes, then restarts`
    : `v${info.version}`;
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    err.hidden = true;
    btn.textContent = info.canRebuild ? "Rebuilding…" : "Restarting…";
    const r = await window.api.restart();
    if (!r.ok) {
      // Build failed: the running copy keeps going.
      err.textContent = r.error ?? "Restart failed";
      err.hidden = false;
      btn.disabled = false;
      btn.textContent = info.canRebuild ? "Rebuild & restart" : "Restart";
    }
  });
}

/** Esc only reaches this window while it has the keyboard, and the stash list usually leaves that with the game. */
function overlayHint(): void {
  const stays = !$("page-stash").hidden;
  $("overlay-key").textContent = hotkeyLabel(settings.settingsHotkey);
  $("overlay-how").textContent = "closes this";
  $("overlay-hint").title = stays ? "The stash list stays open while you play." : "Esc or a click on the game does too.";
}

function initOverlay(): void {
  const hint = $("overlay-hint");
  window.api.onOverlay((on) => {
    hint.hidden = !on;
    overlayHint();
    if (on && $("page-stash").hidden) window.scrollTo(0, 0);
  });
  $("overlay-close").addEventListener("click", () => window.api.dismissOverlay());
  document.addEventListener("keydown", (e) => {
    // Esc in a text field, open dropdown or menu belongs to that first.
    if (e.key === "Escape" && !hint.hidden && !document.querySelector(":popover-open") && !(e.target instanceof HTMLInputElement && e.target.type !== "checkbox")) {
      window.api.dismissOverlay();
    }
  });
}

async function initAddon(): Promise<void> {
  const on = $<HTMLInputElement>("addon-on");
  const render = (a: AddonState) => {
    $("addon-box").hidden = !on.checked;
    $("addon-status").textContent =
      a.error ?? (a.paired ? `${a.paired} browser${a.paired > 1 ? "s" : ""} paired` : "No browser paired yet");
    $<HTMLButtonElement>("addon-pair").disabled = !a.listening;
    $<HTMLButtonElement>("addon-unpair").disabled = !a.paired;
    $("addon-code-row").hidden = !a.code;
    $("addon-code").textContent = a.code ?? "";
  };
  on.checked = settings.addonEnabled;
  on.addEventListener("change", async () => {
    settings = await window.api.updateSettings({ addonEnabled: on.checked });
    render(await window.api.addonState());
  });
  $("addon-pair").addEventListener("click", () => window.api.pairAddon());
  $("addon-unpair").addEventListener("click", () => window.api.unpairAddons());
  window.api.onAddon(render);
  render(await window.api.addonState());
}
