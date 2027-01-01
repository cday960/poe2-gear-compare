// "Stash" tab: what the scanned stash tabs hold and what it goes for on the in-game currency exchange.
import { convert, fitting } from "../shared/money";
import { hotkeyLabel } from "../shared/keys";
import type { Settings, StashItem, StashState, StashTab } from "../shared/types";
import { $, CURRENCY, el, money } from "./common";

const SAVED = "stash-below";
/** Fewer trades in an hour than this, and the price could be off or the item hard to sell. */
const RARELY = 10;
const big = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const small = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2 });
const middling = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const amount = (n: number) => (n >= 20 ? big : n >= 1 ? middling : small).format(n);

function ago(ms: number): string {
  const min = Math.round((Date.now() - ms) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}

export function initStash(app: () => Settings): { refresh(): void; shown(on: boolean): void } {
  let state: StashState = { tabs: [], prices: {}, worths: {}, loading: false };
  let visible = false;
  let waiting = false;
  const list = $("st-list");
  /** One tab, or "" for all of them. A new scan switches to the tab it read. */
  const view = $<HTMLSelectElement>("st-view");
  let newest = 0;
  view.addEventListener("change", () => render());
  function take(s: StashState): void {
    state = s;
    const last = [...s.tabs].sort((a, b) => b.at - a.at)[0];
    const before = view.value;
    view.replaceChildren(new Option("All scanned tabs", ""), ...s.tabs.map((t) => new Option(t.label, t.tab)).sort((a, b) => a.text.localeCompare(b.text)));
    view.value = last && last.at > newest ? last.tab : s.tabs.some((t) => t.tab === before) ? before : "";
    newest = last?.at ?? 0;
    render();
  }
  const below = $<HTMLInputElement>("st-below");
  const unit = $<HTMLSelectElement>("st-unit");
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED) ?? "null");
    if (saved && [...unit.options].some((o) => o.value === saved.unit)) {
      unit.value = saved.unit;
      below.value = saved.below;
    }
  } catch {
    /* the defaults */
  }
  for (const box of [below, unit]) {
    box.addEventListener("change", () => {
      localStorage.setItem(SAVED, JSON.stringify({ below: below.value, unit: unit.value }));
      render();
    });
  }

  /** worth: in Divine Orbs. */
  const price = (worth: number, listed: string[] = []) => {
    const m = fitting({ amount: worth, currency: "divine" }, state.worths, listed);
    return money(amount(m.amount), m.currency);
  };

  /** Cheap things the way the game shows them: "24 for 1 ex". */
  const single = (worth: number, listed: string[]) => {
    const m = fitting({ amount: worth, currency: "divine" }, state.worths, listed);
    return m.amount < 0.67 ? money(`${amount(1 / m.amount)} for 1`, m.currency) : money(amount(m.amount), m.currency);
  };

  function row(tab: StashTab, item: StashItem): HTMLElement {
    const p = state.prices[item.id];
    const line = el("div", "st-line");
    const name = el("span", "", item.name);
    name.title = tab.label;
    const count = el("input", item.sure ? "" : "doubt");
    count.type = "number";
    count.min = "0";
    count.value = item.count === undefined ? "" : String(item.count);
    count.setAttribute("aria-label", `How many of ${item.name}`);
    count.title = item.sure ? "" : item.count === undefined ? "Couldn't be read. Type how many you have" : "Not sure about this one. Correct it, or press Enter if it's right";
    const save = () => {
      const n = Number(count.value);
      if (count.value !== "" && Number.isInteger(n) && n >= 0 && (n !== item.count || !item.sure)) void window.api.correctStash(tab.tab, item.id, n);
    };
    count.addEventListener("change", save);
    count.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      save();
      count.blur();
    });
    const each = el("span");
    const total = el("b");
    if (p) {
      each.append(single(p.worth, [p.currency]));
      const paid = fitting({ amount: p.average, currency: "divine" }, state.worths, [p.currency]);
      each.title = `About what it sells for right now.\nPaid on average: ${amount(paid.amount)} ${CURRENCY[paid.currency] ?? paid.currency}\nTraded per hour: ${p.traded < 1 ? "less than 1" : big.format(p.traded)}`;
      if (p.traded < RARELY) name.append(" ", el("span", "pc-badge", "rarely traded"));
      if (item.count !== undefined) total.append(price(p.worth * item.count, [p.currency]));
    } else {
      each.className = "muted";
      each.textContent = state.pricedAt ? "no trades" : "";
    }
    line.append(name, count, each, total);
    return line;
  }

  function render(): void {
    // Not while a number is being typed.
    if (list.contains(document.activeElement) && document.activeElement?.matches("input")) {
      waiting = true;
      return;
    }
    waiting = false;
    const key = hotkeyLabel(app().stashHotkey);
    $("st-key").textContent = key;
    const viewed = state.tabs.filter((t) => !view.value || t.tab === view.value);
    const all = viewed.flatMap((tab) => tab.items.filter((i) => i.count !== 0 || !i.sure).map((item) => ({ tab, item, total: (state.prices[item.id]?.worth ?? 0) * (item.count ?? 0) })));
    $("st-status").textContent = !state.league ? "Import your character in Path of Building 2 first: prices depend on your league."
      : !state.tabs.length ? "Nothing scanned yet."
      : state.loading && !state.pricedAt ? "Getting prices…"
      : state.pricedAt ? `Prices from the in-game currency exchange, ${ago(state.pricedAt)}`
      : "No prices right now. They're asked for again when you open this tab later.";
    $("st-found").hidden = !state.tabs.length;
    const least = convert({ amount: Math.max(0, Number(below.value) || 0), currency: unit.value }, "divine", state.worths) ?? 0;
    const doubtful = (x: (typeof all)[number]) => !x.item.sure;
    const shown = all.filter((x) => doubtful(x) || !state.pricedAt || (x.total >= least && (x.total > 0 || least === 0)));
    // What couldn't be read has no total, so it would be easy to miss at the bottom.
    shown.sort((a, b) => Number(b.item.count === undefined) - Number(a.item.count === undefined) || b.total - a.total || a.item.name.localeCompare(b.item.name));
    const sum = all.reduce((s, x) => s + x.total, 0);
    $("st-total").replaceChildren(sum > 0 ? price(sum) : "");
    list.replaceChildren(...shown.map((x) => row(x.tab, x.item)));
    const doubts = all.filter(doubtful).length;
    $("st-doubts").hidden = !doubts;
    $("st-doubts").textContent = `${doubts === 1 ? "1 number needs" : `${doubts} numbers need`} a look: marked red.`;
    const hidden = all.length - shown.length;
    $("st-hidden").textContent = hidden ? `${hidden} more ${hidden === 1 ? "item is" : "items are"} worth less or had no trades` : "";
    const covered = state.tabs.filter((t) => t.covered).map((t) => t.label);
    $("st-scanned").textContent = `${state.tabs.length} ${state.tabs.length === 1 ? "tab" : "tabs"} scanned${covered.length ? `, partly covered: ${covered.join(", ")}` : ""}`;
    const others = viewed.reduce((n, t) => n + t.others, 0);
    $("st-others").textContent = others ? `${others} more ${others === 1 ? "is" : "are"} in slots that take any item. Those can't be named yet, so ${others === 1 ? "it isn't" : "they aren't"} in the list.` : "";
    $("st-tabs").replaceChildren(...[...state.tabs].sort((a, b) => b.at - a.at).map((t) => {
      const line = el("div", "st-tab");
      const notes = [
        `${t.items.length} ${t.items.length === 1 ? "item" : "items"}`,
        ...(t.others ? [`${t.others} in the slots for anything, not read`] : []),
        ...(t.covered ? ["partly covered, scan it again"] : []),
      ];
      const remove = el("button", "link", "Remove");
      remove.setAttribute("aria-label", `Remove ${t.label}`);
      remove.addEventListener("click", () => void window.api.removeStashTab(t.tab));
      line.append(el("span", "", t.label), el("span", t.covered ? "warn" : "muted", notes.join(", ")), el("span", "muted", ago(t.at)), remove);
      return line;
    }));
  }
  list.addEventListener("focusout", () => setTimeout(() => { if (waiting) render(); }));

  window.api.onStash(take);
  void window.api.stashState().then(take);
  // Prices change every hour, "5 min ago" all the time. Asks for nothing until there's a new hour.
  setInterval(() => {
    if (!visible || document.hidden) return;
    void window.api.priceStash();
    render();
  }, 60_000);

  return {
    refresh: render,
    shown(on) {
      visible = on;
      if (!on) return;
      render();
      void window.api.priceStash();
    },
  };
}
