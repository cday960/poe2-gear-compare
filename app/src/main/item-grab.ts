// Global hotkey + "copy the hovered item" via a simulated Ctrl+C, the same trick
// Exiled Exchange 2 uses. uiohook listens to keys without swallowing them, so the
// hotkey still reaches other apps when the game is not focused.
import { clipboard, screen } from "electron";
import { EventEmitter } from "node:events";
import { uIOhook, UiohookKey, type UiohookKeyboardEvent } from "uiohook-napi";
import type { Hotkey } from "../shared/types";
export { hotkeyLabel } from "../shared/keys";
import { log } from "./log";
import { keyUp, Keys, modifiersDown, sendCopy } from "./win32";

const POLL_MS = 48;
const POLL_LIMIT_MS = 600;
const ITEM_PREFIX = /^Item Class: /;

function keycodeFor(key: string): number | undefined {
  const keys = UiohookKey as Record<string, number>;
  return keys[key] ?? keys[key.toUpperCase()];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type HotkeyName = "compare" | "price" | "stash" | "sync" | "settings";

/**
 * Emits:
 *  - "hotkey" (name) when one of the configured hotkeys is pressed
 *  - "escape"        when Escape is pressed
 *  - "mousemove"     ({x, y} in DIP screen coords), throttled
 *  - "mousedown", "mouseup"
 */
export class InputHooks extends EventEmitter {
  private hotkeys: Array<{ name: HotkeyName; hotkey: Hotkey; code?: number }> = [];
  private held = new Map<number, NodeJS.Timeout>(); // keycode -> safety timer
  private lastMove = 0;
  private paused = false;
  private resuming?: NodeJS.Timeout;

  start(hotkeys: Record<HotkeyName, Hotkey>): void {
    this.setHotkeys(hotkeys);
    uIOhook.on("keydown", (e) => this.onKeyDown(e));
    uIOhook.on("keyup", (e) => {
      const t = this.held.get(e.keycode);
      if (t) {
        clearTimeout(t);
        this.held.delete(e.keycode);
      }
    });
    uIOhook.on("mousemove", () => {
      const now = Date.now();
      if (now - this.lastMove < 50) return;
      this.lastMove = now;
      this.emit("mousemove", screen.getCursorScreenPoint());
    });
    // uiohook buttons: 1 = left, 2 = right, 3 = middle
    uIOhook.on("mousedown", (e) => this.emit("mousedown", e.button));
    uIOhook.on("mouseup", (e) => this.emit("mouseup", e.button));
    uIOhook.start();
  }

  stop(): void {
    uIOhook.stop();
  }

  setHotkeys(hotkeys: Record<HotkeyName, Hotkey>): void {
    this.hotkeys = (Object.keys(hotkeys) as HotkeyName[]).map((name) => ({
      name,
      hotkey: hotkeys[name],
      code: keycodeFor(hotkeys[name].key),
    }));
  }

  /** While the user is choosing a hotkey, pressing one shouldn't set it off. */
  pause(on: boolean): void {
    clearTimeout(this.resuming);
    if (on) this.paused = true;
    // A moment later, so the keys just chosen are known to be held and don't go off right away.
    else if (this.paused) this.resuming = setTimeout(() => (this.paused = false), 300);
  }

  /** Until it's released. If that's ever missed, don't stay locked out: a key that's really held keeps repeating. */
  private hold(code: number): void {
    clearTimeout(this.held.get(code));
    this.held.set(code, setTimeout(() => this.held.delete(code), 1500));
  }

  private onKeyDown(e: UiohookKeyboardEvent): void {
    if (this.paused) return this.hold(e.keycode);
    if (e.keycode === UiohookKey.Escape) {
      if (this.held.has(e.keycode)) return this.hold(e.keycode);
      this.emit("escape");
      return;
    }
    const candidates = this.hotkeys.filter((h) => h.code === e.keycode);
    if (!candidates.length) return;
    // Modifiers must match exactly, so Ctrl+G and Ctrl+Shift+G are different hotkeys.
    const mods = modifiersDown();
    const hit = candidates.find(
      ({ hotkey: h }) => mods.ctrl === h.ctrl && mods.shift === h.shift && mods.alt === h.alt,
    );
    if (!hit) return;
    if (this.held.has(e.keycode)) {
      this.hold(e.keycode);
      log("hotkey: ignored as key repeat");
      return;
    }
    this.hold(e.keycode);
    log(`hotkey: ${hit.name} pressed`);
    this.emit("hotkey", hit.name);
  }
}

/**
 * Ask the game to copy the hovered item and return its text, or null if nothing was copied
 * (cursor not over an item). Optionally restores the user's previous clipboard text.
 */
export async function grabHoveredItem(restore: boolean, hotkey: Hotkey): Promise<string | null> {
  const previous = await clipboard.readText();
  await clipboard.writeText("");

  // The user is probably still holding the hotkey's modifiers. Ctrl is fine (we need it),
  // but a held Shift/Alt would turn this into a different copy command, so lift them first.
  if (hotkey.shift) keyUp(Keys.Shift);
  if (hotkey.alt) keyUp(Keys.Alt);
  // If the user is already holding Ctrl (always, for Ctrl+G), only C is tapped. Sending our
  // own Ctrl would end with a synthetic "Ctrl up", and Windows would then think Ctrl is
  // released while the user is still holding it (key repeat never re-asserts a modifier).
  sendCopy();

  let text: string | null = null;
  for (let waited = 0; waited < POLL_LIMIT_MS; waited += POLL_MS) {
    await sleep(POLL_MS);
    const current = await clipboard.readText();
    if (ITEM_PREFIX.test(current)) {
      text = current;
      break;
    }
  }

  if (restore) await clipboard.writeText(previous);
  return text;
}
