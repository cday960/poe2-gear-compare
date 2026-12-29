// Names for the keys a hotkey can use: the global key listener's (uiohook), which settings are saved with.
import type { Hotkey } from "./types";

const range = (from: number, names: string[]) => names.map((name, i) => [from + i, name] as const);
/** Windows' virtual key codes, which is what KeyboardEvent.keyCode has on Windows, whatever the keyboard layout. */
const KEYS = new Map<number, string>([
  ...range(65, [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"]),
  ...range(48, [..."0123456789"]),
  ...range(96, Array.from({ length: 10 }, (_, i) => `Numpad${i}`)),
  ...range(112, Array.from({ length: 24 }, (_, i) => `F${i + 1}`)),
  ...range(32, ["Space", "PageUp", "PageDown", "End", "Home", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"]),
  ...range(186, ["Semicolon", "Equal", "Comma", "Minus", "Period", "Slash", "Backquote"]),
  ...range(219, ["BracketLeft", "Backslash", "BracketRight", "Quote"]),
  [9, "Tab"], [45, "Insert"], [46, "Delete"],
  [106, "NumpadMultiply"], [107, "NumpadAdd"], [109, "NumpadSubtract"], [110, "NumpadDecimal"], [111, "NumpadDivide"],
]);
const SHOWN: Record<string, string> = {
  Semicolon: ";", Equal: "=", Comma: ",", Minus: "-", Period: ".", Slash: "/", Backquote: "`",
  BracketLeft: "[", Backslash: "\\", BracketRight: "]", Quote: "'",
  NumpadMultiply: "Numpad *", NumpadAdd: "Numpad +", NumpadSubtract: "Numpad -", NumpadDecimal: "Numpad .", NumpadDivide: "Numpad /",
  ArrowLeft: "Left", ArrowUp: "Up", ArrowRight: "Right", ArrowDown: "Down", PageUp: "Page Up", PageDown: "Page Down",
};

export const keyFrom = (keyCode: number): string | undefined => KEYS.get(keyCode);

/** "Ctrl", "Shift", "X" */
export function hotkeyParts(h: Omit<Hotkey, "key"> & { key?: string }): string[] {
  const key = h.key && (SHOWN[h.key] ?? (h.key.length === 1 ? h.key.toUpperCase() : h.key.replace(/^Numpad(\d)$/, "Numpad $1")));
  return [h.ctrl && "Ctrl", h.shift && "Shift", h.alt && "Alt", key].filter((x): x is string => !!x);
}
export const hotkeyLabel = (h: Hotkey): string => hotkeyParts(h).join("+");

/** Pressed on its own this types something, so it would also go off in the chat. */
export const types = (h: Hotkey): boolean => !h.ctrl && !h.alt && !h.shift && (h.key.length === 1 || h.key === "Space" || h.key in SHOWN && !/^(Arrow|Page)/.test(h.key) || /^Numpad/.test(h.key));
