import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import { formatStudentObjective } from '../lib/localizePuzzleText';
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
  ) => void;
}

export function WarmupRunner({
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
    return `fwga_warmup_${studentUid}_${durationSec}_${puzzles.length}_${sig}`;
  }, [studentUid, durationSec, puzzles]);

  const savedSession = useMemo(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        currentIdx: number;
        deadlineMs: number;
        solvedCount: number;
        attemptedCount: number;
        cleanFirstTryCount: number;
        streak: number;
        streakBest: number;
        lives: number;
        missedIds: string[];
        countedIndices: number[];
        startedAtMs: number;
      };
      if (
        !parsed ||
        typeof parsed.deadlineMs !== 'number' ||
        parsed.deadlineMs <= Date.now() ||
        parsed.currentIdx >= puzzles.length
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }, [storageKey, puzzles.length]);

  const [phase, setPhase] = useState<'ready' | 'playing' | 'finished'>(
    savedSession || autoStart ? 'playing' : 'ready'
  );
  const [currentIdx, setCurrentIdx] = useState(savedSession?.currentIdx ?? 0);
  const [timeLeft, setTimeLeft] = useState<number>(() =>
    savedSession
      ? Math.max(1, Math.ceil((savedSession.deadlineMs - Date.now()) / 1000))
      : durationSec
  );
  const [lives, setLives] = useState<number>(savedSession?.lives ?? INITIAL_LIVES);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [zoomLocal, setZoomLocal] = useState(true);

  // Per-puzzle move playback state
  const [playedMoves, setPlayedMoves] = useState<GameMove[]>([]);
  const [branchCursor, setBranchCursor] = useState<WarmupMoveNode[]>(
    () => puzzles[savedSession?.currentIdx ?? 0]?.moves ?? []
  );
  const [puzzleState, setPuzzleState] = useState<PuzzlePlayState>('playing');
  const [notice, setNotice] = useState<string | null>(null);
  const [hadMistakeOnCurrent, setHadMistakeOnCurrent] = useState(false);

  // Running session stats (tracked via refs + state so timer callbacks never read stale values)
  const [solvedCount, setSolvedCount] = useState(savedSession?.solvedCount ?? 0);
  const [attemptedCount, setAttemptedCount] = useState(savedSession?.attemptedCount ?? 0);
  const [cleanFirstTryCount, setCleanFirstTryCount] = useState(
    savedSession?.cleanFirstTryCount ?? 0
  );
  const [streak, setStreak] = useState(savedSession?.streak ?? 0);
  const [streakBest, setStreakBest] = useState(savedSession?.streakBest ?? 0);

  const statsRef = useRef({
    solvedCount: savedSession?.solvedCount ?? 0,
    attemptedCount: savedSession?.attemptedCount ?? 0,
    cleanFirstTryCount: savedSession?.cleanFirstTryCount ?? 0,
    streakBest: savedSession?.streakBest ?? 0,
    missedIds: new Set<string>(savedSession?.missedIds ?? []),
    countedIndices: new Set<number>(savedSession?.countedIndices ?? []),
    startedAtMs: savedSession?.startedAtMs ?? (autoStart ? Date.now() : 0),
    deadlineMs:
      savedSession?.deadlineMs ??
      (autoStart ? Date.now() + durationSec * 1000 : 0),
    finished: false,
  });
  const timerIdsRef = useRef<number[]>([]);

  const clearScheduled = useCallback(() => {
    for (const tid of timerIdsRef.current) window.clearTimeout(tid);
    timerIdsRef.current = [];
  }, []);

  useEffect(() => () => clearScheduled(), [clearScheduled]);

  const currentPuzzle = puzzles[currentIdx] ?? null;

  const finishSession = useCallback(
    (reason: 'completed' | 'time' | 'lives') => {
      if (statsRef.current.finished) return;
      statsRef.current.finished = true;
      clearScheduled();
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        // ignore storage errors
      }
      setPhase('finished');
      if (soundEnabled) playFanfare();

      const elapsedSec = Math.min(
        durationSec,
        Math.max(
          1,
          Math.round((Date.now() - statsRef.current.startedAtMs) / 1000)
        )
      );
      const attempted = statsRef.current.attemptedCount;
      const clean = statsRef.current.cleanFirstTryCount;
      const accuracyPct =
        attempted > 0 ? Math.round((clean / attempted) * 100) : 0;

      onComplete(
        {
          studentUid,
          displayName,
          solvedCount: statsRef.current.solvedCount,
          attemptedCount: attempted,
          cleanFirstTryCount: clean,
          accuracyPct,
          streakBest: statsRef.current.streakBest,
          elapsedSec,
          totalPuzzles: puzzles.length,
          missedPuzzleIds: Array.from(statsRef.current.missedIds),
        },
        reason
      );
    },
    [
      clearScheduled,
      soundEnabled,
      durationSec,
      onComplete,
      studentUid,
      displayName,
      puzzles.length,
    ]
  );

  // Persist partial recap progress so a page refresh resumes at the same puzzle & remaining deadline
  useEffect(() => {
    if (phase !== 'playing' || statsRef.current.finished) return;
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          currentIdx,
          deadlineMs: statsRef.current.deadlineMs,
          solvedCount: statsRef.current.solvedCount,
          attemptedCount: statsRef.current.attemptedCount,
          cleanFirstTryCount: statsRef.current.cleanFirstTryCount,
          streak,
          streakBest: statsRef.current.streakBest,
          lives,
          missedIds: Array.from(statsRef.current.missedIds),
          countedIndices: Array.from(statsRef.current.countedIndices),
          startedAtMs: statsRef.current.startedAtMs,
        })
      );
    } catch {
      // ignore storage errors
    }
  }, [phase, storageKey, currentIdx, solvedCount, attemptedCount, streak, lives]);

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
      solvedCount: 0,
      attemptedCount: 0,
      cleanFirstTryCount: 0,
      streakBest: 0,
      missedIds: new Set<string>(),
      countedIndices: new Set<number>(),
      startedAtMs: now,
      deadlineMs: now + durationSec * 1000,
      finished: false,
    };
    setSolvedCount(0);
    setAttemptedCount(0);
    setCleanFirstTryCount(0);
    setStreak(0);
    setStreakBest(0);
    setLives(INITIAL_LIVES);
    setTimeLeft(durationSec);
    setPhase('playing');
    loadPuzzleAt(0);
  }

  // Count strictly ONE attempt per puzzle (never per move on multi-move puzzles! — Claude P0-1)
  const recordAttemptOnce = useCallback(() => {
    if (!statsRef.current.countedIndices.has(currentIdx)) {
      statsRef.current.countedIndices.add(currentIdx);
      statsRef.current.attemptedCount = statsRef.current.countedIndices.size;
      setAttemptedCount(statsRef.current.attemptedCount);
    }
  }, [currentIdx]);

  const markSolved = useCallback(
    (puzzleId: string, usedMistake: boolean) => {
      setPuzzleState('solved');
      setNotice(t.classPage.warmup.runner.statusCorrect);
      if (soundEnabled) playCorrectChime();

      statsRef.current.solvedCount += 1;
      setSolvedCount(statsRef.current.solvedCount);

      if (!usedMistake) {
        statsRef.current.cleanFirstTryCount += 1;
        setCleanFirstTryCount(statsRef.current.cleanFirstTryCount);
        setStreak((prev) => {
          const next = prev + 1;
          if (next > statsRef.current.streakBest) {
            statsRef.current.streakBest = next;
            setStreakBest(next);
          }
          return next;
        });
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
      soundEnabled,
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
      setNotice(customComment || t.classPage.warmup.runner.statusWrong);
      if (soundEnabled) playWrongTone();
      setHadMistakeOnCurrent(true);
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
      t.classPage.warmup.runner.statusWrong,
      soundEnabled,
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
      if (soundEnabled) playStoneClick();
      recordAttemptOnce();
      setPlayedMoves(nextMoves);
      markWrong(currentPuzzle.id);
      return;
    }

    if (soundEnabled) playStoneClick();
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

    // Leaf wrong
    if (matched.outcome === 'wrong' && matched.children.length === 0) {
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
      if (soundEnabled) playStoneClick();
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
    if (!hadMistakeOnCurrent && puzzleState === 'playing') {
      statsRef.current.attemptedCount += 1;
      setAttemptedCount(statsRef.current.attemptedCount);
    }
    setHadMistakeOnCurrent(true);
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
      ? Math.round((cleanFirstTryCount / attemptedCount) * 100)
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

  if (phase === 'finished' || !currentPuzzle) {
    return null;
  }

  const urgentTime = timeLeft <= 20;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      {/* Live HUD Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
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
          <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs text-amber-900">
            🔥 {streak}
          </span>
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
          <button
            type="button"
            onClick={() => setSoundEnabled((s) => !s)}
            className="cursor-pointer rounded border border-stone-300 px-2 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
          >
            {soundEnabled
              ? `🔊 ${t.classPage.warmup.runner.soundOn}`
              : `🔇 ${t.classPage.warmup.runner.soundOff}`}
          </button>
          <button
            type="button"
            onClick={() => finishSession('completed')}
            className="cursor-pointer rounded bg-stone-900 px-2.5 py-1 text-xs font-semibold text-white hover:bg-stone-800"
          >
            {t.classPage.warmup.runner.finishBtn}
          </button>
        </div>
      </div>

      {/* Board + Turn Prompt */}
      <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs sm:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {currentPuzzle.sourceCategory && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                  currentPuzzle.sourceCategory === 'teacher'
                    ? 'bg-teal-100 text-teal-900'
                    : currentPuzzle.sourceCategory === 'pro'
                      ? 'bg-purple-100 text-purple-900'
                      : 'bg-sky-100 text-sky-900'
                }`}
              >
                {
                  t.author.tagging.sourceCategories[
                    currentPuzzle.sourceCategory
                  ]
                }
              </span>
            )}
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

          <span className="text-xs text-stone-400">
            {solvedCount} {t.classPage.warmup.colSolved} · 🔥 {streakBest}
          </span>
        </div>

        <div className="mx-auto max-w-[500px]">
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
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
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
                : `${t.classPage.warmup.runner.nextBtn} →`}
            </button>
          </div>
        </div>

        <p className="mt-3 border-t border-stone-100 pt-2.5 text-[11px] leading-relaxed text-stone-500">
          {t.classPage.warmup.runner.katagoNote}
        </p>
      </div>
    </div>
  );
}
