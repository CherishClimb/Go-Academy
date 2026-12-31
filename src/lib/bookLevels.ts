/**
 * Levels for a whole book. Callers must pass the complete book (`fetchBookPuzzles`), never the
 * filtered list on screen: positions and volumes only mean something for all of its problems.
 */
import type { PuzzleLevel } from '../types/puzzle.ts';
import { extractVolumeKey, suggestLevelsForVolumes } from './sgfAutoSolve.ts';

export interface BookEntry {
  id: string;
  title: string;
  collectionIndex?: number;
}

export type LevelUpdate = { id: string; levels: PuzzleLevel[] };

export const KYU_TO_DAN: readonly PuzzleLevel[] = ['15k-9k', '8k-4k', '8k-4k', '3k-1k', '1d-3d', '4d+'];
export const CLASSICAL_DAN: readonly PuzzleLevel[] = ['3k-1k', '1d-3d', '1d-3d', '4d+'];

/** Order of the printed book: by index, then by the numbers in the title. */
export function inBookOrder<T extends BookEntry>(puzzles: readonly T[]): T[] {
  return [...puzzles].sort((a, b) => {
    const ai = a.collectionIndex ?? Number.MAX_SAFE_INTEGER;
    const bi = b.collectionIndex ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.title.localeCompare(b.title, undefined, { numeric: true });
  });
}

/** Splits the book into equal parts, one per band. */
export function levelsByPosition(
  puzzles: readonly BookEntry[],
  bands: readonly PuzzleLevel[]
): LevelUpdate[] {
  return inBookOrder(puzzles).map((p, idx) => ({
    id: p.id,
    levels: [bands[Math.min(bands.length - 1, Math.floor((idx / puzzles.length) * bands.length))]],
  }));
}

export interface BookVolume {
  key: string;
  count: number;
  /** Suggested level; the teacher can change it before anything is saved. */
  level: PuzzleLevel;
}

/** Volumes named in the titles, in book order, and how many problems name none. */
export function bookVolumes(
  puzzles: readonly BookEntry[],
  bookTitle: string
): { volumes: BookVolume[]; withoutVolume: number } {
  const counts = new Map<string, number>();
  let withoutVolume = 0;
  for (const p of inBookOrder(puzzles)) {
    const key = extractVolumeKey(p.title);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    else withoutVolume += 1;
  }
  const suggested = suggestLevelsForVolumes([...counts.keys()], bookTitle);
  return {
    volumes: [...counts].map(([key, count]) => ({ key, count, level: suggested[key] })),
    withoutVolume,
  };
}

/** Problems whose title names no volume are left out, so they keep their level. */
export function levelsByVolume(
  puzzles: readonly BookEntry[],
  volumes: readonly Pick<BookVolume, 'key' | 'level'>[]
): LevelUpdate[] {
  const levelOf = new Map(volumes.map((v) => [v.key, v.level]));
  return inBookOrder(puzzles).flatMap((p) => {
    const level = levelOf.get(extractVolumeKey(p.title) ?? '');
    return level ? [{ id: p.id, levels: [level] }] : [];
  });
}
