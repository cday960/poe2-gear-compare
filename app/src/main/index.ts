import "./userdata"; // must stay first
import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, screen, shell, Tray, type NativeImage } from "electron";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canRebuild, restartApp } from "./restart";
import type { AddonCompareResponse, AppState, CompareResult, PriceListing, PriceStat, PriceTrait, PriceWish, Settings, SkillInfo, UpgradeChoice, UpgradeMarket, UpgradeRequest } from "../shared/types";
import { groupStats } from "../shared/price-stats";
import { AddonError, AddonServer } from "./addon-server";
import { PobBridge } from "./bridge";
import { CharacterSource } from "./character";
import { grabHoveredItem, hotkeyLabel, InputHooks, type HotkeyName } from "./item-grab";
import { ago, AWAIT_IMPORT_MS, describe, openPoB2, STALE_MS } from "./pob-sync";
import { pobUpdating, pobVersions, updatePob } from "./pob-update";
import { Popup } from "./popup";
import { settings } from "./settings";
import { createTrade, tradeSearchUrl } from "./trade";
import { paths } from "./paths";
import { Stash, StashError } from "./stash";
import { captureGame, pictureOf, pngOf } from "./stash/capture";
import { HEIGHT, PANEL, panelOf } from "./stash/read";
import { log, logPath } from "./log";
import { focusWindow, foregroundWindow, foregroundWindowTitle, gameArea, hwndFromHandle, isGameFocused } from "./win32";

if (!app.requestSingleInstanceLock()) app.quit();

/** Dev/test: `electron . --background` shows nothing and leaves the keyboard alone, so tests don't get in the way of a game. */
const background = !app.isPackaged && process.argv.includes("--background");

const bridge = new PobBridge();
const character = new CharacterSource(bridge, () => ({ resistancePenalty: settings.get().resistancePenalty }));
const hooks = new InputHooks();
const { finder, pricer, rates, icons } = createTrade(bridge);
const stash = new Stash(paths.stashFile, rates, log);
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
    pob: pobVersions(settings.get().pobCachePath),
    character: character.current?.character,
    characterLoadedAt: character.current?.loadedAt,
    characterImportedAt: character.current?.importedAt,
    characterError: character.lastError,
    skills: character.current?.skills ?? [],
    defence: character.current?.defence,
  };
}

function broadcastState(): void {
  settingsWin?.webContents.send("state", appState());
  updateTray();
}

/** Skills to compute DPS for, from the labels the user picked. auto = none of those apply. */
function selectedSkillKeys(skills: SkillInfo[], wanted: string[]): { keys: string[]; auto: boolean } {
  if (wanted.length) {
    const set = new Set(wanted);
    // Match by entry label; a label saved before stat sets existed ("Firebolt") still
    // matches its group's default entry.
    const picked = skills.filter((s) => set.has(s.label) || (s.isDefault && set.has(s.groupLabel))).map((s) => s.key);
    if (picked.length) return { keys: [...new Set(picked)], auto: false };
  }
  return { keys: [...skills].filter((s) => s.dps > 0).sort((a, b) => b.dps - a.dps).slice(0, 3).map((s) => s.key), auto: true };
}

/**
 * Another character: forget the picked skills. The list only shows the current character's, so old picks
 * couldn't be seen or unticked, but would count again as soon as a skill has the same name.
 */
function forgetOldSkills(): void {
  const cur = character.current;
  const { selectedSkills, skillsFor } = settings.get();
  if (!cur || skillsFor === cur.character.name) return;
  // Saved before the character was: keep what this one has.
  const has = new Set(cur.skills.flatMap((s) => (s.isDefault ? [s.label, s.groupLabel] : [s.label])));
  const kept = skillsFor === undefined ? selectedSkills.filter((label) => has.has(label)) : [];
  if (kept.length < selectedSkills.length) log("another character: picked skills", selectedSkills.length, "->", kept.length);
  settings.update({ selectedSkills: kept, skillsFor: cur.character.name });
}

// ---------------------------------------------------------------------------
// Compare flow
// ---------------------------------------------------------------------------
/** Compare against the loaded character with the user's ticked skills (game and addon). */
async function compareItem(itemText: string, source: string): Promise<CompareResult> {
  if (pobUpdating()) throw new Error("Path of Building is being updated. Try again in a moment.");
  const { selectedSkills, weaponSets } = settings.get();
  const { keys, auto } = selectedSkillKeys(character.current?.skills ?? [], selectedSkills);
  const result = await bridge.compare(itemText, keys, auto, weaponSets);
  log(`compare (${source}): ok`, result.item.name, `${result.ms}ms`, result.slots.map((x) => x.slot), "skills:", result.slots[0]?.skills.map((k) => k.label) ?? []);
  return result;
}

async function compareForAddon(itemText: string): Promise<AddonCompareResponse> {
  const cur = character.current;
  if (!cur) {
    throw new AddonError(409, "no-character", character.lastError ?? "Import your character in Path of Building 2 first.");
  }
  try {
    return { result: await compareItem(itemText, "addon"), character: cur.character, importedAt: cur.importedAt };
  } catch (err) {
    log("compare (addon): failed", (err as Error).message);
    throw new AddonError(422, "compare-failed", (err as Error).message);
  }
}
const addon = new AddonServer(compareForAddon, (!app.isPackaged && Number(process.env.ADDON_TEST_PORT)) || undefined);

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
    const result = await compareItem(itemText, "game");
    last = { itemText, detailed };
    popup.show({ kind: "result", result, detailed, selectedSkills: s.selectedSkills });
  } catch (err) {
    log("compare: failed", (err as Error).message);
    popup.show({ kind: "message", tone: "error", title: "Couldn't compare this item", text: (err as Error).message });
  }
}

async function onHotkey(price = false): Promise<void> {
  if (busy) {
    log("hotkey: ignored, previous grab still running");
    return;
  }
  const s = settings.get();
  busy = true;
  try {
    const text = await grabHoveredItem(s.restoreClipboard, price ? s.priceHotkey : s.hotkey);
    log("hotkey: grabbed", text ? `${text.split("\n").slice(2, 4).join(" / ").trim()} (${text.length} chars)` : "nothing (no item under cursor?)");
    if (text && price) showPriceCheck(text);
    else if (text) await compareAndShow(text);
  } catch (err) {
    log("hotkey: error", (err as Error).stack ?? String(err));
  } finally {
    busy = false;
  }
}

// ---------------------------------------------------------------------------
// Stash scan: one key press, one picture of the open tab
// ---------------------------------------------------------------------------
/** Until the popup is really gone from the screen. */
const POPUP_GONE_MS = 120;

async function readStash(shot: NativeImage): Promise<void> {
  const picture = pictureOf(shot);
  const keep = () => {
    try {
      writeFileSync(paths.stashPicture, pngOf(panelOf(picture)));
    } catch (err) {
      log("stash: couldn't keep the picture", (err as Error).message);
    }
  };
  let tab;
  try {
    tab = stash.scan(picture);
  } catch (err) {
    if (!(err instanceof StashError)) throw err;
    if (character.current) keep();
    popup.show({ kind: "message", tone: "error", title: "Nothing scanned", text: err.message });
    return;
  }
  if (tab.items.some((i) => !i.sure)) keep();
  void stash.refreshPrices();
  // The list shows the tab scanned last, with everything in it.
  if (background) return;
  // Set here already, so that nothing puts the window away before the page has answered.
  shownTab = "stash";
  showSettingsOverlay(false);
  showTab("stash");
}

/** Our own window, if it's in front of the part of the game that will be read. */
function overStash(): BrowserWindow | undefined {
  const area = gameArea();
  if (!area || !settingsWin || settingsWin.isDestroyed() || !settingsWin.isVisible()) return undefined;
  const { x, y, width, height } = screen.dipToScreenRect(settingsWin, settingsWin.getBounds());
  const scale = area.height / HEIGHT;
  const over = x < area.x + PANEL.width * scale && x + width > area.x && y < area.y + PANEL.height * scale && y + height > area.y;
  return over ? settingsWin : undefined;
}

async function onStashHotkey(): Promise<void> {
  if (busy) return;
  busy = true;
  let shot: NativeImage | undefined;
  try {
    if (popup.visible) {
      popup.hide("stash scan");
      await new Promise((r) => setTimeout(r, POPUP_GONE_MS));
    }
    const list = overStash();
    try {
      if (list) {
        list.setOpacity(0);
        await new Promise((r) => setTimeout(r, POPUP_GONE_MS));
      }
      shot = await captureGame();
    } finally {
      if (list && !list.isDestroyed()) list.setOpacity(1);
    }
  } catch (err) {
    log("stash: no picture", (err as Error).stack ?? String(err));
    popup.show({ kind: "message", tone: "error", title: "Couldn't take a picture of the game", text: (err as Error).message });
  } finally {
    busy = false;
  }
  if (!shot) return;
  try {
    await readStash(shot);
  } catch (err) {
    log("stash: error", (err as Error).stack ?? String(err));
    popup.show({ kind: "message", tone: "error", title: "Couldn't read this tab", text: (err as Error).message });
  }
}

// ---------------------------------------------------------------------------
// Sync flow (Ctrl+Shift+G)
// ---------------------------------------------------------------------------
/** Until when a second sync press opens PoB2 (set while a "stale" popup is up). */
let openPobOfferUntil = 0;
/** Until when a fresh import from PoB2 is announced in the popup. */
let announceImportUntil = 0;

function syncKeyLabel(): string {
  return hotkeyLabel(settings.get().syncHotkey);
}

async function onSync(fromTray = false): Promise<void> {
  const s = settings.get();

  // Second press while the "stale" popup is up: bring PoB2 forward so the user can Import.
  if (!fromTray && popup.visible && Date.now() < openPobOfferUntil) {
    openPobOfferUntil = 0;
    announceImportUntil = Date.now() + AWAIT_IMPORT_MS;
    const how = openPoB2(s.pobCachePath);
    popup.show(
      how === "not-found"
        ? { kind: "message", tone: "error", title: "Path of Building 2 not found", text: "Start it yourself and import your character; the overlay picks it up automatically." }
        : {
            kind: "message",
            tone: "info",
            title: how === "launched" ? "Starting Path of Building 2…" : "Path of Building 2 is in front",
            text: "Import/Export Build → your character → Import.\nThe overlay updates by itself when the import lands.",
          },
    );
    return;
  }

  log("sync: reloading from", s.pobCachePath);
  await character.reload(s.pobCachePath);
  announceImportUntil = Date.now() + AWAIT_IMPORT_MS;
  const cur = character.current;
  if (!cur) {
    openPobOfferUntil = Date.now() + 30_000;
    popup.show({
      kind: "message",
      tone: "error",
      title: "No character from PoB2 yet",
      text: `${character.lastError ?? "Import your character in Path of Building 2."}\nPress ${syncKeyLabel()} again to open PoB2.`,
    });
    return;
  }
  const stale = Date.now() - cur.importedAt > STALE_MS;
  openPobOfferUntil = stale ? Date.now() + 30_000 : 0;
  log("sync: loaded", cur.character.name, "imported", ago(cur.importedAt));
  popup.show({
    kind: "message",
    tone: "info",
    title: stale ? "Character synced, but the import is old" : "Character synced",
    text:
      `${describe(cur.character)}\nImported in PoB2 ${ago(cur.importedAt)}.` +
      (stale ? `\nPress ${syncKeyLabel()} again to open PoB2 and re-import.` : ""),
  });
}

/** A new import landed (PoB2 → file watcher). Announce it if the user asked for a sync. */
function onImported(): void {
  const cur = character.current;
  if (!cur || Date.now() > announceImportUntil) return;
  announceImportUntil = 0;
  log("sync: new import picked up", cur.character.name);
  popup.show({ kind: "message", tone: "info", title: "Character updated from PoB2", text: `${describe(cur.character)}\nImported just now.` });
}

const hotkeys = () => ({
  compare: settings.get().hotkey,
  price: settings.get().priceHotkey,
  stash: settings.get().stashHotkey,
  sync: settings.get().syncHotkey,
  settings: settings.get().settingsHotkey,
});

// ---------------------------------------------------------------------------
// Windows & tray
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Settings as an in-game overlay (Ctrl+Shift+S)
// ---------------------------------------------------------------------------
let settingsOverlay = false;
/** Window that had focus when the overlay opened (the game), to hand focus back to. */
let returnFocusTo: unknown | null = null;

/** The tab on screen. The stash list stays while you play; the others go away when the game is clicked. */
let shownTab = "stash";
const staysOpen = () => settingsOverlay && shownTab === "stash";
/** Hidden for now, because another program is in front of the game. */
let away = false;
let elsewhere = 0;
setInterval(() => {
  if (!settingsWin || settingsWin.isDestroyed() || !staysOpen()) return;
  // Twice in a row: between two windows, for a moment none is in front.
  elsewhere = isGameFocused() || settingsWin.isFocused() ? 0 : elsewhere + 1;
  if (elsewhere === 2 && settingsWin.isVisible()) {
    away = true;
    settingsWin.hide();
  } else if (!elsewhere && away) {
    away = false;
    settingsWin.showInactive();
  }
}, 300).unref();

function setOverlayMode(on: boolean): void {
  away = false;
  elsewhere = 0;
  settingsOverlay = on;
  if (!settingsWin || settingsWin.isDestroyed()) return;
  // "screen-saver" is the highest always-on-top level: stays above a borderless game.
  settingsWin.setAlwaysOnTop(on, "screen-saver");
  settingsWin.setSkipTaskbar(on);
  settingsWin.webContents.send("settings:overlay", on);
}

/** focus: false leaves the keyboard and mouse with the game. */
function showSettingsOverlay(focused = true): void {
  returnFocusTo = foregroundWindow();
  // Already there: leave it where the user put it.
  const inPlace = settingsOverlay && !!settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible();
  const created = !settingsWin || settingsWin.isDestroyed();
  if (created) openSettings(false);
  const win = settingsWin!;
  // Centre it on the monitor the game (cursor) is on.
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const height = Math.min(940, wa.height - 40);
  if (!inPlace) win.setBounds({ x: Math.round(wa.x + (wa.width - 560) / 2), y: Math.round(wa.y + (wa.height - height) / 2), width: 560, height });
  setOverlayMode(true);
  const focus = () => {
    if (!focused) return win.showInactive();
    // Windows won't let a background app take focus with a plain focus(); same trick as for PoB2.
    win.show();
    log("settings overlay: focus", focusWindow(hwndFromHandle(win.getNativeWindowHandle())) ? "ok" : "refused");
  };
  if (created) win.once("ready-to-show", focus);
  else focus();
}

function hideSettingsOverlay(restoreFocus: boolean): void {
  if (!settingsWin || settingsWin.isDestroyed() || !settingsOverlay) return;
  setOverlayMode(false);
  settingsWin.hide();
  if (restoreFocus && returnFocusTo) focusWindow(returnFocusTo);
  returnFocusTo = null;
  log("settings overlay: hidden", restoreFocus ? "(focus back to game)" : "(game clicked)");
}

/** Opens it, or puts it away again. */
async function onSettingsHotkey(): Promise<void> {
  const open = settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible() ? settingsWin : undefined;
  if (open?.isFocused()) {
    // A hotkey like Shift+B is also a letter: leave it alone while typing in a text box.
    const { ctrl, alt } = settings.get().settingsHotkey;
    const typing = !ctrl && !alt && (await open.webContents.executeJavaScript(`!!document.activeElement?.matches("input:not([type=checkbox]):not([type=radio]), textarea")`));
    if (typing || open.isDestroyed()) return;
    hideSettingsOverlay(true);
    return;
  }
  if (open && settingsOverlay) hideSettingsOverlay(true);
  else showSettingsOverlay();
}

/** Open Settings. From the tray it's a normal window; overlay mode is only via the hotkey. */
function openSettings(show = true): void {
  const normal = show && !background;
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (normal && settingsOverlay) setOverlayMode(false);
    if (!background) settingsWin.show();
    if (normal) settingsWin.focus();
    return;
  }
  pageReady = false;
  settingsWin = new BrowserWindow({
    width: 560,
    height: 940,
    show: normal,
    title: "PoE2 Gear Compare",
    // The page has its own bar on top, with a close button.
    frame: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: "#141210",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "..", "preload", "preload.js"),
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: !background,
      // Hidden windows are never drawn, which screenshots would wait for.
      offscreen: background,
    },
  });
  // PoB2 may have been updated since the window was last looked at. Only send a change:
  // a needless redraw could swallow the click that focused the window.
  let shown = JSON.stringify(appState().pob);
  settingsWin.on("focus", () => {
    const now = JSON.stringify(appState().pob);
    if (now === shown) return;
    shown = now;
    broadcastState();
  });
  settingsWin.loadFile(join(__dirname, "..", "renderer", "settings.html"));
  settingsWin.on("closed", () => {
    hooks.pause(false);
    settingsWin = undefined;
    settingsOverlay = false;
    shownTab = "stash";
  });
  // Clicking back into the game puts the overlay away (dropdowns etc. don't count).
  settingsWin.on("blur", () => {
    hooks.pause(false);
    if (!settingsOverlay || staysOpen()) return;
    setTimeout(() => {
      if (settingsOverlay && !staysOpen() && settingsWin && !settingsWin.isFocused() && isGameFocused()) hideSettingsOverlay(false);
    }, 150);
  });
}

/** A new window asks for its tab once it's listening; anything sent before that would be lost. */
let pageReady = false;
let wantedTab: string | undefined;
ipcMain.handle("tab:wanted", () => {
  pageReady = true;
  const tab = wantedTab;
  wantedTab = undefined;
  return tab;
});
function showTab(tab: "upgrades" | "price" | "stash" | "settings"): void {
  if (pageReady) settingsWin!.webContents.send("tab", tab);
  else wantedTab = tab;
}
function openUpgrades(): void {
  openSettings();
  showTab("upgrades");
}

/** Which listings to look at; the tab has a choice for it, remembered for the hotkey. */
let priceListing: PriceListing = "securable";
function startPriceCheck(text: string): void {
  const cur = character.current;
  if (cur && !pobUpdating()) void pricer.start(text, priceListing, cur.character.league);
}

/** The hotkey: the Price check tab above the game, already searching. */
function showPriceCheck(text: string): void {
  if (!character.current) {
    popup.show({ kind: "message", tone: "error", title: "No character loaded", text: "The price check needs to know your league. Import your character in Path of Building 2 first." });
    return;
  }
  popup.hide("price check");
  if (isGameFocused()) showSettingsOverlay();
  else openSettings();
  showTab("price");
  startPriceCheck(text);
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
      { label: `Compare: ${hotkeyLabel(s.hotkey)}`, enabled: false },
      { label: `Price check: ${hotkeyLabel(s.priceHotkey)}`, enabled: false },
      { label: `Scan stash tab: ${hotkeyLabel(s.stashHotkey)}`, enabled: false },
      { label: `Sync character: ${hotkeyLabel(s.syncHotkey)}`, enabled: false },
      { label: `Settings overlay: ${hotkeyLabel(s.settingsHotkey)}`, enabled: false },
      { type: "separator" },
      { label: "Find upgrades…", click: () => openUpgrades() },
      { label: "Stash…", click: () => { openSettings(); showTab("stash"); } },
      { label: "Settings…", click: () => { openSettings(); showTab("settings"); } },
      { label: "Sync character from PoB2", click: () => void onSync(true) },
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
ipcMain.handle("pob:update", async () => {
  const cachePath = settings.get().pobCachePath;
  const engine = { stop: () => bridge.stopAndWait(), start: () => bridge.start() };
  const result = await updatePob(cachePath, engine, broadcastState);
  await character.start(cachePath); // the new engine process has no character yet
  return result;
});
ipcMain.handle("app:info", () => ({ version: app.getVersion(), packaged: app.isPackaged, canRebuild: canRebuild() }));
ipcMain.handle("app:restart", () => restartApp());
ipcMain.handle("addon:state", () => addon.state());
ipcMain.handle("addon:pair", () => addon.startPairing());
ipcMain.handle("addon:unpair", () => addon.unpairAll());
ipcMain.handle("upgrades:options", () => {
  if (!character.current) throw new Error(character.lastError ?? "Import your character in Path of Building 2 first.");
  return bridge.upgradeOptions();
});
ipcMain.handle("upgrades:state", () => finder.state);
ipcMain.handle("upgrades:start", (_e, req: UpgradeRequest) => {
  const cur = character.current;
  if (!cur || pobUpdating()) return;
  void finder.start(req, selectedSkillKeys(cur.skills, settings.get().selectedSkills).keys, cur.character.league);
});
ipcMain.handle("upgrades:refine", (_e, choice: UpgradeChoice, market: UpgradeMarket) => {
  if (character.current && !pobUpdating()) void finder.refine(choice, market);
});
ipcMain.handle("upgrades:stop", () => finder.stop());
ipcMain.handle("upgrades:more", () => {
  if (character.current && !pobUpdating()) void finder.more();
});
/** Opens a search on the trade site. Tests must not open the real one. */
async function openTradeSearch(league: string, id: string): Promise<void> {
  const url = tradeSearchUrl(league, id);
  if (process.env.TRADE_MOCK_HOST && !app.isPackaged) log("upgrades: would open", url);
  else await shell.openExternal(url);
}
ipcMain.handle("upgrades:open", async () => {
  const id = finder.state.search?.id;
  if (id && character.current) await openTradeSearch(character.current.character.league, id);
});
ipcMain.handle("upgrades:find", async (_e, listing: string) => {
  const id = finder.searchIdFor(listing);
  if (id && character.current) await openTradeSearch(character.current.character.league, id);
});
ipcMain.handle("upgrades:whisper", (_e, id: string) => {
  const whisper = finder.state.results.find((r) => r.id === id)?.whisper;
  if (whisper) clipboard.writeText(whisper);
  return !!whisper;
});
ipcMain.handle("price:state", () => pricer.state);
ipcMain.handle("currency:icon", (_e, currency: string) => icons.get(String(currency)));
ipcMain.handle("price:start", async (_e, listing: PriceListing, itemText?: string) => {
  priceListing = listing;
  if (!character.current) throw new Error("Import your character in Path of Building 2 first: the price check needs to know your league.");
  const text = itemText ?? (await clipboard.readText());
  if (!/^Item Class: /.test(text.trim())) throw new Error("There's no item on the clipboard. Hover one in the game and press Ctrl+C first.");
  startPriceCheck(text.trim());
});
let priceStats: PriceStat[] | undefined;
ipcMain.handle("price:stats", async () => (priceStats ??= groupStats(await bridge.priceStats())));
ipcMain.handle("price:refine", (_e, wishes: PriceWish[], added: PriceTrait[], listing: PriceListing) => {
  priceListing = listing;
  if (character.current && !pobUpdating()) void pricer.refine(wishes, added, listing, character.current.character.league);
});
ipcMain.handle("price:move", (_e, by: 1 | -1) => {
  if (!pobUpdating()) void pricer.move(by);
});
ipcMain.handle("price:more", () => {
  if (!pobUpdating()) void pricer.more();
});
ipcMain.handle("price:stop", () => pricer.stop());
ipcMain.handle("price:open", async () => {
  const id = pricer.state.search?.id;
  if (id && character.current) await openTradeSearch(character.current.character.league, id);
});
ipcMain.handle("price:find", async (_e, listing: string) => {
  const id = pricer.searchIdFor(listing);
  if (id && character.current) await openTradeSearch(character.current.character.league, id);
});
ipcMain.handle("price:whisper", (_e, id: string) => {
  const whisper = pricer.state.results.find((r) => r.id === id)?.whisper;
  if (whisper) clipboard.writeText(whisper);
  return !!whisper;
});
ipcMain.handle("stash:state", () => stash.state);
ipcMain.handle("stash:prices", () => stash.refreshPrices());
ipcMain.handle("stash:correct", (_e, tab: string, id: string, count: number) => stash.correct(String(tab), String(id), Number(count)));
ipcMain.handle("stash:remove", (_e, tab: string) => stash.remove(String(tab)));
ipcMain.on("tab:shown", (_e, tab: string) => (shownTab = String(tab)));
ipcMain.on("settings:dismiss", () => {
  if (settingsOverlay) hideSettingsOverlay(true);
  else settingsWin?.close();
});
ipcMain.handle("rates:get", () => (character.current ? rates.latest(character.current.character.league) : undefined));
ipcMain.on("hotkeys:choosing", (_e, on: boolean) => hooks.pause(!!on));

async function restartFromTray(): Promise<void> {
  const r = await restartApp();
  if (!r.ok) {
    popup.show({ kind: "message", tone: "error", title: "Restart cancelled: build failed", text: r.error ?? "" });
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
app.on("second-instance", () => openSettings());
app.on("window-all-closed", () => {
  /* keep running in the tray */
});

app.whenReady().then(async () => {
  settings.load();
  popup = new Popup(
    () => settings.get().popupPosition,
    (pos) => settings.update({ popupPosition: pos }),
  );
  if (background) popup.show = () => {};
  else {
    tray = new Tray(trayIcon());
    tray.on("click", () => openSettings());
  }

  bridge.on("status", broadcastState);
  character.on("change", forgetOldSkills); // first, so the new skills are never shown with old picks
  character.on("change", () => stash.setLeague(character.current?.character.league));
  character.on("change", broadcastState);
  character.on("imported", onImported);

  let prev = settings.get();
  settings.on("change", (next: Settings) => {
    hooks.setHotkeys(hotkeys());
    if (next.pobCachePath !== prev.pobCachePath) void character.start(next.pobCachePath);
    else if (next.resistancePenalty !== prev.resistancePenalty) void character.applyConfig();
    prev = next;
    addon.setEnabled(next.addonEnabled);
    settingsWin?.webContents.send("settings", next);
    broadcastState();
  });

  hooks.on("hotkey", (name: HotkeyName) => {
    // Only in the game. The overlay above it counts for the hotkey that closes it.
    const closing = name === "settings" && settingsOverlay && !!settingsWin?.isFocused();
    if (!closing && !isGameFocused()) {
      log(`hotkey: ${name} ignored, foreground window is`, foregroundWindowTitle());
      return;
    }
    if (name === "sync") void onSync();
    else if (name === "settings") void onSettingsHotkey();
    else if (name === "price") void onHotkey(true);
    else if (name === "stash") void onStashHotkey();
    else void onHotkey();
  });
  hooks.on("escape", () => popup.hide("escape"));
  hooks.on("mousedown", (button: number) => popup.onMouseDown(button));
  hooks.on("mouseup", () => popup.onMouseUp());
  hooks.on("mousemove", (p) => popup.onMouseMove(p));

  finder.on("change", (s) => settingsWin?.webContents.send("upgrades", s));
  pricer.on("change", (s) => settingsWin?.webContents.send("price", s));
  stash.on("change", (s) => settingsWin?.webContents.send("stash", s));
  stash.load();
  addon.on("change", () => settingsWin?.webContents.send("addon", addon.state()));
  addon.load();
  addon.setEnabled(settings.get().addonEnabled);

  bridge.start();
  updateTray();

  // Dev/test: `electron . --test-item <file>` shows a comparison without touching the game.
  const testIdx = process.argv.indexOf("--test-item");
  const testItem = testIdx >= 0 ? process.argv[testIdx + 1] : undefined;
  if (!testItem && !background) hooks.start(hotkeys());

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
  // Dev/test: `electron . --background --test-stash <folder>` reads saved pictures of the game instead of the screen.
  const stashIdx = background ? process.argv.indexOf("--test-stash") : -1;
  if (stashIdx >= 0) {
    const folder = process.argv[stashIdx + 1];
    for (const file of readdirSync(folder).filter((f) => /\.png$/i.test(f)).sort()) {
      await readStash(nativeImage.createFromPath(join(folder, file))).catch((err) => log("stash: error", err.stack));
    }
  }
  if (process.argv.includes("--settings")) openSettings();
  if (process.argv.includes("--test-overlay")) {
    // overlay on → (3 s) dismiss as if Esc → (2 s) on again → (3 s) toggle off via hotkey path
    setTimeout(showSettingsOverlay, 1500);
    setTimeout(() => hideSettingsOverlay(true), 4500);
    setTimeout(showSettingsOverlay, 6500);
    setTimeout(onSettingsHotkey, 9500);
    for (const t of [3000, 5500, 8000, 10500]) setTimeout(() => log("test-overlay: foreground =", foregroundWindowTitle(), "| overlay", settingsOverlay, "| onTop", settingsWin?.isAlwaysOnTop()), t);
  }
  if (process.argv.includes("--test-restart")) setTimeout(() => void restartApp(), 4000);
  if (process.argv.includes("--test-sync")) {
    // sync → (stale) second press → opens/focuses PoB2
    setTimeout(() => void onSync(true), 1000);
  }
});

app.on("will-quit", () => {
  finder.stop();
  pricer.stop();
  hooks.stop();
  addon.setEnabled(false);
  bridge.stop();
  character.stop();
});
