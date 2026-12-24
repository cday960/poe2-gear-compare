// Reads one displayed trade listing and writes it the way the game copies an item (Ctrl+C),
// which is what Path of Building parses. Only what is on the page is used: no requests.
//
// The site has had two layouts; both are supported:
//   new: .item-popup.item-popup--rare > .item-popup__header-line, .item-mod.item-mod--explicit > .s
//   old: .itemPopupContainer .rarePopup > .itemName, .explicitMod > .s
"use strict";

// Mod type -> the note the game puts after the line. "pseudo" (grey totals) is left out on
// purpose: those lines repeat other mods and would be counted twice.
const MOD_NOTES = {
  enchant: " (enchant)",
  rune: " (rune)",
  implicit: " (implicit)",
  fractured: " (fractured)",
  explicit: "",
  crafted: " (crafted)",
  mutated: " (mutated)",
  desecrated: " (desecrated)",
};
const SECTIONS = [["enchant"], ["rune"], ["implicit"], ["fractured", "explicit", "crafted", "mutated", "desecrated"]];
const PROPERTY = /^(Quality(?: \([^)]+\))?|Armour|Evasion Rating|Energy Shield|Spirit|Charm Slots|Radius|Limited to|Item Level|Grants Skill):?\s*(.+)$/;

/** Text of an element, line by line (<br> counts as a line break). */
function linesOf(el) {
  const copy = el.cloneNode(true);
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  return copy.textContent
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}
const textOf = (el) => (el ? linesOf(el).join(" ") : "");

function modType(el) {
  for (const c of el.classList) {
    const m = /^item-mod--(\w+)$/.exec(c) ?? /^(\w+)Mod$/.exec(c);
    if (m && m[1] in MOD_NOTES) return m[1];
  }
}

/** Item text for a results row, or null if it doesn't look like an item. */
function readListing(row) {
  const popup = row.querySelector(".item-popup") ?? row.querySelector(".itemPopupContainer");
  if (!popup) return null;

  const classes = [popup, ...popup.querySelectorAll("[class*='opup']")].map((e) => e.getAttribute("class")).join(" ");
  const rarity =
    /(?:item-popup--(?:runic-)?|\b)(unique|rare|magic|normal)(?:Popup)?\b/.exec(classes)?.[1] ?? null;
  const names = [...popup.querySelectorAll(".item-popup__header-line, .itemName")].map(textOf).filter(Boolean);
  if (!rarity || !names.length) return null;

  const head = [`Rarity: ${rarity[0].toUpperCase()}${rarity.slice(1)}`, ...names.slice(0, 2)];

  const props = new Map();
  for (const el of popup.querySelectorAll(".item-popup__property, .item-property, .property, .itemLevel, .skills .skill")) {
    const m = PROPERTY.exec(textOf(el));
    if (m && !props.has(m[1])) props.set(m[1], m[1] === "Grants Skill" ? m[2] : m[2].replace(/(\d),(?=\d{3}\b)/g, "$1"));
  }
  const line = (k) => (props.has(k) ? [`${k}: ${props.get(k)}`] : []);
  const skill = line("Grants Skill");
  const ilvl = line("Item Level");
  const stats = [...props.keys()].filter((k) => k !== "Grants Skill" && k !== "Item Level").flatMap(line);

  const sockets = row.querySelectorAll(".socket--rune, .socket.rune").length;

  const mods = Object.fromEntries(Object.keys(MOD_NOTES).map((k) => [k, []]));
  for (const el of popup.querySelectorAll("[class*='item-mod--'], [class*='Mod']")) {
    const type = modType(el);
    // .s holds the mod itself; .l/.r beside it are the tier labels (P4, S6) and tier names.
    const text = type && (el.querySelector(".s") ?? el.querySelector(".lc:not(.l):not(.r)"));
    if (text) mods[type].push(...linesOf(text).map((l) => l + MOD_NOTES[type]));
  }

  const flags = ["Unidentified", "Mirrored", "Twice Corrupted", "Corrupted", "Sanctified"].filter((f) =>
    [...popup.querySelectorAll("span, div")].some((e) => !e.children.length && textOf(e) === f),
  );

  return [
    head,
    stats,
    sockets ? [`Sockets: ${Array(sockets).fill("S").join(" ")}`] : [],
    ilvl,
    skill,
    ...SECTIONS.map((types) => types.flatMap((t) => mods[t])),
    flags,
  ]
    .filter((s) => s.length)
    .map((s) => s.join("\n"))
    .join("\n--------\n");
}
