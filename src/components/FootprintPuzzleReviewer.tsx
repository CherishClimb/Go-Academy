import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from './AuthorGoBoard';
import { VariationTreeGraph } from './VariationTreeGraph';
import { useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import {
  formatStudentObjective,
  formatStudentPuzzleTitle,
  sanitizeStudentText,
} from '../lib/localizePuzzleText';
import {
  playCorrectChime,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import { buildUnifiedMoveTree, resolveTreePath } from '../lib/variationTree';
import {
  fromAcademyPuzzle,
  isSolvable,
  judgeStudentMove,
  type WarmupMoveNode,
} from '../lib/warmupAdapter';
import {
  recordWorkbookPuzzleOutcome,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type { UserProfile } from '../types/models';
import type { VariationMoveNode } from '../types/puzzle';

function warmupNodesToStudentTree(
  nodes: readonly WarmupMoveNode[],
  locale: 'zh' | 'en' | 'de'
): VariationMoveNode[] {
  return nodes.map((n) => ({
    color: n.color,
    ...(n.pass ? { pass: true } : { x: n.x, y: n.y }),
    outcome: n.outcome,
    ...(n.comment ? { comment: sanitizeStudentText(n.comment, locale) } : {}),
    children: warmupNodesToStudentTree(n.children, locale),
  }));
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

interface FootprintPuzzleReviewerProps {
  puzzles: readonly AuthorDraftPuzzle[];
  profile: UserProfile;
  isTeacherView: boolean;
  progress: AcademyProgressDoc;
  isMistakesMode?: boolean;
}

export function FootprintPuzzleReviewer({
  puzzles,
  profile,
  isTeacherView,
  progress,
  isMistakesMode = false,
}: FootprintPuzzleReviewerProps) {
  const { locale, t } = useI18n();
  const cw = t.classPage.cleanWorkbook;

  const [puzzleIndex, setPuzzleIndex] = useState(0);
  const [playedMoves, setPlayedMoves] = useState<GameMove[]>([]);
  const [branchCursor, setBranchCursor] = useState<WarmupMoveNode[]>([]);
  const [playState, setPlayState] = useState<
    'playing' | 'waiting' | 'solved' | 'wrong'
  >('playing');
  const [hadMistake, setHadMistake] = useState(false);
  const [showSolutionTree, setShowSolutionTree] = useState(false);
  const [solutionPath, setSolutionPath] = useState<number[]>([]);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pinnedSolved, setPinnedSolved] = useState<AuthorDraftPuzzle | null>(null);
  const replyTimerRef = useRef<number | null>(null);
  const taintedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      if (replyTimerRef.current !== null) {
        window.clearTimeout(replyTimerRef.current);
      }
    };
  }, []);

  const currentPuzzle = pinnedSolved ?? puzzles[puzzleIndex] ?? null;
  const currentWarmup = useMemo(
    () => (currentPuzzle ? fromAcademyPuzzle(currentPuzzle) : null),
    [currentPuzzle]
  );
  const canSolve = currentWarmup !== null && isSolvable(currentWarmup);
  // ADR-001 & ADR-012: Students ONLY see the prepareForStudents-sanitized tree (zero winrate/scoreLead/raw AI text/unconfirmed lines)
  const variationRoots = useMemo(() => {
    if (!currentPuzzle) return [];
    if (isTeacherView) return buildUnifiedMoveTree(currentPuzzle);
    if (!currentWarmup || !canSolve) return [];
    return warmupNodesToStudentTree(currentWarmup.moves, locale);
  }, [currentPuzzle, isTeacherView, currentWarmup, canSolve, locale]);

  const resetPlay = useCallback((puzzle: AuthorDraftPuzzle | null) => {
    if (replyTimerRef.current !== null) {
      window.clearTimeout(replyTimerRef.current);
      replyTimerRef.current = null;
    }
    setPlayedMoves([]);
    setBranchCursor(puzzle ? fromAcademyPuzzle(puzzle).moves : []);
    setPlayState('playing');
    setHadMistake(Boolean(puzzle && taintedIdsRef.current.has(puzzle.id)));
    setShowSolutionTree(false);
    setSolutionPath([]);
    setFeedback(null);
  }, []);

  const activeId = currentPuzzle?.id ?? null;
  const lastResetRef = useRef<string | null>(null);
  useEffect(() => {
    if (pinnedSolved) return;
    if (puzzleIndex >= puzzles.length && puzzles.length > 0) {
      setPuzzleIndex(0);
      return;
    }
    if (lastResetRef.current !== activeId) {
      lastResetRef.current = activeId;
      resetPlay(currentPuzzle);
    }
  }, [pinnedSolved, activeId, currentPuzzle, puzzles.length, puzzleIndex, resetPlay]);

  const boardRender = useMemo(() => {
    if (!currentPuzzle) {
      return { stones: [], lastMove: null as BoardPoint | null, toPlay: 'B' as const };
    }
    if (showSolutionTree && solutionPath.length > 0) {
      const resolved = resolveTreePath(variationRoots, solutionPath);
      const snap = replayVariationToStep(
        currentPuzzle.boardSize,
        currentPuzzle.stones,
        currentPuzzle.toPlay,
        resolved.moves,
        resolved.moves.length
      );
      return { stones: snap.stones, lastMove: snap.lastMove, toPlay: snap.toPlay };
    }
    const snap = replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      playedMoves,
      playedMoves.length
    );
    return { stones: snap.stones, lastMove: snap.lastMove, toPlay: snap.toPlay };
  }, [currentPuzzle, showSolutionTree, solutionPath, variationRoots, playedMoves]);

  const cropBounds = useMemo(() => {
    if (!currentPuzzle || !zoomLocal || currentPuzzle.boardSize <= 9) return null;
    if (currentPuzzle.focusBox) return currentPuzzle.focusBox;
    const pts: BoardPoint[] = currentPuzzle.stones.map((s) => ({ x: s.x, y: s.y }));
    for (const r of currentPuzzle.rightMoves ?? []) {
      if ('x' in r && 'y' in r) pts.push({ x: r.x, y: r.y });
    }
    return pts.length > 0
      ? computeCropBounds(currentPuzzle.boardSize, pts, 3)
      : null;
  }, [currentPuzzle, zoomLocal]);

  const handleBoardClick = (x: number, y: number) => {
    if (!currentPuzzle || !currentWarmup) return;
    if (showSolutionTree || playState !== 'playing') return;
    if (boardRender.stones.some((s) => s.x === x && s.y === y)) return;

    const verdict = judgeStudentMove(currentWarmup.unlistedPolicy, branchCursor, x, y);
    if (verdict.kind === 'unconfirmed') {
      const { statusUncovered, statusNotReady } = t.classPage.warmup.runner;
      setFeedback(canSolve ? statusUncovered : statusNotReady);
      return;
    }

    playStoneClick();
    const move: GameMove = { type: 'play', color: boardRender.toPlay, x, y };
    const nextMoves = [...playedMoves, move];
    const matched = verdict.node;

    if (!matched || verdict.kind === 'wrong') {
      taintedIdsRef.current.add(currentPuzzle.id);
      setPlayedMoves(nextMoves);
      setHadMistake(true);
      const refutationReply = matched
        ? getPreferredReply(matched.children, 'wrong')
        : null;
      if (!isTeacherView) {
        void recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentPuzzle.id,
          solvedClean: false,
          fromVault: progress.vaultPuzzleIds.includes(currentPuzzle.id),
        }).catch(() => {});
      }
      if (refutationReply) {
        setPlayState('waiting');
        replyTimerRef.current = window.setTimeout(() => {
          const refMove: GameMove = refutationReply.pass
            ? { type: 'pass', color: refutationReply.color }
            : {
                type: 'play',
                color: refutationReply.color,
                x: refutationReply.x ?? 0,
                y: refutationReply.y ?? 0,
              };
          setPlayedMoves([...nextMoves, refMove]);
          playWrongTone();
          setPlayState('wrong');
          const rawComment = refutationReply.comment || matched?.comment || '';
          setFeedback(
            rawComment ? sanitizeStudentText(rawComment, locale) : cw.wrongTryAgain
          );
        }, 280);
        return;
      }
      setPlayState('wrong');
      playWrongTone();
      setFeedback(
        matched?.comment ? sanitizeStudentText(matched.comment, locale) : cw.wrongTryAgain
      );
      return;
    }

    const finishSolved = (comment?: string) => {
      setPlayState('solved');
      playCorrectChime();
      const wasInVault = progress.vaultPuzzleIds.includes(currentPuzzle.id);
      const isClean = !hadMistake && !taintedIdsRef.current.has(currentPuzzle.id);
      if (isMistakesMode && wasInVault && isClean) {
        setPinnedSolved(currentPuzzle);
      }
      setFeedback(
        comment ? sanitizeStudentText(comment, locale) : cw.solvedCleanMsg
      );
      if (!isTeacherView) {
        void recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentPuzzle.id,
          solvedClean: isClean,
          fromVault: wasInVault,
        }).catch(() => {});
      }
    };

    const reply = getPreferredReply(matched.children, 'right');
    setPlayedMoves(nextMoves);
    if (!reply) {
      finishSolved(matched.comment);
      return;
    }

    setPlayState('waiting');
    replyTimerRef.current = window.setTimeout(() => {
      const replyMove: GameMove = reply.pass
        ? { type: 'pass', color: reply.color }
        : {
            type: 'play',
            color: reply.color,
            x: reply.x ?? 0,
            y: reply.y ?? 0,
          };
      setPlayedMoves([...nextMoves, replyMove]);
      playStoneClick();
      if (reply.children.length === 0) {
        finishSolved(reply.comment);
      } else {
        setBranchCursor(reply.children);
        setPlayState('playing');
      }
    }, 300);
  };

  if (!currentPuzzle) {
    return (
      <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-8 text-center text-xs font-bold text-emerald-900">
        🎉{' '}
        {locale === 'zh'
          ? '全部复习完啦！'
          : locale === 'de'
            ? 'Alles geschafft!'
            : 'All reviewed!'}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-stone-100 px-2.5 py-0.5 font-bold text-stone-700">
            {Math.min(puzzleIndex + 1, Math.max(1, puzzles.length))} /{' '}
            {Math.max(1, puzzles.length)}
          </span>
          <span className="font-bold text-stone-800">
            {currentPuzzle.toPlay === 'B'
              ? `● ${cw.blackToPlay}`
              : `○ ${cw.whiteToPlay}`}
          </span>
          <span className="text-stone-500">
            {formatStudentObjective(currentPuzzle.objective, locale)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {currentPuzzle.boardSize > 9 && (
            <button
              type="button"
              onClick={() => setZoomLocal((v) => !v)}
              className="cursor-pointer rounded-md border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
            >
              {zoomLocal ? cw.fullBoardBtn : cw.localZoomBtn}
            </button>
          )}
          <button
            type="button"
            onClick={() => resetPlay(currentPuzzle)}
            className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-50"
          >
            ↺ {t.home.dailyPuzzle.retryBtn}
          </button>
          {variationRoots.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (replyTimerRef.current !== null) {
                  window.clearTimeout(replyTimerRef.current);
                  replyTimerRef.current = null;
                }
                taintedIdsRef.current.add(currentPuzzle.id);
                setShowSolutionTree((v) => !v);
                setSolutionPath([]);
              }}
              className="cursor-pointer rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-900 hover:bg-amber-100"
            >
              {showSolutionTree ? cw.hideSolutionBtn : `💡 ${cw.showSolutionBtn}`}
            </button>
          )}
        </div>
      </div>

      {isTeacherView && (
        <p className="truncate text-xs font-semibold text-stone-600">
          {formatStudentPuzzleTitle(currentPuzzle.title, locale)}
        </p>
      )}

      <div className="mx-auto w-full max-w-[min(420px,calc(100vh-260px))]">
        <AuthorGoBoard
          boardSize={currentPuzzle.boardSize}
          stones={boardRender.stones}
          lastMove={boardRender.lastMove}
          cropBounds={cropBounds}
          interactive={!showSolutionTree && playState === 'playing'}
          activeTool="play"
          playColor={boardRender.toPlay}
          onPointAction={(x, y) => handleBoardClick(x, y)}
          ariaLabel={formatStudentPuzzleTitle(currentPuzzle.title, locale)}
        />
      </div>

      {feedback && (
        <div
          className={`rounded-xl border px-3 py-2 text-xs font-bold ${
            playState === 'solved'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : playState === 'wrong'
                ? 'border-rose-200 bg-rose-50 text-rose-800'
                : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          {feedback}
        </div>
      )}

      {showSolutionTree && variationRoots.length > 0 && (
        <div className="max-h-48 overflow-auto rounded-xl border border-stone-200 bg-stone-50/70 p-2.5">
          <VariationTreeGraph
            roots={variationRoots}
            boardSize={currentPuzzle.boardSize}
            activePath={solutionPath}
            onSelectPath={setSolutionPath}
            compact
          />
        </div>
      )}

      {(puzzles.length > 1 || pinnedSolved !== null) && (
        <div className="flex items-center justify-between border-t border-stone-100 pt-2.5 text-xs">
          <button
            type="button"
            disabled={puzzleIndex <= 0 && !pinnedSolved}
            onClick={() => {
              setPinnedSolved(null);
              setPuzzleIndex((i) => Math.max(0, i - 1));
            }}
            className="cursor-pointer rounded-lg border border-stone-200 bg-white px-3 py-1.5 font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
          >
            ← {locale === 'zh' ? '上一题' : locale === 'de' ? 'Zurück' : 'Prev'}
          </button>
          <button
            type="button"
            disabled={!pinnedSolved && puzzleIndex >= puzzles.length - 1}
            onClick={() => {
              if (pinnedSolved) {
                setPinnedSolved(null);
                setPuzzleIndex((i) => Math.min(i, Math.max(0, puzzles.length - 1)));
              } else {
                setPuzzleIndex((i) => Math.min(puzzles.length - 1, i + 1));
              }
            }}
            className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-1.5 font-bold text-white hover:bg-stone-800 disabled:opacity-40"
          >
            {locale === 'zh' ? '下一题' : locale === 'de' ? 'Weiter' : 'Next'} →
          </button>
        </div>
      )}
    </div>
  );
}
