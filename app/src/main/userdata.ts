// Imported first by index.ts: pins the settings/log folder before any module reads it.
// Electron would otherwise name it after the display name, so the packaged exe
// ("PoE2 Gear Compare") and `npm start` ("poe2-gear-compare") would keep separate
// settings. An explicit --user-data-dir (used by tests) still wins.
import { app } from "electron";
import { join } from "node:path";

if (!app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", join(app.getPath("appData"), "poe2-gear-compare"));
}
