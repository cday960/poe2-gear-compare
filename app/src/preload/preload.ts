// Exposes a small, typed API to the renderers. No Node access leaks into the pages.
import { contextBridge, ipcRenderer } from "electron";
import type { AddonState, AppState, PopupPayload, PriceListing, PriceStat, PriceState, PriceTrait, PriceWish, Settings, StashState, UpdateResult, UpgradeChoice, UpgradeMarket, UpgradeOptions, UpgradeRequest, UpgradeState } from "../shared/types";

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
  currencyIcon: (currency: string): Promise<string | undefined> => ipcRenderer.invoke("currency:icon", currency),
  onSettings: (cb: (s: Settings) => void) => ipcRenderer.on("settings", (_e, s) => cb(s)),

  updatePob: (): Promise<UpdateResult> => ipcRenderer.invoke("pob:update"),

  /** On while the user is choosing a hotkey: the current ones do nothing. */
  choosingHotkey: (on: boolean) => ipcRenderer.send("hotkeys:choosing", on),
  /** A picture as a data: URL, if there is one. */

  /** What one of each currency is worth in Divine Orbs, and the end of the hour that's from. */
  rates: (): Promise<{ worths: Record<string, number>; at: number } | undefined> => ipcRenderer.invoke("rates:get"),

  // settings overlay
  onOverlay: (cb: (on: boolean) => void) => ipcRenderer.on("settings:overlay", (_e, on) => cb(on)),
  tabShown: (tab: string) => ipcRenderer.send("tab:shown", tab),
  dismissOverlay: () => ipcRenderer.send("settings:dismiss"),

  // browser addon
  addonState: (): Promise<AddonState> => ipcRenderer.invoke("addon:state"),
  onAddon: (cb: (s: AddonState) => void) => ipcRenderer.on("addon", (_e, s) => cb(s)),
  pairAddon: (): Promise<void> => ipcRenderer.invoke("addon:pair"),
  unpairAddons: (): Promise<void> => ipcRenderer.invoke("addon:unpair"),

  // upgrade finder
  upgradeOptions: (): Promise<UpgradeOptions> => ipcRenderer.invoke("upgrades:options"),
  upgradeState: (): Promise<UpgradeState> => ipcRenderer.invoke("upgrades:state"),
  onUpgrades: (cb: (s: UpgradeState) => void) => ipcRenderer.on("upgrades", (_e, s) => cb(s)),
  startUpgrades: (req: UpgradeRequest): Promise<void> => ipcRenderer.invoke("upgrades:start", req),
  refineUpgrades: (choice: UpgradeChoice, market: UpgradeMarket): Promise<void> => ipcRenderer.invoke("upgrades:refine", choice, market),
  stopUpgrades: (): Promise<void> => ipcRenderer.invoke("upgrades:stop"),
  moreUpgrades: (): Promise<void> => ipcRenderer.invoke("upgrades:more"),
  openUpgradeSearch: (): Promise<void> => ipcRenderer.invoke("upgrades:open"),
  findUpgrade: (listing: string): Promise<void> => ipcRenderer.invoke("upgrades:find", listing),
  copyWhisper: (listing: string): Promise<boolean> => ipcRenderer.invoke("upgrades:whisper", listing),

  // price check
  priceState: (): Promise<PriceState> => ipcRenderer.invoke("price:state"),
  onPrice: (cb: (s: PriceState) => void) => ipcRenderer.on("price", (_e, s) => cb(s)),
  /** Without a text: the item on the clipboard. */
  startPrice: (listing: PriceListing, itemText?: string): Promise<void> => ipcRenderer.invoke("price:start", listing, itemText),
  refinePrice: (wishes: PriceWish[], added: PriceTrait[], listing: PriceListing): Promise<void> => ipcRenderer.invoke("price:refine", wishes, added, listing),
  priceStats: (): Promise<PriceStat[]> => ipcRenderer.invoke("price:stats"),
  movePrice: (by: 1 | -1): Promise<void> => ipcRenderer.invoke("price:move", by),
  morePrice: (): Promise<void> => ipcRenderer.invoke("price:more"),
  stopPrice: (): Promise<void> => ipcRenderer.invoke("price:stop"),
  openPriceSearch: (): Promise<void> => ipcRenderer.invoke("price:open"),
  findPriced: (listing: string): Promise<void> => ipcRenderer.invoke("price:find", listing),
  copyPriceWhisper: (listing: string): Promise<boolean> => ipcRenderer.invoke("price:whisper", listing),

  // stash list
  stashState: (): Promise<StashState> => ipcRenderer.invoke("stash:state"),
  onStash: (cb: (s: StashState) => void) => ipcRenderer.on("stash", (_e, s) => cb(s)),
  priceStash: (): Promise<void> => ipcRenderer.invoke("stash:prices"),
  correctStash: (tab: string, id: string, count: number): Promise<void> => ipcRenderer.invoke("stash:correct", tab, id, count),
  removeStashTab: (tab: string): Promise<void> => ipcRenderer.invoke("stash:remove", tab),

  wantedTab: (): Promise<string | undefined> => ipcRenderer.invoke("tab:wanted"),
  onShowTab: (cb: (tab: string) => void) => ipcRenderer.on("tab", (_e, tab) => cb(tab)),

  // app
  appInfo: (): Promise<{ version: string; packaged: boolean; canRebuild: boolean }> => ipcRenderer.invoke("app:info"),
  restart: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("app:restart"),
};

contextBridge.exposeInMainWorld("api", api);
export type Api = typeof api;
