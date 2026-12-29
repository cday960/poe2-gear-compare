// Small helpers the tabs share.
export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
export const priceFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
export const CURRENCY: Record<string, string> = { divine: "divine", exalted: "exalted", chaos: "chaos", annul: "annulment", regal: "regal", mirror: "mirror", alch: "alchemy", vaal: "vaal", aug: "augmentation", transmute: "transmutation" };

/** What players call them. Others go by the trade site's own short names, e.g. "annul". */
const SHORT: Record<string, string> = { divine: "d", exalted: "ex", chaos: "c" };
const icons = new Map<string, Promise<string | undefined>>();
let pictures = false;
function drawUnit(unit: HTMLElement): void {
  const currency = unit.dataset.currency!;
  unit.textContent = SHORT[currency] ?? currency;
  if (!pictures) return;
  let icon = icons.get(currency);
  if (!icon) icons.set(currency, (icon = window.api.currencyIcon(currency)));
  // The short name stays until there's a picture, and for currencies without one.
  void icon.then((src) => {
    if (!src || !pictures) return;
    const img = el("img");
    img.src = src;
    img.alt = unit.title;
    unit.replaceChildren(img);
  });
}
/** Pictures or short names, also for the prices already on screen. */
export function showPictures(on: boolean): void {
  if (on === pictures) return;
  pictures = on;
  document.querySelectorAll<HTMLElement>(".unit").forEach(drawUnit);
}
/** "14" and an italic "d" or a picture of a Divine Orb, with the full name on hover. */
export function money(amount: string, currency: string): HTMLElement {
  const box = el("span", "money", amount);
  const unit = el("i", "unit");
  unit.dataset.currency = currency;
  unit.title = CURRENCY[currency] ?? currency;
  drawUnit(unit);
  box.append(unit);
  return box;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
