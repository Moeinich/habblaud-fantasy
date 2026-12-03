// Races of the camp (pure, no DOM or Node). Every project room belongs to one race, picked from the room seed
// (`RoomInfo.seed` = hash32(room id)), and the room is flavored for it: orc rooms are Horde (palisade logs, hide,
// iron, blood red), human rooms are Alliance (cut stone, half-timber, royal blue and gold) and elf rooms are
// night-elf groves (living moonwood, moss, silver and violet, moonlight teal), and undead rooms are Forsaken crypts
// (cold slate, iron, bone, sickly green and violet), whose people are skeletons. The agents of a room are drawn as
// that race and get a name in its style, so the room and its people always match.
import { hash32 } from './hash';

export type Race = 'human' | 'elf' | 'orc' | 'undead';

export const RACES: readonly Race[] = ['human', 'elf', 'orc', 'undead'];

/**
 * Number of room themes (client/src/art/theme.ts). Theme `i` belongs to `RACES[i % 4]`, so there are three themes
 * per race. Fixed seeds used by shared areas rely on this: the Great Hall floor uses seed 110 (110 % 12 = 2, orc).
 */
export const ROOM_THEME_COUNT = 12;

/** Theme index for a room seed (0..ROOM_THEME_COUNT-1). */
export function themeIndexOfSeed(seed: number): number {
  const n = ROOM_THEME_COUNT;
  return ((Math.floor(seed) % n) + n) % n;
}

/** Race of the room theme picked for `seed`. */
export function raceOfSeed(seed: number): Race {
  return RACES[themeIndexOfSeed(seed) % RACES.length];
}

/**
 * Seeds of the rooms in the latest snapshot (client only: the store fills it on every snapshot). The server balances
 * the camps by giving a room a seed of another race than its id's hash, so the id alone isn't enough.
 */
const knownSeeds = new Map<string, number>();

/** Remembers the room seeds of a snapshot, so `raceOfRoom` answers with the race the server gave each room. */
export function rememberRoomSeeds(rooms: readonly { id: string; seed: number }[]): void {
  knownSeeds.clear();
  for (const r of rooms) knownSeeds.set(r.id, r.seed);
}

/** Race of a room by its id: the seed of the latest snapshot, or else the id's own hash (`hash32(id)`). */
export function raceOfRoom(roomId: string): Race {
  return raceOfSeed(knownSeeds.get(roomId) ?? hash32(roomId));
}

/** Race a room id gets by itself, before any balancing. */
export function naturalRace(roomId: string): Race {
  return raceOfSeed(hash32(roomId));
}

/**
 * Race for a new room so the four camps fill evenly: the room's own race (`preferred`, by default its id's) while
 * that camp has no more rooms than the emptiest one, otherwise the emptiest camp (ties go round from the preferred
 * race, so the pick still depends on the id).
 */
export function balancedRace(roomId: string, counts: Readonly<Partial<Record<Race, number>>>, preferred: Race = naturalRace(roomId)): Race {
  const n = (r: Race) => counts[r] ?? 0;
  const least = Math.min(...RACES.map(n));
  if (n(preferred) <= least) return preferred;
  const start = RACES.indexOf(preferred);
  for (let i = 1; i < RACES.length; i++) {
    const r = RACES[(start + i) % RACES.length];
    if (n(r) === least) return r;
  }
  return preferred;
}

/**
 * Seed for a room of `race`: the id's hash moved to the nearest theme of that race (which of the race's three themes
 * still comes from the hash), so `raceOfSeed(seedForRace(id, race)) === race`. Unchanged when the hash already is.
 */
export function seedForRace(roomId: string, race: Race): number {
  const h = hash32(roomId);
  const theme = themeIndexOfSeed(h);
  const want = RACES.indexOf(race);
  const delta = (want - (theme % RACES.length) + RACES.length) % RACES.length;
  if (!delta) return h;
  // stay within 0..ROOM_THEME_COUNT-1 for the theme, keeping which of the race's themes (theme div 4) the hash picked
  const nextTheme = Math.floor(theme / RACES.length) * RACES.length + want;
  const seed = h - theme + nextTheme;
  // (the top of the 32-bit range isn't a whole number of 12s: step back one round instead of wrapping)
  return seed > 0xffffffff ? seed - ROOM_THEME_COUNT : seed;
}
