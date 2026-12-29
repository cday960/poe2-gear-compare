// Pictures of the currencies, for prices, when the user prefers those to short names. From poe2db.tw:
// GGG's own file server has the Path of Exile 1 pictures under the same names.
// Each is fetched the first time a price needs it, then kept on this PC.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "./trade/client";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 200_000;
/** The trade site's names -> the game's. Others are shown as text. */
const FILES: Record<string, string> = {
  divine: "CurrencyModValues",
  exalted: "CurrencyAddModToRare",
  chaos: "CurrencyRerollRare",
  annul: "AnnullOrb",
  regal: "CurrencyUpgradeMagicToRare",
  vaal: "CurrencyVaal",
  mirror: "CurrencyDuplicate",
  alch: "CurrencyUpgradeToRare",
  aug: "CurrencyAddModToMagic",
  transmute: "CurrencyUpgradeToMagic",
};
const isWebp = (b: Buffer) => b.length < MAX_BYTES && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP";
const dataUrl = (b: Buffer) => `data:image/webp;base64,${b.toString("base64")}`;

export class CurrencyIcons {
  private known = new Map<string, Promise<string | undefined>>();
  private base: string;
  private dir: string;
  private fetch: Fetch;
  private log: (...parts: unknown[]) => void;
  constructor(base: string, dir: string, fetch: Fetch, log: (...parts: unknown[]) => void) {
    this.base = base;
    this.dir = dir;
    this.fetch = fetch;
    this.log = log;
  }

  /** As a data: URL. Undefined when there isn't one; not tried again until the app restarts. */
  get(currency: string): Promise<string | undefined> {
    if (!Object.hasOwn(FILES, currency)) return Promise.resolve(undefined);
    let icon = this.known.get(currency);
    if (!icon) this.known.set(currency, (icon = this.load(currency)));
    return icon;
  }

  private async load(currency: string): Promise<string | undefined> {
    const file = join(this.dir, `${currency}.webp`);
    try {
      const saved = readFileSync(file);
      if (isWebp(saved)) return dataUrl(saved);
    } catch {
      /* not fetched yet */
    }
    try {
      const res = await this.fetch(`${this.base}/image/Art/2DItems/Currency/${FILES[currency]}.webp`, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      const picture = Buffer.from(await res.arrayBuffer());
      if (!isWebp(picture)) throw new Error("not a picture");
      try {
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(file, picture);
      } catch (err) {
        this.log("icons: couldn't save", currency, (err as Error).message);
      }
      return dataUrl(picture);
    } catch (err) {
      this.log("icons: no picture for", currency, (err as Error).message);
      return undefined;
    }
  }
}
