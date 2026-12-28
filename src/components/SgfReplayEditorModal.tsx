import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AuthorGoBoard,
  type BoardBranchMarker,
  type BoardPoint,
  type BoardStone,
} from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import { replayPositionWithCaptures } from '../lib/goScoring';
import { parseSgf } from '../lib/sgf';
import { playStoneClick } from '../lib/stoneSound';
import { buildUnifiedMoveTree, nodeToGameMove } from '../lib/variationTree';
import {
  computeBoardWithTrialMoves,
  type ClassroomTrialMove,
} from '../services/classroomService';
import {
  getMergedGameAnalysis,
  hideReplayKeyMoment,
  restoreHiddenReplayMoments,
  updateGameMomentMeta,
  type GameKeyMoment,
  type KeyMomentKind,
} from '../services/gameAnalysisService';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum';

interface MomentBranchOption {
  label: string;
  isPlayedMove?: boolean;
  x: number;
  y: number;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
}

interface ActiveBranchState {
  moment: GameKeyMoment;
  label: string;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
  step: number;
}

function extractMainLineMoves(sgfText: string): {
  boardSize: number;
  handicap: number;
  moves: GameMove[];
} {
  const parsed = parseSgf(sgfText);
  const { tree, metadata } = parsed;
  const moves: GameMove[] = [];
  let cursor = tree.nodes[tree.rootNodeId];
  let guard = 0;
  while (cursor && cursor.children.length > 0 && guard < 1600) {
    guard += 1;
    const nextId = cursor.children[0];
    const nextNode = tree.nodes[nextId];
    if (!nextNode) break;
    if (nextNode.move) moves.push(nextNode.move);
    cursor = nextNode;
  }
  return {
    boardSize: metadata.boardSize,
    handicap: metadata.handicap,
    moves,
  };
}

function extractMomentBranches(
  puzzle: AuthorDraftPuzzle,
  playedPoint: BoardPoint | null,
  momentKind: KeyMomentKind
): MomentBranchOption[] {
  const roots = buildUnifiedMoveTree(puzzle);
  const rank = (o?: 'right' | 'wrong' | 'unknown') =>
    o === 'right' ? 0 : o === 'wrong' ? 1 : 2;
  const sorted = [...roots].sort((a, b) => rank(a.outcome) - rank(b.outcome));

  const seen = new Set<string>();
  const letterBranches: MomentBranchOption[] = [];
  let playedBranch: MomentBranchOption | null = null;

  for (const root of sorted) {
    if (root.pass || root.x === undefined || root.y === undefined) continue;
    const key = `${root.x},${root.y}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const rootOutcome: 'right' | 'wrong' | 'unknown' = root.outcome ?? 'unknown';
    const seq: GameMove[] = [nodeToGameMove(root)];
    let cursor = root;
    let guard = 0;
    while (cursor.children.length > 0 && guard < 80) {
      guard += 1;
      const next =
        cursor.children.find((c) => c.outcome === rootOutcome) ??
        cursor.children[0];
      if (!next) break;
      seq.push(nodeToGameMove(next));
      cursor = next;
    }

    const isOriginalPlayed =
      playedPoint !== null &&
      root.x === playedPoint.x &&
      root.y === playedPoint.y;

    if (isOriginalPlayed) {
      playedBranch = {
        label: '',
        isPlayedMove: true,
        x: root.x,
        y: root.y,
        outcome: momentKind === 'brilliant' ? 'right' : 'wrong',
        moves: seq,
      };
      continue;
    }

    if (letterBranches.length >= 12) continue;
    const label = String.fromCharCode(65 + letterBranches.length);
    letterBranches.push({
      label,
      x: root.x,
      y: root.y,
      outcome: rootOutcome,
      moves: seq,
    });
  }

  if (!playedBranch && playedPoint) {
    playedBranch = {
      label: '',
      isPlayedMove: true,
      x: playedPoint.x,
      y: playedPoint.y,
      outcome: momentKind === 'brilliant' ? 'right' : 'wrong',
      moves: [],
    };
  }

  return playedBranch ? [...letterBranches, playedBranch] : letterBranches;
}

export interface SgfReplayEditorModalProps {
  analysisId: string;
  classId: string;
  title: string;
  sourceFileName: string;
  sgf: string;
  initialMoments: readonly GameKeyMoment[];
  initialHiddenMoves: readonly number[];
  actorUid: string;
  onChanged: (nextMoments: GameKeyMoment[], nextHidden: number[]) => void;
  onOpenQuickTag: () => void;
  onOpenInLiveClass?: () => void;
  onClose: () => void;
}

export function SgfReplayEditorModal({
  analysisId,
  classId,
  title,
  sourceFileName,
  sgf,
  initialMoments,
  initialHiddenMoves,
  actorUid,
  onChanged,
  onOpenQuickTag,
  onOpenInLiveClass,
  onClose,
}: SgfReplayEditorModalProps) {
  const { t } = useI18n();
  const ls = t.classPage.liveStage;
  const ed = t.sgfLibrary.editor;

  const parsedGame = useMemo(() => {
    try {
      return extractMainLineMoves(sgf);
    } catch {
      return { boardSize: 19, handicap: 0, moves: [] as GameMove[] };
    }
  }, [sgf]);

  const [moments, setMoments] = useState<GameKeyMoment[]>(() => [
    ...initialMoments,
  ]);
  const [hiddenMoves, setHiddenMoves] = useState<number[]>(() => [
    ...initialHiddenMoves,
  ]);
  const [moveIndex, setMoveIndex] = useState<number>(() =>
    initialMoments[0]
      ? Math.min(initialMoments[0].moveNumber, parsedGame.moves.length)
      : 0
  );
  const [activeBranch, setActiveBranch] = useState<ActiveBranchState | null>(
    null
  );
  const [trialMoves, setTrialMoves] = useState<ClassroomTrialMove[]>([]);
  const [stoneMode, setStoneMode] = useState<'auto' | 'B' | 'W'>('auto');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentMoment = useMemo(
    () => moments.find((m) => m.moveNumber === moveIndex) ?? null,
    [moments, moveIndex]
  );

  const currentBranches = useMemo<MomentBranchOption[]>(() => {
    const target = activeBranch?.moment ?? currentMoment;
    if (!target) return [];
    const mv = parsedGame.moves[target.moveNumber - 1];
    const playedPt: BoardPoint | null =
      mv && mv.type === 'play' ? { x: mv.x, y: mv.y } : null;
    return extractMomentBranches(target.puzzle, playedPt, target.kind);
  }, [activeBranch, currentMoment, parsedGame.moves]);

  // Base board position (either main game at moveIndex or active variation at activeBranch.step)
  const baseBoard = useMemo<{
    boardSize: number;
    stones: BoardStone[];
    toPlay: StoneColor;
    lastMove: BoardPoint | null;
  }>(() => {
    if (activeBranch) {
      const snap = replayVariationToStep(
        activeBranch.moment.puzzle.boardSize,
        activeBranch.moment.puzzle.stones,
        activeBranch.moment.puzzle.toPlay,
        activeBranch.moves,
        activeBranch.step
      );
      return {
        boardSize: activeBranch.moment.puzzle.boardSize,
        stones: snap.stones,
        toPlay: snap.toPlay,
        lastMove: snap.lastMove,
      };
    }
    const clamped = Math.max(0, Math.min(moveIndex, parsedGame.moves.length));
    const slice = parsedGame.moves.slice(0, clamped);
    const replayed = replayPositionWithCaptures(
      parsedGame.boardSize as 9 | 13 | 19,
      slice,
      parsedGame.handicap
    );
    const stones: BoardStone[] = [];
    for (let y = 0; y < parsedGame.boardSize; y += 1) {
      for (let x = 0; x < parsedGame.boardSize; x += 1) {
        const c = replayed.board[y]?.[x];
        if (c === 'B' || c === 'W') stones.push({ x, y, color: c });
      }
    }
    const latest = slice[slice.length - 1];
    const lastMove =
      latest && latest.type === 'play' ? { x: latest.x, y: latest.y } : null;
    return {
      boardSize: parsedGame.boardSize,
      stones,
      toPlay: replayed.toPlay,
      lastMove,
    };
  }, [activeBranch, moveIndex, parsedGame]);

  const renderedBoard = useMemo(() => {
    const res = computeBoardWithTrialMoves(
      baseBoard.boardSize,
      baseBoard.stones,
      trialMoves
    );
    return {
      stones: res.stones,
      lastMove: res.lastMove ?? baseBoard.lastMove,
    };
  }, [baseBoard, trialMoves]);

  const nextAutoColor: StoneColor = useMemo(() => {
    if (trialMoves.length === 0) return baseBoard.toPlay;
    return trialMoves[trialMoves.length - 1].color === 'B' ? 'W' : 'B';
  }, [trialMoves, baseBoard.toPlay]);

  const effectivePlayColor: StoneColor =
    stoneMode === 'auto' ? nextAutoColor : stoneMode;

  const boardBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (activeBranch || !currentMoment || trialMoves.length > 0) return [];
    return currentBranches.map((b) => ({
      x: b.x,
      y: b.y,
      label: b.label,
      outcome: b.outcome,
    }));
  }, [activeBranch, currentMoment, trialMoves.length, currentBranches]);

  const stepMainLine = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(next, parsedGame.moves.length));
      setMoveIndex(clamped);
      setActiveBranch(null);
      setTrialMoves([]);
    },
    [parsedGame.moves.length]
  );

  const stepBranch = useCallback((nextStep: number) => {
    setActiveBranch((prev) => {
      if (!prev) return null;
      const clamped = Math.max(0, Math.min(nextStep, prev.moves.length));
      return { ...prev, step: clamped };
    });
    setTrialMoves([]);
  }, []);

  const enterBranch = useCallback(
    (moment: GameKeyMoment, opt: MomentBranchOption) => {
      setActiveBranch({
        moment,
        label:
          opt.label ||
          (moment.kind === 'brilliant'
            ? ls.replay.brilliantLabel
            : ls.replay.mistakeLabel),
        outcome: opt.outcome,
        moves: opt.moves,
        step: Math.min(1, opt.moves.length),
      });
      setTrialMoves([]);
    },
    [ls.replay.brilliantLabel, ls.replay.mistakeLabel]
  );

  // Keyboard navigation (← / → / Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (activeBranch) stepBranch(activeBranch.step - 1);
        else stepMainLine(moveIndex - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (activeBranch) stepBranch(activeBranch.step + 1);
        else stepMainLine(moveIndex + 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (activeBranch) {
          setActiveBranch(null);
          setTrialMoves([]);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeBranch, moveIndex, stepBranch, stepMainLine, onClose]);

  const handlePointClick = (x: number, y: number, button: 'left' | 'right') => {
    if (button === 'right') {
      setTrialMoves((prev) => prev.slice(0, -1));
      return;
    }

    // 1) Clicking a green/red A/B/C marker (or played move with stored refutation)
    if (!activeBranch && currentMoment && trialMoves.length === 0) {
      const hit = currentBranches.find(
        (b) => b.x === x && b.y === y && b.moves.length > 0
      );
      if (hit) {
        playStoneClick();
        enterBranch(currentMoment, hit);
        return;
      }
    }

    // 2) Free-play Black/White stones anywhere empty
    if (renderedBoard.stones.some((s) => s.x === x && s.y === y)) return;
    playStoneClick();
    setTrialMoves((prev) => [
      ...prev,
      {
        x,
        y,
        color: effectivePlayColor,
        byUid: actorUid,
        byName: '',
      },
    ]);
  };

  // Hide a key moment from THIS game's replay ONLY (never deletes or modifies problemPool!)
  const handleHideMoment = async (moveNumber: number) => {
    setBusy(true);
    setError(null);
    try {
      const nextHidden = await hideReplayKeyMoment({
        gameId: analysisId,
        classId,
        moments,
        hiddenMoveNumbers: hiddenMoves,
        moveNumber,
        actorUid,
      });
      const nextMoments = moments.filter((m) => m.moveNumber !== moveNumber);
      setHiddenMoves(nextHidden);
      setMoments(nextMoments);
      if (activeBranch?.moment.moveNumber === moveNumber) {
        setActiveBranch(null);
        setTrialMoves([]);
      }
      onChanged(nextMoments, nextHidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreHidden = async () => {
    setBusy(true);
    setError(null);
    try {
      await restoreHiddenReplayMoments({
        gameId: analysisId,
        classId,
        moments,
        actorUid,
      });
      const restored = await getMergedGameAnalysis(analysisId, sourceFileName);
      setHiddenMoves([]);
      setMoments(restored);
      onChanged(restored, []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleKind = async (moveNumber: number) => {
    const target = moments.find((m) => m.moveNumber === moveNumber);
    if (!target) return;
    const nextKind: KeyMomentKind =
      target.kind === 'brilliant' ? 'mistake' : 'brilliant';
    setBusy(true);
    setError(null);
    try {
      const updated = await updateGameMomentMeta({
        gameId: analysisId,
        classId,
        moments,
        moveNumber,
        patch: { kind: nextKind },
        actorUid,
      });
      setMoments(updated);
      onChanged(updated, hiddenMoves);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/60 p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 px-5 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-base font-extrabold text-stone-900">
              🔍 {title}
            </h2>
            <p className="text-[11px] text-stone-500">{ed.subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {moments.length > 0 && (
              <button
                type="button"
                onClick={onOpenQuickTag}
                className="cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
              >
                🏷️ {ed.openQuickTagBtn} ({moments.length})
              </button>
            )}
            {onOpenInLiveClass && (
              <button
                type="button"
                onClick={onOpenInLiveClass}
                className="cursor-pointer rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
              >
                🎓 {t.sgfLibrary.reviewInClassBtn}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
            >
              {t.common.close}
            </button>
          </div>
        </div>

        {error && (
          <div className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-xs text-rose-800">
            {error}
          </div>
        )}

        {/* Main 2-Column Body */}
        <div className="grid flex-1 gap-4 overflow-y-auto p-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          {/* LEFT: Stepper + Big Board + Free Stone Bar */}
          <div className="space-y-3">
            {/* Unified Stepper Bar (Main Game OR Clicked Variation A/B/C) */}
            <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50 p-3">
              {activeBranch ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold text-white ${
                        activeBranch.outcome === 'right'
                          ? 'bg-emerald-600'
                          : activeBranch.outcome === 'wrong'
                            ? 'bg-rose-600'
                            : 'bg-stone-700'
                      }`}
                    >
                      {fmt(ls.replay.variationChipLabel, {
                        label: activeBranch.label,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => stepBranch(0)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      |◀
                    </button>
                    <button
                      type="button"
                      onClick={() => stepBranch(activeBranch.step - 1)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ◀
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={activeBranch.moves.length}
                      value={activeBranch.step}
                      onChange={(e) => stepBranch(Number(e.target.value))}
                      className="min-w-[120px] flex-1 accent-emerald-600"
                    />
                    <button
                      type="button"
                      onClick={() => stepBranch(activeBranch.step + 1)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ▶
                    </button>
                    <button
                      type="button"
                      onClick={() => stepBranch(activeBranch.moves.length)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ▶|
                    </button>
                    <span className="font-mono text-xs font-semibold text-stone-600">
                      {activeBranch.step}/{activeBranch.moves.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveBranch(null);
                        setTrialMoves([]);
                      }}
                      className="ml-auto cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-bold text-white hover:bg-stone-800"
                    >
                      ↩ {ls.replay.returnToMainShort}
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-stone-200/80 pt-1.5">
                    {currentBranches
                      .filter((b) => Boolean(b.label))
                      .map((b) => (
                        <button
                          key={b.label}
                          type="button"
                          onClick={() => enterBranch(activeBranch.moment, b)}
                          className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-bold transition ${
                            activeBranch.label === b.label
                              ? b.outcome === 'right'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-rose-600 text-white'
                              : b.outcome === 'right'
                                ? 'border border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                                : 'border border-rose-300 bg-rose-50 text-rose-900 hover:bg-rose-100'
                          }`}
                        >
                          {b.label}
                        </button>
                      ))}
                    <span className="text-[11px] text-stone-500">
                      {ls.replay.freeContinueHint}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => stepMainLine(0)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                  >
                    |◀
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex - 5)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                  >
                    -5
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex - 1)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                  >
                    ◀
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={parsedGame.moves.length}
                    value={moveIndex}
                    onChange={(e) => stepMainLine(Number(e.target.value))}
                    className="min-w-[120px] flex-1 accent-stone-900"
                  />
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex + 1)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex + 5)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                  >
                    +5
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(parsedGame.moves.length)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                  >
                    ▶|
                  </button>
                  <span className="font-mono text-xs font-semibold text-stone-600">
                    #{moveIndex}/{parsedGame.moves.length}
                  </span>
                </div>
              )}
            </div>

            {/* Big Clean Board */}
            <div className="mx-auto max-w-[580px]">
              <AuthorGoBoard
                boardSize={baseBoard.boardSize}
                stones={renderedBoard.stones}
                lastMove={renderedBoard.lastMove}
                branchMarkers={boardBranchMarkers}
                interactive
                activeTool="play"
                playColor={effectivePlayColor}
                onPointAction={handlePointClick}
                ariaLabel={title}
              />
            </div>

            {/* Free-play Black/White Stone Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold text-stone-500">
                  {ls.teacherStoneToolLabel}:
                </span>
                {(['auto', 'B', 'W'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setStoneMode(mode)}
                    className={`cursor-pointer rounded-md px-2 py-1 text-xs font-semibold ${
                      stoneMode === mode
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {mode === 'auto'
                      ? ls.stoneModeAuto
                      : mode === 'B'
                        ? `● ${ls.playBlack}`
                        : `○ ${ls.playWhite}`}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={trialMoves.length === 0}
                  onClick={() => setTrialMoves((prev) => prev.slice(0, -1))}
                  className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
                >
                  ↩ {ls.undoMove}
                </button>
                <button
                  type="button"
                  disabled={trialMoves.length === 0}
                  onClick={() => setTrialMoves([])}
                  className="cursor-pointer rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                >
                  ↺ {ls.resetBoardBtn}
                </button>
              </div>
              {currentMoment && !activeBranch && currentBranches.some((b) => Boolean(b.label)) && (
                <span className="text-[11px] font-semibold text-emerald-700">
                  {ls.replay.clickBoardMarkerHint}
                </span>
              )}
            </div>
          </div>

          {/* RIGHT: Key Moments Curator (Hide/Delete unwanted moments without affecting Problem Pool!) */}
          <aside className="flex flex-col space-y-3 rounded-2xl border border-stone-200 bg-stone-50/70 p-4">
            <div>
              <h3 className="text-sm font-bold text-stone-900">
                {fmt(ls.replay.keyMomentsCount, { count: moments.length })}
              </h3>
              <p className="mt-0.5 text-[11px] leading-relaxed text-stone-500">
                {ed.poolSafeNotice}
              </p>
            </div>

            {moments.length === 0 ? (
              <div className="rounded-xl border border-dashed border-stone-300 bg-white p-4 text-xs text-stone-500">
                {ed.noMomentsInReplay}
              </div>
            ) : (
              <div className="space-y-2">
                {moments.map((m) => {
                  const isSelected = moveIndex === m.moveNumber;
                  const kindLabel =
                    m.kind === 'brilliant'
                      ? ls.replay.brilliantLabel
                      : ls.replay.mistakeLabel;
                  return (
                    <div
                      key={m.moveNumber}
                      className={`rounded-xl border p-2.5 transition ${
                        isSelected
                          ? 'border-stone-900 bg-white shadow-xs'
                          : 'border-stone-200 bg-white hover:border-stone-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => stepMainLine(m.moveNumber)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                        >
                          <span className="font-mono text-xs font-extrabold text-stone-900">
                            #{m.moveNumber}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              m.kind === 'brilliant'
                                ? 'bg-emerald-100 text-emerald-900'
                                : 'bg-rose-100 text-rose-800'
                            }`}
                          >
                            {kindLabel}
                          </span>
                          {m.savedPoolId && (
                            <span className="rounded-full bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                              ✓ {ed.inPoolBadge}
                            </span>
                          )}
                        </button>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={busy}
                            title={ls.replay.toggleKindTitle}
                            onClick={() => void handleToggleKind(m.moveNumber)}
                            className="cursor-pointer rounded border border-stone-200 bg-stone-50 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600 hover:bg-stone-100"
                          >
                            ⇄
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            title={ed.removeFromReplayTitle}
                            onClick={() => void handleHideMoment(m.moveNumber)}
                            className="cursor-pointer rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-40"
                          >
                            ✕ {ed.hideMomentBtn}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {hiddenMoves.length > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                <span>
                  {fmt(ed.hiddenCountLabel, { count: hiddenMoves.length })}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRestoreHidden()}
                  className="cursor-pointer font-bold text-amber-950 underline hover:text-amber-700 disabled:opacity-40"
                >
                  ↩ {ed.restoreHiddenBtn}
                </button>
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
