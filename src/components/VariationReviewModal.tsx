import { useMemo, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import {
  deleteVariationBranch,
  flattenVariationBranches,
  mergeSequenceIntoTree,
  moveToGtp,
  type VariationBranch,
} from '../lib/variationTree';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  PuzzleAnswer,
  VariationMoveNode,
  VariationOutcome,
} from '../types/puzzle';

function syncKeptTreeToAnswers(puzzle: AuthorDraftPuzzle): AuthorDraftPuzzle {
  if (!puzzle.moves) return puzzle;
  const roots = puzzle.moves;
  // The teacher deleted the last branch: no earlier answer may survive it.
  if (roots.length === 0) return { ...puzzle, moves: [], rightMoves: [], wrongMoves: [] };

  const keyOf = (ans: PuzzleAnswer) =>
    'type' in ans ? 'pass' : `${ans.x},${ans.y}`;
  const metaByKey = new Map<string, PuzzleAnswer>();
  for (const ans of [
    ...(puzzle.rightMoves ?? []),
    ...(puzzle.wrongMoves ?? []),
  ]) {
    metaByKey.set(keyOf(ans), ans);
  }

  const rightMap = new Map<string, PuzzleAnswer>();
  const wrongMap = new Map<string, PuzzleAnswer>();

  for (const root of roots) {
    const baseAns: PuzzleAnswer =
      root.pass || root.x === undefined || root.y === undefined
        ? { type: 'pass' }
        : { x: root.x, y: root.y };
    const k = keyOf(baseAns);
    const preserved = metaByKey.get(k) ?? baseAns;
    if (root.outcome === 'right') rightMap.set(k, preserved);
    else if (root.outcome === 'wrong') wrongMap.set(k, preserved);
  }

  for (const k of rightMap.keys()) wrongMap.delete(k);

  return {
    ...puzzle,
    rightMoves: Array.from(rightMap.values()),
    wrongMoves: Array.from(wrongMap.values()),
  };
}

interface VariationReviewModalProps {
  initialPuzzles: readonly AuthorDraftPuzzle[];
  onClose: () => void;
  onSyncAll: (reviewed: AuthorDraftPuzzle[]) => Promise<void>;
}

export function VariationReviewModal({
  initialPuzzles,
  onClose,
  onSyncAll,
}: VariationReviewModalProps) {
  const { t } = useI18n();
  const [items, setItems] = useState<AuthorDraftPuzzle[]>(() =>
    initialPuzzles.map((p) => ({ ...p }))
  );
  const [currentIdx, setCurrentIdx] = useState(0);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [playSequence, setPlaySequence] = useState<GameMove[]>([]);
  const [playStep, setPlayStep] = useState(0);
  const [activeBranchId, setActiveBranchId] = useState<string | null>(null);
  const [noteInput, setNoteInput] = useState('');
  const [localMsg, setLocalMsg] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const current = items[currentIdx] ?? null;

  const branches = useMemo<VariationBranch[]>(
    () =>
      current
        ? flattenVariationBranches(current.moves ?? [], current.boardSize)
        : [],
    [current]
  );

  const snapshot = useMemo(() => {
    if (!current) {
      return { stones: [], toPlay: 'B' as const, lastMove: null, error: null };
    }
    return replayVariationToStep(
      current.boardSize,
      current.stones,
      current.toPlay,
      playSequence,
      playStep
    );
  }, [current, playSequence, playStep]);

  const cropBounds = useMemo(() => {
    if (!current || !zoomLocal || current.boardSize <= 9) return null;
    if (current.focusBox) return current.focusBox;
    const pts: BoardPoint[] = [];
    for (const b of branches) {
      for (const m of b.moves) {
        if (m.type === 'play') pts.push({ x: m.x, y: m.y });
      }
    }
    if (pts.length === 0) {
      for (const s of current.stones) pts.push({ x: s.x, y: s.y });
    }
    return computeCropBounds(current.boardSize, pts, 3);
  }, [current, zoomLocal, branches]);

  function switchPuzzle(nextIdx: number) {
    if (nextIdx < 0 || nextIdx >= items.length) return;
    setCurrentIdx(nextIdx);
    setPlaySequence([]);
    setPlayStep(0);
    setActiveBranchId(null);
    setNoteInput('');
    setLocalMsg(null);
  }

  function updateCurrentMoves(nextMoves: VariationMoveNode[]) {
    setItems((prev) =>
      prev.map((item, idx) =>
        idx === currentIdx
          ? { ...item, moves: nextMoves }
          : item
      )
    );
  }

  function handleSelectBranch(branch: VariationBranch) {
    setActiveBranchId(branch.id);
    setPlaySequence(branch.moves);
    setPlayStep(branch.moves.length > 0 ? 1 : 0);
    setLocalMsg(null);
  }

  function handleDeleteBranch(branch: VariationBranch) {
    if (!current) return;
    const nextTree = deleteVariationBranch(current.moves ?? [], branch.path);
    updateCurrentMoves(nextTree);
    if (activeBranchId === branch.id) {
      setActiveBranchId(null);
      setPlaySequence([]);
      setPlayStep(0);
    }
    setLocalMsg(t.author.tagging.studio.treeDeletedMsg);
  }

  function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    if (!current) return;
    if (button === 'right') {
      setPlayStep((s) => Math.max(0, s - 1));
      return;
    }
    const prefix = playSequence.slice(0, playStep);
    const nextMove: GameMove = { type: 'play', color: snapshot.toPlay, x, y };
    const candidate = [...prefix, nextMove];
    const check = replayVariationToStep(
      current.boardSize,
      current.stones,
      current.toPlay,
      candidate,
      candidate.length
    );
    if (check.error) return;
    setPlaySequence(candidate);
    setPlayStep(candidate.length);
    setActiveBranchId(null);
    setLocalMsg(null);
  }

  function handleSaveCustomBranch(outcome: VariationOutcome) {
    if (!current || playStep === 0) return;
    const seq = playSequence.slice(0, playStep);
    const nextTree = mergeSequenceIntoTree(current.moves ?? [], seq, {
      outcome,
      comment: noteInput,
      source: 'teacher',
    });
    updateCurrentMoves(nextTree);
    setNoteInput('');
    const outcomeLabel =
      outcome === 'right'
        ? t.author.tagging.studio.treeOutcomeRight
        : outcome === 'wrong'
          ? t.author.tagging.studio.treeOutcomeWrong
          : t.author.tagging.studio.treeOutcomeUnknown;
    const movesStr = seq.map((m) => moveToGtp(m, current.boardSize)).join(' → ');
    setLocalMsg(
      fmt(t.author.tagging.studio.treeSavedMsg, {
        outcome: outcomeLabel,
        moves: movesStr,
      })
    );
  }

  async function handleConfirmSyncAll() {
    setSyncing(true);
    try {
      const prepared = items.map(syncKeptTreeToAnswers);
      await onSyncAll(prepared);
    } finally {
      setSyncing(false);
    }
  }

  if (!current) return null;

  const rootRightPts: BoardPoint[] = (current.moves ?? [])
    .filter((n) => n.outcome === 'right' && !n.pass && n.x !== undefined && n.y !== undefined)
    .map((n) => ({ x: n.x!, y: n.y! }));
  const rootWrongPts: BoardPoint[] = (current.moves ?? [])
    .filter((n) => n.outcome === 'wrong' && !n.pass && n.x !== undefined && n.y !== undefined)
    .map((n) => ({ x: n.x!, y: n.y! }));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/60 p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-200 px-5 py-3.5">
          <div>
            <h2 className="text-base font-bold text-stone-900">
              {fmt(t.curriculum.pool.varModal.title, { count: items.length })}
            </h2>
            <p className="mt-0.5 text-xs text-stone-500">
              {t.curriculum.pool.varModal.subtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg border border-stone-300 px-3 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
          >
            {t.common.close}
          </button>
        </div>

        {/* Puzzle Tabs Strip */}
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-stone-100 bg-stone-50 px-5 py-2">
          {items.map((p, idx) => {
            const count = flattenVariationBranches(
              p.moves ?? [],
              p.boardSize
            ).length;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => switchPuzzle(idx)}
                className={`shrink-0 cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                  idx === currentIdx
                    ? 'border-stone-900 bg-stone-900 text-white'
                    : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                #{idx + 1} · {p.title.slice(0, 18)}
                <span className="ml-1.5 opacity-75">({count})</span>
              </button>
            );
          })}
        </div>

        {/* Main Body: Fixed Board (left) + Independently Scrolling Variation Branch List (right) */}
        <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto p-5 md:grid-cols-[minmax(0,1fr)_340px] md:overflow-hidden">
          {/* Interactive Board */}
          <div className="flex flex-col self-start md:max-h-full">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-stone-800">
                <span
                  className={`inline-block h-3 w-3 rounded-full border ${
                    snapshot.toPlay === 'B'
                      ? 'border-stone-900 bg-stone-900'
                      : 'border-stone-400 bg-white'
                  }`}
                />
                <span className="truncate">{current.title}</span>
              </div>
              {current.boardSize > 9 && (
                <button
                  type="button"
                  onClick={() => setZoomLocal((z) => !z)}
                  className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {zoomLocal
                    ? t.author.tagging.studio.zoomFull
                    : t.author.tagging.studio.zoomLocal}
                </button>
              )}
            </div>

            <div className="mx-auto w-full max-w-[min(460px,calc(100vh-230px))]">
              <AuthorGoBoard
                boardSize={current.boardSize}
                stones={snapshot.stones}
                lastMove={snapshot.lastMove}
                rightMoves={playStep === 0 ? rootRightPts : []}
                wrongMoves={playStep === 0 ? rootWrongPts : []}
                cropBounds={cropBounds}
                interactive
                activeTool="play"
                playColor={snapshot.toPlay}
                onPointAction={handleBoardClick}
                ariaLabel={current.title}
              />
            </div>

            {/* Stepper Controls */}
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={playStep === 0}
                  onClick={() => setPlayStep(0)}
                  className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 font-mono hover:bg-stone-100 disabled:opacity-40"
                >
                  |&lt;
                </button>
                <button
                  type="button"
                  disabled={playStep === 0}
                  onClick={() => setPlayStep((s) => Math.max(0, s - 1))}
                  className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono font-bold hover:bg-stone-100 disabled:opacity-40"
                >
                  &lt;
                </button>
                <button
                  type="button"
                  disabled={playStep >= playSequence.length}
                  onClick={() =>
                    setPlayStep((s) => Math.min(playSequence.length, s + 1))
                  }
                  className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono font-bold hover:bg-stone-100 disabled:opacity-40"
                >
                  &gt;
                </button>
                <button
                  type="button"
                  disabled={playStep >= playSequence.length}
                  onClick={() => setPlayStep(playSequence.length)}
                  className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 font-mono hover:bg-stone-100 disabled:opacity-40"
                >
                  &gt;|
                </button>
              </div>
              <span className="font-mono text-stone-500">
                {fmt(t.author.tagging.studio.variationStepCounter, {
                  current: playStep,
                  total: playSequence.length,
                })}
              </span>
            </div>

            <p className="mt-1.5 text-[11px] text-stone-400">
              {t.curriculum.pool.varModal.playCustomHint}
            </p>
          </div>

          {/* Right: Kept Variation Branches */}
          <div className="flex min-h-0 flex-col rounded-xl border border-stone-200 bg-stone-50/70 p-3 md:overflow-y-auto">
            <div className="flex items-center justify-between gap-2 pb-2">
              <span className="text-xs font-bold text-stone-900">
                {fmt(t.curriculum.pool.varModal.keptBranches, {
                  count: branches.length,
                })}
              </span>
            </div>

            {/* Optional quick-save bar if teacher plays custom moves on board */}
            {playStep > 0 && !activeBranchId && (
              <div className="mb-2 space-y-1.5 rounded-lg border border-amber-200 bg-white p-2">
                <p className="truncate font-mono text-[10px] font-semibold text-amber-800">
                  {playSequence
                    .slice(0, playStep)
                    .map((m) => moveToGtp(m, current.boardSize))
                    .join(' → ')}
                </p>
                <input
                  type="text"
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  placeholder={t.author.tagging.studio.treeNotePlaceholder}
                  className="w-full rounded border border-stone-200 px-2 py-1 text-[11px] outline-none focus:border-amber-500"
                />
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() => handleSaveCustomBranch('right')}
                    className="cursor-pointer rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700"
                  >
                    {t.author.tagging.studio.treeSaveRight}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSaveCustomBranch('wrong')}
                    className="cursor-pointer rounded bg-rose-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-700"
                  >
                    {t.author.tagging.studio.treeSaveWrong}
                  </button>
                </div>
              </div>
            )}

            {localMsg && (
              <p className="mb-2 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-800">
                ✓ {localMsg}
              </p>
            )}

            {branches.length === 0 ? (
              <p className="py-8 text-center text-xs text-stone-400">
                {t.curriculum.pool.varModal.noBranches}
              </p>
            ) : (
              <ul className="flex-1 space-y-1.5 overflow-y-auto">
                {branches.map((branch) => {
                  const isSelected = activeBranchId === branch.id;
                  const badgeStyle =
                    branch.outcome === 'right'
                      ? 'bg-emerald-100 text-emerald-900'
                      : branch.outcome === 'wrong'
                        ? 'bg-rose-100 text-rose-900'
                        : 'bg-stone-200 text-stone-800';
                  const badgeText =
                    branch.outcome === 'right'
                      ? t.author.tagging.studio.treeOutcomeRight
                      : branch.outcome === 'wrong'
                        ? t.author.tagging.studio.treeOutcomeWrong
                        : t.author.tagging.studio.treeOutcomeUnknown;
                  return (
                    <li
                      key={branch.id}
                      className={`flex items-start justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs ${
                        isSelected
                          ? 'border-amber-500 bg-amber-50'
                          : 'border-stone-200 bg-white hover:bg-stone-50'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectBranch(branch)}
                        className="min-w-0 flex-1 cursor-pointer text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1">
                          <span
                            className={`rounded px-1.5 py-0.25 text-[10px] font-bold ${badgeStyle}`}
                          >
                            {badgeText}
                          </span>
                          <span className="truncate font-mono text-[11px] font-semibold text-stone-800">
                            {branch.gtpMoves.join(' → ')}
                          </span>
                          {branch.blackWinrate !== undefined && (
                            <span className="font-mono text-[10px] text-stone-500">
                              (B {branch.blackWinrate.toFixed(0)}%)
                            </span>
                          )}
                        </div>
                        {branch.comment && (
                          <p className="mt-0.5 truncate text-[10px] text-stone-600">
                            {branch.comment}
                          </p>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteBranch(branch)}
                        aria-label="Delete variation branch"
                        className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-stone-400 hover:bg-red-50 hover:text-red-600"
                      >
                        ✕
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* Sticky Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 bg-stone-50 px-5 py-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={currentIdx === 0}
              onClick={() => switchPuzzle(currentIdx - 1)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
            >
              {t.curriculum.pool.varModal.prevBtn}
            </button>
            <span className="font-mono text-xs text-stone-600">
              {currentIdx + 1} / {items.length}
            </span>
            <button
              type="button"
              disabled={currentIdx >= items.length - 1}
              onClick={() => switchPuzzle(currentIdx + 1)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
            >
              {t.curriculum.pool.varModal.nextBtn}
            </button>
          </div>

          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleConfirmSyncAll()}
            className="cursor-pointer rounded-lg bg-emerald-600 px-5 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50"
          >
            {syncing
              ? t.curriculum.pool.varModal.syncing
              : fmt(t.curriculum.pool.varModal.syncAllBtn, {
                  count: items.length,
                })}
          </button>
        </div>
      </div>
    </div>
  );
}
