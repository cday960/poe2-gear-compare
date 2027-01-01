// Reads a special stash tab from a screenshot: which tab it is, which slots have something in them and
// how many. Only pixels go in, so it can be tested with saved screenshots.
//
// The game scales its interface with the height of the window and keeps the stash at the left edge, so
// everything here is in pixels of a 1440 high window, and other sizes are scaled to that first.

export interface Picture { width: number; height: number; /** Red, green, blue per pixel. */ rgb: Uint8Array }
/** Centre, and size in cells. Without an item it's a slot for anything. */
export interface Slot { x: number; y: number; w?: number; h?: number; id?: string }
/** size: of one cell with its frame, if it isn't the usual one. */
export interface Layout { tab: string; size?: number; slots: Slot[] }
/** Brightness (0 to 255) of each digit with its dark outline, all equally high. */
export interface Digits { height: number; glyphs: Record<string, { width: number; pixels: number[] }> }
export interface Reading { slot: number; /** Undefined: couldn't be read. */ count?: number; /** 0 to 1. */ sure: number }

export const HEIGHT = 1440;
/** The stash with its frame. */
export const PANEL = { width: 900, height: 1020 };
/** Where the number starts, from the top left corner of a slot. */
const NUMBER = { x: 11, y: 11 };
const SEARCH = 4;
const CELL = 80;
/** What a second cell adds. */
const MORE = 68;
const DIGIT_OK = 0.72;
const MAYBE = 0.6;
const SURE = 0.85;

/** The stash part of a capture of the game's window, scaled to a 1440 high window. */
export function panelOf(shot: Picture): Picture {
  const scale = shot.height / HEIGHT;
  const { width, height } = PANEL;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(shot.height - 1, Math.max(0, (y + 0.5) * scale - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(shot.height - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(shot.width - 1, Math.max(0, (x + 0.5) * scale - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(shot.width - 1, x0 + 1), fx = sx - x0;
      for (let c = 0; c < 3; c++) {
        const at = (px: number, py: number) => shot.rgb[(py * shot.width + px) * 3 + c];
        rgb[(y * width + x) * 3 + c] = Math.round((at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) + (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy);
      }
    }
  }
  return { width, height, rgb };
}

const middle = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;

const halfSize = (s: Slot, cell: number) => [(cell + MORE * ((s.w ?? 1) - 1)) / 2, (cell + MORE * ((s.h ?? s.w ?? 1) - 1)) / 2];

/** Average colour along the inside edge of a slot, where pictures hardly reach. */
function edge(p: Picture, s: Slot, cell: number, inset: number): [number, number, number] {
  const [hw, hh] = halfSize(s, cell).map((half) => half - inset);
  const found: [number[], number[], number[]] = [[], [], []];
  const add = (x: number, y: number) => {
    const i = (Math.round(y) * p.width + Math.round(x)) * 3;
    if (i >= 0 && i + 2 < p.rgb.length) for (let c = 0; c < 3; c++) found[c].push(p.rgb[i + c]);
  };
  for (let k = -0.8; k <= 0.8; k += 0.1) { add(s.x + k * hw, s.y - hh); add(s.x + k * hw, s.y + hh); add(s.x - hw, s.y + k * hh); add(s.x + hw, s.y + k * hh); }
  return [middle(found[0]), middle(found[1]), middle(found[2])];
}

/** Slots with something in them are blue inside; empty ones black or brown. */
export function isFilled(p: Picture, s: Slot, cell = CELL): boolean {
  const [r, g, b] = edge(p, s, cell, 8);
  return b > 22 && b > g + 10 && b > r + 3;
}

/** How well a digit fits with its top left corner here: 1 is perfect. */
function fit(p: Picture, glyph: { width: number; pixels: number[] }, height: number, x: number, y: number): number {
  let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0;
  for (let j = 0; j < height; j++) for (let i = 0; i < glyph.width; i++) {
    const t = glyph.pixels[j * glyph.width + i];
    if (t < 0) continue;
    const at = ((y + j) * p.width + x + i) * 3;
    // The least bright colour: white stays white, glowing pictures behind it don't.
    const v = Math.min(p.rgb[at], p.rgb[at + 1], p.rgb[at + 2]);
    n++; a += t; b += v; aa += t * t; bb += v * v; ab += t * v;
  }
  const spread = (aa - (a * a) / n) * (bb - (b * b) / n);
  return spread > 0 ? (ab - (a * b) / n) / Math.sqrt(spread) : 0;
}

/** The number in the top left corner of a slot. */
export function readNumber(p: Picture, s: Slot, digits: Digits, cell = CELL): { count?: number; sure: number } {
  const [hw, hh] = halfSize(s, cell);
  const left = Math.round(s.x - hw + NUMBER.x), top = Math.round(s.y - hh + NUMBER.y);
  const glyphs = Object.entries(digits.glyphs);
  const best = (x0: number, x1: number, y0: number, y1: number) => {
    let found = { digit: "", score: 0, x: 0, y: 0 };
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) for (const [digit, g] of glyphs) {
      const score = fit(p, g, digits.height, x, y);
      if (score > found.score) found = { digit, score, x, y };
    }
    return found;
  };
  let at = best(left - SEARCH, left + SEARCH + 2, top - SEARCH, top + SEARCH);
  if (at.score < DIGIT_OK) return { sure: at.score };
  let text = "", sure = 1;
  while (at.score >= DIGIT_OK && text.length < 5) {
    text += at.digit;
    sure = Math.min(sure, at.score);
    // Outlines of neighbours overlap a little.
    const next = at.x + digits.glyphs[at.digit].width - 2;
    at = best(next - 3, next + 4, at.y - 1, at.y + 1);
  }
  // Almost another digit: it may be one, so don't trust what's there.
  if (at.score > MAYBE) sure = Math.min(sure, at.score);
  return { count: Number(text), sure };
}

/** A slot's frame is lighter than what's just inside it. */
function hasFrame(p: Picture, s: Slot, cell = CELL): boolean {
  const inside = edge(p, s, cell, 8), frame = [3, 4, 5, 2].map((i) => edge(p, s, cell, i));
  return Math.max(...frame.map((f) => f[0])) > inside[0] + 22;
}

/** The layout whose slots are really there. Undefined when none fits. covered: how many slots can't be seen, for example behind a tooltip. */
export function whichTab(p: Picture, layouts: Layout[]): { layout: Layout; share: number; covered: number } | undefined {
  const scored = layouts.map((layout) => {
    const there = layout.slots.filter((s) => hasFrame(p, s, layout.size)).length;
    return { layout, share: there / layout.slots.length, there, covered: layout.slots.length - there };
  });
  // Of those that fit, the one that explains the most slots.
  return scored.filter((s) => s.share >= 0.85).sort((a, b) => b.there - a.there)[0];
}

export function readTab(p: Picture, layout: Layout, digits: Digits): Reading[] {
  return layout.slots.flatMap((s, slot) => {
    if (!isFilled(p, s, layout.size)) return [];
    const { count, sure } = readNumber(p, s, digits, layout.size);
    return [{ slot, count, sure }];
  });
}
export const isSure = (r: Reading) => r.count !== undefined && r.sure >= SURE;
