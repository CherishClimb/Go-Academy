import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardPoint,
} from './AuthorGoBoard';
import { VariationTreeGraph } from './VariationTreeGraph';
import { fmt, useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import {
  playCorrectChime,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import {
  buildUnifiedMoveTree,
  resolveTreePath,
} from '../lib/variationTree';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type { VariationMoveNode } from '../types/puzzle';

/** 1 = 1-step best move, 5 = 5 player moves, 10 = 10 player moves, 0 = full variation tree */
export type ChallengeDepth = 1 | 5 | 10 | 0;

export interface DojoChallengeItem {
  id: string;
  puzzle: AuthorDraftPuzzle;
  sourceLabel?: string;
}

export interface DojoPuzzleChallengerProps {
  items: readonly DojoChallengeItem[];
  emptyMessage: string;
  /** Called the first time a user makes a wrong move on an item -> adds to Missed Vault */
  onRecordMiss: (item: DojoChallengeItem) => void;
  /** Called when an item is solved cleanly (0 mistakes & no solution peek) */
  onRecordCleanSolve?: (item: DojoChallengeItem) => void;
  /** Optional button in Vault mode to remove a mastered item from the Missed Vault */
  onMarkMastered?: (item: DojoChallengeItem) => void;
  isVaultMode?: boolean;
}

function getOpponentReplyIndex(children: readonly VariationMoveNode[]): number {
  if (children.length === 0) return -1;
  const rightIdx = children.findIndex((c) => c.outcome === 'right');
  return rightIdx >= 0 ? rightIdx : 0;
}

function getBoardBranchMarkersForNodes(
  nodes: readonly VariationMoveNode[]
): BoardBranchMarker[] {
  const rank = (o?: string) => (o === 'right' ? 0 : o === 'wrong' ? 1 : 2);
  const sorted = [...nodes].sort((a, b) => rank(a.outcome) - rank(b.outcome));
  const out: BoardBranchMarker[] = [];
  const seen = new Set<string>();
  let letterIdx = 0;
  for (const n of sorted) {
    if (n.pass || n.x === undefined || n.y === undefined) continue;
    const key = `${n.x},${n.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (letterIdx >= 12) break;
    out.push({
      x: n.x,
      y: n.y,
      label: String.fromCharCode(65 + letterIdx),
      outcome: n.outcome ?? 'unknown',
    });
    letterIdx += 1;
  }
  return out;
}

export function DojoPuzzleChallenger({
  items,
  emptyMessage,
  onRecordMiss,
  onRecordCleanSolve,
  onMarkMastered,
  isVaultMode = false,
}: DojoPuzzleChallengerProps) {
  const { t } = useI18n();
  const dc = t.dojo.challenge;

  const [depth, setDepth] = useState<ChallengeDepth>(1);
  const [idx, setIdx] = useState(0);
  const [zoomLocal, setZoomLocal] = useState(false);

  // Interactive challenge state
  const [activePath, setActivePath] = useState<number[]>([]);
  const [userMovesDone, setUserMovesDone] = useState(0);
  const [status, setStatus] = useState<'playing' | 'waiting' | 'wrong' | 'solved'>('playing');
  const [wrongFlashPt, setWrongFlashPt] = useState<BoardPoint | null>(null);
  const [missedCurrent, setMissedCurrent] = useState(false);
  const [peekedSolution, setPeekedSolution] = useState(false);

  // Solution mode state (shows A/B/C + VariationTreeGraph)
  const [showSolution, setShowSolution] = useState(false);
  const [solutionPath, setSolutionPath] = useState<number[]>([]);

  // Session counters
  const [solvedIds, setSolvedIds] = useState<Set<string>>(() => new Set());
  const [missedIds, setMissedIds] = useState<Set<string>>(() => new Set());

  const timerRef = useRef<number | null>(null);

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => clearPendingTimer();
  }, [clearPendingTimer]);

  // Clamp idx when items list shrinks (e.g. removing from vault)
  useEffect(() => {
    if (items.length === 0) {
      setIdx(0);
    } else if (idx >= items.length) {
      setIdx(items.length - 1);
    }
  }, [items.length, idx]);

  const currentItem = items[idx] ?? null;

  const roots = useMemo<VariationMoveNode[]>(() => {
    if (!currentItem) return [];
    return buildUnifiedMoveTree(currentItem.puzzle);
  }, [currentItem]);

  const resetCurrentPuzzle = useCallback(
    (keepMissFlag = false) => {
      clearPendingTimer();
      setActivePath([]);
      setUserMovesDone(0);
      setStatus('playing');
      setWrongFlashPt(null);
      setShowSolution(false);
      setSolutionPath([]);
      if (!keepMissFlag) {
        setMissedCurrent(false);
        setPeekedSolution(false);
      }
    },
    [clearPendingTimer]
  );

  useEffect(() => {
    resetCurrentPuzzle(false);
  }, [currentItem?.id, depth, resetCurrentPuzzle]);

  // Resolve current displayed moves on the board (either Solution Tree path OR live Challenge path)
  const displayPath = showSolution ? solutionPath : activePath;
  const resolved = useMemo(
    () => resolveTreePath(roots, displayPath),
    [roots, displayPath]
  );

  const displayedMoves = useMemo<GameMove[]>(() => {
    if (wrongFlashPt && currentItem) {
      return [
        ...resolved.moves,
        {
          type: 'play',
          color: currentItem.puzzle.toPlay,
          x: wrongFlashPt.x,
          y: wrongFlashPt.y,
        },
      ];
    }
    return resolved.moves;
  }, [resolved.moves, wrongFlashPt, currentItem]);

  const boardSnap = useMemo(() => {
    if (!currentItem) {
      return { stones: [], lastMove: null, toPlay: 'B' as const };
    }
    return replayVariationToStep(
      currentItem.puzzle.boardSize,
      currentItem.puzzle.stones,
      currentItem.puzzle.toPlay,
      displayedMoves,
      displayedMoves.length
    );
  }, [currentItem, displayedMoves]);

  // Crop bounds when local zoom is toggled ON
  const cropBounds = useMemo(() => {
    if (!zoomLocal || !currentItem || currentItem.puzzle.boardSize <= 9) {
      return null;
    }
    const pts: BoardPoint[] = [];
    for (const r of roots) {
      if (!r.pass && r.x !== undefined && r.y !== undefined) {
        pts.push({ x: r.x, y: r.y });
      }
    }
    if (pts.length === 0) {
      for (const s of currentItem.puzzle.stones) pts.push({ x: s.x, y: s.y });
    }
    if (pts.length === 0) return null;
    return computeCropBounds(currentItem.puzzle.boardSize, pts, 4);
  }, [zoomLocal, currentItem, roots]);

  // In Solution mode: show ALL green A/B/C... (and red bad moves) at the current tree cursor!
  const solutionMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (!showSolution) return [];
    const nextNodes = resolved.children;
    if (nextNodes.length > 0) {
      return getBoardBranchMarkersForNodes(nextNodes);
    }
    return [];
  }, [showSolution, resolved.children]);

  const handleBoardAction = useCallback(
    (x: number, y: number) => {
      if (!currentItem) return;

      // In Solution mode: clicking a marked A/B/C point steps into that branch!
      if (showSolution) {
        const hitIdx = resolved.children.findIndex(
          (n) => !n.pass && n.x === x && n.y === y
        );
        if (hitIdx >= 0) {
          setSolutionPath((prev) => [...prev, hitIdx]);
          playStoneClick();
        }
        return;
      }

      if (status !== 'playing') return;
      if (boardSnap.stones.some((s) => s.x === x && s.y === y)) return;

      const candidates = resolved.children;
      // Rule: ANY green AI solution (`outcome === 'right'`) counts as CORRECT!
      const matchedRightIdx = candidates.findIndex(
        (n) => !n.pass && n.x === x && n.y === y && n.outcome === 'right'
      );

      if (matchedRightIdx >= 0) {
        const matchedNode = candidates[matchedRightIdx];
        const nextPath = [...activePath, matchedRightIdx];
        const nextUserMoves = userMovesDone + 1;
        setActivePath(nextPath);
        setUserMovesDone(nextUserMoves);
        playStoneClick();

        const reachedDepthGoal = depth > 0 && nextUserMoves >= depth;
        const oppIdx = getOpponentReplyIndex(matchedNode.children);

        if (reachedDepthGoal || oppIdx < 0) {
          setStatus('solved');
          playCorrectChime();
          setSolvedIds((prev) => new Set(prev).add(currentItem.id));
          if (!missedCurrent && !peekedSolution) {
            onRecordCleanSolve?.(currentItem);
          }
          return;
        }

        // Auto-play opponent's reply along the green solution tree
        setStatus('waiting');
        clearPendingTimer();
        timerRef.current = window.setTimeout(() => {
          const replyNode = matchedNode.children[oppIdx];
          const afterOppPath = [...nextPath, oppIdx];
          setActivePath(afterOppPath);
          playStoneClick();

          const hasNextUserGreen = replyNode.children.some(
            (c) => c.outcome === 'right'
          );
          if (!hasNextUserGreen) {
            setStatus('solved');
            playCorrectChime();
            setSolvedIds((prev) => new Set(prev).add(currentItem.id));
            if (!missedCurrent && !peekedSolution) {
              onRecordCleanSolve?.(currentItem);
            }
          } else {
            setStatus('playing');
          }
        }, 280);
      } else {
        // WRONG move -> play tone, show flash, auto-record into Missed Vault, and auto-REDO!
        playWrongTone();
        setWrongFlashPt({ x, y });
        setStatus('wrong');

        if (!missedCurrent) {
          setMissedCurrent(true);
          setMissedIds((prev) => new Set(prev).add(currentItem.id));
          onRecordMiss(currentItem);
        }

        clearPendingTimer();
        timerRef.current = window.setTimeout(() => {
          setWrongFlashPt(null);
          setStatus('playing');
        }, 650);
      }
    },
    [
      currentItem,
      showSolution,
      resolved.children,
      status,
      boardSnap.stones,
      activePath,
      userMovesDone,
      depth,
      missedCurrent,
      peekedSolution,
      onRecordCleanSolve,
      onRecordMiss,
      clearPendingTimer,
    ]
  );

  const handleOpenSolution = () => {
    clearPendingTimer();
    setWrongFlashPt(null);
    setPeekedSolution(true);
    setShowSolution(true);
    setSolutionPath([]);
  };

  if (items.length === 0 || !currentItem) {
    return (
      <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
        <p className="text-3xl">🎯</p>
        <p className="mt-2 text-sm font-bold text-stone-700">{emptyMessage}</p>
      </div>
    );
  }

  const rootRightCount = roots.filter((r) => r.outcome === 'right').length;

  return (
    <div className="space-y-3">
      {/* Compact Top Control Bar: Challenge Depth + Question Navigator + Stats */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white px-4 py-2.5 shadow-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-bold text-stone-600">
            {dc.depthLabel}:
          </span>
          {(
            [
              { val: 1 as const, label: dc.depth1 },
              { val: 5 as const, label: dc.depth5 },
              { val: 10 as const, label: dc.depth10 },
              { val: 0 as const, label: dc.depthFull },
            ] as const
          ).map((opt) => (
            <button
              key={opt.val}
              type="button"
              onClick={() => setDepth(opt.val)}
              className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold transition ${
                depth === opt.val
                  ? 'bg-stone-900 text-white shadow-2xs'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 font-bold text-emerald-800">
            ✅ {solvedIds.size}
          </span>
          <span className="rounded-full bg-rose-50 px-2.5 py-0.5 font-bold text-rose-800">
            📕 {missedIds.size}
          </span>
          <span className="font-mono font-bold text-stone-600">
            {idx + 1} / {items.length}
          </span>
          <button
            type="button"
            disabled={idx <= 0}
            onClick={() => setIdx((n) => Math.max(0, n - 1))}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
          >
            ◀
          </button>
          <button
            type="button"
            disabled={idx >= items.length - 1}
            onClick={() => setIdx((n) => Math.min(items.length - 1, n + 1))}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
          >
            ▶
          </button>
        </div>
      </div>

      {/* Main 2-Column Interactive Challenge Stage (Full-Visible Big Board + Right Control & Solution Tree!) */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_400px]">
        {/* LEFT: Big Full-Visible Interactive Go Board */}
        <div className="flex flex-col items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${
                  currentItem.puzzle.toPlay === 'B'
                    ? 'bg-stone-900 text-white'
                    : 'border border-stone-300 bg-white text-stone-900'
                }`}
              >
                {currentItem.puzzle.toPlay === 'B'
                  ? `● ${dc.blackToPlay}`
                  : `○ ${dc.whiteToPlay}`}
              </span>
              <h3 className="text-sm font-extrabold text-stone-900">
                {currentItem.puzzle.title}
              </h3>
              {currentItem.sourceLabel && (
                <span className="rounded bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-600">
                  {currentItem.sourceLabel}
                </span>
              )}
            </div>

            {currentItem.puzzle.boardSize > 9 && (
              <button
                type="button"
                onClick={() => setZoomLocal((v) => !v)}
                className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold ${
                  zoomLocal
                    ? 'bg-indigo-600 text-white'
                    : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                }`}
              >
                {zoomLocal ? dc.fullBoardBtn : dc.localZoomBtn}
              </button>
            )}
          </div>

          <div className="mx-auto w-full max-w-[min(100%,calc(100vh-250px))]">
            <AuthorGoBoard
              boardSize={currentItem.puzzle.boardSize}
              stones={boardSnap.stones}
              lastMove={boardSnap.lastMove}
              cropBounds={cropBounds}
              branchMarkers={solutionMarkers}
              interactive
              activeTool="play"
              playColor={boardSnap.toPlay}
              onPointAction={(x, y) => handleBoardAction(x, y)}
              ariaLabel={currentItem.puzzle.title}
            />
          </div>
        </div>

        {/* RIGHT: Feedback Status, Actions (Redo / Solution / Next), and Solution Variation Tree */}
        <aside className="flex flex-col gap-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
          {/* Status Banner */}
          {showSolution ? (
            <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2.5 text-xs font-bold text-indigo-950">
              💡 {fmt(dc.solutionShownBanner, { count: rootRightCount })}
            </div>
          ) : status === 'solved' ? (
            <div className="rounded-xl border-2 border-emerald-300 bg-emerald-50 px-3.5 py-3 text-sm font-extrabold text-emerald-900">
              ✅ {dc.correctBanner}
            </div>
          ) : status === 'wrong' ? (
            <div className="rounded-xl border-2 border-rose-300 bg-rose-50 px-3.5 py-3 text-sm font-extrabold text-rose-900">
              ❌ {dc.wrongAutoRedoBanner}
            </div>
          ) : (
            <div className="rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-xs font-semibold text-stone-700">
              {currentItem.puzzle.objective || dc.defaultPrompt}
              {depth !== 1 && userMovesDone > 0 && (
                <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-900">
                  {fmt(dc.stepProgressBadge, {
                    done: userMovesDone,
                    target: depth === 0 ? '∞' : String(depth),
                  })}
                </span>
              )}
              <p className="mt-1 text-[11px] font-normal text-stone-500">
                {dc.anyGreenRightHint}
              </p>
            </div>
          )}

          {/* Core Action Buttons: Redo | Solution | Next */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => resetCurrentPuzzle(true)}
              className="cursor-pointer rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs font-bold text-stone-800 hover:bg-stone-50"
            >
              ↺ {dc.redoBtn}
            </button>
            {showSolution ? (
              <button
                type="button"
                onClick={() => {
                  setShowSolution(false);
                  setSolutionPath([]);
                }}
                className="cursor-pointer rounded-xl bg-stone-900 px-3 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                🎯 {dc.backToChallengeBtn}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleOpenSolution}
                className="cursor-pointer rounded-xl border border-indigo-300 bg-indigo-50 px-3 py-2 text-xs font-bold text-indigo-900 hover:bg-indigo-100"
              >
                💡 {dc.solutionBtn}
              </button>
            )}
          </div>

          {/* Next Puzzle & Vault Mastered Action */}
          <div className="flex flex-wrap gap-2">
            {isVaultMode && onMarkMastered && (
              <button
                type="button"
                onClick={() => onMarkMastered(currentItem)}
                className="flex-1 cursor-pointer rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
              >
                ✓ {dc.markMasteredBtn}
              </button>
            )}
            <button
              type="button"
              disabled={idx >= items.length - 1}
              onClick={() => setIdx((n) => Math.min(items.length - 1, n + 1))}
              className="flex-1 cursor-pointer rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
            >
              {dc.nextPuzzleBtn} →
            </button>
          </div>

          {/* Solution View: Quick A/B/C Buttons + Full Interactive VariationTreeGraph! */}
          {showSolution && (
            <div className="space-y-2 border-t border-stone-200 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-xs font-bold text-stone-800">
                  🌳 {dc.solutionTreeHeading}
                </span>
                {solutionPath.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSolutionPath([])}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-50"
                  >
                    ↩ {dc.resetTreeRootBtn}
                  </button>
                )}
              </div>

              {/* Quick root A/B/C switcher pills */}
              {roots.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {getBoardBranchMarkersForNodes(roots).map((mk) => {
                    const rootIdx = roots.findIndex(
                      (r) => !r.pass && r.x === mk.x && r.y === mk.y
                    );
                    const isPicked = solutionPath[0] === rootIdx;
                    return (
                      <button
                        key={mk.label}
                        type="button"
                        onClick={() => {
                          if (rootIdx >= 0) {
                            setSolutionPath([rootIdx]);
                            playStoneClick();
                          }
                        }}
                        className={`cursor-pointer rounded-full px-2.5 py-0.5 text-xs font-bold transition ${
                          isPicked
                            ? mk.outcome === 'right'
                              ? 'bg-emerald-600 text-white'
                              : 'bg-rose-600 text-white'
                            : mk.outcome === 'right'
                              ? 'border border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                              : 'border border-rose-300 bg-rose-50 text-rose-900 hover:bg-rose-100'
                        }`}
                      >
                        {mk.label} ·{' '}
                        {mk.outcome === 'right'
                          ? dc.rightLineTag
                          : dc.wrongLineTag}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="max-h-72 overflow-auto rounded-xl border border-stone-200 bg-stone-50 p-2">
                <VariationTreeGraph
                  roots={roots}
                  boardSize={currentItem.puzzle.boardSize}
                  activePath={solutionPath}
                  onSelectPath={(path) => {
                    setSolutionPath(path);
                    playStoneClick();
                  }}
                  compact
                />
              </div>
            </div>
          )}

          {/* Question List Quick Jumper */}
          <div className="mt-auto border-t border-stone-100 pt-2.5">
            <p className="mb-1.5 text-[11px] font-bold text-stone-500">
              {fmt(dc.questionNavHeading, { count: items.length })}
            </p>
            <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
              {items.map((it, i) => {
                const isCur = i === idx;
                const ok = solvedIds.has(it.id);
                const bad = missedIds.has(it.id);
                return (
                  <button
                    key={it.id}
                    type="button"
                    onClick={() => setIdx(i)}
                    className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-bold transition ${
                      isCur
                        ? 'bg-stone-900 text-white'
                        : bad
                          ? 'bg-rose-100 text-rose-900 hover:bg-rose-200'
                          : ok
                            ? 'bg-emerald-100 text-emerald-900 hover:bg-emerald-200'
                            : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {i + 1}
                    {bad ? '!' : ok ? '✓' : ''}
                  </button>
                );
              })}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
