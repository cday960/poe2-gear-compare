// Ctrl+Shift+G: re-sync the character from Path of Building 2.
//
// The overlay can't fetch from GGG itself (no API client of its own), so "sync" means:
// reload PoB2's latest import and say how old it is. If it's stale, pressing the hotkey
// again brings PoB2 to the front (or starts it) so updating is one click on Import; the
// file watcher then loads the new import by itself.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CharacterInfo } from "../shared/types";
import { log } from "./log";
import { findWindow, focusWindow } from "./win32";

/** An import older than this is called out as stale. */
export const STALE_MS = 10 * 60 * 1000;
/** How long after a sync we watch for a fresh import to announce. */
export const AWAIT_IMPORT_MS = 5 * 60 * 1000;

const POB_TITLE = /Path of Building \(PoE2\)\s*$/;
const POB_EXE = "Path of Building-PoE2.exe";

export function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function describe(c: CharacterInfo): string {
  return `${c.name} · ${c.class} ${c.level}`;
}

/** Bring PoB2 to the front, or start it (its exe sits next to the import file). */
export function openPoB2(cachePath: string): "focused" | "launched" | "not-found" {
  const hwnd = findWindow((t) => POB_TITLE.test(t));
  if (hwnd) {
    const ok = focusWindow(hwnd);
    log("sync: focus PoB2", ok ? "ok" : "refused by Windows");
    return "focused";
  }
  const exe = join(dirname(cachePath), POB_EXE);
  if (!existsSync(exe)) {
    log("sync: PoB2 exe not found at", exe);
    return "not-found";
  }
  spawn(exe, [], { cwd: dirname(exe), detached: true, stdio: "ignore" }).unref();
  log("sync: launched", exe);
  return "launched";
}
