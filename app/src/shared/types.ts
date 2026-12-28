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

// ---------------------------------------------------------------------------
// Upgrade finder
// ---------------------------------------------------------------------------
export interface UpgradeSlot {
  slot: string;
  label: string;
  weaponSet?: number;
  item: string;
  type: string;
  /** Item types that fit the slot, as keys into UpgradeOptions.types. */
  types: string[];
  /** Skill that the current item's base grants. */
  grants?: string;
}

export interface UpgradeType {
  /** Key into UpgradeOptions.affixes. */
  category: string;
  /** Only bases the character has the level for. ambiguous: others have the same name. */
  bases: Array<{ name: string; grants?: string; group?: string; ambiguous?: boolean }>;
  /** Skills to choose from that some of the bases grant. */
  grants: string[];
}

export interface UpgradeAffix {
  /** Trade site stat id. */
  id: string;
  text: string;
  min: number;
  max: number;
}

export interface UpgradeOptions {
  slots: UpgradeSlot[];
  types: Record<string, UpgradeType>;
  affixes: Record<string, UpgradeAffix[]>;
}

export type UpgradeGoal = "damage" | "defence" | "both";
/** "keep": none may drop (above the cap doesn't count). "total": the elements may be swapped around. */
export type ResistMode = "keep" | "total" | "ignore";

/** "need": what other gear and gems need, with every weapon set. "keep": none may drop. */
export type AttributeMode = "need" | "keep" | "ignore";

export interface UpgradeRequest {
  slot: string;
  /** Another item type than the current one. */
  itemType?: string;
  /** One base type, by name. */
  base?: string;
  /** Only items that grant this skill. */
  grants?: string;
  goal: UpgradeGoal;
  resists: ResistMode;
  attributes: AttributeMode;
  mustHave: Array<{ id: string; min: number }>;
  maxPrice?: number;
  currency: string;
  /** Trade site's listing status: "securable" = instant buyout, "available" = also in person. */
  listing: "securable" | "available" | "online";
}

export interface UpgradeSet {
  affixes: string[];
  stats: Array<{ id: string; text: string; value: number; /** Must-have, with its minimum. */ required?: number }>;
  /** Ratio for the goal (DPS over the skills, effective HP, or the average of both): 1.2 = 20% more. */
  score: number;
}

/** Affixes and rolls that beat the current item: all of core, and one of any. */
export interface UpgradeFocus {
  roll: number;
  /** With just those affixes, as in UpgradeSet. */
  score: number;
  core: Array<{ id: string; min: number }>;
  any: Array<{ id: string; min: number }>;
}

export interface UpgradePlan {
  skills: string[];
  keys: string[];
  query: string;
  category: string;
  level: number;
  limits: { str: number; dex: number; int: number };
  /** Resistances and attributes the item has to bring, as trade site totals. */
  needs: Array<{ id: string; text: string; min: number }>;
  current: string;
  /** What was asked for, if not just the current item type. */
  wanted?: string;
  /** Base type for the search. */
  baseType?: string;
  /** Granted skill for the search. */
  grants?: { id: string; text: string };
  sets: UpgradeSet[];
  focus?: UpgradeFocus;
  /** The same with better rolls. */
  strict?: UpgradeFocus;
  weights: Array<{ id: string; text: string; weight: number; gain: number }>;
}

/** The one trade site search of a run. */
export interface UpgradeSearch {
  /** Trade site's id for the search, to open it in the browser. */
  id: string;
  total: number;
  looked: number;
  /** Listings the site named that haven't been looked at. */
  left: number;
}

export interface UpgradeResult {
  id: string;
  name: string;
  base: string;
  /** Exact base type, as the trade site names it. */
  type: string;
  rarity: string;
  price?: { amount: number; currency: string };
  seller: string;
  online: boolean;
  whisper?: string;
  corrupted: boolean;
  implicits: string[];
  mods: string[];
  /** For the goal; damage and defence are the two parts it's made of. */
  score: number;
  damage: number;
  defence: number;
  /** after: with resistances evened out over the other gear, unless they're to be kept. now: without that. */
  ehp: { before: number; after: number; now: number };
  /** Uncapped. net: fire + cold + lightning. kept: as the search asked. */
  resists: { kept: boolean; net: number; changes: Array<{ label: string; change: number }> };
  skills: SkillDelta[];
  core: StatDelta[];
  /** Attributes the character would be short of, with the weapon set where it's worst. */
  missing: Array<{ attr: string; short: number; set?: number }>;
  attributesKept: boolean;
  /** Skills granted by this item only (not in the numbers), or by the current one only. */
  gains: string[];
  loses: string[];
  /** Required level, if above the character's. */
  level?: number;
}

export interface UpgradeState {
  status: "idle" | "running" | "done" | "error";
  message: string;
  /** Waiting for the trade site's rate limit until this time. */
  waitUntil?: number;
  skills?: string[];
  current?: string;
  wanted?: string;
  goal?: UpgradeGoal;
  resists?: ResistMode;
  attributes?: AttributeMode;
  needs?: UpgradePlan["needs"];
  weights?: Array<{ text: string; gain: number }>;
  /** Best affix combinations. */
  sets: Array<{ affixes: string[]; predicted: number }>;
  search?: UpgradeSearch;
  results: UpgradeResult[];
}
