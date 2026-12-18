import { app } from "electron";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { log } from "./log";

export interface RestartResult {
  ok: boolean;
  error?: string;
}

/**
 * Run build.mjs with Electron's own Node (ELECTRON_RUN_AS_NODE), so a dev restart works
 * even when node isn't on PATH. Resolves with the build's output on failure.
 */
function rebuild(): Promise<RestartResult> {
  return new Promise((resolve) => {
    const cwd = app.getAppPath();
    const child = spawn(process.execPath, [join(cwd, "build.mjs")], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) =>
      resolve(code === 0 ? { ok: true } : { ok: false, error: out.trim().slice(-1500) || `build exited with ${code}` }),
    );
  });
}

/** Same arguments minus one-shot test flags (and --test-item's file), so they don't repeat. */
function relaunchArgs(): string[] {
  const args = process.argv.slice(1);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--test-item") { i++; continue; }
    if (args[i].startsWith("--test-")) continue;
    out.push(args[i]);
  }
  return out;
}

let restarting = false;

/**
 * Restart the app. In dev (npm start) the TypeScript is rebuilt first, so code changes
 * take effect; if the build fails the running copy keeps going and the error is returned.
 * bridge.lua is read fresh by the new PoB process either way.
 */
export async function restartApp(): Promise<RestartResult> {
  if (restarting) return { ok: false, error: "already restarting" };
  restarting = true;
  if (!app.isPackaged) {
    log("restart: rebuilding");
    const built = await rebuild();
    if (!built.ok) {
      restarting = false;
      log("restart: build failed", built.error);
      return built;
    }
  }
  log("restart: relaunching");
  app.relaunch({ args: relaunchArgs() });
  app.quit(); // will-quit stops the hooks and the PoB process
  return { ok: true };
}

export const canRebuild = () => !app.isPackaged;
