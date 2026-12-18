// Global hotkey + "copy the hovered item" via a simulated Ctrl+C, the same trick
// Exiled Exchange 2 uses. uiohook listens to keys without swallowing them, so the
// hotkey still reaches other apps when the game is not focused.
import { clipboard, screen } from "electron";
import { EventEmitter } from "node:events";
import { uIOhook, UiohookKey, type UiohookKeyboardEvent } from "uiohook-napi";
import type { Hotkey } from "../shared/types";
import { log } from "./log";
import { keyUp, Keys, modifiersDown, sendCopy } from "./win32";

const POLL_MS = 48;
const POLL_LIMIT_MS = 600;
const ITEM_PREFIX = /^Item Class: /;

export function hotkeyLabel(h: Hotkey): string {
  return [h.ctrl && "Ctrl", h.shift && "Shift", h.alt && "Alt", h.key.toUpperCase()].filter(Boolean).join("+");
}

function keycodeFor(key: string): number | undefined {
  return (UiohookKey as Record<string, number>)[key.toUpperCase()];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Emits:
 *  - "hotkey"      when the configured hotkey is pressed
 *  - "escape"      when Escape is pressed
 *  - "mousemove"   ({x, y} in DIP screen coords), throttled
 *  - "mousedown", "mouseup"
 */
export class InputHooks extends EventEmitter {
  private hotkey?: Hotkey;
  private hotkeyCode?: number;
  private hotkeyHeld = false;
  private heldTimer?: NodeJS.Timeout;
  private lastMove = 0;

  start(hotkey: Hotkey): void {
    this.setHotkey(hotkey);
    uIOhook.on("keydown", (e) => this.onKeyDown(e));
    uIOhook.on("keyup", (e) => {
      if (e.keycode === this.hotkeyCode) {
        this.hotkeyHeld = false;
        clearTimeout(this.heldTimer);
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

  setHotkey(hotkey: Hotkey): void {
    this.hotkey = hotkey;
    this.hotkeyCode = keycodeFor(hotkey.key);
  }

  private onKeyDown(e: UiohookKeyboardEvent): void {
    if (e.keycode === UiohookKey.Escape) {
      this.emit("escape");
      return;
    }
    const h = this.hotkey;
    if (!h || e.keycode !== this.hotkeyCode) return;
    const mods = modifiersDown();
    if (mods.ctrl !== h.ctrl || mods.shift !== h.shift || mods.alt !== h.alt) return;
    if (this.hotkeyHeld) {
      log("hotkey: ignored as key repeat");
      return;
    }
    this.hotkeyHeld = true;
    // Safety net: if the key-up is ever missed, don't stay locked out.
    clearTimeout(this.heldTimer);
    this.heldTimer = setTimeout(() => (this.hotkeyHeld = false), 1500);
    log("hotkey: pressed");
    this.emit("hotkey");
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
