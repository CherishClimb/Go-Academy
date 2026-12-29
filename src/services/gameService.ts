import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
  type Timestamp,
} from 'firebase/firestore';
import { SCALE_CONFIG } from '../config/scaleConfig';
import {
  applyMove,
  createPosition,
  replayMoves,
  type BoardSize,
  type GameMove,
  type StoneColor,
} from '../lib/goEngine';
import {
  defaultKomiFor,
  estimateUnfinishedBoard,
  replayPositionWithCaptures,
  scoreGoPosition,
  type GoRuleset,
  type MonteCarloEstimate,
} from '../lib/goScoring';
import { exportGameToSgf } from '../lib/sgf';
import type {
  GameClockState,
  GameDoc,
  GameScoringState,
  TimeControlConfig,
} from '../types/phase3';
import { checkPayloadSize, classAccess, requireActor, requireDb } from './phase3Access';

const gameRef = (id: string) => doc(requireDb(), 'games', id);

export function resolveTurnStartMs(
  clock: GameClockState | null | undefined,
  updatedAt?: { toMillis: () => number } | null
): number | null {
  if (!clock || clock.lastMoveAtMs === null) return null;
  // Prefer Firestore server timestamp (immune to opponent's local device clock skew)
  return updatedAt ? updatedAt.toMillis() : clock.lastMoveAtMs;
}

/**
 * Computes live remaining clock state after `elapsedSec` seconds for `mover`.
 */
export function computeRemainingClock(
  clock: GameClockState,
  tc: TimeControlConfig,
  mover: StoneColor,
  nowMs: number,
  referenceLastMoveAtMs?: number | null
): {
  mainSec: number;
  periods: number;
  byoYomiLeftSec: number;
  expired: boolean;
} {
  const prevMain = mover === 'B' ? clock.blackMainSec : clock.whiteMainSec;
  const prevPeriods = mover === 'B' ? clock.blackPeriods : clock.whitePeriods;
  const startMs =
    referenceLastMoveAtMs !== undefined ? referenceLastMoveAtMs : clock.lastMoveAtMs;
  const elapsed =
    startMs !== null
      ? Math.max(0, (nowMs - startMs) / 1000)
      : 0;

  if (prevMain > elapsed) {
    return {
      mainSec: Math.max(0, Math.ceil(prevMain - elapsed)),
      periods: prevPeriods,
      byoYomiLeftSec: tc.byoYomiSec,
      expired: false,
    };
  }

  // Main time exhausted -> consume byo-yomi periods
  const overtime = elapsed - prevMain;
  if (tc.byoYomiSec <= 0 || tc.byoYomiPeriods <= 0) {
    return { mainSec: 0, periods: 0, byoYomiLeftSec: 0, expired: overtime > 0 };
  }
  const periodsUsed = Math.floor(overtime / tc.byoYomiSec);
  const periodsLeft = prevPeriods - periodsUsed;
  if (periodsLeft <= 0) {
    return { mainSec: 0, periods: 0, byoYomiLeftSec: 0, expired: true };
  }
  const remInPeriod = Math.max(
    0,
    Math.ceil(tc.byoYomiSec - (overtime % tc.byoYomiSec))
  );
  return {
    mainSec: 0,
    periods: periodsLeft,
    byoYomiLeftSec: remInPeriod,
    expired: false,
  };
}

function advanceClockOnMove(
  clock: GameClockState | null | undefined,
  tc: TimeControlConfig | null | undefined,
  mover: StoneColor,
  nowMs: number,
  moveCount: number,
  updatedAt?: { toMillis: () => number } | null
): { nextClock: GameClockState | null; expired: boolean } {
  if (!clock || !tc) return { nextClock: clock ?? null, expired: false };
  // Give both players a grace period on their very first move (moves 0 & 1):
  // clock starts ticking cleanly once both players have seated and played.
  if (moveCount < 2 || clock.lastMoveAtMs === null) {
    return {
      nextClock: {
        ...clock,
        lastMoveAtMs: moveCount >= 1 ? nowMs : null,
      },
      expired: false,
    };
  }
  const refStartMs = resolveTurnStartMs(clock, updatedAt);
  const rem = computeRemainingClock(clock, tc, mover, nowMs, refStartMs);
  const nextClock: GameClockState =
    mover === 'B'
      ? {
          ...clock,
          blackMainSec: rem.mainSec,
          blackPeriods: rem.periods,
          lastMoveAtMs: nowMs,
        }
      : {
          ...clock,
          whiteMainSec: rem.mainSec,
          whitePeriods: rem.periods,
          lastMoveAtMs: nowMs,
        };
  return { nextClock, expired: rem.expired };
}

function computeScoringStateForGame(
  game: Pick<GameDoc, 'boardSize' | 'moves' | 'handicap' | 'ruleset' | 'komi'>,
  deadStones: readonly string[],
  useEstimate: boolean,
  blackAgreed: boolean,
  whiteAgreed: boolean,
  disputeRequested = false,
  precomputedEstimate?: MonteCarloEstimate,
  precisionApplied = false
): GameScoringState {
  const replayed = replayPositionWithCaptures(
    game.boardSize,
    game.moves,
    game.handicap
  );
  const score = scoreGoPosition({
    board: replayed.board,
    toPlay: replayed.toPlay,
    ruleset: game.ruleset ?? 'chinese',
    komi: game.komi,
    deadStones,
    capturedByBlack: replayed.blackCaptures,
    capturedByWhite: replayed.whiteCaptures,
    useEstimate,
    precomputedEstimate,
  });
  return {
    deadStones: score.deadStones,
    blackAgreed,
    whiteAgreed,
    useEstimate,
    precisionApplied,
    disputeRequested,
    blackTotal: score.blackTotal,
    whiteTotal: score.whiteTotal,
    resultPreview: score.resultText,
  };
}

/**
 * Defensive document normalizer so legacy games (missing version/moves/ruleset/captureTarget)
 * and future schema versions always map cleanly without runtime crashes (Codex P1-10 & Scale Foundation).
 */
export function mapGameDoc(id: string, raw: Record<string, unknown>): GameDoc {
  const boardSize: BoardSize =
    raw.boardSize === 9 || raw.boardSize === 13 || raw.boardSize === 19
      ? raw.boardSize
      : 19;
  const rawTarget = raw.captureTarget;
  const captureTarget =
    typeof rawTarget === 'number' &&
    Number.isInteger(rawTarget) &&
    rawTarget >= 1 &&
    rawTarget <= 20
      ? rawTarget
      : null;

  return {
    ...(raw as unknown as GameDoc),
    id,
    boardSize,
    ruleset: raw.ruleset === 'japanese' ? 'japanese' : 'chinese',
    captureTarget,
    handicap: typeof raw.handicap === 'number' ? raw.handicap : 0,
    komi: typeof raw.komi === 'number' ? raw.komi : 6.5,
    moves: Array.isArray(raw.moves) ? (raw.moves as GameMove[]) : [],
    consecutivePasses:
      typeof raw.consecutivePasses === 'number' ? raw.consecutivePasses : 0,
    toPlay: raw.toPlay === 'W' ? 'W' : 'B',
    version: typeof raw.version === 'number' && raw.version > 0 ? raw.version : 1,
  };
}

function normalizeCaptureTarget(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const n = Math.floor(raw);
  if (n < 1 || n > 20) return null;
  return n;
}

export function subscribeToClassGames(
  classId: string,
  onData: (games: GameDoc[]) => void,
  onError: (error: Error) => void,
  maxGames = SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT
) {
  // Preserve unchanged GameDoc references across snapshots so moves in one game never re-render sibling mini-boards (Codex Hot Spot #2).
  // Uses bounded `orderBy('updatedAt', 'desc'), limit(maxGames)` with automatic fallback if the composite index is still building.
  const docCache = new Map<string, { sig: string; doc: GameDoc }>();
  let fallbackUnsub: (() => void) | null = null;

  const handleSnapshot = (
    docs: Array<{ id: string; data: () => Record<string, unknown> }>
  ) => {
    const seen = new Set<string>();
    const games = docs.map((snap) => {
      const raw = snap.data();
      const updatedMs =
        typeof (raw.updatedAt as { toMillis?: () => number } | null)?.toMillis ===
        'function'
          ? (raw.updatedAt as { toMillis: () => number }).toMillis()
          : 0;
      const movesLen = Array.isArray(raw.moves) ? raw.moves.length : 0;
      const sig = `${raw.version ?? 0}|${raw.status ?? ''}|${movesLen}|${raw.result ?? ''}|${raw.endRequestedBy ?? ''}|${raw.reviewRequested ? 1 : 0}|${updatedMs}`;
      seen.add(snap.id);
      const cached = docCache.get(snap.id);
      if (cached && cached.sig === sig) {
        return cached.doc;
      }
      const nextDoc = mapGameDoc(snap.id, raw);
      docCache.set(snap.id, { sig, doc: nextDoc });
      return nextDoc;
    });
    for (const id of docCache.keys()) {
      if (!seen.has(id)) docCache.delete(id);
    }
    games.sort((a, b) => {
      const aMs = (a.updatedAt ?? a.createdAt)?.toMillis() ?? Number.MAX_SAFE_INTEGER;
      const bMs = (b.updatedAt ?? b.createdAt)?.toMillis() ?? Number.MAX_SAFE_INTEGER;
      return bMs - aMs || a.id.localeCompare(b.id);
    });
    onData(games);
  };

  const indexedQuery = query(
    collection(requireDb(), 'games'),
    where('classId', '==', classId),
    orderBy('updatedAt', 'desc'),
    limit(maxGames)
  );

  const primaryUnsub = onSnapshot(
    indexedQuery,
    (snapshot) => handleSnapshot(snapshot.docs),
    (err) => {
      if (err.message.toLowerCase().includes('index') && !fallbackUnsub) {
        fallbackUnsub = onSnapshot(
          query(collection(requireDb(), 'games'), where('classId', '==', classId)),
          (snapshot) => handleSnapshot(snapshot.docs),
          onError
        );
        return;
      }
      onError(err);
    }
  );

  return () => {
    primaryUnsub();
    if (fallbackUnsub) fallbackUnsub();
  };
}

/**
 * On-demand cursor pagination for archived class games older than the live 60-game window.
 * Uses the deployed `(classId, updatedAt DESC)` composite index.
 */
export async function fetchOlderClassGames(
  classId: string,
  beforeUpdatedAt: Timestamp,
  pageSize = SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT
): Promise<GameDoc[]> {
  const snap = await getDocs(
    query(
      collection(requireDb(), 'games'),
      where('classId', '==', classId),
      orderBy('updatedAt', 'desc'),
      startAfter(beforeUpdatedAt),
      limit(pageSize)
    )
  );
  return snap.docs.map((d) =>
    mapGameDoc(d.id, d.data() as Record<string, unknown>)
  );
}

export function subscribeToGame(
  gameId: string,
  onData: (game: GameDoc | null) => void,
  onError: (error: Error) => void
) {
  return onSnapshot(
    gameRef(gameId),
    (snap) =>
      onData(
        snap.exists()
          ? mapGameDoc(snap.id, snap.data() as Record<string, unknown>)
          : null
      ),
    onError
  );
}

export async function createOpenGame(input: {
  classId: string;
  boardSize: BoardSize;
  ruleset?: GoRuleset;
  captureTarget?: number | null;
  handicap: number;
  komi?: number;
  timeControl?: TimeControlConfig | null;
  creatorUid: string;
  creatorName: string;
}): Promise<string> {
  requireActor(input.creatorUid);
  const captureTarget = normalizeCaptureTarget(input.captureTarget);
  const boardSize: BoardSize = captureTarget ? 9 : input.boardSize;
  const handicap = captureTarget ? 0 : input.handicap;
  const ruleset: GoRuleset = input.ruleset ?? 'chinese';
  const komi = captureTarget
    ? 0
    : input.komi ?? defaultKomiFor(ruleset, handicap);
  const initial = createPosition(boardSize, handicap);
  if (!input.creatorName.trim()) throw new Error('Creator name is required.');
  const tc = input.timeControl ?? null;
  const clock: GameClockState | null = tc
    ? {
        blackMainSec: tc.mainSec,
        whiteMainSec: tc.mainSec,
        blackPeriods: tc.byoYomiPeriods,
        whitePeriods: tc.byoYomiPeriods,
        lastMoveAtMs: null,
      }
    : null;

  const ref = doc(collection(requireDb(), 'games'));
  await runTransaction(requireDb(), async (transaction) => {
    await classAccess(transaction, input.classId, input.creatorUid);
    const game: GameDoc = {
      id: ref.id,
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      classId: input.classId,
      boardSize,
      ruleset,
      ...(captureTarget ? { captureTarget } : {}),
      handicap,
      komi,
      timeControl: tc,
      clock,
      scoring: null,
      status: 'open',
      sessionType: 'after_class',
      scheduledTime: null,
      pairedByTeacher: false,
      blackUid: input.creatorUid,
      blackName: input.creatorName.trim(),
      whiteUid: null,
      whiteName: null,
      toPlay: initial.toPlay,
      moves: [],
      consecutivePasses: 0,
      endRequestedBy: null,
      result: null,
      sgf: null,
      reviewRequested: false,
      reviewedAt: null,
      version: 1,
      createdAt: null,
      updatedAt: null,
      finishedAt: null,
    };
    checkPayloadSize(game);
    transaction.set(ref, {
      ...game,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return ref.id;
}

/**
 * Teacher creates a pre-paired class match with a unified routine time (scheduledTime).
 * Either paired student (or the teacher) can update scheduledTime or click Start when ready.
 */
export async function createScheduledGame(input: {
  classId: string;
  actorUid: string;
  blackUid: string;
  blackName: string;
  whiteUid: string;
  whiteName: string;
  boardSize: BoardSize;
  ruleset?: GoRuleset;
  captureTarget?: number | null;
  handicap: number;
  komi?: number;
  timeControl?: TimeControlConfig | null;
  scheduledTime?: string | null;
}): Promise<string> {
  requireActor(input.actorUid);
  if (!input.blackUid || !input.whiteUid || input.blackUid === input.whiteUid) {
    throw new Error('Two distinct players are required.');
  }
  if (!input.blackName.trim() || !input.whiteName.trim()) {
    throw new Error('Both player names are required.');
  }
  const captureTarget = normalizeCaptureTarget(input.captureTarget);
  const boardSize: BoardSize = captureTarget ? 9 : input.boardSize;
  const handicap = captureTarget ? 0 : input.handicap;
  const ruleset: GoRuleset = input.ruleset ?? 'chinese';
  const komi = captureTarget
    ? 0
    : input.komi ?? defaultKomiFor(ruleset, handicap);
  const initial = createPosition(boardSize, handicap);
  const tc = input.timeControl ?? null;
  const clock: GameClockState | null = tc
    ? {
        blackMainSec: tc.mainSec,
        whiteMainSec: tc.mainSec,
        blackPeriods: tc.byoYomiPeriods,
        whitePeriods: tc.byoYomiPeriods,
        lastMoveAtMs: null,
      }
    : null;

  const ref = doc(collection(requireDb(), 'games'));
  await runTransaction(requireDb(), async (transaction) => {
    const access = await classAccess(transaction, input.classId, input.actorUid);
    if (!access.teacher) {
      throw new Error('Class teacher or admin required to publish pairings.');
    }
    const game: GameDoc = {
      id: ref.id,
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      classId: input.classId,
      boardSize,
      ruleset,
      ...(captureTarget ? { captureTarget } : {}),
      handicap,
      komi,
      timeControl: tc,
      clock,
      scoring: null,
      status: 'scheduled',
      sessionType: 'after_class',
      scheduledTime: input.scheduledTime?.trim() || null,
      pairedByTeacher: true,
      blackUid: input.blackUid,
      blackName: input.blackName.trim(),
      whiteUid: input.whiteUid,
      whiteName: input.whiteName.trim(),
      toPlay: initial.toPlay,
      moves: [],
      consecutivePasses: 0,
      endRequestedBy: null,
      result: null,
      sgf: null,
      reviewRequested: false,
      reviewedAt: null,
      version: 1,
      createdAt: null,
      updatedAt: null,
      finishedAt: null,
    };
    checkPayloadSize(game);
    transaction.set(ref, {
      ...game,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return ref.id;
}

/**
 * Teacher starts a live in-class match directly in 'active' status so paired students
 * immediately play inside the Live Classroom while the teacher watches every board live.
 */
export async function createInClassGame(input: {
  classId: string;
  actorUid: string;
  blackUid: string;
  blackName: string;
  whiteUid: string;
  whiteName: string;
  boardSize: BoardSize;
  ruleset?: GoRuleset;
  captureTarget?: number | null;
  handicap: number;
  komi?: number;
  timeControl?: TimeControlConfig | null;
}): Promise<string> {
  requireActor(input.actorUid);
  if (!input.blackUid || !input.whiteUid || input.blackUid === input.whiteUid) {
    throw new Error('Two distinct players are required.');
  }
  if (!input.blackName.trim() || !input.whiteName.trim()) {
    throw new Error('Both player names are required.');
  }
  const captureTarget = normalizeCaptureTarget(input.captureTarget);
  const boardSize: BoardSize = captureTarget ? 9 : input.boardSize;
  const handicap = captureTarget ? 0 : input.handicap;
  const ruleset: GoRuleset = input.ruleset ?? 'chinese';
  const komi = captureTarget
    ? 0
    : input.komi ?? defaultKomiFor(ruleset, handicap);
  const initial = createPosition(boardSize, handicap);
  const tc = input.timeControl ?? null;
  const clock: GameClockState | null = tc
    ? {
        blackMainSec: tc.mainSec,
        whiteMainSec: tc.mainSec,
        blackPeriods: tc.byoYomiPeriods,
        whitePeriods: tc.byoYomiPeriods,
        lastMoveAtMs: null,
      }
    : null;

  const ref = doc(collection(requireDb(), 'games'));
  await runTransaction(requireDb(), async (transaction) => {
    const access = await classAccess(transaction, input.classId, input.actorUid);
    if (!access.teacher) {
      throw new Error('Class teacher or admin required to start in-class matches.');
    }
    const game: GameDoc = {
      id: ref.id,
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      classId: input.classId,
      boardSize,
      ruleset,
      ...(captureTarget ? { captureTarget } : {}),
      handicap,
      komi,
      timeControl: tc,
      clock,
      scoring: null,
      status: 'active',
      sessionType: 'in_class',
      scheduledTime: null,
      pairedByTeacher: true,
      blackUid: input.blackUid,
      blackName: input.blackName.trim(),
      whiteUid: input.whiteUid,
      whiteName: input.whiteName.trim(),
      toPlay: initial.toPlay,
      moves: [],
      consecutivePasses: 0,
      endRequestedBy: null,
      result: null,
      sgf: null,
      reviewRequested: false,
      reviewedAt: null,
      version: 1,
      createdAt: null,
      updatedAt: null,
      finishedAt: null,
    };
    checkPayloadSize(game);
    transaction.set(ref, {
      ...game,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return ref.id;
}

export function updateGameScheduleTime(
  gameId: string,
  actorUid: string,
  scheduledTime: string
) {
  const clean = scheduledTime.trim();
  if (clean.length > 80) {
    throw new Error('Scheduled time must be 80 characters or fewer.');
  }
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scheduled') {
      throw new Error('Only scheduled matches can have their time updated.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);
    return { scheduledTime: clean || null };
  });
}

export function startScheduledGame(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scheduled') {
      throw new Error('Game is not in scheduled status.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);
    const tc = game.timeControl;
    const nextClock: GameClockState | null = tc
      ? {
          blackMainSec: tc.mainSec,
          whiteMainSec: tc.mainSec,
          blackPeriods: tc.byoYomiPeriods,
          whitePeriods: tc.byoYomiPeriods,
          lastMoveAtMs: null,
        }
      : null;
    return {
      status: 'active',
      ...(tc ? { clock: nextClock } : {}),
    };
  });
}

type Access = Awaited<ReturnType<typeof classAccess>>;

async function changeGame(
  gameId: string,
  actorUid: string,
  mutate: (game: GameDoc, access: Access) => Partial<GameDoc>
) {
  requireActor(actorUid);
  const ref = gameRef(gameId);
  await runTransaction(requireDb(), async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error('Game does not exist.');
    const current = mapGameDoc(
      snapshot.id,
      snapshot.data() as Record<string, unknown>
    );
    const access = await classAccess(transaction, current.classId, actorUid);
    const patch = mutate(current, access);
    const finished =
      current.status !== 'finished' && patch.status === 'finished';
    const next = { ...current, ...patch, version: current.version + 1 };
    checkPayloadSize(next);
    transaction.update(ref, {
      ...patch,
      version: next.version,
      updatedAt: serverTimestamp(),
      ...(finished ? { finishedAt: serverTimestamp() } : {}),
    });
  });
}

export function cancelOpenGame(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (
      game.status === 'scheduled' ||
      game.status === 'active' ||
      game.status === 'scoring'
    ) {
      if (!access.teacher) {
        throw new Error('Only class teacher or admin can cancel this match.');
      }
      return { status: 'cancelled' };
    }
    if (game.status !== 'open') throw new Error('Only open games may be cancelled.');
    if (game.blackUid !== actorUid && !access.teacher) {
      throw new Error('Creator or class teacher/admin required.');
    }
    return { status: 'cancelled' };
  });
}

export function joinOpenGame(
  gameId: string,
  joinerUid: string,
  joinerName: string
) {
  if (!joinerName.trim()) throw new Error('Joiner name is required.');
  return changeGame(gameId, joinerUid, (game) => {
    if (game.status !== 'open' || game.whiteUid !== null) {
      throw new Error('Game is no longer open.');
    }
    if (game.blackUid === joinerUid) {
      throw new Error('Cannot join your own game.');
    }
    const tc = game.timeControl;
    const nextClock: GameClockState | null = tc
      ? {
          blackMainSec: tc.mainSec,
          whiteMainSec: tc.mainSec,
          blackPeriods: tc.byoYomiPeriods,
          whitePeriods: tc.byoYomiPeriods,
          lastMoveAtMs: null,
        }
      : null;
    return {
      whiteUid: joinerUid,
      whiteName: joinerName.trim(),
      status: 'active',
      ...(tc ? { clock: nextClock } : {}),
    };
  });
}

function requireParticipant(game: GameDoc, actorUid: string): void {
  if (game.blackUid !== actorUid && game.whiteUid !== actorUid) {
    throw new Error('Game participant required.');
  }
}

export function submitGameMove(
  gameId: string,
  actorUid: string,
  move: GameMove
) {
  return changeGame(gameId, actorUid, (game) => {
    if (game.status !== 'active') throw new Error('Game is not active.');
    if (game.moves.length >= 1500) {
      throw new Error(
        'Game move limit is 1500; resign or export for teacher review.'
      );
    }
    const rawPosition = replayMoves(game.boardSize, game.moves, game.handicap, {
      allowResumeAfterPasses: true,
    });
    // After resuming from scoring (following 2 passes), game.consecutivePasses is reset to 0 while history keeps the passes.
    const resumedAfterPasses =
      rawPosition.finished &&
      rawPosition.consecutivePasses >= 2 &&
      game.consecutivePasses === 0;
    const position = resumedAfterPasses
      ? {
          ...rawPosition,
          consecutivePasses: 0,
          finished: false,
          previousBoardKey: null,
        }
      : rawPosition;
    if (
      position.toPlay !== game.toPlay ||
      position.consecutivePasses !== game.consecutivePasses
    ) {
      throw new Error('Stored game state disagrees with move history.');
    }
    const owner = position.toPlay === 'B' ? game.blackUid : game.whiteUid;
    if (owner !== actorUid) throw new Error('It is not your turn.');

    const nowMs = Date.now();
    const { nextClock, expired } = advanceClockOnMove(
      game.clock,
      game.timeControl,
      position.toPlay,
      nowMs,
      game.moves.length,
      game.updatedAt
    );

    if (expired) {
      const winnerResult = position.toPlay === 'B' ? 'W+T' : 'B+T';
      return {
        status: 'finished',
        clock: nextClock,
        result: winnerResult,
        sgf: exportGameToSgf({ ...game, result: winnerResult }),
      };
    }

    const next = applyMove(position, move, { allowResumeAfterPasses: true });
    const canonicalMove: GameMove =
      move.type === 'pass'
        ? { type: 'pass', color: move.color }
        : { type: 'play', color: move.color, x: move.x, y: move.y };
    const moves = [...game.moves, canonicalMove];
    const patch: Partial<GameDoc> = {
      moves,
      toPlay: next.toPlay,
      consecutivePasses: next.consecutivePasses,
      ...(game.endRequestedBy ? { endRequestedBy: null } : {}),
      ...(game.clock ? { clock: nextClock } : {}),
    };

    // Capture Go (吃子棋 / Fang-Go): first player to capture `captureTarget` stones wins immediately!
    if (game.captureTarget && game.captureTarget >= 1) {
      const replayedCap = replayPositionWithCaptures(
        game.boardSize,
        moves,
        game.handicap
      );
      if (
        replayedCap.blackCaptures >= game.captureTarget ||
        replayedCap.whiteCaptures >= game.captureTarget
      ) {
        const winnerResult =
          replayedCap.blackCaptures >= game.captureTarget ? 'B+C' : 'W+C';
        patch.status = 'finished';
        patch.result = winnerResult;
        patch.sgf = exportGameToSgf({
          ...game,
          moves,
          result: winnerResult,
        });
        if (nextClock) {
          patch.clock = { ...nextClock, lastMoveAtMs: null };
        }
        return patch;
      }
    }

    // Two consecutive passes -> enter Scoring Phase with automatic Monte Carlo dead-stone & unfinished-border estimate!
    if (next.finished) {
      const replayed = replayPositionWithCaptures(
        game.boardSize,
        moves,
        game.handicap
      );
      const est = estimateUnfinishedBoard(replayed.board, replayed.toPlay);
      const score = scoreGoPosition({
        board: replayed.board,
        toPlay: replayed.toPlay,
        ruleset: game.ruleset ?? 'chinese',
        komi: game.komi,
        deadStones: est.suggestedDeadStones,
        capturedByBlack: replayed.blackCaptures,
        capturedByWhite: replayed.whiteCaptures,
        useEstimate: true,
        precomputedEstimate: est,
      });
      patch.status = 'scoring';
      patch.scoring = {
        deadStones: score.deadStones,
        blackAgreed: false,
        whiteAgreed: false,
        useEstimate: true,
        blackTotal: score.blackTotal,
        whiteTotal: score.whiteTotal,
        resultPreview: score.resultText,
      };
      if (nextClock) {
        patch.clock = { ...nextClock, lastMoveAtMs: null };
      }
    }
    return patch;
  });
}

export function toggleScoringDeadGroup(
  gameId: string,
  actorUid: string,
  groupKeys: readonly string[]
) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scoring' || !game.scoring) {
      throw new Error('Game is not in scoring phase.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);

    const deadSet = new Set(game.scoring.deadStones);
    const allDead = groupKeys.every((k) => deadSet.has(k));
    for (const k of groupKeys) {
      if (allDead) deadSet.delete(k);
      else deadSet.add(k);
    }

    const scoring = computeScoringStateForGame(
      game,
      Array.from(deadSet),
      game.scoring.useEstimate,
      false,
      false,
      Boolean(game.scoring.disputeRequested),
      undefined,
      true
    );
    return { scoring };
  });
}

/**
 * Applies high-precision CPU dead-stone detection results to an active scoring session.
 * No-ops safely if a player already edited dead stones manually, agreed, or precision was already synced.
 */
export function applyScoringPrecisionEstimate(
  gameId: string,
  actorUid: string,
  deadStones: readonly string[],
  precomputedEstimate?: MonteCarloEstimate
) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scoring' || !game.scoring) return {};
    if (!access.teacher) requireParticipant(game, actorUid);
    if (
      game.scoring.precisionApplied ||
      game.scoring.blackAgreed ||
      game.scoring.whiteAgreed
    ) {
      return {};
    }

    const scoring = computeScoringStateForGame(
      game,
      deadStones,
      game.scoring.useEstimate,
      false,
      false,
      Boolean(game.scoring.disputeRequested),
      precomputedEstimate,
      true
    );
    return { scoring };
  });
}

export function setScoringEstimateMode(
  gameId: string,
  actorUid: string,
  useEstimate: boolean
) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scoring' || !game.scoring) {
      throw new Error('Game is not in scoring phase.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);

    const scoring = computeScoringStateForGame(
      game,
      game.scoring.deadStones,
      useEstimate,
      false,
      false,
      Boolean(game.scoring.disputeRequested),
      undefined,
      Boolean(game.scoring.precisionApplied)
    );
    return { scoring };
  });
}

export function requestScoringDispute(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scoring' || !game.scoring) {
      throw new Error('Game is not in scoring phase.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);
    return {
      scoring: {
        ...game.scoring,
        disputeRequested: true,
      },
    };
  });
}

export function agreeToScoring(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game) => {
    if (game.status !== 'scoring' || !game.scoring) {
      throw new Error('Game is not in scoring phase.');
    }
    requireParticipant(game, actorUid);

    const blackAgreed =
      actorUid === game.blackUid ? true : game.scoring.blackAgreed;
    const whiteAgreed =
      actorUid === game.whiteUid ? true : game.scoring.whiteAgreed;

    const scoring = computeScoringStateForGame(
      game,
      game.scoring.deadStones,
      game.scoring.useEstimate,
      blackAgreed,
      whiteAgreed
    );

    if (blackAgreed && whiteAgreed) {
      const result = scoring.resultPreview;
      return {
        status: 'finished',
        scoring,
        result,
        sgf: exportGameToSgf({ ...game, result }),
      };
    }

    return { scoring };
  });
}

export function resumeGameFromScoring(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scoring') {
      throw new Error('Game is not in scoring phase.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);
    return {
      status: 'active',
      consecutivePasses: 0,
      scoring: null,
      ...(game.clock
        ? {
            clock: {
              ...game.clock,
              lastMoveAtMs: game.moves.length >= 2 ? Date.now() : null,
            },
          }
        : {}),
    };
  });
}

export function teacherEnterScoring(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    const canScorePending =
      game.status === 'finished' &&
      (game.result === 'Pending' || Boolean(game.endedEarlyUnfinished));
    if (game.status !== 'active' && !canScorePending) {
      throw new Error('Game must be active or awaiting teacher verdict to enter scoring.');
    }
    if (!access.teacher) {
      throw new Error('Only the class teacher or admin can start scoring.');
    }
    const replayed = replayPositionWithCaptures(
      game.boardSize,
      game.moves,
      game.handicap
    );
    const est = estimateUnfinishedBoard(replayed.board, replayed.toPlay);
    const score = scoreGoPosition({
      board: replayed.board,
      toPlay: replayed.toPlay,
      ruleset: game.ruleset ?? 'chinese',
      komi: game.komi,
      deadStones: est.suggestedDeadStones,
      capturedByBlack: replayed.blackCaptures,
      capturedByWhite: replayed.whiteCaptures,
      useEstimate: true,
      precomputedEstimate: est,
    });
    return {
      status: 'scoring',
      ...(game.endRequestedBy ? { endRequestedBy: null } : {}),
      scoring: {
        deadStones: score.deadStones,
        blackAgreed: false,
        whiteAgreed: false,
        useEstimate: true,
        disputeRequested: false,
        blackTotal: score.blackTotal,
        whiteTotal: score.whiteTotal,
        resultPreview: score.resultText,
      },
      ...(game.clock ? { clock: { ...game.clock, lastMoveAtMs: null } } : {}),
    };
  });
}

export function teacherAdjudicateScore(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'scoring' || !game.scoring) {
      throw new Error('Game is not in scoring phase.');
    }
    if (!access.teacher) {
      throw new Error('Only the class teacher or admin can adjudicate.');
    }
    const scoring = computeScoringStateForGame(
      game,
      game.scoring.deadStones,
      game.scoring.useEstimate,
      true,
      true,
      false
    );
    const result = scoring.resultPreview;
    return {
      status: 'finished',
      scoring,
      result,
      sgf: exportGameToSgf({ ...game, result }),
    };
  });
}

export function teacherManualVerdict(
  gameId: string,
  actorUid: string,
  resultText: string
) {
  const cleanResult = resultText.trim();
  if (!cleanResult || cleanResult.length > 24) {
    throw new Error('Valid result label is required (e.g. B+Adj, W+Adj, Draw, B+3.5).');
  }
  return changeGame(gameId, actorUid, (game, access) => {
    const canAdjudicatePending =
      game.status === 'finished' &&
      (game.result === 'Pending' || Boolean(game.endedEarlyUnfinished));
    if (
      game.status !== 'active' &&
      game.status !== 'scoring' &&
      !canAdjudicatePending
    ) {
      throw new Error('Only active, scoring, or pending-verdict games can be adjudicated.');
    }
    if (!access.teacher) {
      throw new Error('Only the class teacher or admin can adjudicate.');
    }
    return {
      status: 'finished',
      ...(game.endRequestedBy ? { endRequestedBy: null } : {}),
      scoring: game.scoring
        ? { ...game.scoring, disputeRequested: false }
        : null,
      ...(game.clock ? { clock: { ...game.clock, lastMoveAtMs: null } } : {}),
      result: cleanResult,
      reviewRequested: false,
      sgf: exportGameToSgf({ ...game, result: cleanResult }),
    };
  });
}

export function claimTimeoutWin(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'active' || !game.clock || !game.timeControl) {
      throw new Error('Active timed game required.');
    }
    if (game.moves.length < 2 || game.clock.lastMoveAtMs === null) {
      throw new Error('Clock has not started yet.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);
    const refStartMs = resolveTurnStartMs(game.clock, game.updatedAt);
    const rem = computeRemainingClock(
      game.clock,
      game.timeControl,
      game.toPlay,
      Date.now(),
      refStartMs
    );
    if (!rem.expired) {
      throw new Error('Current player still has time remaining.');
    }
    const result = game.toPlay === 'B' ? 'W+T' : 'B+T';
    const finalClock: GameClockState =
      game.toPlay === 'B'
        ? { ...game.clock, blackMainSec: 0, blackPeriods: 0, lastMoveAtMs: null }
        : { ...game.clock, whiteMainSec: 0, whitePeriods: 0, lastMoveAtMs: null };
    return {
      status: 'finished',
      clock: finalClock,
      result,
      sgf: exportGameToSgf({ ...game, result }),
    };
  });
}

export function requestMutualEndGame(
  gameId: string,
  actorUid: string,
  isUnfinished = false
) {
  return changeGame(gameId, actorUid, (game) => {
    if (game.status !== 'active' && game.status !== 'scoring') {
      throw new Error('Game is not active.');
    }
    requireParticipant(game, actorUid);
    const myColor: StoneColor = actorUid === game.blackUid ? 'B' : 'W';
    return {
      endRequestedBy: myColor,
      endRequestUnfinished: isUnfinished,
    };
  });
}

export function cancelMutualEndGame(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game) => {
    if (game.status !== 'active' && game.status !== 'scoring') {
      throw new Error('Game is not active.');
    }
    requireParticipant(game, actorUid);
    return {
      endRequestedBy: null,
      endRequestUnfinished: false,
    };
  });
}

export function agreeMutualEndGame(
  gameId: string,
  actorUid: string,
  judged?: {
    result: string;
    winner: 'B' | 'W' | 'Draw';
    margin: number;
    source: 'cloud' | 'local';
    endedEarlyUnfinished: boolean;
  }
) {
  return changeGame(gameId, actorUid, (game) => {
    if (game.status !== 'active' && game.status !== 'scoring') {
      throw new Error('Game is not active.');
    }
    requireParticipant(game, actorUid);
    if (!game.endRequestedBy) {
      throw new Error('No end-game request is pending.');
    }
    const expectedResponder =
      game.endRequestedBy === 'B' ? game.whiteUid : game.blackUid;
    if (actorUid !== expectedResponder) {
      throw new Error('Waiting for the opponent to agree.');
    }
    const finalResult = judged?.result ?? 'Pending';
    const endedEarly =
      judged?.endedEarlyUnfinished ?? Boolean(game.endRequestUnfinished);
    return {
      status: 'finished',
      endRequestedBy: null,
      endRequestUnfinished: false,
      endedEarlyUnfinished: endedEarly,
      judgedSummary: judged
        ? {
            winner: judged.winner,
            margin: judged.margin,
            source: judged.source,
          }
        : null,
      scoring: null,
      ...(game.clock ? { clock: { ...game.clock, lastMoveAtMs: null } } : {}),
      result: finalResult,
      // Always flag reviewRequested so the teacher immediately sees the result & SGF
      reviewRequested: true,
      sgf: exportGameToSgf({
        ...game,
        result: finalResult === 'Pending' ? '?' : finalResult,
      }),
    };
  });
}

export function resignGame(gameId: string, actorUid: string) {
  return changeGame(gameId, actorUid, (game) => {
    if (game.status !== 'active' && game.status !== 'scoring') {
      throw new Error('Game is not active.');
    }
    requireParticipant(game, actorUid);
    const result = actorUid === game.blackUid ? 'W+R' : 'B+R';
    return {
      status: 'finished',
      ...(game.endRequestedBy ? { endRequestedBy: null } : {}),
      ...(game.clock ? { clock: { ...game.clock, lastMoveAtMs: null } } : {}),
      scoring: null,
      result,
      sgf: exportGameToSgf({ ...game, result }),
    };
  });
}

export function setGameReviewRequested(gameId: string, requested: boolean) {
  const actorUid = requireActor();
  if (typeof requested !== 'boolean') {
    throw new Error('Review request must be boolean.');
  }
  return changeGame(gameId, actorUid, (game, access) => {
    if (game.status !== 'finished') {
      throw new Error('Only finished games may be submitted for review.');
    }
    if (!access.teacher) requireParticipant(game, actorUid);
    return { reviewRequested: requested };
  });
}

export function markGameReviewed(gameId: string) {
  const actorUid = requireActor();
  const ref = gameRef(gameId);
  return runTransaction(requireDb(), async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error('Game does not exist.');
    const game = { ...snapshot.data(), id: snapshot.id } as GameDoc;
    const access = await classAccess(transaction, game.classId, actorUid);
    if (!access.teacher || game.status !== 'finished') {
      throw new Error('Class teacher/admin and finished game required.');
    }
    transaction.update(ref, {
      reviewRequested: false,
      reviewedAt: serverTimestamp(),
      version: game.version + 1,
      updatedAt: serverTimestamp(),
    });
  });
}
