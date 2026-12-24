// The overlay calculates with its own copy of PoB2, which doesn't follow PoB2's updates.
// An older copy can misread new imports (0.26 dropped campaign rewards from 1.0 characters),
// so Settings warns when the installed PoB2 is newer and offers to update the copy.
import { app } from "electron";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PobVersions, UpdateResult } from "../shared/types";
import { log } from "./log";
import { paths } from "./paths";
import { isNewer, pobVersionIn } from "./version";

let updating = false;
export const pobUpdating = () => updating;

/** The overlay's copy against the PoB2 install that writes the import file. */
export function pobVersions(cachePath: string): PobVersions {
  const installed = pobVersionIn(dirname(cachePath));
  const ours = pobVersionIn(paths.pobDir);
  return { ours, installed, outdated: !!installed && !!ours && isNewer(installed, ours), updating };
}

/** Run tools/sync-pob.mjs with Electron's own Node, so it works without Node installed. */
function runSync(cachePath: string): Promise<UpdateResult> {
  return new Promise((resolve) => {
    const args = [paths.syncScript, "--pob", dirname(cachePath), "--from", dirname(paths.pobDir), "--dest", paths.syncDest];
    const child = spawn(process.execPath, args, {
      // Not inside the engine folder: Windows can't rename a folder that's in use.
      cwd: app.getPath("userData"),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) => {
      log("pob update: exit", code, out.trim().slice(-1500));
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: (out.split("✖ ").pop() ?? "").trim().slice(0, 600) || `exit code ${code}` });
    });
  });
}

/** Update the copy. The engine is stopped meanwhile (its files are replaced) and always restarted. */
export async function updatePob(
  cachePath: string,
  engine: { stop: () => Promise<void>; start: () => void },
  changed: () => void,
): Promise<UpdateResult> {
  if (updating) return { ok: false, error: "Already updating." };
  updating = true;
  changed();
  log("pob update: starting", pobVersions(cachePath));
  try {
    mkdirSync(paths.syncDest, { recursive: true });
    await engine.stop();
    return await runSync(cachePath);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    updating = false;
    engine.start();
    changed();
  }
}
