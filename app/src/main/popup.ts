// The comparison popup: an always-on-top window that never takes focus.
//
// Normally it is click-through, so it can't get in the way of the game. While Ctrl is held
// it accepts the mouse, and can be dragged; the spot it's dropped at is remembered.
import { BrowserWindow, ipcMain, screen, type Point, type Rectangle } from "electron";
import { join } from "node:path";
import type { PopupPayload } from "../shared/types";
import { log } from "./log";
import { modifiersDown } from "./win32";

const HIDE_DISTANCE = 260; // DIP the cursor may travel before the popup closes
const MARGIN = 12;
const CTRL_POLL_MS = 50;
const DRAG_FRAME_MS = 8;

type Pos = { x: number; y: number };

export class Popup {
  private win: BrowserWindow;
  private anchor?: Point;
  private pendingShow = false;
  private size = { width: 420, height: 300 };
  private interactive = false;
  private ctrlPoll?: NodeJS.Timeout;
  private drag?: { offset: Pos; timer: NodeJS.Timeout };
  visible = false;

  /**
   * @param getSavedPosition where the user last dropped the popup (null = automatic)
   * @param onMoved called with the new top-left after the user drags it
   */
  constructor(
    private getSavedPosition: () => Pos | null,
    private onMoved: (pos: Pos) => void,
  ) {
    this.win = new BrowserWindow({
      width: this.size.width,
      height: this.size.height,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      webPreferences: {
        preload: join(__dirname, "..", "preload", "preload.js"),
        contextIsolation: true,
        sandbox: false,
        // The popup spends most of its life hidden; it must still render instantly on demand.
        backgroundThrottling: false,
      },
    });
    this.win.setAlwaysOnTop(true, "screen-saver");
    this.win.setIgnoreMouseEvents(true);
    this.win.loadFile(join(__dirname, "..", "renderer", "popup.html"));

    const fromPopup = (e: Electron.IpcMainEvent) => e.sender === this.win.webContents;

    // The renderer measures its content and tells us how big the window must be.
    ipcMain.on("popup:size", (e, size: { width: number; height: number }) => {
      if (!fromPopup(e)) return;
      log("popup: size", size, "pendingShow", this.pendingShow);
      this.size = { width: Math.ceil(size.width), height: Math.ceil(size.height) };
      const bounds = this.placement();
      this.win.setBounds(bounds);
      log("popup: placed at", bounds);
      if (this.pendingShow) {
        this.pendingShow = false;
        this.win.showInactive();
        this.win.setAlwaysOnTop(true, "screen-saver");
        this.visible = true;
        this.startCtrlPoll();
      }
    });
  }

  show(payload: PopupPayload): void {
    this.anchor = screen.getCursorScreenPoint();
    log("popup: show requested", payload.kind);
    this.pendingShow = true;
    this.win.webContents.send("popup:show", payload);
  }

  hide(reason: string): void {
    this.pendingShow = false;
    if (!this.visible) return;
    log("popup: hide,", reason, "| ctrl", modifiersDown().ctrl, "interactive", this.interactive);
    this.endDrag();
    this.visible = false;
    this.stopCtrlPoll();
    this.setInteractive(false);
    this.win.hide();
  }

  onMouseMove(p: Point): void {
    if (!this.visible || !this.anchor) return;
    // Holding Ctrl means "I'm heading for the popup": don't close it on the way.
    if (this.interactive || this.drag) return;
    if (Math.hypot(p.x - this.anchor.x, p.y - this.anchor.y) > HIDE_DISTANCE) this.hide("mouse moved away");
  }

  /** Clicks close the popup, except Ctrl-clicks on the popup itself (that's a drag). */
  onMouseDown(button: number): void {
    if (!this.visible) return;
    if (this.interactive && this.cursorInside()) {
      // Ctrl + left click on the popup: drag it. Started from the global hook because a
      // never-focused window doesn't reliably deliver clicks to its page.
      if (button === 1) this.startDrag();
      return;
    }
    this.hide(this.interactive ? "click outside popup" : "click (popup not interactive)");
  }

  onMouseUp(): void {
    this.endDrag();
  }

  // ---------------------------------------------------------------------------
  // Ctrl → interactive
  // ---------------------------------------------------------------------------
  private startCtrlPoll(): void {
    this.stopCtrlPoll();
    this.ctrlPoll = setInterval(() => this.setInteractive(modifiersDown().ctrl), CTRL_POLL_MS);
  }

  private stopCtrlPoll(): void {
    clearInterval(this.ctrlPoll);
    this.ctrlPoll = undefined;
  }

  private setInteractive(on: boolean): void {
    if (on === this.interactive) return;
    this.interactive = on;
    this.win.setIgnoreMouseEvents(!on);
    log("popup: interactive", on);
    this.win.webContents.send("popup:interactive", on);
    // Letting go of Ctrl starts a fresh "move away to close" zone from where the cursor is now.
    if (!on && this.visible) this.anchor = screen.getCursorScreenPoint();
  }

  // ---------------------------------------------------------------------------
  // Dragging (driven from here, following the real cursor, so fast moves can't escape it)
  // ---------------------------------------------------------------------------
  private startDrag(): void {
    if (!this.interactive || this.drag) return;
    const cursor = screen.getCursorScreenPoint();
    const b = this.win.getBounds();
    const offset = { x: cursor.x - b.x, y: cursor.y - b.y };
    const timer = setInterval(() => {
      const c = screen.getCursorScreenPoint();
      this.win.setBounds({ x: c.x - offset.x, y: c.y - offset.y, ...this.size });
    }, DRAG_FRAME_MS);
    this.drag = { offset, timer };
    log("popup: drag start");
  }

  private endDrag(): void {
    if (!this.drag) return;
    clearInterval(this.drag.timer);
    this.drag = undefined;
    const b = this.win.getBounds();
    const pos = this.clampToScreen({ x: b.x, y: b.y });
    this.win.setBounds({ ...pos, ...this.size });
    log("popup: moved to", pos);
    this.onMoved(pos);
  }

  // ---------------------------------------------------------------------------
  // Placement
  // ---------------------------------------------------------------------------
  private cursorInside(): boolean {
    const c = screen.getCursorScreenPoint();
    const b = this.win.getBounds();
    return c.x >= b.x && c.x < b.x + b.width && c.y >= b.y && c.y < b.y + b.height;
  }

  private placement(): Rectangle {
    const saved = this.getSavedPosition();
    if (saved) return { ...this.clampToScreen(saved), ...this.size };
    return { ...this.automaticPosition(), ...this.size };
  }

  /** Default: the half of the screen away from the cursor (where the game tooltip is). */
  private automaticPosition(): Pos {
    const { width, height } = this.size;
    const cursor = this.anchor ?? screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(cursor).workArea;
    const centerX = area.x + area.width / 2;
    const half = area.width / 2;
    const x = cursor.x >= centerX ? area.x + (half - width) / 2 : centerX + (half - width) / 2;
    const y = cursor.y - height / 3;
    return this.clampToArea({ x, y }, area);
  }

  /** Keep the whole popup on the display it's (mostly) on. */
  private clampToScreen(pos: Pos): Pos {
    const center = { x: pos.x + this.size.width / 2, y: pos.y + this.size.height / 2 };
    return this.clampToArea(pos, screen.getDisplayNearestPoint(center).workArea);
  }

  private clampToArea(pos: Pos, area: Rectangle): Pos {
    const { width, height } = this.size;
    return {
      x: Math.round(Math.min(Math.max(pos.x, area.x + MARGIN), area.x + area.width - width - MARGIN)),
      y: Math.round(Math.min(Math.max(pos.y, area.y + MARGIN), area.y + area.height - height - MARGIN)),
    };
  }

  destroy(): void {
    this.win.destroy();
  }
}
