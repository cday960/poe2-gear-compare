// Tiny debug log in the app's data folder, so hotkey problems can be diagnosed after the fact.
import { app } from "electron";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 512 * 1024;
let file: string | undefined;

export function logPath(): string {
  if (!file) {
    const dir = app.getPath("userData");
    mkdirSync(dir, { recursive: true });
    file = join(dir, "debug.log");
    try {
      if (statSync(file).size > MAX_BYTES) renameSync(file, file + ".old");
    } catch {
      /* no log yet */
    }
  }
  return file;
}

export function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`;
  try {
    appendFileSync(logPath(), line);
  } catch {
    /* logging must never break the app */
  }
}
