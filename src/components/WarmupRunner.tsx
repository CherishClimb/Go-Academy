import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import { formatStudentObjective, sanitizeStudentText } from '../lib/localizePuzzleText';
import { isSoundEnabled } from '../lib/stoneSound';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import {
  playCorrectChime,
  playFanfare,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import type {
  WarmupDurationSec,
  WarmupMode,
  WarmupMoveDepth,
  WarmupMoveNode,
  WarmupPuzzle,
  WarmupResultEntry,
} from '../lib/warmupAdapter';

const INITIAL_LIVES = 3;

type PuzzlePlayState =
  | 'playing'
  | 'waiting_reply'
  | 'solved'
  | 'wrong'
  | 'solution';

function formatClock(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function getPreferredReply(
  children: readonly WarmupMoveNode[],
  kind: 'right' | 'wrong'
): WarmupMoveNode | null {
  if (children.length === 0) return null;
  if (kind === 'right') {
    return children.find((c) => c.outcome === 'right') ?? children[0];
  }
  return children.find((c) => c.outcome === 'wrong') ?? children[0];
}

function extractMainSolutionMoves(
  moves: readonly WarmupMoveNode[],
  maxPlies = 40
): GameMove[] {
  const seq: GameMove[] = [];
  let cursor = moves;
  let guard = 0;
  while (cursor.length > 0 && guard < maxPlies) {
    guard += 1;
    const next = cursor.find((m) => m.outcome === 'right') ?? cursor[0];
    if (next.pass) {
      seq.push({ type: 'pass', color: next.color });
    } else if (next.x !== undefined && next.y !== undefined) {
      seq.push({ type: 'play', color: next.color, x: next.x, y: next.y });
    }
    cursor = next.children;
  }
  return seq;
}

interface WarmupRunnerProps {
  sessionId?: string;
  title: string;
  puzzles: readonly WarmupPuzzle[];
  mode: WarmupMode;
  durationSec: WarmupDurationSec;
  maxPlayerMoves?: WarmupMoveDepth;
  /** When true, skips the pre-start card and jumps directly into the live puzzle board. */
  autoStart?: boolean;
  studentUid: string;
  displayName: string;
  onComplete: (
    result: WarmupResultEntry,
    reason: 'completed' | 'time' | 'lives'
  ) => void | Promise<void>;
}

interface SavedWarmupCheckpoint {
  currentIdx: number;
  deadlineMs: number;
  solvedIndices: number[];
  cleanIndices: number[];
  countedIndices: number[];
  taintedIndices: number[];
  streak: number;
  streakBest: number;
  lives: number;
  missedIds: string[];
  startedAtMs: number;
  finishedResult?: WarmupResultEntry;
  finishReason?: 'completed' | 'time' | 'lives';
}

export function WarmupRunner({
  sessionId,
  title,
  puzzles,
  mode,
  durationSec,
  maxPlayerMoves = 0,
  autoStart = false,
  studentUid,
  displayName,
  onComplete,
}: WarmupRunnerProps) {
  const { locale, t } = useI18n();
  const storageKey = useMemo(() => {
    const sig = puzzles
      .slice(0, 6)
      .map((p) => p.id)
      .join(',');
    return `fwga_warmup_${sessionId ?? 'local'}_${mode}_${maxPlayerMoves}_${studentUid}_${durationSec}_${puzzles.length}_${sig}`;
  }, [sessionId, mode, maxPlayerMoves, studentUid, durationSec, puzzles]);

  const savedSession = useMemo<SavedWarmupCheckpoint | null>(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SavedWarmupCheckpoint>;
      if (!parsed || typeof parsed.deadlineMs !== 'number') {
        return null;
      }
      return {
        currentIdx:
          typeof parsed.currentIdx === 'number'
            ? Math.max(0, Math.min(parsed.currentIdx, Math.max(0, puzzles.length - 1)))
            : 0,
        deadlineMs: parsed.deadlineMs,
        solvedIndices: Array.isArray(parsed.solvedIndices)
          ? parsed.solvedIndices
          : [],
        cleanIndices: Array.isArray(parsed.cleanIndices)
          ? parsed.cleanIndices
          : [],
        countedIndices: Array.isArray(parsed.countedIndices)
          ? parsed.countedIndices
          : [],
        taintedIndices: Array.isArray(parsed.taintedIndices)
          ? parsed.taintedIndices
          : [],
        streak: typeof parsed.streak === 'number' ? parsed.streak : 0,
        streakBest: typeof parsed.streakBest === 'number' ? parsed.streakBest : 0,
        lives: typeof parsed.lives === 'number' ? parsed.lives : INITIAL_LIVES,
        missedIds: Array.isArray(parsed.missedIds) ? parsed.missedIds : [],
        startedAtMs:
          typeof parsed.startedAtMs === 'number' ? parsed.startedAtMs : Date.now(),
        finishedResult: parsed.finishedResult,
        finishReason: parsed.finishReason,
      };
    } catch {
      return null;
    }
  }, [storageKey, puzzles.length]);

  // If refreshing right after solving a puzzle in 'set' mode, resume at the next unsolved puzzle (or stay locked solved) so the child can never double-count it (Claude R3a & Codex M3).
  const initialIdx = useMemo(() => {
    if (!savedSession) return 0;
    const solvedSet = new Set(savedSession.solvedIndices);
    if (!solvedSet.has(savedSession.currentIdx)) return savedSession.currentIdx;
    for (let i = savedSession.currentIdx + 1; i < puzzles.length; i += 1) {
      if (!solvedSet.has(i)) return i;
    }
    return savedSession.currentIdx;
  }, [savedSession, puzzles.length]);

  const initialAlreadySolved = Boolean(
    savedSession && savedSession.solvedIndices.includes(initialIdx)
  );
  const initialExpired = Boolean(
    savedSession && !savedSession.finishedResult && savedSession.deadlineMs <= Date.now()
  );

  const [phase, setPhase] = useState<'ready' | 'playing' | 'finished'>(() => {
    if (savedSession?.finishedResult) return 'finished';
    if (savedSession || autoStart) return 'playing';
    return 'ready';
  });
  const [pendingSubmitResult, setPendingSubmitResult] =
    useState<WarmupResultEntry | null>(savedSession?.finishedResult ?? null);
  const [pendingFinishReason, setPendingFinishReason] = useState<
    'completed' | 'time' | 'lives'
  >(savedSession?.finishReason ?? 'completed');
  const [submittingFinish, setSubmittingFinish] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(Boolean(savedSession?.finishedResult));
  const [currentIdx, setCurrentIdx] = useState(initialIdx);
  const [timeLeft, setTimeLeft] = useState<number>(() =>
    savedSession
      ? Math.max(0, Math.ceil((savedSession.deadlineMs - Date.now()) / 1000))
      : durationSec
  );
  const [lives, setLives] = useState<number>(savedSession?.lives ?? INITIAL_LIVES);
  const [zoomLocal, setZoomLocal] = useState(true);

  // Per-puzzle move playback state
  const [playedMoves, setPlayedMoves] = useState<GameMove[]>([]);
  const [branchCursor, setBranchCursor] = useState<WarmupMoveNode[]>(
    () => puzzles[initialIdx]?.moves ?? []
  );
  const [puzzleState, setPuzzleState] = useState<PuzzlePlayState>(
    initialAlreadySolved ? 'solved' : 'playing'
  );
  const [notice, setNotice] = useState<string | null>(
    initialAlreadySolved ? t.classPage.warmup.runner.statusCorrect : null
  );
  const [hadMistakeOnCurrent, setHadMistakeOnCurrent] = useState<boolean>(() =>
    Boolean(savedSession && savedSession.taintedIndices.includes(initialIdx))
  );

  // Running session stats (idempotent sets so refresh/retries can NEVER exceed 100% or double-count — Claude R3 & Codex M3)
  const [solvedCount, setSolvedCount] = useState(
    savedSession ? savedSession.solvedIndices.length : 0
  );
  const [attemptedCount, setAttemptedCount] = useState(
    savedSession ? savedSession.countedIndices.length : 0
  );
  const [cleanFirstTryCount, setCleanFirstTryCount] = useState(
    savedSession ? savedSession.cleanIndices.length : 0
  );
  const [streak, setStreak] = useState(savedSession?.streak ?? 0);

  const statsRef = useRef({
    solvedIndices: new Set<number>(savedSession?.solvedIndices ?? []),
    cleanIndices: new Set<number>(savedSession?.cleanIndices ?? []),
    countedIndices: new Set<number>(savedSession?.countedIndices ?? []),
    taintedIndices: new Set<number>(savedSession?.taintedIndices ?? []),
    streakBest: savedSession?.streakBest ?? 0,
    missedIds: new Set<string>(savedSession?.missedIds ?? []),
    startedAtMs: savedSession?.startedAtMs ?? (autoStart ? Date.now() : 0),
    deadlineMs:
      savedSession?.deadlineMs ??
      (autoStart ? Date.now() + durationSec * 1000 : 0),
    finished: Boolean(savedSession?.finishedResult),
  });
  const timerIdsRef = useRef<number[]>([]);

  const clearScheduled = useCallback(() => {
    for (const tid of timerIdsRef.current) window.clearTimeout(tid);
    timerIdsRef.current = [];
  }, []);

  useEffect(() => () => clearScheduled(), [clearScheduled]);

  const currentPuzzle = puzzles[currentIdx] ?? null;

  const persistCheckpoint = useCallback(
    (extra?: {
      finishedResult?: WarmupResultEntry;
      finishReason?: 'completed' | 'time' | 'lives';
    }) => {
      try {
        const payload: SavedWarmupCheckpoint = {
          currentIdx,
          deadlineMs: statsRef.current.deadlineMs,
          solvedIndices: Array.from(statsRef.current.solvedIndices),
          cleanIndices: Array.from(statsRef.current.cleanIndices),
          countedIndices: Array.from(statsRef.current.countedIndices),
          taintedIndices: Array.from(statsRef.current.taintedIndices),
          streak,
          streakBest: statsRef.current.streakBest,
          lives,
          missedIds: Array.from(statsRef.current.missedIds),
          startedAtMs: statsRef.current.startedAtMs,
          ...(extra?.finishedResult
            ? {
                finishedResult: extra.finishedResult,
                finishReason: extra.finishReason,
              }
            : {}),
        };
        sessionStorage.setItem(storageKey, JSON.stringify(payload));
      } catch {
        // ignore storage errors
      }
    },
    [storageKey, currentIdx, streak, lives]
  );

  const deliverCompletion = useCallback(
    async (
      result: WarmupResultEntry,
      reason: 'completed' | 'time' | 'lives'
    ) => {
      setSubmittingFinish(true);
      setSubmitFailed(false);
      try {
        await onComplete(result, reason);
        // Only clear checkpoint AFTER parent acknowledges successful persistence (Codex M8)
        try {
          sessionStorage.removeItem(storageKey);
        } catch {
          // ignore storage errors
        }
        setPendingSubmitResult(null);
      } catch {
        setSubmitFailed(true);
      } finally {
        setSubmittingFinish(false);
      }
    },
    [onComplete, storageKey]
  );

  const finishSession = useCallback(
    (reason: 'completed' | 'time' | 'lives') => {
      if (statsRef.current.finished) return;
      statsRef.current.finished = true;
      clearScheduled();
      setPhase('finished');
      if (isSoundEnabled()) playFanfare();

      const elapsedSec = Math.min(
        durationSec,
        Math.max(
          1,
          Math.round((Date.now() - statsRef.current.startedAtMs) / 1000)
        )
      );
      const solved = statsRef.current.solvedIndices.size;
      const attempted = statsRef.current.countedIndices.size;
      const clean = statsRef.current.cleanIndices.size;
      // In fixed-set classroom recap, divide by all puzzles in the set so viewing solutions or skipping never inflates accuracy to 100% (Claude R3b).
      const denom =
        mode === 'set'
          ? Math.max(1, puzzles.length)
          : Math.max(1, attempted);
      const accuracyPct =
        mode === 'set' || attempted > 0
          ? Math.min(100, Math.round((clean / denom) * 100))
          : 0;

      const finalResult: WarmupResultEntry = {
        studentUid,
        displayName,
        solvedCount: solved,
        attemptedCount: attempted,
        cleanFirstTryCount: clean,
        accuracyPct,
        streakBest: statsRef.current.streakBest,
        elapsedSec,
        totalPuzzles: puzzles.length,
        missedPuzzleIds: Array.from(statsRef.current.missedIds),
      };

      setPendingSubmitResult(finalResult);
      setPendingFinishReason(reason);
      persistCheckpoint({ finishedResult: finalResult, finishReason: reason });
      void deliverCompletion(finalResult, reason);
    },
    [
      clearScheduled,
      durationSec,
      mode,
      studentUid,
      displayName,
      puzzles.length,
      persistCheckpoint,
      deliverCompletion,
    ]
  );

  // If the restored checkpoint already passed its deadline before remount, finalize immediately instead of granting a fresh clock (Codex M3)
  useEffect(() => {
    if (initialExpired && !statsRef.current.finished) {
      finishSession('time');
    }
  }, [initialExpired, finishSession]);

  // Persist partial recap progress so a page refresh resumes at the same puzzle & remaining deadline
  useEffect(() => {
    if (phase !== 'playing' || statsRef.current.finished) return;
    persistCheckpoint();
  }, [
    phase,
    persistCheckpoint,
    currentIdx,
    solvedCount,
    attemptedCount,
    cleanFirstTryCount,
    hadMistakeOnCurrent,
    streak,
    lives,
  ]);

  // Countdown clock anchored to wall-clock deadline (immune to background tab throttling)
  useEffect(() => {
    if (phase !== 'playing') return;
    if (!statsRef.current.deadlineMs) {
      statsRef.current.deadlineMs = Date.now() + durationSec * 1000;
    }
    const interval = window.setInterval(() => {
      const rem = Math.max(
        0,
        Math.ceil((statsRef.current.deadlineMs - Date.now()) / 1000)
      );
      setTimeLeft(rem);
      if (rem <= 0) {
        window.clearInterval(interval);
        finishSession('time');
      }
    }, 500);
    return () => window.clearInterval(interval);
  }, [phase, durationSec, finishSession]);

  const loadPuzzleAt = useCallback(
    (idx: number) => {
      clearScheduled();
      const target = puzzles[idx];
      if (!target) {
        finishSession('completed');
        return;
      }
      setCurrentIdx(idx);
      setPlayedMoves([]);
      setBranchCursor(target.moves);
      setPuzzleState('playing');
      setNotice(null);
      setHadMistakeOnCurrent(false);
    },
    [clearScheduled, puzzles, finishSession]
  );

  function handleBegin() {
    const now = Date.now();
    statsRef.current = {
      solvedIndices: new Set<number>(),
      cleanIndices: new Set<number>(),
      countedIndices: new Set<number>(),
      taintedIndices: new Set<number>(),
      streakBest: 0,
      missedIds: new Set<string>(),
      startedAtMs: now,
      deadlineMs: now + durationSec * 1000,
      finished: false,
    };
    setSolvedCount(0);
    setAttemptedCount(0);
    setCleanFirstTryCount(0);
    setStreak(0);
    setLives(INITIAL_LIVES);
    setTimeLeft(durationSec);
    setPhase('playing');
    loadPuzzleAt(0);
  }

  // Count strictly ONE attempt per puzzle across both board plays and Show Solution (Claude R3 & Codex M3)
  const recordAttemptOnce = useCallback(() => {
    if (!statsRef.current.countedIndices.has(currentIdx)) {
      statsRef.current.countedIndices.add(currentIdx);
      setAttemptedCount(statsRef.current.countedIndices.size);
    }
  }, [currentIdx]);

  const markSolved = useCallback(
    (puzzleId: string, usedMistake: boolean) => {
      setPuzzleState('solved');
      setNotice(t.classPage.warmup.runner.statusCorrect);
      if (isSoundEnabled()) playCorrectChime();

      recordAttemptOnce();
      const alreadyCounted = statsRef.current.solvedIndices.has(currentIdx);
      if (!alreadyCounted) {
        statsRef.current.solvedIndices.add(currentIdx);
        setSolvedCount(statsRef.current.solvedIndices.size);

        if (!usedMistake && !statsRef.current.taintedIndices.has(currentIdx)) {
          statsRef.current.cleanIndices.add(currentIdx);
          setCleanFirstTryCount(statsRef.current.cleanIndices.size);
          setStreak((prev) => {
            const next = prev + 1;
            if (next > statsRef.current.streakBest) {
              statsRef.current.streakBest = next;
            }
            return next;
          });
        }
      }

      // In classroom recap ('set') mode, keep the solved board visible until the child taps Next
      // so they can actually absorb the winning move & explanation (Claude P2-4); in speed Rush, auto-advance.
      if (mode === 'rush') {
        const tid = window.setTimeout(() => {
          if (currentIdx + 1 >= puzzles.length) {
            finishSession('completed');
          } else {
            loadPuzzleAt(currentIdx + 1);
          }
        }, 650);
        timerIdsRef.current.push(tid);
      }
      void puzzleId;
    },
    [
      t.classPage.warmup.runner.statusCorrect,
      recordAttemptOnce,
      mode,
      currentIdx,
      puzzles.length,
      finishSession,
      loadPuzzleAt,
    ]
  );

  const markWrong = useCallback(
    (puzzleId: string, customComment?: string) => {
      setPuzzleState('wrong');
      const safeComment = customComment
        ? sanitizeStudentText(customComment, locale)
        : '';
      setNotice(safeComment || t.classPage.warmup.runner.statusWrong);
      if (isSoundEnabled()) playWrongTone();
      setHadMistakeOnCurrent(true);
      statsRef.current.taintedIndices.add(currentIdx);
      statsRef.current.missedIds.add(puzzleId);
      setStreak(0);

      if (mode === 'rush') {
        setLives((prev) => {
          const next = prev - 1;
          if (next <= 0) {
            const tid = window.setTimeout(() => finishSession('lives'), 650);
            timerIdsRef.current.push(tid);
          }
          return Math.max(0, next);
        });
      }
    },
    [
      locale,
      t.classPage.warmup.runner.statusWrong,
      currentIdx,
      mode,
      finishSession,
    ]
  );

  const snapshot = useMemo(() => {
    if (!currentPuzzle) {
      return { stones: [], toPlay: 'B' as const, lastMove: null, error: null };
    }
    return replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      playedMoves,
      playedMoves.length
    );
  }, [currentPuzzle, playedMoves]);

  const cropBounds = useMemo(() => {
    if (!currentPuzzle || !zoomLocal || currentPuzzle.boardSize <= 9) return null;
    const pts: BoardPoint[] = currentPuzzle.stones.map((s) => ({
      x: s.x,
      y: s.y,
    }));
    for (const m of currentPuzzle.moves) {
      if (m.x !== undefined && m.y !== undefined) pts.push({ x: m.x, y: m.y });
    }
    return computeCropBounds(currentPuzzle.boardSize, pts, 3);
  }, [currentPuzzle, zoomLocal]);

  function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    if (button === 'right' || !currentPuzzle || puzzleState !== 'playing') {
      return;
    }

    const candidateMove: GameMove = {
      type: 'play',
      color: snapshot.toPlay,
      x,
      y,
    };
    const nextMoves = [...playedMoves, candidateMove];
    const check = replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      nextMoves,
      nextMoves.length
    );
    if (check.error) {
      setNotice(check.error);
      return;
    }

    const matched = branchCursor.find(
      (n) => !n.pass && n.x === x && n.y === y
    );

    if (!matched) {
      if (currentPuzzle.unlistedPolicy === 'uncovered') {
        setNotice(t.classPage.warmup.runner.statusUncovered);
        return;
      }
      if (isSoundEnabled()) playStoneClick();
      recordAttemptOnce();
      setPlayedMoves(nextMoves);
      markWrong(currentPuzzle.id);
      return;
    }

    if (isSoundEnabled()) playStoneClick();
    recordAttemptOnce();
    setPlayedMoves(nextMoves);

    if (matched.outcome === 'unknown') {
      setNotice(t.classPage.warmup.runner.statusUncovered);
      return;
    }

    const studentMoveNum = Math.floor(playedMoves.length / 2) + 1;

    // Leaf right OR reached teacher-configured move cap (1..5 moves)
    if (
      matched.outcome === 'right' &&
      (matched.children.length === 0 ||
        (maxPlayerMoves > 0 && studentMoveNum >= maxPlayerMoves))
    ) {
      markSolved(currentPuzzle.id, hadMistakeOnCurrent);
      return;
    }

    // In Rush speed mode, ANY wrong move fails immediately (no refutation陪摆 needed);
    // in Practice / classroom 'set' mode, walk the opponent's refutation branch until the leaf!
    if (
      matched.outcome === 'wrong' &&
      (mode === 'rush' || matched.children.length === 0)
    ) {
      markWrong(currentPuzzle.id, matched.comment);
      return;
    }

    // Auto-play opponent's reply
    const replyKind: 'right' | 'wrong' =
      matched.outcome === 'wrong' ? 'wrong' : 'right';
    const reply = getPreferredReply(matched.children, replyKind);
    if (!reply) {
      if (replyKind === 'right') markSolved(currentPuzzle.id, hadMistakeOnCurrent);
      else markWrong(currentPuzzle.id, matched.comment);
      return;
    }

    setPuzzleState('waiting_reply');
    const tid = window.setTimeout(() => {
      const replyMove: GameMove = reply.pass
        ? { type: 'pass', color: reply.color }
        : {
            type: 'play',
            color: reply.color,
            x: reply.x!,
            y: reply.y!,
          };
      if (isSoundEnabled()) playStoneClick();
      setPlayedMoves((prev) => [...prev, replyMove]);

      if (reply.outcome === 'right' && reply.children.length === 0) {
        markSolved(currentPuzzle.id, hadMistakeOnCurrent);
      } else if (reply.outcome === 'wrong' && reply.children.length === 0) {
        markWrong(currentPuzzle.id, reply.comment ?? matched.comment);
      } else {
        setBranchCursor(reply.children);
        setPuzzleState('playing');
      }
    }, 320);
    timerIdsRef.current.push(tid);
  }

  function handleRetryCurrent() {
    if (!currentPuzzle) return;
    clearScheduled();
    setPlayedMoves([]);
    setBranchCursor(currentPuzzle.moves);
    setPuzzleState('playing');
    setNotice(null);
  }

  function handleShowSolution() {
    if (!currentPuzzle) return;
    clearScheduled();
    recordAttemptOnce();
    setHadMistakeOnCurrent(true);
    statsRef.current.taintedIndices.add(currentIdx);
    statsRef.current.missedIds.add(currentPuzzle.id);
    setStreak(0);
    const maxPlies = maxPlayerMoves > 0 ? maxPlayerMoves * 2 - 1 : 40;
    const sol = extractMainSolutionMoves(currentPuzzle.moves, maxPlies);
    setPlayedMoves(sol);
    setPuzzleState('solution');
    setNotice(t.classPage.warmup.runner.statusSolution);
  }

  const liveAccuracy =
    attemptedCount > 0
      ? Math.min(100, Math.round((cleanFirstTryCount / attemptedCount) * 100))
      : 100;

  if (phase === 'ready') {
    const durationLabel =
      t.classPage.warmup.durations[
        String(durationSec) as keyof typeof t.classPage.warmup.durations
      ];
    const depthLabel =
      t.classPage.warmup.depths[
        String(maxPlayerMoves) as keyof typeof t.classPage.warmup.depths
      ];
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-amber-200 bg-white p-8 text-center shadow-sm">
        <span className="inline-block rounded-full bg-amber-100 px-3 py-1 text-xs font-bold uppercase tracking-wide text-amber-900">
          {t.classPage.warmup.modes[mode]} · {durationLabel} · {depthLabel}
        </span>
        <h1 className="mt-4 text-2xl font-extrabold text-stone-900">{title}</h1>
        <p className="mt-2 text-sm text-stone-600">
          {fmt(t.classPage.warmup.runner.readySubtitle, {
            count: puzzles.length,
            duration: durationLabel,
          })}
        </p>
        <button
          type="button"
          onClick={handleBegin}
          className="mt-6 w-full cursor-pointer rounded-xl bg-amber-600 py-3 text-sm font-bold text-white shadow-sm hover:bg-amber-700"
        >
          {t.classPage.warmup.runner.beginBtn}
        </button>
      </div>
    );
  }

  if (phase === 'finished') {
    if (submittingFinish) {
      return (
        <div className="mx-auto max-w-md rounded-2xl border border-stone-200 bg-white p-8 text-center text-sm text-stone-600 shadow-xs">
          {t.classPage.warmup.runner.savingResult}
        </div>
      );
    }
    if (submitFailed && pendingSubmitResult) {
      return (
        <div className="mx-auto max-w-md space-y-3 rounded-2xl border border-amber-200 bg-amber-50 p-6 text-center shadow-xs">
          <p className="text-sm font-bold text-amber-950">
            {locale === 'de'
              ? 'Ergebnis konnte noch nicht gespeichert werden.'
              : locale === 'zh'
                ? '结果暂时保存失败，请点击重试（进度已保留）。'
                : 'Could not save your result yet (your score is safe).'}
          </p>
          <p className="text-xs text-amber-900">
            {pendingSubmitResult.solvedCount} / {pendingSubmitResult.totalPuzzles} ·{' '}
            {pendingSubmitResult.accuracyPct}%
          </p>
          <button
            type="button"
            onClick={() =>
              void deliverCompletion(pendingSubmitResult, pendingFinishReason)
            }
            className="cursor-pointer rounded-xl bg-amber-600 px-5 py-2 text-xs font-bold text-white hover:bg-amber-700"
          >
            {locale === 'de'
              ? 'Erneut speichern'
              : locale === 'zh'
                ? '重试保存'
                : 'Retry Save'}
          </button>
        </div>
      );
    }
    return null;
  }

  if (!currentPuzzle) {
    return null;
  }

  const urgentTime = timeLeft <= 20;
  const nextLabelText = t.classPage.warmup.runner.nextBtn.includes('→')
    ? t.classPage.warmup.runner.nextBtn
    : `${t.classPage.warmup.runner.nextBtn} →`;

  return (
    <div className="mx-auto max-w-3xl space-y-3">
      {/* Calm Live HUD Bar (removed duplicate sound button & risky top submit button — Claude Section 4) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white px-4 py-2.5 shadow-xs">
        <div className="flex flex-wrap items-center gap-3 text-sm font-bold">
          <span
            className={`rounded-lg px-2.5 py-1 font-mono ${
              urgentTime
                ? 'bg-rose-100 text-rose-800'
                : 'bg-stone-900 text-white'
            }`}
          >
            ⏱ {formatClock(timeLeft)}
          </span>
          <span className="text-stone-700">
            {currentIdx + 1} / {puzzles.length}
          </span>
          <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800">
            🎯 {liveAccuracy}%
          </span>
          {streak > 0 && (
            <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs text-amber-900">
              🔥 {streak}
            </span>
          )}
          {mode === 'rush' && (
            <span className="text-xs tracking-widest">
              {'❤️'.repeat(lives)}
              {'🖤'.repeat(Math.max(0, INITIAL_LIVES - lives))}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {currentPuzzle.boardSize > 9 && (
            <button
              type="button"
              onClick={() => setZoomLocal((z) => !z)}
              className="cursor-pointer rounded border border-stone-300 px-2 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
            >
              {zoomLocal
                ? t.author.tagging.studio.zoomFull
                : t.author.tagging.studio.zoomLocal}
            </button>
          )}
        </div>
      </div>

      {/* Board + Turn Prompt */}
      <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full border ${
                currentPuzzle.toPlay === 'B'
                  ? 'border-stone-900 bg-stone-900'
                  : 'border-stone-400 bg-white'
              }`}
            />
            <span className="text-sm font-bold text-stone-900">
              {currentPuzzle.toPlay === 'B'
                ? t.author.blackToPlayShort
                : t.author.whiteToPlayShort}
            </span>
            {currentPuzzle.objective && (
              <span className="text-xs text-stone-500">
                · {formatStudentObjective(currentPuzzle.objective, locale)}
              </span>
            )}
          </div>
        </div>

        <div className="mx-auto max-w-[min(500px,calc(100vh-290px))]">
          <AuthorGoBoard
            boardSize={currentPuzzle.boardSize}
            stones={snapshot.stones}
            lastMove={snapshot.lastMove}
            cropBounds={cropBounds}
            interactive={puzzleState === 'playing'}
            activeTool="play"
            playColor={snapshot.toPlay}
            onPointAction={handleBoardClick}
            ariaLabel={currentPuzzle.title}
          />
        </div>

        {/* Instant Feedback & Action Row */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-h-[24px] text-xs font-semibold">
            {notice && (
              <span
                className={
                  puzzleState === 'solved'
                    ? 'text-emerald-700'
                    : puzzleState === 'wrong'
                      ? 'text-rose-700'
                      : 'text-amber-800'
                }
              >
                {notice}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {(puzzleState === 'wrong' || puzzleState === 'solution') && (
              <button
                type="button"
                onClick={handleRetryCurrent}
                className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
              >
                {t.classPage.warmup.runner.retryBtn}
              </button>
            )}
            {puzzleState !== 'solved' && puzzleState !== 'solution' && (
              <button
                type="button"
                onClick={handleShowSolution}
                className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
              >
                {t.classPage.warmup.runner.showSolution}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (currentIdx + 1 >= puzzles.length) finishSession('completed');
                else loadPuzzleAt(currentIdx + 1);
              }}
              className={`cursor-pointer rounded-lg px-4 py-1.5 text-xs font-bold text-white transition ${
                puzzleState === 'solved'
                  ? 'bg-emerald-600 shadow-sm ring-2 ring-emerald-300 hover:bg-emerald-700'
                  : 'bg-stone-900 hover:bg-stone-800'
              }`}
            >
              {currentIdx + 1 >= puzzles.length
                ? t.classPage.warmup.runner.finishBtn
                : nextLabelText}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
