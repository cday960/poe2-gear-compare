// Minimal Win32 calls through koffi (FFI): which window is in the foreground?
import koffi from "koffi";

const user32 = koffi.load("user32.dll");
const GetForegroundWindow = user32.func("void * __stdcall GetForegroundWindow()");
const GetWindowTextW = user32.func("int __stdcall GetWindowTextW(void *hWnd, _Out_ uint8_t *lpString, int nMaxCount)");

const GetAsyncKeyState = user32.func("short __stdcall GetAsyncKeyState(int vKey)");

// SendInput: we use it instead of uiohook's keyTap, which also sends modifier releases
// (a held Ctrl would end up "released" from Windows' point of view).
const KEYBDINPUT = koffi.struct("KEYBDINPUT", {
  wVk: "uint16", wScan: "uint16", dwFlags: "uint32", time: "uint32", dwExtraInfo: "uintptr_t",
});
const MOUSEINPUT = koffi.struct("MOUSEINPUT", {
  dx: "int32", dy: "int32", mouseData: "uint32", dwFlags: "uint32", time: "uint32", dwExtraInfo: "uintptr_t",
});
const INPUT = koffi.struct("INPUT", { type: "uint32", u: koffi.union("INPUT_UNION", { mi: MOUSEINPUT, ki: KEYBDINPUT }) });
const SendInput = user32.func("uint32 __stdcall SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)");

const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x2;

/** Virtual-key and scan codes for the keys we send. Games often read the scan code. */
export const Keys = {
  Ctrl: { vk: 0x11, scan: 0x1d },
  Shift: { vk: 0x10, scan: 0x2a },
  Alt: { vk: 0x12, scan: 0x38 },
  C: { vk: 0x43, scan: 0x2e },
} as const;
type Key = { vk: number; scan: number };

const keyEvent = (k: Key, up: boolean) => ({
  type: INPUT_KEYBOARD,
  u: { ki: { wVk: k.vk, wScan: k.scan, dwFlags: up ? KEYEVENTF_KEYUP : 0, time: 0, dwExtraInfo: 0 } },
});

function send(events: ReturnType<typeof keyEvent>[]): void {
  SendInput(events.length, events, koffi.sizeof(INPUT));
}

export function keyUp(k: Key): void {
  send([keyEvent(k, true)]);
}

/** Press Ctrl+C. If Ctrl is already held by the user, only C is tapped and Ctrl is left alone. */
export function sendCopy(): void {
  const c = Keys.C;
  if (modifiersDown().ctrl) {
    send([keyEvent(c, false), keyEvent(c, true)]);
  } else {
    send([keyEvent(Keys.Ctrl, false), keyEvent(c, false), keyEvent(c, true), keyEvent(Keys.Ctrl, true)]);
  }
}

const GAME_TITLES = new Set(["Path of Exile 2"]);

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12; // Alt

const isDown = (vk: number) => ((GetAsyncKeyState(vk) as number) & 0x8000) !== 0;

/**
 * Physical modifier state straight from Windows. More reliable than tracking key events,
 * because our own simulated Ctrl+C releases Ctrl while the user may still be holding it.
 */
export function modifiersDown(): { ctrl: boolean; shift: boolean; alt: boolean } {
  return { ctrl: isDown(VK_CONTROL), shift: isDown(VK_SHIFT), alt: isDown(VK_MENU) };
}

export function foregroundWindowTitle(): string {
  const hwnd = GetForegroundWindow();
  if (!hwnd) return "";
  const buf = Buffer.alloc(512 * 2);
  const len = GetWindowTextW(hwnd, buf, 512) as number;
  return buf.toString("utf16le", 0, Math.max(0, len) * 2);
}

export function isGameFocused(): boolean {
  return GAME_TITLES.has(foregroundWindowTitle().trim());
}
