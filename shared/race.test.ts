import { describe, expect, it } from 'vitest';
import { hash32 } from './hash';
import { balancedRace, naturalRace, raceOfRoom, raceOfSeed, RACES, rememberRoomSeeds, seedForRace, themeIndexOfSeed } from './race';

describe('room races', () => {
  it('seedForRace lands on the asked race and keeps the hash when it already matches', () => {
    for (const id of ['a', 'web', 'habblaud', 'x/y', 'zzz-123']) {
      for (const race of RACES) {
        const seed = seedForRace(id, race);
        expect(raceOfSeed(seed)).toBe(race);
        expect(seed).toBeGreaterThanOrEqual(0);
        expect(seed).toBeLessThanOrEqual(0xffffffff);
        // which of the race's three themes is still the hash's
        expect(Math.floor(themeIndexOfSeed(seed) / 4)).toBe(Math.floor(themeIndexOfSeed(hash32(id)) / 4));
      }
      expect(seedForRace(id, naturalRace(id))).toBe(hash32(id));
    }
  });

  it('balancedRace keeps the own race unless that camp is fuller than the emptiest', () => {
    expect(balancedRace('r', {}, 'orc')).toBe('orc');
    expect(balancedRace('r', { orc: 1, elf: 1, human: 1, undead: 1 }, 'orc')).toBe('orc');
    expect(balancedRace('r', { orc: 2, elf: 1, human: 1, undead: 2 }, 'orc')).toBe('human');
    expect(balancedRace('r', { orc: 1, elf: 1, human: 0, undead: 1 }, 'orc')).toBe('human');
  });

  it('any run of new rooms fills the four camps evenly', () => {
    const counts: Record<string, number> = { human: 0, elf: 0, orc: 0, undead: 0 };
    for (let i = 0; i < 12; i++) counts[balancedRace(`project-${i}`, counts)]++;
    expect(Object.values(counts)).toEqual([3, 3, 3, 3]);
  });

  it('raceOfRoom follows the seeds of the latest snapshot', () => {
    const id = 'some-project';
    const other = RACES.find((r) => r !== naturalRace(id))!;
    rememberRoomSeeds([{ id, seed: seedForRace(id, other) }]);
    expect(raceOfRoom(id)).toBe(other);
    rememberRoomSeeds([]);
    expect(raceOfRoom(id)).toBe(naturalRace(id));
  });
});
