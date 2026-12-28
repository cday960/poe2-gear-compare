// Makes the Chrome version of addon/ (also for Edge, Brave and other Chromium browsers).
// The code is the same; only the manifest differs.
// Usage: node tools/chrome-addon.mjs [output-dir]   (default: app/dist/chrome-addon)
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Public half of a throwaway key. It gives the addon the same id wherever its folder is, so
// replacing it with a new version keeps the pairing. The Chrome Web Store assigns its own.
const KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4VNrduc32JoIc1pPMrr/GO5QVykBuDltR0UIhLxuXL2UNFk5V5FOKC3JGt1AQD9d0EivgB08+lgx78Iygm5bryCwrX5uDSCRLCgP6qiSCzaeeAvQd+BWF8C+A5ihAKp/pD/KK6kB/8BigCtRA64r6twndkcv+y/mS/LmWY9rZ5MHGdaldJfNs5IhQfjocSRLLtKHMYsS29Ny96dS6In7nfvqoSPXgzb7BFOpdj8VMP8rqQ3IL/5LaRFzoUdzRZfH4QGsB+VPg9tQXZpm7NoKj4odWU1szkfALaxiklTpvrR+wcn/I5fdNuarSs7TKUB61FRob+htTOhUAD7VuolpewIDAQAB";

export function buildChromeAddon(out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(join(root, "addon"), out, { recursive: true });
  const { browser_specific_settings, background, ...manifest } = JSON.parse(readFileSync(join(root, "addon", "manifest.json"), "utf8"));
  // background.js loads the other background scripts itself: Chrome only takes one file.
  const chrome = { ...manifest, key: KEY, minimum_chrome_version: "120", background: { service_worker: background.scripts.at(-1) } };
  writeFileSync(join(out, "manifest.json"), JSON.stringify(chrome, null, 2) + "\n");
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(buildChromeAddon(resolve(process.argv[2] ?? join(root, "app", "dist", "chrome-addon"))));
}
