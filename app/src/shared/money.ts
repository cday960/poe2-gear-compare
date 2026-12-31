// Which currency to show a price in.

export interface Money {
  amount: number;
  currency: string;
}
/** What one of each currency is worth, all in the same unit. */
export type Worths = Record<string, number>;

/** From this many Divine Orbs on, a price is in divine. Below, it's in exalted or chaos. */
const DIVINE_FROM = 0.85;
const SMALL = ["exalted", "chaos"];

export function convert(m: Money, to: string, worths: Worths): number | undefined {
  return m.currency === to ? m.amount : worths[m.currency] && worths[to] ? (m.amount * worths[m.currency]) / worths[to] : undefined;
}

/** listed: the currencies that listings are priced in. Small prices go by what's more common there. */
export function fitting(m: Money, worths: Worths, listed: string[]): Money {
  const divine = convert(m, "divine", worths);
  if (divine === undefined) return m;
  // Mirrors stay mirrors.
  if (divine >= DIVINE_FROM) return worths[m.currency] > worths.divine && m.amount >= DIVINE_FROM ? m : { amount: divine, currency: "divine" };
  const uses = (c: string) => listed.filter((x) => x === c).length;
  const options = SMALL.map((currency) => ({ currency, amount: convert(m, currency, worths) ?? 0 })).filter((o) => o.amount > 0);
  // One that would make it a fraction again only if there's nothing better.
  options.sort((a, b) => Number(b.amount >= DIVINE_FROM) - Number(a.amount >= DIVINE_FROM) || uses(b.currency) - uses(a.currency));
  return options[0] ?? m;
}
