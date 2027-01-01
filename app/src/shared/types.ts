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
  /** As uiohook calls it: "G", "F5", "PageUp". See keys.ts. */
  key: string; // single letter or digit, e.g. "G"
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

export interface Settings {
  hotkey: Hotkey;
  /** Price check the item under the cursor. */
  priceHotkey: Hotkey;
  /** Read the stash tab that's open in the game. */
  stashHotkey: Hotkey;
  /** Re-sync the character from PoB2's latest import. */
  syncHotkey: Hotkey;
  /** Show/hide the Settings window as an overlay above the game. */
  settingsHotkey: Hotkey;
  /** Skill labels to show DPS for. Empty = pick the top skills automatically. */
  selectedSkills: string[];
  /** The character those were picked for. */
  skillsFor?: string;
  weaponSets: WeaponSetMode;
  /** Path to the file PoB2 writes after each character import. */
  pobCachePath: string;
  /** Put the previous clipboard text back after grabbing an item. */
  restoreClipboard: boolean;
  /** Where the user dragged the popup (top-left, screen DIP). null = automatic placement. */
  popupPosition: { x: number; y: number } | null;
  /** Elemental resistance penalty: -60 endgame; campaign characters can calibrate. */
  resistancePenalty: number;
  /** Let the paired browser addon ask for comparisons (local connection). */
  addonEnabled: boolean;
  /** Price check: leave unusually cheap listings out of the estimate. */
  skipCheap: boolean;
  /** Currencies in prices: short names (d, ex, c) or pictures. */
  currencyStyle: "text" | "icons";
}

export interface StashItem {
  /** The game's id, "Metadata/Items/...". */
  id: string;
  name: string;
  /** Undefined: couldn't be read. */
  count?: number;
  /** Read without doubt, or set by the user. */
  sure: boolean;
}
export interface StashTab {
  tab: string;
  label: string;
  /** When it was scanned. */
  at: number;
  items: StashItem[];
  /** How many of the slots that take anything have something in them. */
  others: number;
  /** Slots that couldn't be seen, for example behind a tooltip. */
  covered: number;
}
export interface StashState {
  league?: string;
  tabs: StashTab[];
  /** By item id. worth and average (paid) are in Divine Orbs, traded is per hour. */
  prices: Record<string, { worth: number; average: number; currency: string; traded: number }>;
  /** What one of each currency is worth in Divine Orbs. */
  worths: Record<string, number>;
  /** The end of the hour the prices are from. */
  pricedAt?: number;
  loading: boolean;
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
  bases: Array<{ name: string; grants?: string; group?: string; ambiguous?: boolean; defences?: string }>;
  /** Kinds of armour there are of this type, like "Armour" or "Armour/Evasion". */
  defences: string[];
  /** Skills to choose from that some of the bases grant. */
  grants: string[];
  uniques: UniqueName[];
}

export interface UniqueName {
  name: string;
  base: string;
}

export type UpgradeRarity = "any" | "normal" | "magic" | "rare" | "unique" | "nonunique";

export interface UpgradeAffix {
  /** Trade site stat id. */
  id: string;
  text: string;
  min: number;
  max: number;
  /** One of the site's pseudo totals: everything on the item that adds to it. */
  total?: boolean;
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
  /** Only armour with exactly these defences, like "Armour/Evasion". */
  defences?: string;
  rarity: UpgradeRarity;
  /** Just this unique. Every copy found is rated, whatever its affixes. */
  unique?: UniqueName;
  goal: UpgradeGoal;
  resists: ResistMode;
  attributes: AttributeMode;
  mustHave: Array<{ id: string; min: number }>;
  maxPrice?: number;
  /** "any": worth that many Exalted Orbs. Otherwise the site leaves out items priced in anything else. */
  currency: string;
  /** How many listings to check. The site names 50 per search, so more takes more searches. */
  check: number;
  /** Trade site's listing status: "securable" = instant buyout, "available" = also in person. */
  listing: "securable" | "available" | "online";
}

export interface UpgradeSetAffix {
  name: string;
  /** A must-have from the form. */
  required: boolean;
  /** Only on items from the Genesis Tree (Breach), so rarely for sale. */
  special?: boolean;
  /** Only from desecration or corruption. */
  rare?: boolean;
}

/** One of the sets, and which of its affixes not to search for. Counted from 0. */
export interface UpgradeChoice {
  set: number;
  off: number[];
}

/** What can change without working out the affixes again. */
export type UpgradeMarket = Pick<UpgradeRequest, "maxPrice" | "currency" | "listing" | "check">;

/** What a search asked for, to show. */
export interface UpgradeAsked {
  all: Array<{ text: string; min: number }>;
  any: Array<{ text: string; min: number }>;
  /** How many of any. */
  least: number;
  /** Other affixes that help, and how many of those. */
  more: Array<{ text: string; min: number }>;
  moreLeast: number;
}

export interface UpgradeSet {
  affixes: UpgradeSetAffix[];
  stats: Array<{ id: string; text: string; value: number; /** Must-have, with its minimum. */ required?: number }>;
  /** Ratio for the goal (DPS over the skills, effective HP, or the average of both): 1.2 = 20% more. */
  score: number;
}

/** Affixes and rolls that beat the current item (if any can): all of core, and one of any. */
export interface UpgradeFocus {
  roll: number;
  /** With just those affixes, as in UpgradeSet. */
  score: number;
  core: Array<{ id: string; text: string; min: number }>;
  any: Array<{ id: string; text: string; min: number }>;
  /** any is a single affix, with an id for each source it can come from. */
  sources?: boolean;
}

export interface UpgradePlan {
  /** Searched for without affixes: a certain unique, or normal items. */
  plain?: boolean;
  unique?: UniqueName;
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
  /** Kind of armour for the search. */
  defences?: string;
  /** Granted skill for the search. */
  grants?: { id: string; text: string };
  sets: UpgradeSet[];
  focus?: UpgradeFocus;
  /** The same with better rolls. */
  strict?: UpgradeFocus;
  /** And with the best rolls, if strict doesn't have those yet. */
  top?: UpgradeFocus;
  weights: Array<{ id: string; text: string; weight: number; gain: number }>;
  /** Affixes the user unticked, by name. */
  off?: string[];
}

/** What a run found and looked at. */
export interface UpgradeSearch {
  /** Trade site's id for the search, to open it in the browser. */
  id: string;
  total: number;
  /** So many that only those with better affixes were looked at: how many there are of those. */
  narrowed?: number;
  looked: number;
  /** Looked at a selection from the whole price range. */
  spread: boolean;
  /** How many are left of those to check. */
  left: number;
  /** How many more could be checked. */
  more: number;
  asked: UpgradeAsked;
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
  /** Looking at the copies of one unique: all of them are of interest. */
  unique?: string;
  goal?: UpgradeGoal;
  resists?: ResistMode;
  attributes?: AttributeMode;
  needs?: UpgradePlan["needs"];
  weights?: Array<{ text: string; gain: number }>;
  /** Best affix combinations. */
  sets: Array<{ affixes: UpgradeSetAffix[]; predicted: number }>;
  /** The one searched for, and with which price and listing type. */
  choice?: UpgradeChoice;
  market?: UpgradeMarket;
  search?: UpgradeSearch;
  results: UpgradeResult[];
}

// ---------------------------------------------------------------------------
// Price check
// ---------------------------------------------------------------------------
export type PriceListing = UpgradeRequest["listing"];

/** What an item has of one thing: an affix, or a total like Physical DPS. See pricing.lua. */
export interface PriceTrait {
  /** Uniques: what to measure the roll from, a bit below the worst one. */
  floor?: number;
  key: string;
  /** Trade site stats, any of them. None: the site can't search for it. */
  ids: string[];
  /** The site's filter for a total. */
  prop?: string;
  value?: number;
  text: string;
  /** How much it says about the item: log2 of how rare the roll is. */
  weight: number;
  /** One in so many affixes rolls this well. */
  oneIn?: number;
  /** 1 is the best. */
  tier?: number;
  tiers?: number;
  /** Normal affixes can't give this: Breach, corruption and so on. */
  special?: boolean;
  negative?: boolean;
  /** The base's own affix. */
  implicit?: boolean;
  /** The user's own: the kind of stat, see price-stats.ts. */
  added?: string;
}

/** What one affix gives, or one of the site's pseudo totals. */
export interface PricePart {
  ids: string[];
  value?: number;
  /** The traits it's already part of. */
  keys: string[];
}

/** One stat to pick from. */
export interface PriceStat {
  kind: string;
  /** Any of them. */
  ids: string[];
  text: string;
}

export interface PriceItem {
  name: string;
  base: string;
  type: string;
  /** As PoB has it: "RARE", "UNIQUE". */
  rarity: string;
  level?: number;
  corrupted: boolean;
  /** Trade site category. */
  query: string;
  /** Attributes this kind of armour needs. */
  kind?: { str: boolean; dex: boolean; int: boolean };
  traits: PriceTrait[];
  parts: PricePart[];
}

export interface PriceWish {
  key: string;
  use: "must" | "nice" | "off";
  /** The user's own limits. Without them the search picks a minimum. */
  min?: number;
  max?: number;
}

export interface PriceAsked {
  base?: string;
  all: Array<{ key: string; text: string; min?: number; max?: number }>;
  any: Array<{ key: string; text: string; min?: number; max?: number }>;
  /** How many of any. */
  least: number;
  /** Affixes left out because the site found the search too complex. */
  dropped: string[];
}

/** Next to the item being priced, going by the affixes that count. */
export type PriceRelation = "same" | "better" | "worse" | "mixed";

export interface PriceDiff {
  text: string;
  kind: "missing" | "less" | "more" | "extra";
  /** For an extra affix: its value. */
  change?: number;
}

export interface PriceResult extends Pick<UpgradeResult, "id" | "name" | "base" | "type" | "rarity" | "price" | "seller" | "online" | "whisper" | "corrupted" | "implicits" | "mods"> {
  level?: number;
  /** When it was listed (ms). */
  listed?: number;
  similarity: number;
  relation: PriceRelation;
  quality: number;
  diffs: PriceDiff[];
  /** The price in the estimate's currency. */
  worth?: number;
  /** Costs far less than others that are no better: bait, or a bargain. */
  cheap?: boolean;
}

export interface PriceEstimate {
  low: number;
  /** What weaker or different ones usually cost. Can be above high. */
  usual: number;
  /** Cheapest that's at least as good. None for sale: the item is worth low or more. */
  high?: number;
  /** Without high: where it would be if the price keeps climbing with better affixes. */
  guess?: number;
  currency: string;
  from: number;
  asGood: number;
  sure: boolean;
}

export interface PriceState {
  status: "idle" | "running" | "done" | "error";
  message: string;
  waitUntil?: number;
  item?: PriceItem;
  wishes: PriceWish[];
  search?: {
    id: string;
    total: number;
    /** Even closer matches, too few to go by alone. */
    close?: number;
    compared: number;
    more: number;
    /** From the strictest (0) to the widest search. */
    step: number;
    steps: number;
    asked: PriceAsked;
  };
  results: PriceResult[];
  /** Without the unusually cheap ones, and with them. */
  estimate?: PriceEstimate;
  estimateAll?: PriceEstimate;
  /** What one of each currency comes to in the estimate's currency. */
  worths?: Record<string, number>;
}
