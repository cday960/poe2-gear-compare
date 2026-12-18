import "./userdata"; // must stay first
import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canRebuild, restartApp } from "./restart";
import type { AppState, Settings, SkillInfo } from "../shared/types";
import { PobBridge } from "./bridge";
import { CharacterSource } from "./character";
import { grabHoveredItem, hotkeyLabel, InputHooks } from "./item-grab";
import { Popup } from "./popup";
import { settings } from "./settings";
import { log, logPath } from "./log";
import { foregroundWindowTitle, isGameFocused } from "./win32";

if (!app.requestSingleInstanceLock()) app.quit();

const bridge = new PobBridge();
const character = new CharacterSource(bridge, () => ({ resistancePenalty: settings.get().resistancePenalty }));
const hooks = new InputHooks();
let popup: Popup;
let tray: Tray;
let settingsWin: BrowserWindow | undefined;

// Last comparison, so a second hotkey press on the same item toggles details.
let last: { itemText: string; detailed: boolean } | undefined;
let busy = false;

// ---------------------------------------------------------------------------
// State shared with the settings window
// ---------------------------------------------------------------------------
function appState(): AppState {
  return {
    bridge: bridge.status,
    bridgeError: bridge.lastError,
    character: character.current?.character,
    characterLoadedAt: character.current?.loadedAt,
    characterError: character.lastError,
    skills: character.current?.skills ?? [],
    defence: character.current?.defence,
  };
}

function broadcastState(): void {
  settingsWin?.webContents.send("state", appState());
  updateTray();
}

/** Socket-group indices to compute DPS for, from the skill labels the user picked. */
function selectedSkillKeys(skills: SkillInfo[], wanted: string[]): string[] {
  if (wanted.length) {
    const set = new Set(wanted);
    // Match by entry label; a label saved before stat sets existed ("Firebolt") still
    // matches its group's default entry.
    const picked = skills.filter((s) => set.has(s.label) || (s.isDefault && set.has(s.groupLabel))).map((s) => s.key);
    if (picked.length) return [...new Set(picked)];
  }
  return [...skills].filter((s) => s.dps > 0).sort((a, b) => b.dps - a.dps).slice(0, 3).map((s) => s.key);
}

// ---------------------------------------------------------------------------
// Compare flow
// ---------------------------------------------------------------------------
async function compareAndShow(itemText: string): Promise<void> {
  if (!character.current) {
    popup.show({
      kind: "message",
      tone: "error",
      title: "No character loaded",
      text: character.lastError ?? "Import your character in Path of Building 2 first.",
    });
    return;
  }
  const detailed = !!last && last.itemText === itemText && popup.visible && !last.detailed;
  try {
    const s = settings.get();
    const result = await bridge.compare(itemText, selectedSkillKeys(character.current.skills, s.selectedSkills));
    last = { itemText, detailed };
    log("compare: ok", result.item.name, `${result.ms}ms`, result.slots.map((x) => x.slot), "skills:", result.slots[0]?.skills.map((k) => k.label) ?? []);
    popup.show({ kind: "result", result, detailed, selectedSkills: s.selectedSkills });
  } catch (err) {
    log("compare: failed", (err as Error).message);
    popup.show({ kind: "message", tone: "error", title: "Couldn't compare this item", text: (err as Error).message });
  }
}

async function onHotkey(): Promise<void> {
  if (busy) {
    log("hotkey: ignored, previous grab still running");
    return;
  }
  const s = settings.get();
  if (s.requireGameFocus && !isGameFocused()) {
    log("hotkey: ignored, foreground window is", foregroundWindowTitle());
    return;
  }
  busy = true;
  try {
    const text = await grabHoveredItem(s.restoreClipboard, s.hotkey);
    log("hotkey: grabbed", text ? `${text.split("\n").slice(2, 4).join(" / ").trim()} (${text.length} chars)` : "nothing (no item under cursor?)");
    if (text) await compareAndShow(text);
  } catch (err) {
    log("hotkey: error", (err as Error).stack ?? String(err));
  } finally {
    busy = false;
  }
}

// ---------------------------------------------------------------------------
// Windows & tray
// ---------------------------------------------------------------------------
function openSettings(): void {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 560,
    height: 940,
    title: "PoE2 Gear Compare – Settings",
    backgroundColor: "#141210",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "..", "preload", "preload.js"),
      contextIsolation: true,
      sandbox: false,
    },
  });
  settingsWin.loadFile(join(__dirname, "..", "renderer", "settings.html"));
  settingsWin.on("closed", () => (settingsWin = undefined));
}

/** A small gold diamond, drawn in code so there is no icon file to ship yet. */
function trayIcon(): Electron.NativeImage {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.abs(x - 15.5) + Math.abs(y - 15.5);
      const i = (y * size + x) * 4;
      if (d < 15) {
        const edge = d > 12;
        // BGRA
        buf[i] = edge ? 40 : 70;
        buf[i + 1] = edge ? 120 : 170;
        buf[i + 2] = edge ? 170 : 215;
        buf[i + 3] = 255;
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function updateTray(): void {
  if (!tray) return;
  const s = settings.get();
  const c = character.current?.character;
  const status =
    bridge.status === "error" ? `PoB error: ${bridge.lastError ?? ""}`.slice(0, 90)
    : bridge.status !== "ready" ? `PoB: ${bridge.status}…`
    : c ? `${c.name} (level ${c.level})`
    : "No character loaded";
  tray.setToolTip(`PoE2 Gear Compare – ${hotkeyLabel(s.hotkey)}\n${status}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: status, enabled: false },
      { label: `Hotkey: ${hotkeyLabel(s.hotkey)}`, enabled: false },
      { type: "separator" },
      { label: "Settings…", click: openSettings },
      { label: "Reload character from PoB2", click: () => void character.reload(settings.get().pobCachePath) },
      { type: "separator" },
      { label: canRebuild() ? "Rebuild && restart" : "Restart", click: () => void restartFromTray() },
      { label: "Quit", click: () => app.quit() },
    ]),
  );
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle("settings:get", () => settings.get());
ipcMain.handle("settings:update", (_e, patch: Partial<Settings>) => settings.update(patch));
ipcMain.handle("state:get", () => appState());
ipcMain.handle("character:reload", () => character.reload(settings.get().pobCachePath));
ipcMain.handle("app:info", () => ({ version: app.getVersion(), packaged: app.isPackaged, canRebuild: canRebuild() }));
ipcMain.handle("app:restart", () => restartApp());

async function restartFromTray(): Promise<void> {
  const r = await restartApp();
  if (!r.ok) {
    popup.show({ kind: "message", tone: "error", title: "Restart cancelled: build failed", text: r.error ?? "" });
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
app.on("second-instance", openSettings);
app.on("window-all-closed", () => {
  /* keep running in the tray */
});

app.whenReady().then(async () => {
  settings.load();
  popup = new Popup(
    () => settings.get().popupPosition,
    (pos) => settings.update({ popupPosition: pos }),
  );
  tray = new Tray(trayIcon());
  tray.on("click", openSettings);

  bridge.on("status", broadcastState);
  character.on("change", broadcastState);

  let prev = settings.get();
  settings.on("change", (next: Settings) => {
    hooks.setHotkey(next.hotkey);
    if (next.pobCachePath !== prev.pobCachePath) void character.start(next.pobCachePath);
    else if (next.resistancePenalty !== prev.resistancePenalty) void character.applyConfig();
    prev = next;
    settingsWin?.webContents.send("settings", next);
    broadcastState();
  });

  hooks.on("hotkey", () => void onHotkey());
  hooks.on("escape", () => popup.hide("escape"));
  hooks.on("mousedown", (button: number) => popup.onMouseDown(button));
  hooks.on("mouseup", () => popup.onMouseUp());
  hooks.on("mousemove", (p) => popup.onMouseMove(p));

  bridge.start();
  updateTray();

  // Dev/test: `electron . --test-item <file>` shows a comparison without touching the game.
  const testIdx = process.argv.indexOf("--test-item");
  const testItem = testIdx >= 0 ? process.argv[testIdx + 1] : undefined;
  if (!testItem) hooks.start(settings.get().hotkey);

  await character.start(settings.get().pobCachePath).catch(() => {});
  log("app started; log at", logPath());
  if (testItem) {
    const text = readFileSync(testItem, "utf8");
    await compareAndShow(text);
    if (process.argv.includes("--test-cycle")) {
      // show → hide → show again, to check the popup survives being hidden
      setTimeout(() => popup.hide("test"), 2500);
      setTimeout(() => void compareAndShow(text), 5000);
      setTimeout(() => log("test-cycle: popup visible =", popup.visible), 7000);
    }
  }
  if (process.argv.includes("--settings")) openSettings();
  if (process.argv.includes("--test-restart")) setTimeout(() => void restartApp(), 4000);
});

app.on("will-quit", () => {
  hooks.stop();
  bridge.stop();
  character.stop();
});
