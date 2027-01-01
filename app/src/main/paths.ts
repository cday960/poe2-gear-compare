import { app } from "electron";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isNewer, pobVersionIn } from "./version";

/**
 * Where the PoB runtime lives.
 * Dev: the repository root (one level above app/).
 * Packaged: the resources folder, where vendor/ and pob-bridge/ are copied as extra resources.
 */
function resourceRoot(): string {
  return app.isPackaged ? process.resourcesPath : resolve(app.getAppPath(), "..");
}

/**
 * Folder holding pob2/ and runtime/. The exe can't count on its install folder being
 * writable, so an updated engine goes into userData; the newer of the two is used (a new
 * release may bundle a newer PoB2 than an old update).
 */
function engineRoot(): string {
  const bundled = join(resourceRoot(), "vendor");
  if (!app.isPackaged) return bundled;
  const updated = paths.syncDest;
  const version = existsSync(join(updated, "runtime", "luajit.exe")) && pobVersionIn(join(updated, "pob2"));
  return version && isNewer(version, pobVersionIn(join(bundled, "pob2")) ?? "0") ? updated : bundled;
}

export const paths = {
  get luajit() {
    return join(engineRoot(), "runtime", "luajit.exe");
  },
  get pobDir() {
    return join(engineRoot(), "pob2");
  },
  /** Where updating the PoB2 copy writes to. */
  get syncDest(): string {
    return app.isPackaged ? join(app.getPath("userData"), "engine") : join(resourceRoot(), "vendor");
  },
  get syncScript() {
    return join(resourceRoot(), "tools", "sync-pob.mjs");
  },
  get bridgeScript() {
    return join(resourceRoot(), "pob-bridge", "bridge.lua");
  },
  get settingsFile() {
    return join(app.getPath("userData"), "settings.json");
  },
  /** Our own copy of the last character JSON that loaded successfully. */
  get lastCharacterFile() {
    return join(app.getPath("userData"), "last-character.json");
  },
  /** Paired browser addons (token hashes only). */
  get addonPairingsFile() {
    return join(app.getPath("userData"), "addon-pairings.json");
  },
  /** Recent requests to the trade site, so a restart doesn't forget its rate limits. */
  get tradeLimitsFile() {
    return join(app.getPath("userData"), "trade-limits.json");
  },
  /** What the scans of stash tabs found. */
  get stashFile() {
    return join(app.getPath("userData"), "stash.json");
  },
  /** The last picture that couldn't be read well, to find out why. Only on this PC. */
  get stashPicture() {
    return join(app.getPath("userData"), "stash-last.png");
  },
  /** Pictures of the currencies, each fetched once. */
  get currencyIconsDir() {
    return join(app.getPath("userData"), "currency-icons");
  },
  get defaultPobCache() {
    return join(app.getPath("appData"), "Path of Building Community (PoE2)", "poe_api_response.json");
  },
};
