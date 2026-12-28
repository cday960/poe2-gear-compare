// Adds a "Compare" button to each listing and shows the result underneath the item.
"use strict";

// Chrome's name for the same API.
globalThis.browser ??= chrome;

// pathofexile.com/trade2 and pathofexile2.com/trade share this layout. A row only counts once
// its item is in it, so rows don't need the data-id the first site happens to have.
const ROWS = ".resultset > .row, .resultset .row[data-id], .results .row[data-id]";
const ITEM = ".item-popup, .itemPopupContainer";

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function button(cls, text, onClick) {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick(b);
  });
  return b;
}

// --- numbers (same rounding as the in-game popup) ---------------------------------------
const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
function compact(n) {
  const a = Math.abs(n);
  return a >= 1e6 ? (n / 1e6).toFixed(2) + "M" : a >= 1e4 ? (n / 1e3).toFixed(1) + "k" : nf.format(n);
}
const pct = (before, after) => (before > 0 ? (after / before - 1) * 100 : after > 0 ? Infinity : 0);
const pctText = (p) => (!isFinite(p) ? "new" : Math.abs(p) < 0.05 ? "±0%" : `${p > 0 ? "+" : ""}${p.toFixed(1)}%`);
const tone = (diff, eps = 0.5) => (diff > eps ? "pgc-up" : diff < -eps ? "pgc-down" : "pgc-flat");
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 36 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}

// --- result panel -----------------------------------------------------------------------
function slotScore(slot) {
  const first = slot.skills.find((k) => k.before > 0);
  return first ? pct(first.before, first.after) : 0;
}

function renderSlot(slot, best) {
  const box = el("div", "pgc-slot");
  const title = el("div", "pgc-slot-title");
  if (slot.replacing) title.append("vs ", el("b", "", slot.replacing.name.split(",")[0]), ` · ${slot.label}`);
  else title.append("Empty ", el("b", "", slot.label));
  if (best) title.append(el("span", "pgc-badge", "best"));
  box.append(title);

  const grid = el("div", "pgc-skills");
  for (const k of slot.skills) {
    const p = pct(k.before, k.after);
    grid.append(
      el("span", "", k.label),
      el("span", "pgc-muted", `${compact(k.before)} → ${compact(k.after)}`),
      el("span", `pgc-delta ${tone(p, 0.05)}`, pctText(p)),
    );
  }
  box.append(grid);

  const stats = el("div", "pgc-stats");
  for (const s of slot.core) {
    const diff = s.after - s.before;
    if (Math.abs(diff) < 0.5) continue;
    const res = s.key.endsWith("Resist");
    const chip = el("span", "pgc-stat", `${s.label} `);
    chip.append(el("b", tone(diff), `${diff > 0 ? "+" : ""}${compact(diff)}${res ? "%" : ""}`));
    if (res) chip.append(el("span", "pgc-muted", ` → ${Math.round(s.after)}%`));
    stats.append(chip);
  }
  if (stats.childElementCount) box.append(stats);
  else if (!slot.skills.some((k) => Math.abs(k.after - k.before) > 0.5)) {
    box.append(el("div", "pgc-muted", "No change to tracked stats"));
  }

  if (slot.pobLines?.length) {
    const d = el("details", "pgc-details");
    d.append(el("summary", "", "All Path of Building stats"));
    for (const l of slot.pobLines) d.append(el("div", l.positive ? "pgc-up" : "pgc-down", l.text));
    box.append(d);
  }
  return box;
}

function renderAnswer(panel, answer) {
  panel.replaceChildren();
  if (!answer.ok) {
    panel.append(el("div", "pgc-error", answer.error));
    if (answer.code === "not-paired" || answer.code === "offline") {
      panel.append(button("pgc-btn", "Open addon setup", () => browser.runtime.sendMessage({ type: "setup" })));
    }
    return;
  }
  const { result, character, importedAt } = answer;
  if (!result.slots.length) panel.append(el("div", "pgc-muted", "Your build has no slot this item can go in."));
  const scores = result.slots.map(slotScore);
  const best = scores.indexOf(Math.max(...scores));
  const slots = el("div", "pgc-slots");
  // Weapon sets use different skills, so their percentages can't be ranked against each other.
  const comparable = result.slots.length > 1 && result.slots.every((s) => s.weaponSet === result.slots[0].weaponSet);
  result.slots.forEach((s, i) => slots.append(renderSlot(s, comparable && i === best)));
  panel.append(
    slots,
    el("div", "pgc-foot", `${character.name} · ${character.class} ${character.level} · imported in PoB2 ${ago(importedAt)}`),
  );
}

async function onCompare(row, btn) {
  const open = row.querySelector(".pgc-panel");
  if (open) return open.remove();

  const panel = el("div", "pgc-panel");
  panel.append(el("div", "pgc-muted", "Comparing…"));
  (row.querySelector(".middle") ?? row).append(panel);
  btn.disabled = true;
  try {
    const itemText = readListing(row);
    renderAnswer(
      panel,
      itemText
        ? await browser.runtime.sendMessage({ type: "compare", itemText })
        : { ok: false, code: "unreadable", error: "Couldn't read this listing. The trade site may have changed its layout." },
    );
  } catch (err) {
    renderAnswer(panel, { ok: false, code: "error", error: `The addon hit a problem: ${err.message}. Try reloading the page.` });
  } finally {
    btn.disabled = false;
  }
}

// --- buttons ----------------------------------------------------------------------------
function addButton(row) {
  if (row.querySelector(".pgc-compare") || !row.querySelector(ITEM)) return;
  const btn = button("pgc-btn pgc-compare", "Compare", () => onCompare(row, btn));
  btn.title = "Compare with your equipped item (PoE2 Gear Compare)";
  // Next to "Teleport to Hideout"; if that can't be found, at the end of the price column.
  const right = row.querySelector(".right");
  const travel = [...(right ?? row).querySelectorAll("button")].find(
    (b) => b.matches(".direct-btn, .whisper-btn") || /hideout|teleport|whisper/i.test(b.textContent),
  );
  if (travel) travel.after(btn);
  else (right ?? row).append(btn);
}

// Results load as you scroll, and the site re-renders rows, so keep watching.
let queued = false;
function scan() {
  queued = false;
  for (const row of document.querySelectorAll(ROWS)) addButton(row);
}
new MutationObserver(() => {
  if (queued) return;
  queued = true;
  requestAnimationFrame(scan);
}).observe(document.body, { childList: true, subtree: true });
scan();
