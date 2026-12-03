// Per-frame world drawing: outdoor layer -> floors -> walls/wall items -> entities
// sorted by depth -> light/darkness -> icons. The screen-space pass (crisp text)
// lives in overlay.ts.
import { TILE, type ArtModule, type CharacterFrameRequest, type IconName, type Rect, type ScreenMode, type Sprite } from '../../art/api';
import type { SeasonalTheme, WorldOptions } from '../api';
import type { WorldAssets } from '../assets';
import type { Camera } from '../camera';
import { BUILDING_H, COL_W, CORRIDOR_Y, NSTRIP_Y, PLAZA_COL } from '../constants';
import { layoutExterior, plazaShells, slotShell, type ExteriorLayout, type SlotShell } from '../layout/exterior';
import { cellsOf, hasStrip, mainRect, stripY, type Shape } from '../layout/geometry';
import type { AreaLayout, ExteriorProp, TileRect } from '../layout/types';
import { screenModeFor } from '../sim/behavior';
import type { Character } from '../sim/character';
import type { RoomState } from '../sim/room-state';
import { cobwebScale, hourglassIcon, HOURGLASS_FLIP_MS, STORM_LIFT } from '../sim/shell';
import type { Sim } from '../sim/sim';
import { raceOfRoom, raceOfSeed, type Race } from '../../../../shared/race';
import { buildAnim, furnitureScale, NO_ANIM, sweepDelay, type BuildAnim } from './anim';
import { daylightModeOf, parseHourParam } from './daylight';
import { RoomFxRenderer } from './github-fx';
import { Lighting } from './lighting';
import { Particles } from './particles';
import { carSprite, propSprite, shadowSprite } from './props';
import { countBadge, fallbackIcon } from './shell-sprites';
import { worldTree } from './elf-tree';
import { ringSprite, type RingSprite } from './enclosure';
import { hallRings, spreadKey, spreadSides, type HallRing, type Spread } from '../layout/enclosure';
import { areaTheme, decorateElevator, drawSeasonalLights, drawSeasonalWindow, seasonalCostume, seasonalFurniture } from './seasonal';
import { buildAreaVis, furnitureSprites, opaqueBounds, paintShell, toWallVis, WALL_MARGIN, wallItemOrigin, wallSprites, type AreaVis, type FurnVis, type WallVis } from './scene';

const enum K {
  FurnBase,
  FurnFront,
  Char,
  Prop,
  Car,
}

interface Ent {
  k: K;
  y: number;
  ref: FurnVis | Character | ExteriorProp | Car | null;
  area: AreaVis | null;
  scale: number;
  /** Drawn only inside this box: a baked piece drawn again over the person standing behind it. */
  clip: Box | null;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A room's furniture baked into one canvas (see furnBake). */
interface FurnBake {
  key: string;
  canvas: HTMLCanvasElement | null;
  x: number;
  y: number;
  /** The baked pieces in drawing order, with their place in the world. */
  items: BakedFurn[];
  /** Pieces that change on their own (coffee machine, stalls, arcade): drawn every frame as before. */
  live: FurnVis[];
  /** Desks: the screen is drawn every frame over the baked desk. */
  desks: BakedFurn[];
}

interface BakedFurn extends Box {
  f: FurnVis;
  k: K;
  y: number;
  sprite: HTMLCanvasElement;
  screen?: Rect;
}

/** Furniture whose look changes with the office's state: never baked. */
const LIVE_FURNITURE = new Set<string>(['coffee_machine', 'toilet_stall', 'arcade']);

interface Car {
  x: number;
  y: number;
  dir: 1 | -1;
  speed: number;
  variant: number;
}

/** Head position (world px) of each character drawn this frame. */
export interface HeadInfo {
  x: number;
  y: number;
  feetY: number;
  visible: boolean;
  /** Sprite rectangle (world px) for hit-testing. */
  bx: number;
  by: number;
  bw: number;
  bh: number;
  depth: number;
}

const TV_MODES: ScreenMode[] = ['browser', 'idle', 'chat', 'code'];
/**
  * Mouth of the popcorn bucket (px relative to the feet) in the seated 'wait' pose, per direction — follows the art's
  * rig: hugged to the chest facing front, beside the hip from behind, on the lap in profile.
 */
const POPCORN_DX: Readonly<Record<string, number>> = { down: 0, up: -9, left: -5, right: 5 };
const POPCORN_DY: Readonly<Record<string, number>> = { down: 11, up: 8, left: 9, right: 9 };
/** Web beside a neighbor: at most this much (px) outside the body. */
const WEB_MAX_OUT = 9;
/** Tone of the outdoor area's edges (vignette) and of the lawn beyond it. */
const VIGNETTE_ALPHA = 0.2;
const VIGNETTE_EDGE = `rgba(18,40,26,${VIGNETTE_ALPHA})`;

/** Dirt road: two pairs of wavy wheel ruts (dark groove + lit lip) and grass tufts on the crown; no lane markings. */
function paintRoadRuts(ctx: CanvasRenderingContext2D, x0: number, width: number, y: number, h: number): void {
  for (const f of [0.22, 0.4, 0.62, 0.8]) {
    const ry = y + Math.round(h * f);
    for (let x = x0; x < x0 + width; x += 2) {
      const wob = Math.round(Math.sin(x / 37 + f * 9) * 0.8 + Math.sin(x / 11 + f * 3) * 0.4);
      // worn patches: the groove fades in and out along the road
      const depth = 0.5 + Math.sin(x / 53 + f * 17) * 0.25;
      if (depth < 0.32) continue;
      ctx.fillStyle = `rgba(70,50,32,${depth.toFixed(2)})`;
      ctx.fillRect(x, ry + wob, 2, 2);
      ctx.fillStyle = 'rgba(176,146,108,0.45)';
      ctx.fillRect(x, ry + wob + 2, 2, 1);
    }
  }
  // grass tufts on the crown between the two lanes and along the verges
  for (const f of [0.51, 0.04, 0.96]) {
    const ty = y + Math.round(h * f);
    for (let x = x0 + 5; x < x0 + width; x += 13 + ((x * 7) % 11)) {
      ctx.fillStyle = '#5f8f45';
      ctx.fillRect(x, ty, 1, 2);
      ctx.fillRect(x + 2, ty, 1, 2);
      ctx.fillStyle = '#7aa858';
      ctx.fillRect(x + 1, ty - 1, 1, 3);
    }
  }
}

/** Agents are drawn as the race of their room (shared/race.ts: the seed the server gave the room). */
function roomRace(roomId: string): Race {
  return raceOfRoom(roomId);
}

/** Grid cell (px) of the baked-prop lookup. */
const PROP_CELL = 64;

interface BakedProp {
  prop: ExteriorProp;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Last occluders() pass that returned it (no duplicates when it spans several cells). */
  stamp: number;
}

export class Renderer {
  /** The world canvas' context (pointed at the ground cache for a moment while it is painted: paintGround). */
  ctx: CanvasRenderingContext2D;
  readonly areas = new Map<string, AreaVis>();
  readonly heads = new Map<string, HeadInfo>();
  exterior: ExteriorLayout;
  shells: SlotShell[] = [];
  shellWindows: WallVis[] = [];
  private base: HTMLCanvasElement | null = null;
  private baseX = 0;
  private baseY = 0;
  private baseKey = '';
  private layoutVersion = -1;
  private assetsVersion = 0;
  private builtAssetsVersion = 0;
  cars: Car[] = [];
  private nextCarAt = 0;
  private ents: Ent[] = [];
  private pool: Ent[] = [];
  private date = new Date();
  private icons: { x: number; y: number; name: IconName; bounce: number; alpha: number; badge: number }[] = [];
  /** Popcorn, confetti and rain (fixed pool). */
  readonly particles = new Particles();
  /** Room parties and alarms (GitHub events). */
  private readonly roomFx = new RoomFxRenderer();
  /** dt of the current frame (s), for particles emitted while drawing. */
  private dt = 0;
  private iconCount = 0;
  private elevatorVis: WallVis[] = [];
  private occupiedSlots = new Set<number>();
  /** Forced time (?hora=21:30 in the URL, or debugging) or null for local time. */
  hourOverride: number | null = parseHourParam(typeof location === 'undefined' ? '' : location.search);
  /** Time-of-day clock (sky, lighting, wall clock); the timelapse swaps it for the replayed instant. */
  clock: () => number = () => Date.now();
  /** Day/night cycle: light map and glows. */
  readonly lighting: Lighting;
  assets: WorldAssets | null = null;
  /** Last night factor applied (used by the overlay). */
  night = 0;
  private clearColor = '#7fae62';
  private grass: CanvasPattern | null = null;
  private theme: SeasonalTheme = 'none';

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly art: ArtModule,
    private readonly sim: Sim,
    private readonly camera: Camera,
  ) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.exterior = layoutExterior(sim.building.shape);
    this.lighting = new Lighting(art, sim);
  }

  setAssets(a: WorldAssets | null): void {
    this.assets = a;
    this.assetsVersion++;
  }

  // =================================================================== sync with the simulation

  /** Keeps caches and visuals consistent with the current building. */
  sync(theme: SeasonalTheme = 'none'): void {
    const sim = this.sim;
    this.rectsNow = null;
    const themeChanged = theme !== this.theme;
    this.theme = theme;
    const assetsChanged = this.builtAssetsVersion !== this.assetsVersion || themeChanged;
    // nothing moved since the last frame: the spreads and visuals still hold (this is most frames, and working the
    // spreads out again is O(rooms²))
    const roomsSame = this.roomsUnchanged();
    if (roomsSame && !assetsChanged && this.layoutVersion === sim.layoutVersion && this.baseKey === sim.building.key) return;
    if (this.baseKey !== sim.building.key || assetsChanged) this.buildBase();
    if (this.layoutVersion !== sim.layoutVersion || assetsChanged) {
      this.layoutVersion = sim.layoutVersion;
      const want = new Set<string>();
      for (const a of [...sim.building.core, sim.building.corridor, ...sim.building.extra]) {
        want.add(a.id);
        const cur = this.areas.get(a.id);
        const spread = this.spreadOf(a);
        if (!cur || cur.layout !== a || cur.spread !== spreadKey(spread) || assetsChanged) this.areas.set(a.id, buildAreaVis(this.art, a, undefined, this.assets, theme, spread));
      }
      for (const room of sim.rooms.values()) {
        if (!room.present) continue;
        want.add(room.id);
      }
      for (const id of [...this.areas.keys()]) if (!want.has(id)) this.areas.delete(id);
      this.elevatorVis = this.areas.get('core:recepcao')?.wallItems.filter((w) => w.kind === 'elevator') ?? [];
    }
    // rooms: (re)built when they appear or change layout or version (name/theme)
    this.occupiedSlots.clear();
    for (const room of sim.rooms.values()) {
      if (!room.present) continue;
      for (let k = 0; k < room.span; k++) this.occupiedSlots.add(room.slot + k * 2);
      const cur = this.areas.get(room.id);
      const spread = this.spreadOf(room.layout);
      if (!cur || cur.layout !== room.layout || cur.version !== room.version || cur.spread !== spreadKey(spread) || assetsChanged) {
        this.areas.set(room.id, buildAreaVis(this.art, room.layout, room, this.assets, theme, spread));
      } else cur.room = room;
    }
    for (const [id, vis] of this.areas) if (vis.room && !vis.room.present) this.areas.delete(id);
    this.builtAssetsVersion = this.assetsVersion;
    this.areasVersion++;
  }

  /** Per room, what sync() last saw: the room, standing or not, its layout and version (flat: 4 entries a room). */
  private seenRooms: unknown[] = [];

  /** Whether the rooms are the same objects, standing the same way, with the same layout and version as last time. */
  private roomsUnchanged(): boolean {
    const seen = this.seenRooms;
    let i = 0;
    let same = true;
    for (const room of this.sim.rooms.values()) {
      const state = room.present ? (room.ghost ? 2 : 1) : 0;
      if (seen[i] !== room || seen[i + 1] !== state || seen[i + 2] !== room.layout || seen[i + 3] !== room.version) {
        same = false;
        seen[i] = room;
        seen[i + 1] = state;
        seen[i + 2] = room.layout;
        seen[i + 3] = room.version;
      }
      i += 4;
    }
    if (seen.length !== i) {
      same = false;
      seen.length = i;
    }
    return same;
  }

  /** Base layer: outdoor area, slot courtyards and corridor closures. */
  private buildBase(): void {
    const shape = this.sim.building.shape;
    this.baseKey = this.sim.building.key;
    this.exterior = layoutExterior(shape);
    const b = this.exterior.bounds;
    this.baseX = b.x * TILE;
    this.baseY = b.y * TILE;
    const c = document.createElement('canvas');
    c.width = b.w * TILE;
    c.height = b.h * TILE;
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.translate(-this.baseX, -this.baseY);
    paintShell(this.art, ctx, this.exterior.floors, []);
    // the halls' floors running out to their rings (layout/enclosure.ts)
    // the elves' ring is their world tree (drawElfTree)
    this.rings = hallRings(shape).filter((ring) => ring.race !== 'elf').map((ring) => ringSprite(ring, this.art));
    for (const sp of this.rings) ctx.drawImage(sp.floor, sp.x, sp.y);
    if (this.exterior.streetH) paintRoadRuts(ctx, this.baseX, c.width, this.exterior.streetY, this.exterior.streetH);
    this.shells = [];
    this.shellWindows = [];
    for (const sh of [...cellsOf(shape).map((cell) => slotShell(cell)), ...plazaShells(shape)]) {
      this.shells.push(sh);
      paintShell(this.art, ctx, sh.floors, sh.walls);
      for (const w of sh.windows) this.shellWindows.push(toWallVis(w, `shell:${sh.slot}`));
    }
    this.desaturate(ctx);
    // background beyond the drawn area: the grass itself (2x2 mirrored sample, seamless), already in
    // the tone of the vignette edge
    const s = 4 * TILE;
    try {
      const tile = document.createElement('canvas');
      tile.width = 2 * s;
      tile.height = 2 * s;
      const tctx = tile.getContext('2d')!;
      tctx.imageSmoothingEnabled = false;
      for (const [mx, my] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const) {
        tctx.setTransform(mx ? -1 : 1, 0, 0, my ? -1 : 1, mx ? 2 * s : 0, my ? 2 * s : 0);
        tctx.drawImage(c, 0, 0, s, s, 0, 0, s, s);
      }
      tctx.setTransform(1, 0, 0, 1, 0, 0);
      // sample average: smooths out large blotches (which turn into stripes when tiled), keeps the grass blades
      const d = tctx.getImageData(0, 0, 2 * s, 2 * s).data;
      let r = 0;
      let g = 0;
      let bl = 0;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i];
        g += d[i + 1];
        bl += d[i + 2];
      }
      const n = d.length / 4;
      const avg = `rgb(${Math.round(r / n)},${Math.round(g / n)},${Math.round(bl / n)})`;
      tctx.globalAlpha = 0.6;
      tctx.fillStyle = avg;
      tctx.fillRect(0, 0, 2 * s, 2 * s);
      tctx.globalAlpha = 1;
      tctx.fillStyle = VIGNETTE_EDGE;
      tctx.fillRect(0, 0, 2 * s, 2 * s);
      this.grass = this.ctx.createPattern(tile, 'repeat');
      // background color (before the pattern loads): the average, already in the vignette tone
      const k = VIGNETTE_ALPHA;
      this.clearColor = `rgb(${Math.round((r / n) * (1 - k) + 18 * k)},${Math.round((g / n) * (1 - k) + 40 * k)},${Math.round((bl / n) * (1 - k) + 26 * k)})`;
    } catch {
      this.grass = null;
      this.clearColor = '#6f9a5a';
    }
    this.finishBase(ctx, shape);
    this.bakeProps(ctx);
    this.base = c;
  }

  /**
   * Outdoor props (trees, stumps, rocks...) never change between rebuilds: they go into the base layer once instead of
   * thousands of drawImage calls per frame. Someone walking behind one gets it drawn again on top (see occluders).
   */
  private bakeProps(ctx: CanvasRenderingContext2D): void {
    this.propGrid.clear();
    const props = [...this.exterior.props].sort((a, b) => a.y - b.y);
    for (const prop of props) {
      if (prop.kind === 'paving') {
        ctx.drawImage(this.pavingCanvas(prop), prop.x, prop.y);
        continue;
      }
      const s = propSprite(prop);
      const x = Math.round(prop.x - s.ax);
      const y = Math.round(prop.y - s.ay);
      ctx.drawImage(s.canvas, x, y);
      const box: BakedProp = { prop, x, y, w: s.canvas.width, h: s.canvas.height, stamp: 0 };
      for (let gy = Math.floor(y / PROP_CELL); gy <= Math.floor((y + box.h) / PROP_CELL); gy++)
        for (let gx = Math.floor(x / PROP_CELL); gx <= Math.floor((x + box.w) / PROP_CELL); gx++) {
          const k = gx * 65536 + gy;
          let cell = this.propGrid.get(k);
          if (!cell) this.propGrid.set(k, (cell = []));
          cell.push(box);
        }
    }
  }

  /** Baked props drawn over a person's sprite that stand in front of them (their foot line lower down). */
  private occluders(x0: number, y0: number, x1: number, y1: number, depth: number, out: (p: ExteriorProp) => void): void {
    const stamp = ++this.propStamp;
    for (let gy = Math.floor(y0 / PROP_CELL); gy <= Math.floor(y1 / PROP_CELL); gy++)
      for (let gx = Math.floor(x0 / PROP_CELL); gx <= Math.floor(x1 / PROP_CELL); gx++) {
        const cell = this.propGrid.get(gx * 65536 + gy);
        if (!cell) continue;
        for (const b of cell) {
          if (b.stamp === stamp || b.prop.y <= depth) continue;
          b.stamp = stamp;
          if (b.x < x1 && b.x + b.w > x0 && b.y < y1 && b.y + b.h > y0) out(b.prop);
        }
      }
  }

  /** Grass ~15% less saturated: the lawn does not compete with the office. */
  private desaturate(ctx: CanvasRenderingContext2D): void {
    const b = this.exterior.bounds;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'saturation';
      ctx.fillStyle = 'rgba(128,128,128,0.16)';
      ctx.fillRect(b.x * TILE, b.y * TILE, b.w * TILE, b.h * TILE);
    } catch {
      // browser without the blend mode: carry on without desaturating
    }
    ctx.restore();
  }

  /** Finishing of the outdoor layer: slightly darker edges (vignette) and the entrance doormat. */
  private finishBase(ctx: CanvasRenderingContext2D, shape: Shape): void {
    const b = this.exterior.bounds;
    const x0 = b.x * TILE;
    const y0 = b.y * TILE;
    const w = b.w * TILE;
    const h = b.h * TILE;
    ctx.save();
    // vignette: darkens with distance from the building and reaches the "outside" grass tone exactly at the
    // edge of the drawn area (1 px mask per tile, scaled up with smoothing)
    const E = this.sim.building.rect;
    const ex1 = E.x + E.w;
    const ey1 = E.y + E.h;
    const smooth = (a: number, z: number, v: number) => {
      const t = Math.max(0, Math.min(1, (v - a) / Math.max(1e-6, z - a)));
      return t * t * (3 - 2 * t);
    };
    try {
      const m = document.createElement('canvas');
      m.width = b.w;
      m.height = b.h;
      const mctx = m.getContext('2d')!;
      const img = mctx.createImageData(b.w, b.h);
      for (let ty = 0; ty < b.h; ty++) {
        for (let tx = 0; tx < b.w; tx++) {
          const wx = b.x + tx + 0.5;
          const wy = b.y + ty + 0.5;
          const fx = wx < E.x ? smooth(6, E.x - b.x, E.x - wx) : wx > ex1 ? smooth(6, b.x + b.w - ex1, wx - ex1) : 0;
          const fy = wy < E.y ? smooth(5, E.y - b.y, E.y - wy) : wy > ey1 ? smooth(12, b.y + b.h - ey1, wy - ey1) : 0;
          const i = (ty * b.w + tx) * 4;
          img.data[i] = 18;
          img.data[i + 1] = 40;
          img.data[i + 2] = 26;
          img.data[i + 3] = Math.round(Math.max(fx, fy) * VIGNETTE_ALPHA * 255);
        }
      }
      mctx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(m, x0, y0, w, h);
      ctx.imageSmoothingEnabled = false;
    } catch {
      // no vignette
    }
    // doormat in front of the entrance's glass façade (west end of the corridor)
    const my = (CORRIDOR_Y + 1.25) * TILE;
    const mx = (mainRect(shape).x - 1.75) * TILE;
    ctx.fillStyle = '#3f4652';
    ctx.fillRect(mx, my, 1.5 * TILE, 2.5 * TILE);
    ctx.fillStyle = '#596170';
    ctx.fillRect(mx + 2, my + 2, 1.5 * TILE - 4, 2.5 * TILE - 4);
    ctx.fillStyle = '#4b525f';
    for (let y = my + 4; y < my + 2.5 * TILE - 4; y += 3) ctx.fillRect(mx + 3, y, 1.5 * TILE - 6, 1);
    ctx.restore();
  }

  // =================================================================== frame

  frame(now: number, dt: number, opts: WorldOptions, sel: { agent: string | null; room: string | null; hover: string | null }): void {
    const { ctx, camera } = this;
    this.date.setTime(this.clock());
    this.dt = dt;
    this.updateCars(now, dt);
    const W = this.canvas.width;
    const H = this.canvas.height;
    const { scale, ox, oy } = camera.transform();
    const vx0 = -ox / scale;
    const vy0 = -oy / scale;
    const vx1 = vx0 + W / scale;
    const vy1 = vy0 + H / scale;
    const visible = (x: number, y: number, w: number, h: number) => x < vx1 && x + w > vx0 && y < vy1 && y + h > vy0;
    // the ground (grass, base layer, floors and wall faces) comes from its cache while the camera and the building
    // stand still; otherwise it is painted straight onto the canvas
    const cached = this.groundCache(W, H, scale, ox, oy, now, visible);
    if (cached) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(cached, 0, 0);
      ctx.setTransform(scale, 0, 0, scale, ox, oy);
    } else this.paintGround(W, H, scale, ox, oy, visible);
    // day/night cycle time (preference or forced time; the wall clock follows the forced one)
    if (this.hourOverride !== null) {
      const min = Math.round(this.hourOverride * 60);
      this.date.setHours(Math.floor(min / 60) % 24, min % 60);
    }
    const hour = this.lighting.update(now, daylightModeOf(opts), this.hourOverride, this.date);
    const t = now;

    // façade windows in empty slots
    for (const w of this.shellWindows) {
      const slot = Number(w.areaId.slice(6));
      const room = this.roomInSlot(slot);
      if (room && room.phase === 'ready') continue;
      if (!visible(w.cx - 24, w.baseY - 40, 48, 44)) continue;
      this.drawWindow(w, hour, t, 1);
    }

    // ---- areas: floor, walls and wall items (floors and wall faces are in the ground cache, when there is one)
    if (!cached) {
      for (const vis of this.areas.values()) {
        const p = vis.fpx;
        if (!visible(p.x, p.y, p.w, p.h)) continue;
        const anim = vis.room ? buildAnim(vis.room.phase, vis.room.progress(now)) : NO_ANIM;
        this.drawFloor(vis, anim);
      }
    }
    for (const vis of this.areas.values()) {
      const p = vis.px;
      if (!visible(p.x, p.y - WALL_MARGIN, p.w, p.h + WALL_MARGIN)) continue;
      const anim = vis.room ? buildAnim(vis.room.phase, vis.room.progress(now)) : NO_ANIM;
      this.drawWalls(vis, anim, now, hour, !!cached);
    }
    const view = { x0: vx0, y0: vy0, x1: vx1, y1: vy1 };
    // CI alarm: red tint on the floor (under furniture and characters)
    this.roomFx.drawFloor(ctx, this.sim, now, view);

    // ---- entities sorted by depth
    const ents = this.ents;
    ents.length = 0;
    let used = 0;
    const push = (k: K, y: number, ref: Ent['ref'], area: AreaVis | null, scale: number, clip: Box | null = null) => {
      let e = this.pool[used];
      if (!e) this.pool[used] = e = { k, y, ref, area, scale, clip };
      else {
        e.k = k;
        e.y = y;
        e.ref = ref;
        e.area = area;
        e.scale = scale;
        e.clip = clip;
      }
      used++;
      ents.push(e);
    };
    const baked: [AreaVis, FurnBake][] = [];
    for (const vis of this.areas.values()) {
      const p = vis.px;
      if (!visible(p.x - TILE, p.y - 3 * TILE, p.w + 2 * TILE, p.h + 4 * TILE)) continue;
      const anim = vis.room ? buildAnim(vis.room.phase, vis.room.progress(now)) : NO_ANIM;
      if (anim.mode === 'none') {
        // a finished room: its furniture is one baked image, plus the screens and the pieces that change
        const b = this.furnBake(vis);
        if (b.canvas && visible(b.x, b.y, b.canvas.width, b.canvas.height)) ctx.drawImage(b.canvas, b.x, b.y);
        for (const d of b.desks) if (visible(d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0)) this.drawDeskScreen(d, vis, b, now);
        for (const f of b.live) {
          if (!visible(f.ax - 3 * TILE, f.ay - 4 * TILE, 6 * TILE, 4 * TILE + 4)) continue;
          push(K.FurnBase, f.ay, f, vis, 1);
          const fs = furnitureSprites(this.art, f, this.furnState(f, now));
          if (fs?.front) push(K.FurnFront, f.ay + 0.5, f, vis, 1);
        }
        if (b.items.length) baked.push([vis, b]);
        continue;
      }
      for (const f of vis.furniture) {
        const s = furnitureScale(anim, f.order);
        if (s <= 0.01) continue;
        if (!visible(f.ax - 3 * TILE, f.ay - 4 * TILE, 6 * TILE, 4 * TILE + 4)) continue;
        push(K.FurnBase, f.ay, f, vis, s);
        const fs = furnitureSprites(this.art, f, this.furnState(f, now));
        if (fs?.front) push(K.FurnFront, f.ay + 0.5, f, vis, s);
      }
    }
    // the agents and, in a visit, the visitor
    for (const ch of this.sim.people()) {
      const head = this.headOf(ch);
      head.visible = false;
      if (ch.inside || ch.alpha <= 0.01 || now < ch.hiddenUntil) continue;
      if (!visible(ch.x - 24, ch.y - 48, 48, 56)) {
        head.x = ch.x;
        head.y = ch.y - 26;
        head.feetY = ch.y;
        continue;
      }
      const depth = ch.depth();
      push(K.Char, depth, ch, null, 1);
      // Outdoor props and room furniture are baked: what stands in front of this person is drawn again over them,
      // clipped to their sprite (so it never covers anything else out of order).
      const box: Box = { x0: Math.floor(ch.x - 24), y0: Math.floor(ch.y - 48), x1: Math.ceil(ch.x + 24), y1: Math.ceil(ch.y + 8) };
      this.occluders(box.x0, box.y0, box.x1, box.y1, depth, (p) => push(K.Prop, p.y, p, null, 1, box));
      for (const [vis, b] of baked) {
        if (!b.canvas || b.x >= box.x1 || b.x + b.canvas.width <= box.x0 || b.y >= box.y1 || b.y + b.canvas.height <= box.y0) continue;
        for (const it of b.items) {
          if (it.y <= depth || it.x0 >= box.x1 || it.x1 <= box.x0 || it.y0 >= box.y1 || it.y1 <= box.y0) continue;
          push(it.k, it.y, it.f, vis, 1, box);
        }
      }
    }
    for (const sh of this.shells) {
      const room = this.roomInSlot(sh.slot);
      let alpha = 1;
      if (room) {
        if (room.phase !== 'building' && room.phase !== 'dismantling') continue;
        const pr = room.progress(now);
        alpha = room.phase === 'building' ? 1 - Math.min(1, pr * 3) : Math.min(1, Math.max(0, (pr - 0.75) * 4));
        if (alpha <= 0.02) continue;
      }
      for (const prop of sh.props) {
        if (!visible(prop.x - 24, prop.y - 56, 48, 60)) continue;
        push(K.Prop, prop.y, prop, null, alpha);
      }
    }
    for (const car of this.cars) if (visible(car.x - 24, car.y - 24, 48, 28)) push(K.Car, car.y, car, null, 1);
    ents.sort((a, b) => a.y - b.y || a.k - b.k);

    this.iconCount = 0;
    for (const e of ents) {
      if (e.clip) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(e.clip.x0, e.clip.y0, e.clip.x1 - e.clip.x0, e.clip.y1 - e.clip.y0);
        ctx.clip();
      }
      switch (e.k) {
        case K.FurnBase:
          this.drawFurniture(e.ref as FurnVis, e.area!, e.scale, false, now);
          break;
        case K.FurnFront:
          this.drawFurniture(e.ref as FurnVis, e.area!, e.scale, true, now);
          break;
        case K.Char:
          this.drawCharacter(e.ref as Character, now, sel);
          break;
        case K.Prop:
          this.drawProp(e.ref as ExteriorProp, e.scale);
          break;
        case K.Car:
          this.drawCar(e.ref as Car);
          break;
      }
      if (e.clip) ctx.restore();
    }
    this.drawPingPong(now);
    // ---- shell wait: spider webs, confetti/popcorn/rain (on top of the entities)
    this.drawCobwebs(now);
    this.drainEffects(now);
    this.roomFx.emit(this.particles, this.sim, now, dt, view);
    this.particles.update(dt);
    this.particles.draw(ctx, vx0, vy0, vx1, vy1, now);
    // the rounded walls round the halls, and the elf wing's world tree (neither covers a floor; the tree's vines
    // over the offices are see-through)
    for (const sp of this.rings) if (visible(sp.x, sp.y, sp.canvas.width, sp.canvas.height)) this.ctx.drawImage(sp.canvas, sp.x, sp.y);
    this.drawElfTree(visible, { x0: vx0, y0: vy0, x1: vx1, y1: vy1 });

    // ---- light: night, unlit rooms, glows
    this.night = this.lighting.night;
    this.drawLighting(now, vx0, vy0, vx1, vy1);
    if (this.theme !== 'none') {
      for (const vis of this.areas.values()) {
        if (vis.room && vis.room.phase !== 'ready') continue;
        if (!visible(vis.px.x, vis.px.y, vis.px.w, vis.px.h)) continue;
        drawSeasonalLights(ctx, areaTheme(this.theme, vis.room), vis.layout, vis.room ? vis.room.light(now) : 1);
      }
    }
    // beacon light and "!" bubble of the CI alarm (they glow in the dark too)
    this.roomFx.drawLights(ctx, this.sim, this.heads, now, view);

    // ---- icons over the heads (on top of the darkness)
    for (let i = 0; i < this.iconCount; i++) {
      const ic = this.icons[i];
      const s = this.icon(ic.name);
      if (!s) continue;
      ctx.globalAlpha = ic.alpha;
      const ix = Math.round(ic.x - s.ax);
      const iy = Math.round(ic.y - s.ay - ic.bounce);
      ctx.drawImage(s.canvas, ix, iy);
      if (ic.badge > 1) {
        // "×N": more than one shell running
        const b = countBadge(ic.badge);
        ctx.drawImage(b.canvas, ix + s.canvas.width - 1, iy + s.canvas.height - b.ay + 1);
      }
    }
    ctx.globalAlpha = 1;
  }

  /** Clear colour, grass round the base layer and the base layer's visible part, at the camera's transform. */
  private paintGround(W: number, H: number, scale: number, ox: number, oy: number, visible: (x: number, y: number, w: number, h: number) => boolean): void {
    const { ctx } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = this.clearColor;
    ctx.fillRect(0, 0, W, H);
    ctx.setTransform(scale, 0, 0, scale, ox, oy);
    const vx0 = -ox / scale;
    const vy0 = -oy / scale;
    const vx1 = vx0 + W / scale;
    const vy1 = vy0 + H / scale;
    if (this.grass && this.base) {
      const bx1 = this.baseX + this.base.width;
      const by1 = this.baseY + this.base.height;
      if (vx0 < this.baseX || vy0 < this.baseY || vx1 > bx1 || vy1 > by1) {
        // pattern anchored at the world origin (a multiple of the tile), aligned with the base layer
        ctx.fillStyle = this.grass;
        ctx.save();
        ctx.translate(this.baseX, this.baseY);
        ctx.fillRect(vx0 - this.baseX - 1, vy0 - this.baseY - 1, vx1 - vx0 + 2, vy1 - vy0 + 2);
        ctx.restore();
      }
    }
    // ---- base layer (visible part only)
    if (this.base && visible(this.baseX, this.baseY, this.base.width, this.base.height)) {
      const sx = Math.max(0, Math.floor(vx0 - this.baseX) - 1);
      const sy = Math.max(0, Math.floor(vy0 - this.baseY) - 1);
      const sw = Math.min(this.base.width - sx, Math.ceil(vx1 - vx0) + 3);
      const sh = Math.min(this.base.height - sy, Math.ceil(vy1 - vy0) + 3);
      if (sw > 0 && sh > 0) ctx.drawImage(this.base, sx, sy, sw, sh, this.baseX + sx, this.baseY + sy, sw, sh);
    }
  }

  /** Bumped whenever sync() changes the areas or the base layer (the ground cache is then out of date). */
  private areasVersion = 0;
  /** Screen-sized canvas holding the ground: clear colour, grass, base layer, every floor and every wall face. */
  private ground: HTMLCanvasElement | null = null;
  private groundKey = '';
  /** The key of the last frame and for how many frames in a row it held. */
  private groundSeen = '';
  private groundSteady = 0;

  /**
   * The ground cache for this frame, or null to paint the ground directly. On a still camera with every room built,
   * the ground (the biggest part of every frame: several screens' worth of pixels) is painted once and then copied
   * in one go; it is painted again when the camera, the canvas size or the building changes. A moving camera paints
   * directly (a cache would be thrown away every frame), as does a room being built or taken down (its floor and
   * walls are animated).
   */
  private groundCache(W: number, H: number, scale: number, ox: number, oy: number, now: number, visible: (x: number, y: number, w: number, h: number) => boolean): HTMLCanvasElement | null {
    const key = `${W}x${H}|${scale}|${ox}|${oy}|${this.areasVersion}|${this.clearColor}`;
    if (key === this.groundSeen) this.groundSteady++;
    else {
      this.groundSeen = key;
      this.groundSteady = 0;
    }
    if (this.groundSteady < 2) return null;
    for (const vis of this.areas.values()) if (vis.room && buildAnim(vis.room.phase, vis.room.progress(now)) !== NO_ANIM) return null;
    if (this.groundKey === key && this.ground) return this.ground;
    const c = this.ground ?? (this.ground = this.canvas.ownerDocument.createElement('canvas'));
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const gctx = c.getContext('2d', { alpha: false });
    if (!gctx) return null;
    const main = this.ctx;
    this.ctx = gctx;
    try {
      this.paintGround(W, H, scale, ox, oy, visible);
      for (const vis of this.areas.values()) {
        const f = vis.fpx;
        if (visible(f.x, f.y, f.w, f.h)) this.drawFloor(vis, NO_ANIM);
      }
      for (const vis of this.areas.values()) {
        const p = vis.px;
        if (visible(p.x, p.y - WALL_MARGIN, p.w, p.h + WALL_MARGIN)) gctx.drawImage(vis.walls, p.x, p.y - WALL_MARGIN);
      }
    } finally {
      this.ctx = main;
    }
    this.groundKey = key;
    return c;
  }

  private headOf(ch: Character): HeadInfo {
    let h = this.heads.get(ch.id);
    if (!h) this.heads.set(ch.id, (h = { x: 0, y: 0, feetY: 0, visible: false, bx: 0, by: 0, bw: 0, bh: 0, depth: 0 }));
    return h;
  }

  /** Removes entries of characters that have left. */
  pruneHeads(): void {
    for (const id of this.heads.keys()) if (!this.sim.person(id)) this.heads.delete(id);
  }

  /**
   * The world tree of the elf wing (render/elf-tree.ts): the elf offices live inside its hollow foot. Bark walls,
   * trunk and crown are solid (none of them covers a floor); the veil of vines over the offices is see-through.
   */
  private drawElfTree(visible: (x: number, y: number, w: number, h: number) => boolean, view: { x0: number; y0: number; x1: number; y1: number }): void {
    const b = this.elfTreeBake();
    if (!b || !visible(b.x, b.y, b.canvas.width, b.canvas.height)) return;
    // only the part on screen (zoomed in, most of the tree is off it)
    const sx = Math.max(0, Math.floor(view.x0 - b.x) - 1);
    const sy = Math.max(0, Math.floor(view.y0 - b.y) - 1);
    const sw = Math.min(b.canvas.width - sx, Math.ceil(view.x1 - view.x0) + 3);
    const sh = Math.min(b.canvas.height - sy, Math.ceil(view.y1 - view.y0) + 3);
    if (sw > 0 && sh > 0) this.ctx.drawImage(b.canvas, sx, sy, sw, sh, b.x + sx, b.y + sy, sw, sh);
  }

  /** The tree as drawn (solid, plus the veil at 30% inside its clips), baked once per building; null: no tree. */
  private elfTreeCache: { version: number; bake: { canvas: HTMLCanvasElement; x: number; y: number } | null } | null = null;

  private elfTreeBake(): { canvas: HTMLCanvasElement; x: number; y: number } | null {
    if (this.elfTreeCache?.version === this.areasVersion) return this.elfTreeCache.bake;
    let bake: { canvas: HTMLCanvasElement; x: number; y: number } | null = null;
    const ring = this.ringsAll().find((r) => r.race === 'elf');
    let elves = false;
    for (const r of this.sim.rooms.values()) if (r.present && !r.ghost && raceOfSeed(r.seed) === 'elf') elves = true;
    if (ring && elves) {
      const shape = this.sim.building.shape;
      // the elves' offices: the parts of the zone's outline that lie on a row (the top row, and row 1's north side)
      const rows: TileRect[] = [];
      for (const r of ring.rects)
        for (const strip of ['north', 'main'] as const) {
          if (!hasStrip(shape, strip)) continue;
          const y0 = Math.max(r.y, stripY(strip));
          const y1 = Math.min(r.y + r.h, stripY(strip) + BUILDING_H);
          if (y1 > y0) rows.push({ x: r.x, y: y0, w: r.w, h: y1 - y0 });
        }
      const tree = worldTree(ring.rects, rows, ring.gaps);
      const canvas = this.canvas.ownerDocument.createElement('canvas');
      canvas.width = tree.solid.width;
      canvas.height = tree.solid.height;
      const c = canvas.getContext('2d');
      if (c) {
        c.drawImage(tree.solid, 0, 0);
        c.globalAlpha = 0.3;
        c.beginPath();
        for (const r of tree.clips) c.rect(r.x - tree.x, r.y - tree.y, r.w, r.h);
        c.clip();
        c.drawImage(tree.veil, 0, 0);
        bake = { canvas, x: tree.x, y: tree.y };
      }
    }
    this.elfTreeCache = { version: this.areasVersion, bake };
    return bake;
  }

  roomInSlot(slot: number): RoomState | undefined {
    if (!this.occupiedSlots.has(slot)) return undefined;
    for (const r of this.sim.rooms.values()) if (r.present && r.covers(slot)) return r;
    return undefined;
  }

  // =================================================================== areas

  private drawFloor(vis: AreaVis, anim: BuildAnim): void {
    const { ctx } = this;
    const p = vis.fpx;
    if (anim.floor >= 1) {
      ctx.drawImage(vis.floor, p.x, p.y);
      return;
    }
    if (anim.floor <= 0) return;
    // sweep: tiles appear diagonally (and vanish in reverse order on disassembly); the spill past the room's edge
    // goes with the nearest tile inside it
    const w = vis.layout.rect.w;
    const h = vis.layout.rect.h;
    const ox = (vis.px.x - p.x) / TILE;
    const k = anim.floor * 1.06;
    for (let j = 0; j < p.h / TILE; j++) {
      for (let i = 0; i < p.w / TILE; i++) {
        const ri = Math.max(0, Math.min(w - 1, i - ox));
        const rj = Math.min(h - 1, j);
        if (sweepDelay(ri, rj, w, h) > k) continue;
        ctx.drawImage(vis.floor, i * TILE, j * TILE, TILE, TILE, p.x + i * TILE, p.y + j * TILE, TILE, TILE);
      }
    }
  }

  /** Sides of an area that spread into its ring's yard (none for the corridor and outside the rings). */
  private spreadOf(a: AreaLayout): Spread | null {
    if (a.kind === 'corridor') return null;
    this.rectsNow ??= this.areaRects();
    return spreadSides(a.rect, this.ringsOf(), this.rectsNow);
  }

  /** areaRects() for this sync (null = work it out again). */
  private rectsNow: TileRect[] | null = null;

  /** Rects of every area standing now (core, corridors, rooms), for spreadOf. */
  private areaRects(): TileRect[] {
    const b = this.sim.building;
    const out = [...b.core, b.corridor, ...b.extra].map((a) => a.rect);
    for (const r of this.sim.rooms.values()) if (r.present && !r.ghost) out.push(r.layout.rect);
    return out;
  }

  /** The rings floors spread into (not the elves' tree). */
  private ringsOf(): HallRing[] {
    this.ringsAll();
    return this.ringSpread;
  }

  private ringsAll(): HallRing[] {
    const key = this.sim.building.key;
    if (this.ringKey !== key) {
      this.ringKey = key;
      this.ringList = hallRings(this.sim.building.shape);
      this.ringSpread = this.ringList.filter((r) => r.race !== 'elf');
    }
    return this.ringList;
  }

  private ringKey = '';
  private ringList: HallRing[] = [];
  private ringSpread: HallRing[] = [];

  /** `faceDone`: the wall face is already on the canvas (ground cache): only what's hung on it is drawn. */
  private drawWalls(vis: AreaVis, anim: BuildAnim, now: number, hour: number, faceDone = false): void {
    const { ctx } = this;
    const p = vis.px;
    if (anim.walls <= 0) return;
    const rise = Math.round((1 - anim.walls) * 10);
    if (anim.walls < 1) ctx.globalAlpha = anim.walls;
    if (!faceDone) ctx.drawImage(vis.walls, p.x, p.y - WALL_MARGIN + rise);
    // dynamic wall items
    for (const w of vis.wallItems) this.drawWallItem(vis, w, now, hour, rise);
    ctx.globalAlpha = 1;
    if (vis.sign && anim.sign > 0) {
      const slide = Math.round((1 - anim.sign) * -18);
      ctx.globalAlpha = anim.sign;
      this.drawSign(vis, vis.sign, slide);
      ctx.globalAlpha = 1;
    }
  }

  private drawWallItem(vis: AreaVis, w: WallVis, now: number, hour: number, rise: number): void {
    const { ctx } = this;
    switch (w.kind) {
      case 'window':
        this.drawWindow(w, hour, now, 1, rise);
        return;
      case 'elevator': {
        const idx = this.elevatorVis.indexOf(w);
        const state = this.sim.elevators[idx]?.state ?? 0;
        const s = wallSprites(this.art, 'elevator', w.variant, state, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
        decorateElevator(ctx, this.theme, w.cx, w.baseY + rise);
        return;
      }
      case 'light_switch': {
        const on = vis.room ? vis.room.lightOn : true;
        const s = wallSprites(this.art, 'light_switch', on ? 'on' : 'off', 0, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
        return;
      }
      case 'clock': {
        const s = wallSprites(this.art, 'clock', w.variant, 0, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
        const r = s.base.rects?.face;
        if (r) this.safe(() => this.art.drawClock(ctx, { x: o.x + r.x, y: o.y + rise + r.y, w: r.w, h: r.h }, this.date));
        return;
      }
      case 'whiteboard': {
        const s = wallSprites(this.art, 'whiteboard', w.variant, 0, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
        const r = s.base.rects?.board;
        if (r) this.safe(() => this.art.drawBoard(ctx, { x: o.x + r.x, y: o.y + rise + r.y, w: r.w, h: r.h }, vis.room?.board ?? [], now));
        return;
      }
      case 'tv': {
        const s = wallSprites(this.art, 'tv', w.variant, 0, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
        const r = s.base.rects?.tv;
        // playing on the lounge TV: the chosen program (soccer, soap opera, cartoon) or the video game
        const live = this.sim.social.tvScreen();
        const mode = live ? live.mode : TV_MODES[Math.floor(now / 9000) % TV_MODES.length];
        const seed = live ? live.seed : w.seed;
        if (r) this.safe(() => this.art.drawScreen(ctx, { x: o.x + r.x, y: o.y + rise + r.y, w: r.w, h: r.h }, mode, now, seed));
        return;
      }
      case 'mirror': {
        const s = wallSprites(this.art, 'mirror', w.variant, 0, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
        const r = s.base.rects?.glass;
        if (r) this.drawReflection(w, o.x + r.x, o.y + rise + r.y, r.w, r.h);
        return;
      }
      default: {
        const s = wallSprites(this.art, w.kind, w.variant, 0, w.seed);
        if (!s) return;
        const o = wallItemOrigin(w, s.base);
        ctx.drawImage(s.base.canvas, o.x, o.y + rise);
      }
    }
  }

  private drawWindow(w: WallVis, hour: number, now: number, alpha: number, rise = 0): void {
    const { ctx } = this;
    const s = wallSprites(this.art, 'window', w.variant, 0, w.seed);
    if (!s) return;
    const o = wallItemOrigin(w, s.base);
    let r = s.base.rects?.glass;
    if (!r) {
      const b = opaqueBounds(s.base.canvas);
      r = { x: b.x + 2, y: b.y + 2, w: b.w - 4, h: b.h - 4 };
    }
    ctx.globalAlpha *= alpha;
    this.safe(() => this.art.drawWindowView(ctx, { x: o.x + r.x, y: o.y + rise + r.y, w: r.w, h: r.h }, hour, now, w.seed));
    drawSeasonalWindow(ctx, this.theme, { x: o.x + r.x, y: o.y + rise + r.y, w: r.w, h: r.h }, now, w.seed);
    ctx.drawImage(s.base.canvas, o.x, o.y + rise);
  }

  /** Name sign (the crisp text is written by the overlay in screen space). */
  private drawSign(vis: AreaVis, w: WallVis, slide: number): void {
    const { ctx } = this;
    if (!vis.room && this.assets?.signage && vis.id === 'core:recepcao') {
      const a = this.assets.signage;
      const maxW = 5 * TILE;
      const maxH = 24;
      // integer scale (crisp pixels) whenever it fits
      const fit = Math.min(maxW / a.w, maxH / a.h);
      const k = fit >= 1 ? Math.floor(fit) : fit;
      const dw = Math.round(a.w * k);
      const dh = Math.round(a.h * k);
      ctx.save();
      ctx.imageSmoothingEnabled = k < 1;
      ctx.drawImage(a.img, Math.round(w.cx - dw / 2), Math.round(w.baseY - 8 - dh) + slide, dw, dh);
      ctx.restore();
      return;
    }
    const s = wallSprites(this.art, 'sign', w.variant, 0, w.seed);
    if (!s) return;
    const o = wallItemOrigin(w, s.base);
    ctx.drawImage(s.base.canvas, o.x, o.y + slide);
  }

  /** Rectangle (world px) of the text area of an area's sign, if any. */
  signRect(vis: AreaVis): { x: number; y: number; w: number; h: number } | null {
    if (!vis.sign) return null;
    if (!vis.room && this.assets?.signage && vis.id === 'core:recepcao') return null;
    const s = wallSprites(this.art, 'sign', vis.sign.variant, 0, vis.sign.seed);
    if (!s) return null;
    const o = wallItemOrigin(vis.sign, s.base);
    const r = s.base.rects?.sign ?? (() => {
      const b = opaqueBounds(s.base.canvas);
      return { x: b.x + 3, y: b.y + 3, w: b.w - 6, h: b.h - 6 };
    })();
    return { x: o.x + r.x, y: o.y + r.y, w: r.w, h: r.h };
  }

  /**
    * Rectangle (world px) of the frame (`painting`) on an area's wall, painted together with the walls: the Visit scene
    * puts the gatehouse stamp board on top of the reception one.
   */
  paintingRect(areaId: string): { x: number; y: number; w: number; h: number } | null {
    const vis = this.areas.get(areaId);
    const it = vis?.layout.wallItems.find((x) => x.kind === 'painting');
    if (!vis || !it) return null;
    const w = toWallVis(it, vis.id);
    const s = wallSprites(this.art, 'painting', it.variant === 'wide' ? undefined : it.variant, 0, w.seed);
    if (!s) return null;
    const o = wallItemOrigin(w, s.base);
    const b = opaqueBounds(s.base.canvas);
    return { x: o.x + b.x, y: o.y + b.y, w: b.w, h: b.h };
  }

  /** Average luminance of the sign's text area (to pick the text color). */
  signIsDark(vis: AreaVis): boolean {
    const s = vis.sign ? wallSprites(this.art, 'sign', vis.sign.variant, 0, vis.sign.seed) : null;
    if (!s) return false;
    const c = s.base.canvas as HTMLCanvasElement & { __dark?: boolean };
    if (c.__dark !== undefined) return c.__dark;
    let dark = false;
    try {
      const r = s.base.rects?.sign ?? { x: 2, y: 2, w: c.width - 4, h: c.height - 4 };
      const d = c.getContext('2d')!.getImageData(r.x, r.y, Math.max(1, r.w), Math.max(1, r.h)).data;
      let sum = 0;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 128) continue;
        sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        n++;
      }
      dark = n > 0 && sum / n < 120;
    } catch {
      dark = false;
    }
    c.__dark = dark;
    return dark;
  }

  // =================================================================== entities

  private furnState(f: FurnVis, now: number): number {
    if (f.kind === 'coffee_machine') return (this.sim.machineUntil.get(f.id) ?? 0) > now ? 1 : 0;
    if (f.kind === 'toilet_stall') return this.sim.stallBusy.has(f.id) ? 1 : 0;
    return 0;
  }

  private furnBakes = new WeakMap<AreaVis, FurnBake>();

  /**
   * A finished room's furniture in one canvas, in depth order (rebuilt when the room, the theme or the art changes).
   * A room has a hundred-odd pieces that never move: one drawImage instead of one per piece, every frame.
   */
  private furnBake(vis: AreaVis): FurnBake {
    const theme = areaTheme(this.theme, vis.room);
    const key = `${this.assetsVersion}|${theme}`;
    const hit = this.furnBakes.get(vis);
    if (hit && hit.key === key) return hit;
    const items: BakedFurn[] = [];
    const live: FurnVis[] = [];
    for (const f of vis.furniture) {
      if (LIVE_FURNITURE.has(f.kind)) {
        live.push(f);
        continue;
      }
      const fs = furnitureSprites(this.art, f, 0);
      if (!fs) continue;
      const base = seasonalFurniture(theme, f.kind, vis.layout, f.seed) ?? fs.base;
      const at = (sp: { canvas: HTMLCanvasElement; ax: number; ay: number }, k: K, y: number): BakedFurn => {
        const x0 = Math.round(f.ax - sp.ax);
        const y0 = Math.round(f.ay - sp.ay);
        return { f, k, y, sprite: sp.canvas, x0, y0, x1: x0 + sp.canvas.width, y1: y0 + sp.canvas.height };
      };
      if (base) {
        const it = at(base, K.FurnBase, f.ay);
        const r = f.kind === 'desk' ? base.rects?.screen : undefined;
        if (r) it.screen = { x: it.x0 + r.x, y: it.y0 + r.y, w: r.w, h: r.h };
        items.push(it);
      }
      if (fs.front) items.push(at(fs.front, K.FurnFront, f.ay + 0.5));
    }
    items.sort((a, b) => a.y - b.y || a.k - b.k);
    let canvas: HTMLCanvasElement | null = null;
    let x = 0;
    let y = 0;
    if (items.length) {
      x = Math.min(...items.map((i) => i.x0));
      y = Math.min(...items.map((i) => i.y0));
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.max(...items.map((i) => i.x1)) - x);
      canvas.height = Math.max(1, Math.max(...items.map((i) => i.y1)) - y);
      const c = canvas.getContext('2d')!;
      c.imageSmoothingEnabled = false;
      for (const it of items) c.drawImage(it.sprite, it.x0 - x, it.y0 - y);
    }
    const bake: FurnBake = { key, canvas, x, y, items, live, desks: items.filter((i) => i.screen) };
    this.furnBakes.set(vis, bake);
    return bake;
  }

  /** A baked desk's screen, then whatever stands in front of it drawn again over the screen (a chair back...). */
  private drawDeskScreen(d: BakedFurn, vis: AreaVis, b: FurnBake, now: number): void {
    const r = d.screen!;
    const { ctx } = this;
    this.safe(() => this.art.drawScreen(ctx, r, this.deskScreen(d.f, vis), now, d.f.seed));
    let clipped = false;
    for (const it of b.items) {
      if (it.y <= d.y || it.x0 >= r.x + r.w || it.x1 <= r.x || it.y0 >= r.y + r.h || it.y1 <= r.y) continue;
      if (!clipped) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(r.x, r.y, r.w, r.h);
        ctx.clip();
        clipped = true;
      }
      ctx.drawImage(it.sprite, it.x0, it.y0);
    }
    if (clipped) ctx.restore();
  }

  private drawFurniture(f: FurnVis, area: AreaVis, scale: number, front: boolean, now: number): void {
    const { ctx } = this;
    const state = this.furnState(f, now);
    const fs = furnitureSprites(this.art, f, state);
    if (!fs) return;
    const s = front ? fs.front : seasonalFurniture(areaTheme(this.theme, area.room), f.kind, area.layout, f.seed) ?? fs.base;
    if (!s) return;
    const dx = Math.round(f.ax - s.ax);
    const dy = Math.round(f.ay - s.ay);
    const scaled = scale !== 1;
    if (scaled) {
      ctx.save();
      ctx.translate(f.ax, f.ay);
      ctx.scale(scale, scale);
      ctx.translate(-f.ax, -f.ay);
    }
    ctx.drawImage(s.canvas, dx, dy);
    if (!front) {
      if (f.kind === 'desk' && s.rects?.screen) {
        const r = s.rects.screen;
        const mode = this.deskScreen(f, area);
        this.safe(() => this.art.drawScreen(ctx, { x: dx + r.x, y: dy + r.y, w: r.w, h: r.h }, mode, now, f.seed));
      } else if (f.kind === 'coffee_machine' && state === 1) {
        this.drawSteam(f.ax, dy + 2, now, f.seed);
      } else if (f.kind === 'arcade' && s.rects?.screen) {
        // arcade duel: both machines show the match
        const seed = this.sim.social.arcadeSeed();
        const r = s.rects.screen;
        if (seed !== null) this.safe(() => this.art.drawScreen(ctx, { x: dx + r.x, y: dy + r.y, w: r.w, h: r.h }, 'game', now, seed));
      }
    }
    if (scaled) ctx.restore();
  }

  /** Monitor screen: follows the activity of whoever sits there. */
  deskScreen(f: FurnVis, area: AreaVis): ScreenMode {
    const room = area.room;
    if (room && room.light(this.sim.now) < 0.3) return 'off';
    const owner = f.seatSpot ? this.sim.spots.ownerOf(f.seatSpot) : undefined;
    const ch = owner ? this.sim.chars.get(owner) : undefined;
    if (!ch || ch.leaving) return 'off';
    const seated = ch.atSpot === f.seatSpot;
    if (ch.mode === 'wait') return 'alert';
    if (!seated) return 'idle';
    if (ch.mode === 'work') return screenModeFor(ch.info.activity?.kind);
    // waiting on a shell: terminal with the progress bar moving (the popcorn "movie")
    if (ch.mode === 'shell') return 'progress';
    return 'idle';
  }

  private drawSteam(x: number, y: number, now: number, seed: number): void {
    const { ctx } = this;
    ctx.fillStyle = '#ffffff';
    for (let i = 0; i < 3; i++) {
      const ph = ((now / 900 + i / 3 + (seed % 7) / 7) % 1 + 1) % 1;
      ctx.globalAlpha = 0.75 * (1 - ph);
      const sx = Math.round(x - 1 + Math.sin(ph * 6 + i * 2) * 1.5 + (i - 1));
      const sy = Math.round(y - ph * 9);
      ctx.fillRect(sx, sy, 1, 2);
    }
    ctx.globalAlpha = 1;
  }

  private drawCharacter(ch: Character, now: number, sel: { agent: string | null; hover: string | null }): void {
    const { ctx } = this;
    const head = this.headOf(ch);
    // side lane for walkers (two on the same path don't merge into a two-headed figure)
    const x = Math.round(ch.x + ch.offX);
    const y = Math.round(ch.y + ch.offY);
    ctx.globalAlpha = ch.alpha;
    // rings on the floor (selection, hover, alert)
    if (ch.mode === 'wait') this.drawAlertRing(x, y, now);
    if (sel.agent === ch.id) this.drawRing(x, y, '#7fe3ff', now, true);
    else if (sel.hover === ch.id) this.drawRing(x, y, '#ffffff', now, false);
    if (!ch.seated) {
      const sh = shadowSprite();
      ctx.drawImage(sh.canvas, x - sh.ax, y - sh.ay);
    }
    let sprite: Sprite | null = null;
    const req: CharacterFrameRequest = this.req;
    req.appearance = ch.appearance;
    req.dir = ch.dir;
    req.pose = ch.pose;
    req.held = ch.held;
    req.seated = ch.seated;
    req.costume = seasonalCostume(this.theme, ch.info.seed);
    req.race = roomRace(ch.roomId);
    try {
      sprite = this.charSprite(req, ch.animT);
    } catch {
      sprite = null;
    }
    if (!sprite && (req.pose === 'wait' || req.held === 'popcorn')) {
      // art still without the wait/popcorn pose: seated and still
      req.pose = req.pose === 'wait' ? 'sit' : req.pose;
      req.held = 'none';
      try {
        sprite = this.charSprite(req, ch.animT);
      } catch {
        sprite = null;
      }
    }
    if (sprite) {
      const sx = x - sprite.ax;
      const sy = y - sprite.ay;
      ctx.drawImage(sprite.canvas, sx, sy);
      const b = opaqueBounds(sprite.canvas);
      head.bx = sx + b.x;
      head.by = sy + b.y;
      head.bw = b.w;
      head.bh = b.h;
      head.y = sy + b.y;
    } else {
      head.bx = x - 7;
      head.by = y - 26;
      head.bw = 14;
      head.bh = 26;
      head.y = y - 26;
    }
    ctx.globalAlpha = 1;
    head.x = x;
    head.feetY = y;
    head.visible = true;
    head.depth = ch.depth();
    // icon over the head (drawn after the light)
    let name: IconName | null = ch.mode === 'wait' ? 'alert' : ch.icon;
    const shell = ch.mode === 'shell' && ch.shellSince > 0 && !ch.leaving;
    let badge = 0;
    if (shell && (!name || name === 'zzz')) {
      // hourglass flipping (with "×N" when there is more than one shell)
      name = hourglassIcon(now);
      badge = ch.shellCount;
    }
    if (name) {
      const bounce =
        name === 'alert'
          ? Math.round(Math.abs(Math.sin(now / 180)) * 4)
          : name === 'zzz'
            ? Math.round(Math.sin(now / 500) * 1.5)
            : name === 'hourglass' || name === 'hourglass_flip'
              ? now % HOURGLASS_FLIP_MS < 110 ? 1 : 0
              : Math.round(Math.max(0, 1 - (now - ch.iconAt) / 250) * 4);
      const lift = name === 'storm' ? STORM_LIFT : 0;
      this.pushIcon(x, head.y - 2 - lift, name, bounce, ch.alpha, badge);
      // rain: drops fall from the cloud to the head
      if (name === 'storm' && Math.random() < this.dt * 24) this.particles.rain(x - 3 + Math.floor(Math.random() * 7), head.y - 3 - lift, lift + 1);
    }
    if (shell && ch.shellStage === 'nap' && ch.pose === 'sleep') {
      // dozing: "zzz" floating above and to the right of the hourglass (the "×N" badge sits below)
      this.pushIcon(x + 10, head.y - 13, 'zzz', Math.round(Math.sin(now / 500) * 1.5), ch.alpha, 0);
    }
    // popcorn popping out of the bucket every now and then
    if (shell && ch.pose === 'wait' && ch.held === 'popcorn' && sprite && now >= ch.popcornAt) {
      ch.popcornAt = now + 450 + Math.random() * 1200;
      const px = x - 1 + (POPCORN_DX[ch.dir] ?? 0);
      const py = y - 1 - (POPCORN_DY[ch.dir] ?? 10);
      this.particles.popcorn(px, py);
      if (Math.random() < 0.3) this.particles.popcorn(px, py);
    }
  }

  private pushIcon(x: number, y: number, name: IconName, bounce: number, alpha: number, badge: number): void {
    if (this.iconCount >= 256) return;
    let ic = this.icons[this.iconCount];
    if (!ic) this.icons[this.iconCount] = ic = { x: 0, y: 0, name, bounce: 0, alpha: 1, badge: 0 };
    ic.x = x;
    ic.y = y;
    ic.name = name;
    ic.bounce = bounce;
    ic.alpha = alpha;
    ic.badge = badge;
    this.iconCount++;
  }

  /** Character sprite at the animation frame (tolerates art without the pose: invalid count/duration). */
  private charSprite(req: CharacterFrameRequest, animT: number): Sprite {
    const { art } = this;
    const count = Math.max(1, art.poseFrameCount(req.pose) || 1);
    const dur = Math.max(30, art.poseFrameDuration(req.pose) || 500);
    req.frame = Math.floor(animT / dur) % count;
    return art.characterSprite(req);
  }

  /**
    * Spider web in the corner of a character who has been waiting on a shell for more than 10 min (integer scale:
    * 1x, then 2x at 20 min). When dozing, they get covered: one web on each side. The web goes to the
    * side without a neighbor; with neighbors on both sides, it covers more of the character itself (it doesn't spill onto the
    * desk next door).
   */
  private drawCobwebs(now: number): void {
    // visit: no time came from the world, so no web
    if (this.sim.visit) return;
    const { ctx } = this;
    for (const ch of this.sim.chars.values()) {
      if (ch.mode !== 'shell' || !ch.shellSince || ch.leaving || !ch.seated || ch.atSpot !== ch.homeSpot) continue;
      const scale = cobwebScale(now - ch.shellSince);
      if (!scale) continue;
      const head = this.heads.get(ch.id);
      if (!head || !head.visible) continue;
      const web = this.icon('cobweb');
      if (!web) return;
      let left = (ch.info.seed & 1) === 0;
      const busyL = this.neighborAt(head, -1);
      const busyR = this.neighborAt(head, 1);
      if (left ? busyL && !busyR : busyR && !busyL) left = !left;
      ctx.globalAlpha = ch.alpha;
      this.drawWeb(web, head, left, scale, left ? busyL : busyR);
      if (ch.shellStage === 'nap') this.drawWeb(web, head, !left, 1, left ? busyR : busyL);
    }
    ctx.globalAlpha = 1;
  }

  /** Is someone visible right beside them (same row, up to ~2 desks) on side `side` (-1 left, 1 right)? */
  private neighborAt(head: HeadInfo, side: -1 | 1): boolean {
    for (const h of this.heads.values()) {
      if (h === head || !h.visible || Math.abs(h.feetY - head.feetY) > 10) continue;
      const dx = (h.x - head.x) * side;
      if (dx > 0 && dx < 2.2 * TILE) return true;
    }
    return false;
  }

  /**
    * A web stuck to the shoulder (the web's corner, at the top, sticks out of the body; mirrored on the right
    * side). With a neighbor on that side, at most WEB_MAX_OUT px outside: the rest covers the character.
   */
  private drawWeb(web: Sprite, head: HeadInfo, left: boolean, scale: number, crowded: boolean): void {
    const { ctx } = this;
    const w = web.canvas.width * scale;
    const h = web.canvas.height * scale;
    const out = crowded ? Math.min(w - 3 * scale, WEB_MAX_OUT) : w - 3 * scale;
    const y = Math.round(head.by + 2);
    if (left) {
      ctx.drawImage(web.canvas, Math.round(head.bx - out), y, w, h);
      return;
    }
    const x = Math.round(head.bx + head.bw + out - w);
    ctx.save();
    ctx.translate(x + w, y);
    ctx.scale(-1, 1);
    ctx.drawImage(web.canvas, 0, 0, w, h);
    ctx.restore();
  }

  /**
    * Effects requested by the simulation: confetti (shell finished) over whoever celebrates, coins flying from
    * whoever lost the bet to whoever won, and the sparkle of whoever tidied up at the mirror.
   */
  private drainEffects(now: number): void {
    const fx = this.sim.effects;
    for (let i = 0; i < fx.length; i++) {
      const e = fx[i];
      const head = this.heads.get(e.charId);
      if (!head || !head.visible || now - e.at > 1500) continue;
      if (e.kind === 'confetti') this.particles.confetti(head.x, head.y - 4);
      else if (e.kind === 'sparkle') this.particles.sparkle(head.x, head.y + 4);
      else if (e.kind === 'coins') {
        const to = this.heads.get(e.toId);
        if (to && to.visible) this.particles.coins(head.x, head.y + 2, to.x, to.y + 2);
      }
    }
    fx.length = 0;
  }

  private reflectReq: CharacterFrameRequest = {
    appearance: undefined as unknown as CharacterFrameRequest['appearance'],
    dir: 'down',
    pose: 'stand',
    frame: 0,
    held: 'none',
    seated: false,
  };

  /**
    * Reflection in the restroom mirror: whoever stands in front of the sink, facing the mirror, appears
    * front-facing in the glass (face centered, semi-transparent, with the glass's bluish veil on top).
   */
  private drawReflection(w: WallVis, gx: number, gy: number, gw: number, gh: number): void {
    const { ctx } = this;
    for (const ch of this.sim.chars.values()) {
      if (ch.inside || ch.alpha < 0.5 || ch.dir !== 'up' || ch.seated) continue;
      if (Math.abs(ch.x - w.cx) > 5) continue;
      const dy = ch.y - w.baseY;
      if (dy < 14 || dy > 30) continue;
      const req = this.reflectReq;
      req.appearance = ch.appearance;
      req.pose = ch.pose === 'groom' ? 'groom' : 'stand';
      req.held = ch.pose === 'groom' ? ch.held : 'none';
      req.seated = false;
      req.costume = seasonalCostume(this.theme, ch.info.seed);
      req.race = roomRace(ch.roomId);
      let s: Sprite;
      try {
        s = this.charSprite(req, ch.animT);
      } catch {
        return;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(gx, gy, gw, gh);
      ctx.clip();
      ctx.globalAlpha = 0.8 * ch.alpha;
      ctx.drawImage(s.canvas, Math.round(gx + gw / 2 - s.ax), Math.round(gy - 6));
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = '#cfe6f2';
      ctx.fillRect(gx, gy, gw, gh);
      ctx.restore();
      return;
    }
  }

  private req: CharacterFrameRequest = {
    appearance: undefined as unknown as CharacterFrameRequest['appearance'],
    dir: 'down',
    pose: 'stand',
    frame: 0,
    held: 'none',
    seated: false,
  };

  private drawRing(x: number, y: number, color: string, now: number, pulse: boolean): void {
    const { ctx } = this;
    const k = pulse ? 1 + Math.sin(now / 220) * 0.08 : 1;
    ctx.save();
    ctx.globalAlpha *= pulse ? 0.95 : 0.6;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.ellipse(x, y, 8 * k, 3.5 * k, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawAlertRing(x: number, y: number, now: number): void {
    const { ctx } = this;
    const ph = (now % 1100) / 1100;
    ctx.save();
    ctx.strokeStyle = '#ffb11f';
    ctx.lineWidth = 1.5;
    ctx.globalAlpha *= 0.9 * (1 - ph);
    ctx.beginPath();
    ctx.ellipse(x, y, 6 + ph * 12, 2.5 + ph * 5, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawProp(prop: ExteriorProp, alpha: number): void {
    if (prop.kind === 'paving') {
      const c = this.pavingCanvas(prop);
      if (alpha < 1) this.ctx.globalAlpha = alpha;
      this.ctx.drawImage(c, prop.x, prop.y);
      this.ctx.globalAlpha = 1;
      return;
    }
    const s = propSprite(prop);
    if (alpha < 1) this.ctx.globalAlpha = alpha;
    this.ctx.drawImage(s.canvas, Math.round(prop.x - s.ax), Math.round(prop.y - s.ay));
    this.ctx.globalAlpha = 1;
  }

  private pavings = new Map<string, HTMLCanvasElement>();
  /** Baked outdoor props by PROP_CELL cell (key gx*65536+gy), for occluders(). */
  private propGrid = new Map<number, BakedProp[]>();
  private propStamp = 0;
  /** The halls' ring walls of the current building (made in buildBase). */
  private rings: RingSprite[] = [];

  /** Sidewalk stretch (2x2 tiles) with the same pattern as the neighboring sidewalk (world coordinates). */
  private pavingCanvas(prop: ExteriorProp): HTMLCanvasElement {
    const key = `${prop.x},${prop.y}`;
    let c = this.pavings.get(key);
    if (c) return c;
    c = document.createElement('canvas');
    c.width = 2 * TILE;
    c.height = 2 * TILE;
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.translate(-prop.x, -prop.y);
    this.safe(() => this.art.drawFloor(ctx, 'sidewalk', prop.x, prop.y, 2 * TILE, 2 * TILE, { seed: prop.seed }));
    this.pavings.set(key, c);
    return c;
  }

  private drawCar(car: Car): void {
    const s = carSprite(car.variant, car.dir < 0);
    this.ctx.drawImage(s.canvas, Math.round(car.x - s.ax), Math.round(car.y - s.ay));
  }

  private updateCars(now: number, dt: number): void {
    const b = this.exterior.bounds;
    const x0 = b.x * TILE - 40;
    const x1 = (b.x + b.w) * TILE + 40;
    if (now >= this.nextCarAt) {
      this.nextCarAt = now + 4000 + Math.random() * 9000;
      const lane = this.exterior.lanes[Math.floor(Math.random() * this.exterior.lanes.length)];
      if (lane) this.cars.push({ x: lane.dir > 0 ? x0 : x1, y: lane.y, dir: lane.dir, speed: 38 + Math.random() * 30, variant: Math.floor(Math.random() * 6) });
    }
    for (const c of this.cars) c.x += c.dir * c.speed * Math.min(dt, 0.1);
    if (this.cars.length) this.cars = this.cars.filter((c) => c.x >= x0 - 10 && c.x <= x1 + 10);
  }

  private drawPingPong(now: number): void {
    const { ctx } = this;
    for (const g of this.sim.social.gatherings) {
      if (g.kind !== 'pingpong' || g.phase !== 'run') continue;
      let a: Character | undefined;
      let b: Character | undefined;
      for (const m of g.members) {
        if (m.role !== 'player' || m.left) continue;
        if (!a) a = this.sim.chars.get(m.id);
        else b = this.sim.chars.get(m.id);
      }
      if (!a || !b) continue;
      const left = a.x < b.x ? a : b;
      const right = a.x < b.x ? b : a;
      const period = 1100;
      const ph = ((now - g.startAt) % (period * 2)) / period;
      const u = ph < 1 ? ph : 2 - ph;
      const x = left.x + 9 + (right.x - left.x - 18) * u;
      const baseY = (left.y + right.y) / 2 - 9;
      const arc = Math.sin(Math.PI * ((u * 2) % 1)) * 6;
      ctx.fillStyle = 'rgba(30,40,60,0.35)';
      ctx.fillRect(Math.round(x) - 1, Math.round(baseY) + 1, 2, 1);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.round(x) - 1, Math.round(baseY - arc) - 1, 2, 2);
    }
  }

  private icon(name: IconName): Sprite | null {
    try {
      const s = this.art.iconSprite(name);
      if (s && s.canvas.width > 0) return s;
    } catch {
      // art still without this icon
    }
    return fallbackIcon(name);
  }

  // =================================================================== light

  /**
    * Light: the day/night cycle map (exterior, interiors and halos; nothing by day), the shadow of rooms
    * with the light off (and the on/off transition) and the glows on top.
   */
  private drawLighting(now: number, vx0: number, vy0: number, vx1: number, vy1: number): void {
    const { ctx } = this;
    const view = { x0: vx0, y0: vy0, x1: vx1, y1: vy1 };
    this.lighting.drawAmbient(ctx, this, view, now, this.dt);
    const n = this.night;
    // rooms with the light off (and the on/off transition)
    for (const vis of this.areas.values()) {
      const room = vis.room;
      if (!room || !vis.layout.shade) continue;
      const light = room.light(now);
      const strength = (room.phase === 'building' ? 0.5 : 0.74) + 0.1 * n;
      // during assembly/disassembly, the darkness follows the visible floor (the courtyard doesn't darken)
      const cover = room.phase === 'building' || room.phase === 'dismantling' ? buildAnim(room.phase, room.progress(now)).floor : 1;
      const dark = (1 - light) * strength * cover;
      if (dark <= 0.01) continue;
      const s = vis.layout.shade;
      ctx.fillStyle = `rgba(8,12,36,${dark})`;
      ctx.fillRect(s.x, s.y, s.w, s.h);
    }
    this.lighting.drawGlows(ctx, this, view, now);
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      // incomplete art (stub) must not bring down the world
    }
  }


}
