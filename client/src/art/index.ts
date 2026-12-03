// Habblaud's art module (procedural pixel art) — implementation of the ArtModule contract (./api.ts).
//
// Everything is drawn in code: generation happens in a PixelBuf (pure, testable in Node) and only at the end
// becomes a canvas, once per combination of parameters (cache). The draw* functions called every
// frame (screens, board, window, clock, floors, walls) only fillRect/drawImage ready-made tiles.
import { partsKey, type AppearanceParts } from '../../../shared/appearance';
import type { Race } from '../../../shared/race';
import { hash32 } from '../../../shared/hash';
import {
  TILE,
  type Appearance,
  type ArtModule,
  type CharacterFrameRequest,
  type Doorway,
  type FloorFade,
  type RugStyle,
  type FloorKind,
  type FurnitureKind,
  type FurnitureSprites,
  type IconName,
  type Pose,
  type RoomTheme,
  type Sprite,
  type WallStyle,
} from './api';
import { appearanceFromSeed as appearanceFromSeedPure, appearanceKey } from './character/appearance';
import { CHAR_H, CHAR_W, POSE_DURATION, POSE_FRAMES, isSeated, renderCharacter } from './character/render';
import { shade } from './core/color';
import { PixelBuf } from './core/pixbuf';
import { opaqueBox, rememberOpaque } from './core/opaque';
import type { BufSprite } from './core/sprite';
import { drawBoard, drawClock, drawScreen, drawWindowView, footballLance } from './dynamic';
import { normalizeFurniture, renderFurniture } from './furniture/index';
import { renderIcon } from './icons';
import { CHUNK_PX, floorChunk, seamKeeps } from './surfaces/floor';
import { boneify } from './furniture/bone';
import { WALL_CAP_H, WALL_FACE_H, capColor, southWallTile, wallFaceTile } from './surfaces/walls';
import { renderRug } from './surfaces/rug';
import { roomTheme as roomThemePure } from './theme';

export * from './api';
export { hash32 };
export { drawBoard, drawClock, drawScreen, drawWindowView, footballLance };
export { editorConflict, editorOptions, fitToOptions, type EditorOptions } from './character/appearance';

// ------------------------------------------------------------------ canvas and cache

function toCanvas(buf: PixelBuf): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, buf.w);
  c.height = Math.max(1, buf.h);
  const ctx = c.getContext('2d');
  if (ctx && buf.w > 0 && buf.h > 0) ctx.putImageData(new ImageData(buf.data, buf.w, buf.h), 0, 0);
  // sprites (not the big floor chunks): the world asks for their visible box (scene.ts opaqueBounds)
  if (buf.w * buf.h <= SMALL_PX) rememberOpaque(c, opaqueBox(buf.data, buf.w, buf.h));
  return c;
}

/** Canvases up to this many pixels get their opaque box noted when made. */
const SMALL_PX = 160 * 160;

function toSprite(s: BufSprite): Sprite {
  return { canvas: toCanvas(s.buf), ax: s.ax, ay: s.ay, rects: s.rects };
}

/** Cache with a simple limit (drops everything when full — avoids growing forever in long sessions). */
class Cache<T> {
  private map = new Map<string, T>();
  constructor(private readonly limit: number) {}
  get(key: string, make: () => T): T {
    let v = this.map.get(key);
    if (v === undefined) {
      if (this.map.size >= this.limit) this.map.clear();
      v = make();
      this.map.set(key, v);
    }
    return v;
  }
}

const charCache = new Cache<Sprite>(30000);
const furnCache = new Cache<FurnitureSprites>(4000);
const tileCache = new Cache<HTMLCanvasElement>(2000);
const floorCache = new Cache<HTMLCanvasElement>(1500);
const iconCache = new Cache<Sprite>(64);
const avatarCache = new Cache<HTMLCanvasElement>(2000);
const rugCache = new Cache<HTMLCanvasElement>(512);

const appearanceKeys = new WeakMap<Appearance, string>();
function keyOf(a: Appearance): string {
  let k = appearanceKeys.get(a);
  if (!k) {
    k = appearanceKey(a);
    appearanceKeys.set(a, k);
  }
  return k;
}

// ------------------------------------------------------------------ characters

export function appearanceFromSeed(seed: number, opts: { look?: 'f' | 'm'; sub?: boolean; parts?: AppearanceParts } = {}): Appearance {
  return appearanceFromSeedPure(seed, opts);
}

export function poseFrameCount(pose: Pose): number {
  return POSE_FRAMES[pose] ?? 1;
}

export function poseFrameDuration(pose: Pose): number {
  return POSE_DURATION[pose] ?? 500;
}

/**
 * The last frame asked for each appearance (each person has their own): most frames ask for the same one again, which
 * then needs no key string and no cache lookup.
 */
const lastFrame = new WeakMap<Appearance, { dir: string; pose: string; frame: number; held: unknown; seated: boolean; costume: unknown; race: unknown; sprite: Sprite }>();

export function characterSprite(req: CharacterFrameRequest): Sprite {
  const n = poseFrameCount(req.pose);
  const frame = ((Math.floor(req.frame) % n) + n) % n;
  const seated = isSeated(req.pose, req.seated);
  const last = lastFrame.get(req.appearance);
  if (last && last.dir === req.dir && last.pose === req.pose && last.frame === frame && last.held === req.held && last.seated === seated && last.costume === req.costume && last.race === req.race) return last.sprite;
  const key = `${keyOf(req.appearance)}|${req.dir}|${req.pose}|${frame}|${req.held ?? 'none'}|${seated ? 1 : 0}|${req.costume ?? 'none'}|${req.race ?? 'human'}`;
  const sprite = charCache.get(key, () => toSprite(renderCharacter({ ...req, frame, seated })));
  lastFrame.set(req.appearance, { dir: req.dir, pose: req.pose, frame, held: req.held, seated, costume: req.costume, race: req.race, sprite });
  return sprite;
}

export function avatarCanvas(seed: number, opts: { look?: 'f' | 'm'; sub?: boolean; scale?: number; parts?: AppearanceParts; race?: Race } = {}): HTMLCanvasElement {
  const scale = Math.max(1, Math.round(opts.scale ?? 3));
  const key = `${seed}|${opts.look ?? '-'}|${opts.sub ? 1 : 0}|${scale}|${partsKey(opts.parts)}|${opts.race ?? 'human'}`;
  return avatarCache.get(key, () => {
    const s = renderCharacter({ appearance: appearanceFromSeedPure(seed, opts), dir: 'down', pose: 'stand', frame: 0, race: opts.race });
    // Bust: head + shoulders (20x20 from the top of the hair).
    const crop = s.buf.crop(2, 2, CHAR_W - 4, 20);
    const out = new PixelBuf(crop.w * scale, crop.h * scale);
    for (let y = 0; y < out.h; y++) {
      for (let x = 0; x < out.w; x++) {
        const si = (Math.floor(y / scale) * crop.w + Math.floor(x / scale)) * 4;
        const di = (y * out.w + x) * 4;
        out.data[di] = crop.data[si];
        out.data[di + 1] = crop.data[si + 1];
        out.data[di + 2] = crop.data[si + 2];
        out.data[di + 3] = crop.data[si + 3];
      }
    }
    return toCanvas(out);
  });
}


// ------------------------------------------------------------------ furniture and icons

export function furnitureSprites(kind: FurnitureKind, variant?: string, state?: number, opts: { seed?: number; bone?: boolean } = {}): FurnitureSprites {
  // Normalised key: equivalent seeds/variants share the same canvas.
  const n = normalizeFurniture(kind, variant, state, opts.seed);
  const key = `${kind}|${n.variant ?? '-'}|${n.state}|${n.vseed}${opts.bone ? '|bone' : ''}`;
  return furnCache.get(key, () => {
    const f = renderFurniture(kind, n.variant, n.state, n.vseed);
    if (opts.bone) {
      boneify(f.base.buf);
      if (f.front) boneify(f.front.buf);
    }
    return { base: toSprite(f.base), front: f.front ? toSprite(f.front) : undefined };
  });
}

export function iconSprite(name: IconName): Sprite {
  return iconCache.get(name, () => toSprite(renderIcon(name)));
}

export function roomTheme(seed: number): RoomTheme {
  return roomThemePure(seed);
}

// ------------------------------------------------------------------ floors, rugs and walls

function tileHash(seed: number, tx: number, ty: number): number {
  let h = Math.imul(tx | 0, 0x9e3779b1) ^ Math.imul(ty | 0, 0x85ebca77) ^ Math.imul(seed | 0, 0xc2b2ae3d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

export function drawFloor(
  ctx: CanvasRenderingContext2D,
  kind: FloorKind,
  x: number,
  y: number,
  w: number,
  h: number,
  opts: { seed: number; tint?: string; tint2?: string; fade?: FloorFade },
): void {
  // 8x8-tile blocks aligned to the world grid, clipped to the requested area.
  const cx0 = Math.floor(x / CHUNK_PX);
  const cy0 = Math.floor(y / CHUNK_PX);
  const cx1 = Math.ceil((x + w) / CHUNK_PX);
  const cy1 = Math.ceil((y + h) / CHUNK_PX);
  for (let cy = cy0; cy < cy1; cy++) {
    for (let cx = cx0; cx < cx1; cx++) {
      const fd = opts.fade;
      const key = `f|${kind}|${opts.seed}|${opts.tint ?? ''}|${opts.tint2 ?? ''}|${cx}|${cy}${fd ? `|${fd.axis}${fd.from}:${fd.to}` : ''}`;
      const chunk = floorCache.get(key, () => toCanvas(fd ? fadeChunk(floorChunk(kind, cx, cy, opts), cx, cy, fd, opts.seed) : floorChunk(kind, cx, cy, opts)));
      const px = cx * CHUNK_PX;
      const py = cy * CHUNK_PX;
      const sx = Math.max(0, x - px);
      const sy = Math.max(0, y - py);
      const ex = Math.min(CHUNK_PX, x + w - px);
      const ey = Math.min(CHUNK_PX, y + h - py);
      if (ex <= sx || ey <= sy) continue;
      ctx.drawImage(chunk, sx, sy, ex - sx, ey - sy, px + sx, py + sy, ex - sx, ey - sy);
    }
  }
}

/** Clears the pixels of a floor chunk that the seam gives to the floor underneath (see FloorFade). */
function fadeChunk(b: PixelBuf, cx: number, cy: number, fd: FloorFade, seed: number): PixelBuf {
  const x0 = cx * CHUNK_PX;
  const y0 = cy * CHUNK_PX;
  const span = fd.to - fd.from || 1;
  for (let py = 0; py < b.h; py++) {
    for (let px = 0; px < b.w; px++) {
      const wx = x0 + px;
      const wy = y0 + py;
      const t = ((fd.axis === 'x' ? wx : wy) - fd.from) / span;
      if (!seamKeeps(wx, wy, t, seed)) b.data[(py * b.w + px) * 4 + 3] = 0;
    }
  }
  return b;
}

export function drawRug(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string, seed: number, style?: RugStyle): void {
  const rw = Math.max(4, Math.round(w));
  const rh = Math.max(4, Math.round(h));
  const key = `${rw}|${rh}|${color}|${seed}|${style ?? ''}`;
  const c = rugCache.get(key, () => toCanvas(renderRug(rw, rh, color, seed, style)));
  ctx.drawImage(c, Math.round(x), Math.round(y));
}

function styleKey(s: WallStyle): string {
  return `${s.base}|${s.trim ?? ''}|${s.pattern ?? 'plain'}|${s.exterior ? 1 : 0}`;
}

/** Segments [x0, x1) of the wall that are not in openings. */
function solidSegments(x: number, w: number, doorways: readonly Doorway[] | undefined): [number, number][] {
  let segs: [number, number][] = [[x, x + w]];
  for (const d of doorways ?? []) {
    const next: [number, number][] = [];
    for (const [a, b] of segs) {
      const da = d.x;
      const db = d.x + d.w;
      if (db <= a || da >= b) {
        next.push([a, b]);
        continue;
      }
      if (da > a) next.push([a, da]);
      if (db < b) next.push([db, b]);
    }
    segs = next;
  }
  return segs;
}

function drawTiled(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  y: number,
  h: number,
  tileFor: (tx: number) => HTMLCanvasElement,
): void {
  for (let tx = Math.floor(x0 / TILE); tx * TILE < x1; tx++) {
    const px = tx * TILE;
    const sx = Math.max(0, x0 - px);
    const ex = Math.min(TILE, x1 - px);
    if (ex <= sx) continue;
    ctx.drawImage(tileFor(tx), sx, 0, ex - sx, h, px + sx, y, ex - sx, h);
  }
}

export function drawWallFace(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, style: WallStyle, opts: { doorways?: Doorway[] } = {}): void {
  const sk = styleKey(style);
  const tileFor = (tx: number) => {
    const variant = tileHash(7, tx, 0) % 4;
    const col = tx & 1;
    return tileCache.get(`w|${sk}|${variant}|${col}`, () => toCanvas(wallFaceTile(style, variant, col)));
  };
  const segs = solidSegments(x, w, opts.doorways);
  const jamb = shade(style.base, -0.14);
  const jambLight = shade(style.base, 0.04);
  const cap = capColor(style);
  for (const [a, b] of segs) {
    drawTiled(ctx, a, b, y, WALL_FACE_H, tileFor);
    // Shaded door jambs on the edges that touch an opening.
    if (b < x + w) {
      ctx.fillStyle = jamb;
      ctx.fillRect(b - 2, y + WALL_CAP_H, 2, WALL_FACE_H - WALL_CAP_H);
      ctx.fillStyle = shade(cap, -0.08);
      ctx.fillRect(b - 1, y, 1, WALL_CAP_H);
    }
    if (a > x) {
      ctx.fillStyle = jambLight;
      ctx.fillRect(a, y + WALL_CAP_H, 1, WALL_FACE_H - WALL_CAP_H);
      ctx.fillStyle = jamb;
      ctx.fillRect(a + 1, y + WALL_CAP_H, 1, WALL_FACE_H - WALL_CAP_H);
      ctx.fillStyle = shade(cap, 0.06);
      ctx.fillRect(a, y, 1, WALL_CAP_H);
    }
  }
}

export function drawWallTop(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, style: WallStyle): void {
  const cap = capColor(style);
  ctx.fillStyle = cap;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = shade(cap, 0.08);
  ctx.fillRect(x, y, w, 1);
  if (w > 2) ctx.fillRect(x, y, 1, h);
  ctx.fillStyle = shade(cap, -0.06);
  if (h > 2) ctx.fillRect(x, y + h - 1, w, 1);
  if (w > 2) ctx.fillRect(x + w - 1, y, 1, h);
}

export function drawSouthWall(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, style: WallStyle, opts: { doorways?: Doorway[] } = {}): void {
  const sk = styleKey(style);
  const tileFor = (tx: number) => {
    const col = tx & 3;
    return tileCache.get(`s|${sk}|${col}`, () => toCanvas(southWallTile(style, col)));
  };
  const cap = capColor(style);
  for (const [a, b] of solidSegments(x, w, opts.doorways)) {
    drawTiled(ctx, a, b, y, TILE, tileFor);
    if (b < x + w) {
      ctx.fillStyle = shade(cap, -0.08);
      ctx.fillRect(b - 1, y, 1, TILE);
    }
    if (a > x) {
      ctx.fillStyle = shade(cap, 0.08);
      ctx.fillRect(a, y, 1, TILE);
    }
  }
}

// ------------------------------------------------------------------ screens and the like (per frame)
// drawScreen, drawBoard, drawWindowView and drawClock come from ./dynamic (re-exported above).

/** For debugging/preview: default character size and anchor. */
export const CHARACTER_SHEET = { w: CHAR_W, h: CHAR_H } as const;

// Compile-time guarantee that this module fulfils the ArtModule contract.
const _contract: ArtModule = {
  appearanceFromSeed,
  characterSprite,
  poseFrameCount,
  poseFrameDuration,
  furnitureSprites,
  drawFloor,
  drawRug,
  drawWallFace,
  drawWallTop,
  drawSouthWall,
  drawScreen,
  drawBoard,
  drawWindowView,
  drawClock,
  roomTheme,
  iconSprite,
  avatarCanvas,
};
void _contract;

