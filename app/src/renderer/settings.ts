import type { Api } from "../preload/preload";
import type { AddonState, AppState, Settings } from "../shared/types";
import { initUpgrades } from "./upgrades";

declare global {
  interface Window { api: Api }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

let settings: Settings;
let state: AppState;

// Keys we can listen for: letters, digits, F-keys.
const KEYS = [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
  ..."0123456789".split(""),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
];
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

type HotkeyField = "hotkey" | "syncHotkey" | "settingsHotkey";
const HOTKEY_ROWS: Array<[HotkeyField, string]> = [
  ["hotkey", "hk"],
  ["syncHotkey", "sk"],
  ["settingsHotkey", "ov"],
];
const labelOf = (h: Settings["hotkey"]) =>
  [h.ctrl && "Ctrl", h.shift && "Shift", h.alt && "Alt", h.key.toUpperCase()].filter(Boolean).join("+");

function renderHotkey(): void {
  for (const [field, p] of HOTKEY_ROWS) {
    const h = settings[field];
    $<HTMLInputElement>(`${p}-ctrl`).checked = h.ctrl;
    $<HTMLInputElement>(`${p}-shift`).checked = h.shift;
    $<HTMLInputElement>(`${p}-alt`).checked = h.alt;
    $<HTMLSelectElement>(`${p}-key`).value = h.key.toUpperCase();
    const label = labelOf(h);
    const clash = HOTKEY_ROWS.some(([f]) => f !== field && labelOf(settings[f]) === label);
    $(`${p}-warn`).textContent = RESERVED.has(label)
      ? `${label} is already used by the game`
      : clash
        ? "same as another hotkey"
        : "";
  }
}

async function saveHotkey(field: HotkeyField, p: string): Promise<void> {
  settings = await window.api.updateSettings({
    [field]: {
      key: $<HTMLSelectElement>(`${p}-key`).value,
      ctrl: $<HTMLInputElement>(`${p}-ctrl`).checked,
      shift: $<HTMLInputElement>(`${p}-shift`).checked,
      alt: $<HTMLInputElement>(`${p}-alt`).checked,
    },
  });
  renderHotkey();
}

async function init(): Promise<void> {
  [settings, state] = await Promise.all([window.api.getSettings(), window.api.getState()]);

  for (const [field, p] of HOTKEY_ROWS) {
    const sel = $<HTMLSelectElement>(`${p}-key`);
    for (const k of KEYS) sel.append(new Option(k, k));
    for (const part of ["ctrl", "shift", "alt", "key"]) {
      $(`${p}-${part}`).addEventListener("change", () => void saveHotkey(field, p));
    }
  }

  const focus = $<HTMLInputElement>("opt-focus");
  const restore = $<HTMLInputElement>("opt-restore");
  const cache = $<HTMLInputElement>("opt-cache");
  const sets = $<HTMLSelectElement>("weapon-sets");
  sets.value = settings.weaponSets;
  sets.addEventListener("change", async () => (settings = await window.api.updateSettings({ weaponSets: sets.value as Settings["weaponSets"] })));
  focus.checked = settings.requireGameFocus;
  restore.checked = settings.restoreClipboard;
  cache.value = settings.pobCachePath;
  focus.addEventListener("change", async () => (settings = await window.api.updateSettings({ requireGameFocus: focus.checked })));
  restore.addEventListener("change", async () => (settings = await window.api.updateSettings({ restoreClipboard: restore.checked })));
  cache.addEventListener("change", async () => (settings = await window.api.updateSettings({ pobCachePath: cache.value.trim() })));

  $("reload").addEventListener("click", () => window.api.reloadCharacter());
  void initRestart();
  void initAddon();
  initOverlay();
  const upgrades = initUpgrades(() => ({ settings, state }));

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
  });

  window.api.onState((s) => {
    state = s;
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

function initOverlay(): void {
  const bar = $("overlay-bar");
  window.api.onOverlay((on) => {
    bar.hidden = !on;
    $("overlay-key").textContent = `Esc / ${labelOf(settings.settingsHotkey)}`;
    if (on) window.scrollTo(0, 0);
  });
  $("overlay-close").addEventListener("click", () => window.api.dismissOverlay());
  document.addEventListener("keydown", (e) => {
    // Esc in a text field or open dropdown belongs to that control first.
    if (e.key === "Escape" && !bar.hidden && !(e.target instanceof HTMLInputElement && e.target.type !== "checkbox")) {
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
