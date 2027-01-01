import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Settings } from "../shared/types";
import { paths } from "./paths";

function defaults(): Settings {
  return {
    hotkey: { key: "G", ctrl: true, shift: false, alt: false },
    priceHotkey: { key: "D", ctrl: true, shift: true, alt: false },
    stashHotkey: { key: "V", ctrl: true, shift: true, alt: false },
    syncHotkey: { key: "G", ctrl: true, shift: true, alt: false },
    settingsHotkey: { key: "S", ctrl: true, shift: true, alt: false },
    selectedSkills: [],
    weaponSets: "match",
    pobCachePath: paths.defaultPobCache,
    restoreClipboard: true,
    popupPosition: null,
    resistancePenalty: -60,
    addonEnabled: false,
    skipCheap: true,
    currencyStyle: "text",
  };
}

class SettingsStore extends EventEmitter {
  private value: Settings = defaults();

  load(): void {
    try {
      const saved = JSON.parse(readFileSync(paths.settingsFile, "utf8"));
      const d = defaults();
      this.value = { ...d, ...saved, hotkey: { ...d.hotkey, ...saved.hotkey }, syncHotkey: { ...d.syncHotkey, ...saved.syncHotkey },
        priceHotkey: { ...d.priceHotkey, ...saved.priceHotkey },
        stashHotkey: { ...d.stashHotkey, ...saved.stashHotkey },
        settingsHotkey: { ...d.settingsHotkey, ...saved.settingsHotkey } };
    } catch {
      this.value = defaults();
    }
  }

  get(): Settings {
    return this.value;
  }

  update(patch: Partial<Settings>): Settings {
    this.value = { ...this.value, ...patch };
    mkdirSync(dirname(paths.settingsFile), { recursive: true });
    writeFileSync(paths.settingsFile, JSON.stringify(this.value, null, 2));
    this.emit("change", this.value);
    return this.value;
  }
}

export const settings = new SettingsStore();
