// Types shared by the main process, preload and renderers.
// Bridge types mirror the JSON produced by pob-bridge/bridge.lua.

export interface SkillInfo {
  /** "group:skill:statSet" — one entry per active skill and stat set (e.g. "Vs Frozen"). */
  key: string;
  /** Socket group index. */
  index: number;
  label: string;
  /** Label of the whole skill group (what older settings stored). */
  groupLabel: string;
  /** PoB's own current selection for this group (main skill + stat set). */
  isDefault: boolean;
  enabled: boolean;
  isMain: boolean;
  dps: number;
}

export interface CharacterInfo {
  name: string;
  class: string;
  level: number;
  league: string;
}

export interface ResistValue {
  /** Capped value (what applies). */
  value: number;
  /** Uncapped total (the number in brackets on the character sheet). */
  total: number;
}

export interface DefenceInfo {
  resists: { fire: ResistValue; cold: ResistValue; lightning: ResistValue; chaos: ResistValue };
  /** Elemental resistance penalty used in calculations. */
  penalty: number;
}

/** PoB config values the overlay controls. */
export interface PobConfig {
  resistancePenalty: number;
}

export interface StatDelta {
  key: string;
  label: string;
  before: number;
  after: number;
}

export interface SkillDelta {
  key: string;
  index: number;
  label: string;
  before: number;
  after: number;
}

export interface PobLine {
  text: string;
  positive: boolean;
}

/** Which weapon sets a weapon is compared with: those holding the same type, or all in use. */
export type WeaponSetMode = "match" | "all";

export interface SlotCompare {
  slot: string;
  /** Names the weapon set too, if the character uses several: "Weapon 1 (Set 3)". */
  label: string;
  weaponSet?: number;
  replacing?: { name: string; rarity: string };
  core: StatDelta[];
  skills: SkillDelta[];
  pobLines: PobLine[];
}

export interface CompareResult {
  item: { name: string; base: string; rarity: string; type: string };
  slots: SlotCompare[];
  ms?: number;
}

export interface Hotkey {
  key: string; // single letter or digit, e.g. "G"
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

export interface Settings {
  hotkey: Hotkey;
  /** Re-sync the character from PoB2's latest import. */
  syncHotkey: Hotkey;
  /** Show/hide the Settings window as an overlay above the game. */
  settingsHotkey: Hotkey;
  /** Skill labels to show DPS for. Empty = pick the top skills automatically. */
  selectedSkills: string[];
  weaponSets: WeaponSetMode;
  /** Path to the file PoB2 writes after each character import. */
  pobCachePath: string;
  /** Only react to the hotkey while Path of Exile 2 is the focused window. */
  requireGameFocus: boolean;
  /** Put the previous clipboard text back after grabbing an item. */
  restoreClipboard: boolean;
  /** Where the user dragged the popup (top-left, screen DIP). null = automatic placement. */
  popupPosition: { x: number; y: number } | null;
  /** Elemental resistance penalty: -60 endgame; campaign characters can calibrate. */
  resistancePenalty: number;
  /** Let the paired browser addon ask for comparisons (local connection). */
  addonEnabled: boolean;
}

/** Browser addon connection, as shown in Settings. */
export interface AddonState {
  listening: boolean;
  error?: string;
  paired: number;
  /** One-time pairing code, while one is active. */
  code?: string;
  codeExpiresAt?: number;
}

/** What the browser addon gets back for a listing. */
export interface AddonCompareResponse {
  result: CompareResult;
  character: CharacterInfo;
  importedAt: number;
}

export type BridgeStatus = "starting" | "ready" | "loading" | "error" | "stopped";

/** The overlay's own PoB2 copy compared with the installed PoB2. */
export interface PobVersions {
  ours?: string;
  installed?: string;
  outdated: boolean;
  /** The copy is being updated right now. */
  updating: boolean;
}

export interface UpdateResult {
  ok: boolean;
  error?: string;
}

export interface AppState {
  bridge: BridgeStatus;
  bridgeError?: string;
  pob: PobVersions;
  character?: CharacterInfo;
  characterLoadedAt?: number;
  characterImportedAt?: number;
  characterError?: string;
  skills: SkillInfo[];
  defence?: DefenceInfo;
}

/** What the popup renderer is asked to show. */
export type PopupPayload =
  | { kind: "result"; result: CompareResult; detailed: boolean; selectedSkills: string[] }
  | { kind: "message"; title: string; text: string; tone: "info" | "error" };
