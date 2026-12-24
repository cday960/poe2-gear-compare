// Exposes a small, typed API to the renderers. No Node access leaks into the pages.
import { contextBridge, ipcRenderer } from "electron";
import type { AddonState, AppState, PopupPayload, Settings, UpdateResult } from "../shared/types";

const api = {
  // popup
  onPopup: (cb: (p: PopupPayload) => void) => ipcRenderer.on("popup:show", (_e, p) => cb(p)),
  reportPopupSize: (size: { width: number; height: number }) => ipcRenderer.send("popup:size", size),
  onPopupInteractive: (cb: (on: boolean) => void) => ipcRenderer.on("popup:interactive", (_e, on) => cb(on)),

  // settings window
  getSettings: (): Promise<Settings> => ipcRenderer.invoke("settings:get"),
  updateSettings: (patch: Partial<Settings>): Promise<Settings> => ipcRenderer.invoke("settings:update", patch),
  getState: (): Promise<AppState> => ipcRenderer.invoke("state:get"),
  onState: (cb: (s: AppState) => void) => ipcRenderer.on("state", (_e, s) => cb(s)),
  reloadCharacter: (): Promise<void> => ipcRenderer.invoke("character:reload"),
  onSettings: (cb: (s: Settings) => void) => ipcRenderer.on("settings", (_e, s) => cb(s)),

  updatePob: (): Promise<UpdateResult> => ipcRenderer.invoke("pob:update"),

  // settings overlay
  onOverlay: (cb: (on: boolean) => void) => ipcRenderer.on("settings:overlay", (_e, on) => cb(on)),
  dismissOverlay: () => ipcRenderer.send("settings:dismiss"),

  // browser addon
  addonState: (): Promise<AddonState> => ipcRenderer.invoke("addon:state"),
  onAddon: (cb: (s: AddonState) => void) => ipcRenderer.on("addon", (_e, s) => cb(s)),
  pairAddon: (): Promise<void> => ipcRenderer.invoke("addon:pair"),
  unpairAddons: (): Promise<void> => ipcRenderer.invoke("addon:unpair"),

  // app
  appInfo: (): Promise<{ version: string; packaged: boolean; canRebuild: boolean }> => ipcRenderer.invoke("app:info"),
  restart: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("app:restart"),
};

contextBridge.exposeInMainWorld("api", api);
export type Api = typeof api;
