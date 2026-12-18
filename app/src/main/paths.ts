import { app } from "electron";
import { join, resolve } from "node:path";

/**
 * Where the PoB runtime lives.
 * Dev: the repository root (one level above app/).
 * Packaged: the resources folder, where vendor/ and pob-bridge/ are copied as extra resources.
 */
function resourceRoot(): string {
  return app.isPackaged ? process.resourcesPath : resolve(app.getAppPath(), "..");
}

export const paths = {
  get luajit() {
    return join(resourceRoot(), "vendor", "runtime", "luajit.exe");
  },
  get pobDir() {
    return join(resourceRoot(), "vendor", "pob2");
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
  get defaultPobCache() {
    return join(app.getPath("appData"), "Path of Building Community (PoE2)", "poe_api_response.json");
  },
};
