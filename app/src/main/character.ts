// Watches the file PoB2 writes after each character import and loads it into the bridge.
//
// PoB2 overwrites poe_api_response.json with the body of *every* API call it makes,
// including the character list. So we only accept bodies that contain a full character,
// and keep our own copy of the last good one to fall back on.
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { CharacterInfo, DefenceInfo, PobConfig, SkillInfo } from "../shared/types";
import type { PobBridge } from "./bridge";
import { paths } from "./paths";

const DEBOUNCE_MS = 700;

export interface LoadedCharacter {
  character: CharacterInfo;
  skills: SkillInfo[];
  defence: DefenceInfo;
  loadedAt: number;
  /** When PoB2 wrote this character (file time of the import), ms since epoch. */
  importedAt: number;
}

function isFullCharacter(file: string): boolean {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const c = data?.character ?? data;
    return Array.isArray(c?.equipment) && typeof c?.passives === "object";
  } catch {
    return false;
  }
}

/**
 * Emits "change" on any state change, and "imported" (LoadedCharacter) when a *new* import
 * from PoB2 was picked up by the file watcher.
 */
export class CharacterSource extends EventEmitter {
  private watcher?: FSWatcher;
  private debounce?: NodeJS.Timeout;
  current?: LoadedCharacter;
  lastError?: string;

  constructor(
    private bridge: PobBridge,
    private getConfig: () => PobConfig,
  ) {
    super();
  }

  /** Push changed config (e.g. resistance penalty) to the loaded character. */
  async applyConfig(): Promise<void> {
    if (!this.current) return;
    try {
      const res = await this.bridge.setConfig(this.getConfig());
      this.current = { ...this.current, skills: res.skills, defence: res.defence };
      this.emit("change");
    } catch (err) {
      this.setError(`Could not apply settings: ${(err as Error).message}`);
    }
  }

  /** Start watching `cachePath` and load the best available character. */
  async start(cachePath: string): Promise<void> {
    this.watch(cachePath);
    if (isFullCharacter(cachePath)) {
      await this.ingest(cachePath);
    } else if (existsSync(paths.lastCharacterFile)) {
      await this.load(paths.lastCharacterFile);
    } else {
      this.setError("No character yet: import your character in Path of Building 2.");
    }
  }

  /** Re-read the PoB2 cache file now (tray "Reload character"). */
  async reload(cachePath: string): Promise<void> {
    if (isFullCharacter(cachePath)) await this.ingest(cachePath);
    else if (this.current) await this.load(paths.lastCharacterFile);
    else this.setError("PoB2's cache file has no character in it. Import your character in PoB2.");
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  private watch(cachePath: string): void {
    this.stop();
    const dir = dirname(cachePath);
    const name = basename(cachePath).toLowerCase();
    if (!existsSync(dir)) {
      this.setError(`Folder not found: ${dir}`);
      return;
    }
    // Watch the folder, not the file: PoB recreates the file, which breaks file watches.
    this.watcher = watch(dir, (_event, file) => {
      if (file && file.toLowerCase() !== name) return;
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => {
        if (isFullCharacter(cachePath)) {
          void this.ingest(cachePath).then(() => this.current && this.emit("imported", this.current));
        }
      }, DEBOUNCE_MS);
    });
  }

  private async ingest(cachePath: string): Promise<void> {
    // copyFileSync (CopyFileW) keeps the file time, so it still says when PoB2 imported.
    copyFileSync(cachePath, paths.lastCharacterFile);
    await this.load(paths.lastCharacterFile);
  }

  private async load(file: string): Promise<void> {
    try {
      const res = await this.bridge.loadCharacter(file, this.getConfig());
      let importedAt = Date.now();
      try {
        importedAt = statSync(file).mtimeMs;
      } catch {
        /* keep now */
      }
      this.current = { character: res.character, skills: res.skills, defence: res.defence, loadedAt: Date.now(), importedAt };
      this.lastError = undefined;
      this.emit("change");
    } catch (err) {
      this.setError(`Could not load character: ${(err as Error).message}`);
    }
  }

  private setError(message: string): void {
    this.lastError = message;
    this.emit("change");
  }
}
