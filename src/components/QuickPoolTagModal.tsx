import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AuthorGoBoard, computeCropBounds, type BoardPoint } from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  PUZZLE_LEVELS,
  PUZZLE_STAGES,
  PUZZLE_TOPICS,
} from '../lib/puzzleTags';
import { describePoolSaveError } from '../lib/poolPayload';
import {
  saveGameAnalysis,
  type GameKeyMoment,
} from '../services/gameAnalysisService';
import { savePuzzleToPool } from '../services/poolService';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
  PuzzleTopic,
} from '../types/puzzle';

export interface QuickPoolTagModalProps {
  analysisId: string;
  classId: string;
  title: string;
  sourceFileName: string;
  category: PuzzleSourceCategory;
  moments: readonly GameKeyMoment[];
  hiddenMoves: readonly number[];
  actorUid: string;
  onSaved: (updatedMoments: GameKeyMoment[]) => void;
  onClose: () => void;
}

export function QuickPoolTagModal({
  analysisId,
  classId,
  title,
  sourceFileName,
  category,
  moments,
  hiddenMoves,
  actorUid,
  onSaved,
  onClose,
}: QuickPoolTagModalProps) {
  const { t, locale } = useI18n();
  const qt = t.sgfLibrary.quickTag;
  const ls = t.classPage.liveStage;

  // Select all moments not yet in pool by default (or all if all are already in pool so teacher can re-tag!)
  const [selectedMoves, setSelectedMoves] = useState<Set<number>>(() => {
    const unsaved = moments.filter((m) => !m.savedPoolId);
    const list = unsaved.length > 0 ? unsaved : moments;
    return new Set(list.map((m) => m.moveNumber));
  });

  const [levels, setLevels] = useState<PuzzleLevel[]>(['15k-9k']);
  const [stage, setStage] = useState<PuzzleStage>('中盘');
  const [topics, setTopics] = useState<PuzzleTopic[]>(['手筋']);
  const [objective, setObjective] = useState(
    t.author.tagging.studio.objectivePresets.bestNext
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleMove = (num: number) => {
    setSelectedMoves((prev) => {
      const next = new Set(prev);
      if (next.has(num)) next.delete(num);
      else next.add(num);
      return next;
    });
  };

  const toggleLevel = (lvl: PuzzleLevel) => {
    setLevels((prev) =>
      prev.includes(lvl)
        ? prev.length > 1
          ? prev.filter((x) => x !== lvl)
          : prev
        : [...prev, lvl]
    );
  };

  const toggleTopic = (top: PuzzleTopic) => {
    setTopics((prev) =>
      prev.includes(top) ? prev.filter((x) => x !== top) : [...prev, top]
    );
  };

  const handleSaveSelectedToPool = async () => {
    const targets = moments.filter((m) => selectedMoves.has(m.moveNumber));
    if (targets.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const slug = analysisId.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 24);
      const savedByMove = new Map<number, string>();

      for (const m of targets) {
        const kindLabel =
          m.kind === 'brilliant'
            ? ls.replay.brilliantLabel
            : ls.replay.mistakeLabel;
        const docPayload: AuthorDraftPuzzle = {
          ...m.puzzle,
          id: m.savedPoolId || `${category}_${slug}_m${m.moveNumber}`,
          title:
            m.puzzle.title?.trim() ||
            fmt(ls.replay.bannerTitle, { num: m.moveNumber, kind: kindLabel }),
          objective:
            objective.trim() ||
            t.author.tagging.studio.objectivePresets.bestNext,
          sourceGame: sourceFileName || m.puzzle.sourceGame,
          moveNumber: m.moveNumber,
          sourceCategory: category,
          level: levels[0] ?? '15k-9k',
          levels: [...levels],
          stage,
          topic: [...topics],
          aiHighlight: [m.kind === 'brilliant' ? '妙手' : '恶手'],
          status: 'ready',
        };
        const poolId = await savePuzzleToPool(docPayload, actorUid);
        savedByMove.set(m.moveNumber, poolId);
      }

      const updatedMoments = moments.map((m) =>
        savedByMove.has(m.moveNumber)
          ? {
              ...m,
              savedPoolId: savedByMove.get(m.moveNumber)!,
              puzzle: {
                ...m.puzzle,
                level: levels[0] ?? '15k-9k',
                levels: [...levels],
                stage,
                topic: [...topics],
                sourceCategory: category,
              },
            }
          : m
      );

      await saveGameAnalysis({
        gameId: analysisId,
        classId,
        moments: updatedMoments,
        hiddenMoveNumbers: hiddenMoves,
        actorUid,
      });

      onSaved(updatedMoments);
      setNotice(fmt(qt.savedNotice, { count: targets.length }));
    } catch (err) {
      setError(describePoolSaveError(err, locale));
    } finally {
      setBusy(false);
    }
  };

  const poolLink = `/problem-bank?tab=pool&q=${encodeURIComponent(
    sourceFileName || title
  )}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/60 p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 px-5 py-3.5">
          <div>
            <h2 className="text-base font-extrabold text-stone-900">
              🏷️ {qt.heading} — {title}
            </h2>
            <p className="text-[11px] text-stone-500">{qt.subtitle}</p>
          </div>
          <div className="flex items-center gap-2">
            <Link
              to={poolLink}
              onClick={onClose}
              className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-100"
            >
              {qt.openFullPoolBtn} →
            </Link>
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
            >
              {t.common.close}
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
              {error}
            </div>
          )}
          {notice && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-900">
              <span>✓ {notice}</span>
              <Link
                to={poolLink}
                onClick={onClose}
                className="font-bold text-emerald-800 underline"
              >
                {qt.openFullPoolBtn} →
              </Link>
            </div>
          )}

          {/* Shared Tag Controls */}
          <div className="space-y-3 rounded-xl border border-stone-200 bg-stone-50 p-4">
            <div>
              <p className="text-[11px] font-bold text-stone-600">
                {qt.levelsLabel}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {PUZZLE_LEVELS.map((lvl) => {
                  const active = levels.includes(lvl);
                  return (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => toggleLevel(lvl)}
                      className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                        active
                          ? 'bg-stone-900 text-white'
                          : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      {lvl}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <p className="text-[11px] font-bold text-stone-600">
                  {qt.stageLabel}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {PUZZLE_STAGES.map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setStage(st)}
                      className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                        stage === st
                          ? 'bg-amber-600 text-white'
                          : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      {st}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-[11px] font-bold text-stone-600">
                  {qt.objectiveLabel}
                </p>
                <input
                  type="text"
                  value={objective}
                  onChange={(e) => setObjective(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs text-stone-800"
                />
              </div>
            </div>

            <div>
              <p className="text-[11px] font-bold text-stone-600">
                {qt.topicsLabel}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {PUZZLE_TOPICS.map((top) => {
                  const active = topics.includes(top);
                  return (
                    <button
                      key={top}
                      type="button"
                      onClick={() => toggleTopic(top)}
                      className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                        active
                          ? 'bg-emerald-600 text-white'
                          : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      {top}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Selectable Key Moments Cards */}
          <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
            {moments.map((m) => {
              const checked = selectedMoves.has(m.moveNumber);
              const pts: BoardPoint[] = m.puzzle.stones.map((s) => ({
                x: s.x,
                y: s.y,
              }));
              const crop =
                m.puzzle.boardSize > 9 && pts.length > 0
                  ? computeCropBounds(m.puzzle.boardSize, pts, 3)
                  : null;
              const kindLabel =
                m.kind === 'brilliant'
                  ? ls.replay.brilliantLabel
                  : ls.replay.mistakeLabel;
              return (
                <label
                  key={m.moveNumber}
                  className={`flex cursor-pointer flex-col gap-2 rounded-xl border p-3 transition ${
                    checked
                      ? 'border-emerald-500 bg-emerald-50/40 shadow-xs'
                      : 'border-stone-200 bg-white hover:border-stone-300'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleMove(m.moveNumber)}
                        className="h-4 w-4 accent-emerald-600"
                      />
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
                    </div>
                    {m.savedPoolId && (
                      <span className="rounded-full bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                        ✓ {t.sgfLibrary.editor.inPoolBadge}
                      </span>
                    )}
                  </div>
                  <div className="mx-auto w-full max-w-[190px]">
                    <AuthorGoBoard
                      boardSize={m.puzzle.boardSize}
                      stones={m.puzzle.stones}
                      cropBounds={crop}
                      interactive={false}
                      ariaLabel={`Move #${m.moveNumber}`}
                    />
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        {/* Footer Submit */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200 bg-stone-50 px-5 py-3">
          <span className="text-xs text-stone-600">
            {fmt(qt.selectedCount, { count: selectedMoves.size })}
          </span>
          <button
            type="button"
            disabled={busy || selectedMoves.size === 0}
            onClick={() => void handleSaveSelectedToPool()}
            className="cursor-pointer rounded-xl bg-emerald-600 px-5 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
          >
            {busy
              ? t.common.loading
              : fmt(qt.saveBtn, { count: selectedMoves.size })}
          </button>
        </div>
      </div>
    </div>
  );
}
