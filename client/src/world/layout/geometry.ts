// Building geometry (pure): the pinwheel of halls round the hub — rows, cells ("slots"), arms, zones and the shape.
//
// Four rows (strips), each a row of rooms north of a corridor and a row south of it:
//   north  (row 0)  elves west of the square, orcs east of it            (the top zones' outer rows)
//   main   (row 1)  elves/undead | gap | core | square | core | gap | orcs/humans   (the hub: the four core halls)
//   south  (row 2)  undead west of the square, humans east of it        (the bottom zones' outer rows)
// Each race's zone is an L in its corner: a side arm on row 1 starting past the hub's open gap column (the top zones
// on the north side of its corridor, the bottom zones on the south side), and an outer arm (row 0 or 2) starting
// right next to the square, so it reaches in over (or under) the hub. Both grow outwards. (The fourth strip type,
// 'bottom', is never built.) A walkway runs down WALK_COL from each row's corridor to the next, through the hub's west halls.
//
// A slot is one room-sized cell: slot = row * ROW_BASE + col * 2 + (south side ? 1 : 0). In every row, slot + 2 is
// the cell one column further east on the same side, so a room anchored at `slot` spanning `span` columns covers
// slot, slot + 2, ... (its anchor is its westmost cell).
import type { Race } from '../../../../shared/race';
import {
  BSTRIP_Y,
  SSTRIP_BOTTOM,
  BUILDING_H,
  COL_W,
  CORE_COL0,
  CORE_EAST_COL,
  CORRIDOR_H,
  EAST_COL0,
  EAST_GAP_COL,
  GAP_W,
  MAIN_Y,
  NSTRIP_Y,
  PLAZA_COL,
  WALK_COL,
  ROOM_H,
  MAIN_BOTTOM,
  SSTRIP_Y,
  TILE,
  WEST_GAP_COL,
} from '../constants';
import type { TileRect } from './types';

export type Side = 'north' | 'south';
export type Strip = 'north' | 'main' | 'south' | 'bottom';
/** An arm: row (n/m/s/b) and direction (w/e). */
export type Wing = 'nw' | 'ne' | 'mw' | 'me' | 'sw' | 'se' | 'bw' | 'be' | 'nwr' | 'ner' | 'bwr' | 'ber';

export const STRIPS: readonly Strip[] = ['north', 'main', 'south', 'bottom'];
const ROW_BASE = 10_000;

export interface Arm {
  strip: Strip;
  /** -1 grows west, +1 east. */
  dir: -1 | 1;
  /** Innermost column (next to the hub). */
  start: number;
  race: Race;
  /** The zone's outer row (rows 0 and 2), which reaches in over / under the hub. */
  outer: boolean;
  /** Row 1's arms take only one side of it (the top zones the north side, the bottom zones the south side). */
  side?: Side;
  /** How far its first cell is from the hub (the packing fills the nearest lanes first). */
  dist: number;
  /** The outer row's two columns over (under) the hub, filled last, from the zone inwards. */
  reach?: true;
  /** How many columns it can take (default: up to the map's west edge, or unbounded eastwards). */
  limit?: number;
}

export const ARMS: Readonly<Record<Wing, Arm>> = {
  // the outer rows: right above (below) the side arm first, then outwards
  nw: { strip: 'north', dir: -1, start: WEST_GAP_COL - 1, race: 'elf', outer: true, dist: 2 },
  mw: { strip: 'main', dir: -1, start: WEST_GAP_COL - 1, race: 'elf', outer: false, dist: 0, side: 'north' },
  ne: { strip: 'north', dir: 1, start: EAST_COL0, race: 'orc', outer: true, dist: 2 },
  me: { strip: 'main', dir: 1, start: EAST_COL0, race: 'orc', outer: false, dist: 0, side: 'north' },
  sw: { strip: 'main', dir: -1, start: WEST_GAP_COL - 1, race: 'undead', outer: false, dist: 0, side: 'south' },
  bw: { strip: 'south', dir: -1, start: WEST_GAP_COL - 1, race: 'undead', outer: true, dist: 2 },
  se: { strip: 'main', dir: 1, start: EAST_COL0, race: 'human', outer: false, dist: 0, side: 'south' },
  be: { strip: 'south', dir: 1, start: EAST_COL0, race: 'human', outer: true, dist: 2 },
  // ...and the two columns over (under) the hub, wrapping inwards towards the square's column
  nwr: { strip: 'north', dir: 1, start: WEST_GAP_COL, race: 'elf', outer: true, dist: 3, reach: true, limit: 2 },
  ner: { strip: 'north', dir: -1, start: EAST_GAP_COL, race: 'orc', outer: true, dist: 3, reach: true, limit: 2 },
  bwr: { strip: 'south', dir: 1, start: WEST_GAP_COL, race: 'undead', outer: true, dist: 3, reach: true, limit: 2 },
  ber: { strip: 'south', dir: -1, start: EAST_GAP_COL, race: 'human', outer: true, dist: 3, reach: true, limit: 2 },
};
export const WINGS = Object.keys(ARMS) as Wing[];

/** The two arms of each race's zone: [outer, side]. */
export const ZONE_ARMS: Readonly<Record<Race, readonly [Wing, Wing]>> = { elf: ['nw', 'mw'], orc: ['ne', 'me'], undead: ['bw', 'sw'], human: ['be', 'se'] };
/** Each zone's columns over (under) the hub, on its outer row. */
export const REACH_ARM: Readonly<Record<Race, Wing>> = { elf: 'nwr', orc: 'ner', undead: 'bwr', human: 'ber' };

/** How many columns an arm can take (the west ones stop at the edge of the map). */
export function armLimit(w: Wing): number {
  const a = ARMS[w];
  return a.limit ?? (a.dir < 0 ? a.start + 1 : 1000);
}

/** Column of an arm's k-th cell counting outwards from the hub. */
export function armCol(w: Wing, k: number): number {
  return ARMS[w].start + ARMS[w].dir * k;
}

export function stripIndex(strip: Strip): number {
  return STRIPS.indexOf(strip);
}

export function slotStrip(slot: number): Strip {
  return STRIPS[Math.max(0, Math.min(3, Math.floor(slot / ROW_BASE)))];
}

/** Building column of a slot. */
export function slotColumn(slot: number): number {
  return Math.floor((slot % ROW_BASE) / 2);
}

export function slotSide(slot: number): Side {
  return slot % 2 === 0 ? 'north' : 'south';
}

/** Arm a slot belongs to (by its row and which side of the square it is on). */
export function slotWing(slot: number): Wing {
  const strip = slotStrip(slot);
  const east = slotColumn(slot) >= PLAZA_COL;
  const row = strip === 'north' ? 'n' : strip === 'main' ? (slotSide(slot) === 'north' ? 'm' : 's') : 'b';
  // the outer rows' columns over (under) the hub
  const over = row !== 'm' && row !== 's' && slotColumn(slot) >= WEST_GAP_COL && slotColumn(slot) <= EAST_GAP_COL;
  return `${row}${east ? 'e' : 'w'}${over ? 'r' : ''}` as Wing;
}

/** Slot of a cell (inverse of slotColumn / slotSide / slotStrip). */
export function cellSlot(col: number, side: Side, strip: Strip = 'main'): number {
  return stripIndex(strip) * ROW_BASE + col * 2 + (side === 'north' ? 0 : 1);
}

/** Top of a row. */
export function stripY(strip: Strip): number {
  return strip === 'north' ? NSTRIP_Y : strip === 'main' ? MAIN_Y : strip === 'south' ? SSTRIP_Y : BSTRIP_Y;
}

/**
 * West edge (tiles) of a column. Every column is COL_W wide except the two gap columns either side of the hub, which
 * are only GAP_W: the columns west of the hub move east and the ones east of it move west to close up.
 */
export function colX(col: number): number {
  const s = COL_W - GAP_W;
  if (col <= WEST_GAP_COL) return col * COL_W + s;
  if (col <= EAST_GAP_COL) return col * COL_W;
  return col * COL_W - s;
}

/** Width (tiles) of a column. */
export function colW(col: number): number {
  return colX(col + 1) - colX(col);
}

/** Column whose west edge is at x (tiles; x must be a column edge). */
export function colOf(x: number): number {
  let c = Math.floor(x / COL_W);
  while (colX(c) > x) c--;
  while (colX(c + 1) <= x) c++;
  return c;
}

/** Rectangle (tiles) of one cell. */
export function cellRect(col: number, side: Side, strip: Strip = 'main'): TileRect {
  const y = stripY(strip) + (side === 'north' ? 0 : ROOM_H + CORRIDOR_H);
  return { x: colX(col), y, w: colW(col), h: ROOM_H };
}

export function slotRect(slot: number): TileRect {
  return cellRect(slotColumn(slot), slotSide(slot), slotStrip(slot));
}

/** Largest number of columns a project room can span. */
export const MAX_SPAN = 4;

/** Rectangle of a room anchored at `slot` that spans `span` columns eastwards on the same side of the corridor. */
export function roomRect(slot: number, span = 1): TileRect {
  const r = slotRect(slot);
  const c = slotColumn(slot);
  return { ...r, w: colX(c + Math.max(1, span)) - colX(c) };
}

/** Slots (cells) covered by a room anchored at `slot` spanning `span` columns: slot, slot+2, slot+4... */
export function coveredSlots(slot: number, span = 1): number[] {
  const out: number[] = [];
  for (let k = 0; k < Math.max(1, span); k++) out.push(slot + k * 2);
  return out;
}

/**
 * How far each arm reaches, in columns from its start (0 = nothing built there yet), and, per zone, whether its outer
 * row has rooms on the far side of its corridor (away from the hub; absent = assume so). Without them, the zone and
 * its ring end at that corridor instead of wrapping an empty band of plots beyond it.
 */
export type Shape = Record<Wing, number> & { far?: Partial<Record<Race, boolean>> };

/** The far side of an outer row's corridor (away from the hub's row). */
export function farSide(strip: Strip): Side {
  return strip === 'north' ? 'north' : 'south';
}

/** Whether a zone's outer row has rooms beyond its corridor (Shape.far; absent = yes). */
export function hasFar(s: Shape, race: Race): boolean {
  return s.far?.[race] !== false;
}

export function emptyShape(): Shape {
  return { nw: 0, ne: 0, mw: 0, me: 0, sw: 0, se: 0, bw: 0, be: 0, nwr: 0, ner: 0, bwr: 0, ber: 0 };
}

/** k of a column in an arm (negative = on the hub's side of its start). */
export function armIndex(w: Wing, col: number): number {
  return (col - ARMS[w].start) * ARMS[w].dir;
}

/** Shape of the building for a set of covered cells. */
export function shapeOf(slots: Iterable<number>): Shape {
  const s: Shape = { ...emptyShape(), far: { elf: false, orc: false, undead: false, human: false } };
  for (const slot of slots) {
    const w = slotWing(slot);
    const k = armIndex(w, slotColumn(slot));
    if (k >= 0) s[w] = Math.min(armLimit(w), Math.max(s[w], k + 1));
    const a = ARMS[w];
    if (a.outer && slotSide(slot) === farSide(a.strip)) s.far![a.race] = true;
  }
  return s;
}

export function shapeKey(s: Shape): string {
  const far = s.far ? `|${(['elf', 'orc', 'undead', 'human'] as const).map((r) => (hasFar(s, r) ? 1 : 0)).join('')}` : '';
  return WINGS.map((w) => s[w]).join('|') + far;
}

/**
 * Whether a row stands: the hub's row always, the outer rows as soon as a zone has a room in them.
 */
export function hasStrip(s: Shape, strip: Strip): boolean {
  // the outer rows stand once a zone has a room there
  if (strip === 'north') return s.nw + s.ne + s.nwr + s.ner > 0;
  if (strip === 'south') return s.bw + s.be + s.bwr + s.ber > 0;
  // three rows: the fourth is never built
  return strip === 'main';
}

/** Whether there is a top row (elves and orcs) / a bottom row (undead and humans). */
export function hasNorth(s: Shape): boolean {
  return hasStrip(s, 'north');
}
export function hasBottom(s: Shape): boolean {
  return hasStrip(s, 'south');
}

/** The arms of a row: [west ones, east ones] (row 1 has two each side: one per side of its corridor). */
export function stripArms(strip: Strip): [Wing[], Wing[]] {
  const arms = WINGS.filter((w) => ARMS[w].strip === strip);
  return [arms.filter((w) => ARMS[w].dir < 0), arms.filter((w) => ARMS[w].dir > 0)];
}

/** Columns a row spans: [first, last + 1). */
export function stripCols(s: Shape, strip: Strip): [number, number] {
  const [ws, es] = stripArms(strip);
  const middle = strip === 'main';
  let x0 = middle ? WEST_GAP_COL : WALK_COL;
  let x1 = (middle ? EAST_GAP_COL : WALK_COL) + 1;
  // as far as the zones' outlines reach along this row
  const y0 = stripY(strip);
  for (const race of ['elf', 'orc', 'undead', 'human'] as const)
    for (const r of zoneRects(s, race)) {
      if (r.y >= y0 + BUILDING_H || r.y + r.h <= y0) continue;
      x0 = Math.min(x0, colOf(r.x));
      x1 = Math.max(x1, colOf(r.x + r.w));
    }
  void ws;
  void es;
  return [x0, x1];
}

/** A row (tiles), or null when it isn't built. */
export function stripRect(s: Shape, strip: Strip): TileRect | null {
  if (!hasStrip(s, strip)) return null;
  const [x0, x1] = stripCols(s, strip);
  return { x: colX(x0), y: stripY(strip), w: colX(x1) - colX(x0), h: BUILDING_H };
}

/** Row 1, with the core (always built). */
export function mainRect(s: Shape): TileRect {
  return stripRect(s, 'main')!;
}
export function northRect(s: Shape): TileRect | null {
  return stripRect(s, 'north');
}
export function southRect(s: Shape): TileRect | null {
  return stripRect(s, 'south');
}
export function bottomRect(s: Shape): TileRect | null {
  return stripRect(s, 'bottom');
}

/** A row's corridor (tiles), or null. */
export function corridorRect(s: Shape, strip: Strip): TileRect | null {
  const r = stripRect(s, strip);
  return r ? { x: r.x, y: stripY(strip) + ROOM_H, w: r.w, h: CORRIDOR_H } : null;
}
export function northCorridorRect(s: Shape): TileRect | null {
  return corridorRect(s, 'north');
}
export function southCorridorRect(s: Shape): TileRect | null {
  return corridorRect(s, 'south');
}
export function bottomCorridorRect(s: Shape): TileRect | null {
  return corridorRect(s, 'bottom');
}

/** The hub (tiles): the four core halls and the square's column between them, on row 1. */
export function hubRect(): TileRect {
  return { x: colX(CORE_COL0), y: MAIN_Y, w: colX(CORE_EAST_COL + 1) - colX(CORE_COL0), h: BUILDING_H };
}

/** A zone's outline in parts (tiles): its outer row, its side of row 1 and the joint filling the corner between. */
export interface ZoneParts {
  /** The outer row (both sides of its corridor), from over / under the hub out to its last room. */
  outer: TileRect | null;
  /** Its side of row 1, from past the hub's gap column out to its last room. */
  side: TileRect | null;
  /** Where both arms stand: the columns they share, with the lawn between the two rows, so the zone is one L. */
  joint: TileRect | null;
}

/**
 * Outline of a race's zone: only the rows that have rooms. A zone with rooms only beside the hub is just that strip
 * of row 1; one with rooms only over (under) the hub is just its outer row; with both, the outer row runs out at
 * least as far as the side arm starts and the joint fills the corner between them. Row 1's corridor lies between
 * the top and the bottom zones, in neither.
 */
export function zoneParts(s: Shape, race: Race): ZoneParts {
  const [o, sd] = ZONE_ARMS[race];
  const a = ARMS[o];
  const west = a.dir < 0;
  const top = a.strip === 'north';
  const rowY = stripY(a.strip);
  const sideY = top ? stripY('main') : stripY('main') + ROOM_H + CORRIDOR_H;
  /** [first, last + 1) columns of an arm's first n cells (or null). */
  const span = (w: Wing, n: number): [number, number] | null => {
    if (n <= 0) return null;
    const c0 = armCol(w, 0);
    const c1 = armCol(w, n - 1);
    return [Math.min(c0, c1), Math.max(c0, c1) + 1];
  };
  const sideCols = span(sd, s[sd]);
  // the outer row: the arm beside / above the side arm, and the columns over the hub, side by side
  const oc = span(o, s[o]);
  const rc = span(REACH_ARM[race], s[REACH_ARM[race]]);
  let outerCols: [number, number] | null = oc && rc ? [Math.min(oc[0], rc[0]), Math.max(oc[1], rc[1])] : (oc ?? rc);
  // with both arms, the outer row reaches out at least to where the side arm starts, so the two meet in a corner
  if (outerCols && sideCols) outerCols = west ? [Math.min(outerCols[0], sideCols[1] - 1), outerCols[1]] : [outerCols[0], Math.max(outerCols[1], sideCols[0] + 1)];
  const rect = (c: [number, number], y: number, h: number): TileRect => ({ x: colX(c[0]), y, w: colX(c[1]) - colX(c[0]), h });
  // the outer row: both sides of its corridor, or just the near side and the corridor when nothing stands beyond it
  const far = hasFar(s, race);
  const outerY = top && !far ? rowY + ROOM_H : rowY;
  const outerH = far ? BUILDING_H : ROOM_H + CORRIDOR_H;
  const outer = outerCols ? rect(outerCols, outerY, outerH) : null;
  const side = sideCols ? rect(sideCols, sideY, ROOM_H) : null;
  let joint: TileRect | null = null;
  if (outerCols && sideCols) {
    const j: [number, number] = [Math.max(outerCols[0], sideCols[0]), Math.min(outerCols[1], sideCols[1])];
    const y0 = top ? outerY : sideY;
    const y1 = top ? sideY + ROOM_H : outerY + outerH;
    if (j[1] > j[0]) joint = rect(j, y0, y1 - y0);
  }
  return { outer, side, joint };
}

/** A zone's outline as a list of overlapping rectangles (tiles); empty when the zone has no rooms. */
export function zoneRects(s: Shape, race: Race): TileRect[] {
  const p = zoneParts(s, race);
  return [p.outer, p.side, p.joint].filter((r): r is TileRect => !!r);
}

/** Walkways down the square's column between two rows' corridors: [upper row, lower row]. */
export function walkways(s: Shape): [Strip, Strip][] {
  const out: [Strip, Strip][] = [];
  if (hasNorth(s)) out.push(['north', 'main']);
  if (hasBottom(s)) out.push(['main', 'south']);
  return out;
}

/** Everything that is built (tiles): the rows and the walkways between them. */
export function extentRect(s: Shape): TileRect {
  const rs = STRIPS.map((st) => stripRect(s, st)).filter((r): r is TileRect => !!r);
  const x0 = Math.min(...rs.map((r) => r.x));
  const x1 = Math.max(...rs.map((r) => r.x + r.w));
  const y0 = Math.min(...rs.map((r) => r.y));
  const y1 = Math.max(...rs.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Size of the walk grid: always from (0, 0). */
export function gridSize(s: Shape): { w: number; h: number } {
  const x1 = Math.max(...STRIPS.map((st) => (hasStrip(s, st) ? stripCols(s, st)[1] : 0)));
  return { w: colX(x1), h: hasBottom(s) ? SSTRIP_BOTTOM : MAIN_BOTTOM };
}

/** Whether a tile is inside the building of this shape (a row, or a walkway between two). */
export function insideShape(s: Shape, tx: number, ty: number): boolean {
  for (const st of STRIPS) {
    const r = stripRect(s, st);
    if (r && inRect(r, tx, ty)) return true;
  }
  const inPlazaCol = tx >= colX(WALK_COL) && tx < colX(WALK_COL + 1);
  return inPlazaCol && walkways(s).some(([a, b]) => ty >= stripY(a) + BUILDING_H && ty < stripY(b));
}

/** One project cell of a zone, for the patios of empty cells. */
export interface Cell {
  slot: number;
  col: number;
  side: Side;
  strip: Strip;
  /** Outer end of its zone (the façade gets a corner cap there). */
  first: boolean;
  last: boolean;
}

/** Every cell inside a zone's outline (rooms or patios), for all four zones. */
export function cellsOf(s: Shape): Cell[] {
  const out: Cell[] = [];
  const seen = new Set<number>();
  const add = (col: number, side: Side, strip: Strip, first: boolean, last: boolean) => {
    const slot = cellSlot(col, side, strip);
    if (seen.has(slot)) return;
    seen.add(slot);
    out.push({ slot, col, side, strip, first, last });
  };
  for (const race of ['elf', 'orc', 'undead', 'human'] as const) {
    const west = ARMS[ZONE_ARMS[race][0]].dir < 0;
    for (const r of zoneRects(s, race)) {
      const c0 = colOf(r.x);
      const c1 = colOf(r.x + r.w);
      for (const strip of STRIPS)
        for (const sd of ['north', 'south'] as const)
          for (let col = c0; col < c1; col++) {
            const cr = cellRect(col, sd, strip);
            if (cr.y < r.y || cr.y + cr.h > r.y + r.h) continue;
            add(col, sd, strip, west && col === c0, !west && col === c1 - 1);
          }
    }
  }
  return out;
}

export function rectPx(r: TileRect): { x: number; y: number; w: number; h: number } {
  return { x: r.x * TILE, y: r.y * TILE, w: r.w * TILE, h: r.h * TILE };
}

export function inRect(r: TileRect, tx: number, ty: number): boolean {
  return tx >= r.x && ty >= r.y && tx < r.x + r.w && ty < r.y + r.h;
}
