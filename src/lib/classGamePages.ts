import type { GameDoc } from '../types/phase3';

/** Where an older page starts: right after this game, in the order of the database. */
export type GameCursor = { updatedAt: NonNullable<GameDoc['updatedAt']>; id: string };

/** Last game of a page: oldest update first, then lowest ID, exactly as Firestore orders them. */
export function pageEnd(games: readonly GameDoc[]): GameCursor | null {
  let end: GameCursor | null = null;
  for (const { id, updatedAt } of games) {
    if (!updatedAt) continue;
    const difference = end
      ? updatedAt.seconds - end.updatedAt.seconds ||
        updatedAt.nanoseconds - end.updatedAt.nanoseconds
      : -1;
    if (!end || difference < 0 || (difference === 0 && id < end.id)) end = { updatedAt, id };
  }
  return end;
}

/**
 * Older games after a live update. A full live list drops its last game whenever another one moves
 * to the top; the dropped ones are kept here, in their latest version.
 */
export function keepPushedOut(
  older: readonly GameDoc[],
  before: readonly GameDoc[],
  now: readonly GameDoc[],
  limit: number
): readonly GameDoc[] {
  if (now.length < limit) return older;
  const live = new Set(now.map((g) => g.id));
  const pushedOut = before.filter((g) => !live.has(g.id));
  return pushedOut.length > 0 ? addOlder(older, pushedOut) : older;
}

/** Adds games to the older ones, each game once, in its latest version. */
export function addOlder(older: readonly GameDoc[], added: readonly GameDoc[]): GameDoc[] {
  const byId = new Map(older.map((g) => [g.id, g]));
  for (const g of added) {
    const known = byId.get(g.id);
    if (!known || g.version >= known.version) byId.set(g.id, g);
  }
  return [...byId.values()];
}

/** Everything to show, each game once, newest first. Cancelled games are left out. */
export function visibleClassGames(
  live: readonly GameDoc[],
  older: readonly GameDoc[]
): GameDoc[] {
  const time = (g: GameDoc) =>
    (g.updatedAt ?? g.createdAt)?.toMillis() ?? Number.MAX_SAFE_INTEGER;
  return addOlder(older, live)
    .filter((g) => g.status !== 'cancelled')
    .sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id));
}
