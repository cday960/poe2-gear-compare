// What a Divine and a Chaos Orb are worth, always in view at the top of the window.
import { $, el, money } from "./common";

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const tenths = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const amount = (n: number) => (n >= 100 ? whole : tenths).format(n);

export function initTopRates(): { refresh(): void } {
  const box = $("top-rates");
  let shown = "";
  async function refresh(): Promise<void> {
    const rates = await window.api.rates().catch(() => undefined);
    const key = JSON.stringify(rates);
    if (key === shown) return;
    shown = key;
    const { divine, exalted, chaos } = rates?.worths ?? {};
    const line = (from: string, ...to: Array<[number, string]>) => {
      const e = el("span");
      e.append(money("1", from), ...to.flatMap(([n, currency]) => [" = ", money(amount(n), currency)]));
      return e;
    };
    box.hidden = !(divine && exalted && chaos);
    if (box.hidden) return;
    box.replaceChildren(line("divine", [divine / exalted, "exalted"], [divine / chaos, "chaos"]), line("chaos", [chaos / exalted, "exalted"]));
    box.title = `Average of everything traded on the in-game currency exchange, in the hour up to ${new Date(rates!.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }
  void refresh();
  // There's a new file every hour, and nothing is asked for in between.
  setInterval(() => { if (!document.hidden) void refresh(); }, 60_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
  return { refresh: () => void refresh() };
}
