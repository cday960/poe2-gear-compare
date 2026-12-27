import type { Api } from "../preload/preload";
import type { CompareResult, PopupPayload, SlotCompare, StatDelta } from "../shared/types";

declare global {
  interface Window { api: Api }
}

const root = document.getElementById("root")!;

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function compact(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (n / 1e3).toFixed(1) + "k";
  return nf.format(n);
}

function tone(diff: number, eps = 0.5): string {
  return diff > eps ? "up" : diff < -eps ? "down" : "flat";
}

function pct(before: number, after: number): number {
  return before > 0 ? (after / before - 1) * 100 : after > 0 ? Infinity : 0;
}

function pctText(p: number): string {
  if (!isFinite(p)) return "new";
  if (Math.abs(p) < 0.05) return "±0%";
  return (p > 0 ? "+" : "") + p.toFixed(1) + "%";
}

const isResist = (s: StatDelta) => s.key.endsWith("Resist");

/** Score used to mark the best slot when an item fits several (rings, weapons). */
function slotScore(s: SlotCompare): number {
  const first = s.skills.find((k) => k.before > 0);
  return first ? pct(first.before, first.after) : 0;
}

function renderSlot(slot: SlotCompare, detailed: boolean, best: boolean, multi: boolean): HTMLElement {
  const box = el("div", "slot");

  const head = el("div", "slot-head");
  const title = el("div", "slot-title");
  title.append(slot.replacing ? "vs " : "Empty ", el("b", "", slot.replacing?.name.split(",")[0] ?? slot.label));
  if (slot.replacing) title.append(` · ${slot.label}`);
  head.append(title);
  if (multi && best) head.append(el("span", "badge", "best"));
  box.append(head);

  // Skill DPS rows
  if (slot.skills.length) {
    const grid = el("div", "skills");
    for (const k of slot.skills) {
      const p = pct(k.before, k.after);
      grid.append(
        el("div", "skill-name", k.label),
        el("div", "skill-dps", `${compact(k.before)} → ${compact(k.after)}`),
        el("div", `skill-delta ${tone(p, 0.05)}`, pctText(p)),
      );
    }
    box.append(grid);
  }

  // Core stats: only what changes
  const changed = slot.core.filter((s) => Math.abs(s.after - s.before) >= 0.5);
  if (changed.length) {
    const stats = el("div", "stats");
    for (const s of changed) {
      const diff = s.after - s.before;
      const chip = el("span", "stat");
      chip.append(`${s.label} `, el("span", `v ${tone(diff)}`, (diff > 0 ? "+" : "") + compact(diff) + (isResist(s) ? "%" : "")));
      if (isResist(s)) chip.append(el("span", "after", ` → ${Math.round(s.after)}%`));
      stats.append(chip);
    }
    box.append(stats);
  } else if (!slot.skills.some((k) => Math.abs(k.after - k.before) > 0.5)) {
    box.append(el("div", "no-change", "No change to tracked stats"));
  }

  if (detailed && slot.pobLines.length) {
    const d = el("div", "details");
    for (const line of slot.pobLines) d.append(el("div", line.positive ? "up" : "down", line.text));
    box.append(d);
  }
  return box;
}

function renderResult(result: CompareResult, detailed: boolean): void {
  // PoB names rares/uniques "Name, Base"; show the two parts on separate lines.
  root.append(el("div", `item-name ${result.item.rarity}`, result.item.name.split(",")[0]));
  root.append(el("div", "item-base", result.item.base));

  if (!result.slots.length) {
    root.append(el("div", "no-change", "Your build has no slot this item can go in."));
    return;
  }
  const scores = result.slots.map(slotScore);
  const bestIdx = scores.indexOf(Math.max(...scores));
  // Weapon sets use different skills, so their percentages can't be ranked against each other.
  const comparable = result.slots.length > 1 && result.slots.every((s) => s.weaponSet === result.slots[0].weaponSet);
  result.slots.forEach((s, i) => root.append(renderSlot(s, detailed, i === bestIdx, comparable)));
  root.append(el("div", "hint", detailed ? "Hold Ctrl to move · Esc to close" : "Hotkey again: full PoB details · Hold Ctrl to move · Esc"));
}

function renderMessage(title: string, text: string, toneName: "info" | "error"): void {
  const box = el("div", `message ${toneName}`);
  box.append(el("div", "message-title", title), el("div", "message-text", text));
  root.append(box);
}

// Hold Ctrl: the popup accepts the mouse and can be dragged.
// (The drag itself is run by the main process from the global mouse hook.)
window.api.onPopupInteractive((on) => root.classList.toggle("interactive", on));

window.api.onPopup((p: PopupPayload) => {
  root.replaceChildren();
  if (p.kind === "result") renderResult(p.result, p.detailed);
  else renderMessage(p.title, p.text, p.tone);

  // Measure synchronously: reading the rect forces layout even while the window is hidden.
  // (requestAnimationFrame never fires in a hidden window, which left the popup stuck hidden.)
  const r = root.getBoundingClientRect();
  window.api.reportPopupSize({ width: r.width, height: r.height });
});
