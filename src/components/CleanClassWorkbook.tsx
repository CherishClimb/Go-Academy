import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from './AuthorGoBoard';
import { VariationTreeGraph } from './VariationTreeGraph';
import { WarmupRunner } from './WarmupRunner';
import { fmt, useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import {
  playCorrectChime,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import { buildUnifiedMoveTree, resolveTreePath } from '../lib/variationTree';
import {
  fromAcademyPuzzle,
  type WarmupMoveNode,
  type WarmupResultEntry,
} from '../lib/warmupAdapter';
import {
  assignLectureToClass,
  unassignLectureFromClass,
} from '../services/classService';
import { updateLecture, type LectureDoc } from '../services/lectureService';
import { fetchPuzzlesByIds, type PoolPuzzleDoc } from '../services/poolService';
import {
  emptyProgress,
  getDueReviewPuzzleIds,
  recordWorkbookPuzzleOutcome,
  recordWorkbookRushSession,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { ClassDoc, UserProfile } from '../types/models';

type CleanWorkbookTab = 'review' | 'lectures' | 'rush';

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

interface CleanClassWorkbookProps {
  classDoc: ClassDoc;
  profile: UserProfile;
  isTeacherView: boolean;
  allLectures: readonly LectureDoc[];
  /** Optional lesson pre-selected when jumping from Student Growth Curriculum. */
  initialLectureId?: string | null;
}

export function CleanClassWorkbook({
  classDoc,
  profile,
  isTeacherView,
  allLectures,
  initialLectureId = null,
}: CleanClassWorkbookProps) {
  const { t } = useI18n();
  const cw = t.classPage.cleanWorkbook;

  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [assignedPuzzles, setAssignedPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [vaultExtraPuzzles, setVaultExtraPuzzles] = useState<PoolPuzzleDoc[]>(
    []
  );
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<CleanWorkbookTab>(
    initialLectureId ? 'lectures' : 'review'
  );
  const [lectureFilter, setLectureFilter] = useState<string>(
    initialLectureId ?? 'all'
  );
  const [addLectureId, setAddLectureId] = useState('');
  const [busy, setBusy] = useState(false);

  // Solver state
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
  const [rushKey, setRushKey] = useState(0);
  const [rushSummary, setRushSummary] = useState<string | null>(null);
  const replyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (replyTimerRef.current !== null) {
        window.clearTimeout(replyTimerRef.current);
      }
    };
  }, []);

  // Subscribe to student's growth/SRS progress
  useEffect(() => {
    return subscribeToStudentProgress(
      profile.uid,
      setProgress,
      () => {}
    );
  }, [profile.uid]);

  const assignedLectures = useMemo(() => {
    const set = new Set(classDoc.assignedLectureIds);
    return allLectures.filter((l) => set.has(l.id));
  }, [allLectures, classDoc.assignedLectureIds]);

  const unassignedLectures = useMemo(() => {
    const set = new Set(classDoc.assignedLectureIds);
    return allLectures.filter((l) => !set.has(l.id));
  }, [allLectures, classDoc.assignedLectureIds]);

  // Fetch puzzles for all assigned lectures
  useEffect(() => {
    const allIds = Array.from(
      new Set(assignedLectures.flatMap((l) => l.puzzleIds))
    );
    if (allIds.length === 0) {
      setAssignedPuzzles([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetchPuzzlesByIds(allIds)
      .then((docs) => {
        if (!cancelled) setAssignedPuzzles(docs);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [assignedLectures]);

  // Fetch any Vault puzzles not already in assignedPuzzles
  useEffect(() => {
    const assignedIds = new Set(assignedPuzzles.map((p) => p.id));
    const missing = progress.vaultPuzzleIds.filter(
      (id) => !assignedIds.has(id)
    );
    if (missing.length === 0) {
      setVaultExtraPuzzles([]);
      return;
    }
    let cancelled = false;
    fetchPuzzlesByIds(missing).then((docs) => {
      if (!cancelled) setVaultExtraPuzzles(docs);
    });
    return () => {
      cancelled = true;
    };
  }, [assignedPuzzles, progress.vaultPuzzleIds]);

  const puzzleById = useMemo(() => {
    const map = new Map<string, PoolPuzzleDoc>();
    for (const p of assignedPuzzles) map.set(p.id, p);
    for (const p of vaultExtraPuzzles) map.set(p.id, p);
    return map;
  }, [assignedPuzzles, vaultExtraPuzzles]);

  // Spaced-Repetition "Due Today" puzzle queue
  const dueReviewPuzzles = useMemo(() => {
    const candidateIds = Array.from(
      new Set([
        ...progress.vaultPuzzleIds,
        ...assignedPuzzles.map((p) => p.id),
      ])
    );
    const dueIds = getDueReviewPuzzleIds(progress, candidateIds);
    return dueIds
      .map((id) => puzzleById.get(id))
      .filter((p): p is PoolPuzzleDoc => p !== undefined);
  }, [progress, assignedPuzzles, puzzleById]);

  const lectureFilteredPuzzles = useMemo(() => {
    if (lectureFilter === 'all') return assignedPuzzles;
    const lec = assignedLectures.find((l) => l.id === lectureFilter);
    if (!lec) return assignedPuzzles;
    return lec.puzzleIds
      .map((id) => puzzleById.get(id))
      .filter((p): p is PoolPuzzleDoc => p !== undefined);
  }, [lectureFilter, assignedLectures, assignedPuzzles, puzzleById]);

  const activeList = tab === 'review' ? dueReviewPuzzles : lectureFilteredPuzzles;
  const currentPoolPuzzle = activeList[puzzleIndex] ?? null;

  const currentWarmupPuzzle = useMemo(
    () => (currentPoolPuzzle ? fromAcademyPuzzle(currentPoolPuzzle) : null),
    [currentPoolPuzzle]
  );

  const variationRoots = useMemo(
    () => (currentPoolPuzzle ? buildUnifiedMoveTree(currentPoolPuzzle) : []),
    [currentPoolPuzzle]
  );

  const resetPuzzlePlay = useCallback((puzzle: PoolPuzzleDoc | null) => {
    if (replyTimerRef.current !== null) {
      window.clearTimeout(replyTimerRef.current);
      replyTimerRef.current = null;
    }
    setPlayedMoves([]);
    setBranchCursor(puzzle ? fromAcademyPuzzle(puzzle).moves : []);
    setPlayState('playing');
    setHadMistake(false);
    setShowSolutionTree(false);
    setSolutionPath([]);
    setFeedback(null);
  }, []);

  useEffect(() => {
    setPuzzleIndex(0);
  }, [tab, lectureFilter]);

  useEffect(() => {
    if (puzzleIndex >= activeList.length && activeList.length > 0) {
      setPuzzleIndex(0);
      return;
    }
    resetPuzzlePlay(currentPoolPuzzle);
  }, [currentPoolPuzzle, activeList.length, puzzleIndex, resetPuzzlePlay]);

  // Compute rendered board: either Solution Tree inspection OR live solving play
  const boardRender = useMemo(() => {
    if (!currentPoolPuzzle) {
      return { stones: [], lastMove: null as BoardPoint | null, toPlay: 'B' as const };
    }
    if (showSolutionTree && solutionPath.length > 0) {
      const resolved = resolveTreePath(variationRoots, solutionPath);
      const snap = replayVariationToStep(
        currentPoolPuzzle.boardSize,
        currentPoolPuzzle.stones,
        currentPoolPuzzle.toPlay,
        resolved.moves,
        resolved.moves.length
      );
      return {
        stones: snap.stones,
        lastMove: snap.lastMove,
        toPlay: snap.toPlay,
      };
    }
    const snap = replayVariationToStep(
      currentPoolPuzzle.boardSize,
      currentPoolPuzzle.stones,
      currentPoolPuzzle.toPlay,
      playedMoves,
      playedMoves.length
    );
    return {
      stones: snap.stones,
      lastMove: snap.lastMove,
      toPlay: snap.toPlay,
    };
  }, [
    currentPoolPuzzle,
    showSolutionTree,
    solutionPath,
    variationRoots,
    playedMoves,
  ]);

  const cropBounds = useMemo(() => {
    if (!currentPoolPuzzle || !zoomLocal || currentPoolPuzzle.boardSize <= 9) {
      return null;
    }
    const pts: BoardPoint[] = currentPoolPuzzle.stones.map((s) => ({
      x: s.x,
      y: s.y,
    }));
    for (const r of currentPoolPuzzle.rightMoves ?? []) {
      if ('x' in r && 'y' in r) pts.push({ x: r.x, y: r.y });
    }
    return pts.length > 0
      ? computeCropBounds(currentPoolPuzzle.boardSize, pts, 3)
      : null;
  }, [currentPoolPuzzle, zoomLocal]);

  const handleBoardClick = async (x: number, y: number) => {
    if (!currentPoolPuzzle || !currentWarmupPuzzle) return;
    if (showSolutionTree || playState !== 'playing') return;
    if (boardRender.stones.some((s) => s.x === x && s.y === y)) return;

    playStoneClick();
    const move: GameMove = { type: 'play', color: boardRender.toPlay, x, y };
    const nextMoves = [...playedMoves, move];

    const matched = branchCursor.find(
      (n) => !n.pass && n.x === x && n.y === y
    );

    if (!matched || matched.outcome === 'wrong') {
      setPlayedMoves(nextMoves);
      setPlayState('wrong');
      setHadMistake(true);
      playWrongTone();
      setFeedback(matched?.comment || cw.wrongTryAgain);
      if (!isTeacherView) {
        void recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentPoolPuzzle.id,
          solvedClean: false,
          fromVault: progress.vaultPuzzleIds.includes(currentPoolPuzzle.id),
        });
      }
      return;
    }

    // Correct move! Check if opponent has a reply
    const reply = getPreferredReply(matched.children, 'right');
    setPlayedMoves(nextMoves);
    if (!reply) {
      setPlayState('solved');
      playCorrectChime();
      setFeedback(matched.comment || cw.solvedCleanMsg);
      if (!isTeacherView) {
        void recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentPoolPuzzle.id,
          solvedClean: !hadMistake,
          fromVault: progress.vaultPuzzleIds.includes(currentPoolPuzzle.id),
        });
      }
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
      const afterReply = [...nextMoves, replyMove];
      setPlayedMoves(afterReply);
      playStoneClick();
      if (reply.children.length === 0) {
        setPlayState('solved');
        playCorrectChime();
        setFeedback(reply.comment || cw.solvedCleanMsg);
        if (!isTeacherView) {
          void recordWorkbookPuzzleOutcome({
            uid: profile.uid,
            puzzleId: currentPoolPuzzle.id,
            solvedClean: !hadMistake,
            fromVault: progress.vaultPuzzleIds.includes(currentPoolPuzzle.id),
          });
        }
      } else {
        setBranchCursor(reply.children);
        setPlayState('playing');
      }
    }, 320);
  };

  const handleRushComplete = async (res: WarmupResultEntry) => {
    setRushSummary(
      fmt(cw.rushFinishedMsg, {
        solved: res.solvedCount,
        accuracy: res.accuracyPct,
      })
    );
    if (!isTeacherView) {
      await recordWorkbookRushSession({
        uid: profile.uid,
        solvedCount: res.solvedCount,
        cleanFirstTryCount: res.cleanFirstTryCount,
        missedPuzzleIds: res.missedPuzzleIds,
      });
    }
  };

  useEffect(() => {
    if (initialLectureId) {
      setTab('lectures');
      setLectureFilter(initialLectureId);
    }
  }, [initialLectureId]);

  const handleAssignLecture = async () => {
    if (!addLectureId) return;
    setBusy(true);
    try {
      const target = allLectures.find((l) => l.id === addLectureId);
      if (target && !target.published) {
        await updateLecture(addLectureId, { published: true });
      }
      await assignLectureToClass(classDoc.id, addLectureId);
      setAddLectureId('');
    } finally {
      setBusy(false);
    }
  };

  const igsLinks = useMemo(
    () =>
      assignedLectures.filter(
        (l) => l.igsHomeworkUrl.trim() || l.igsHomeworkNote.trim()
      ),
    [assignedLectures]
  );

  const rushPuzzles = useMemo(
    () => assignedPuzzles.map(fromAcademyPuzzle),
    [assignedPuzzles]
  );

  const activeSolutionNode = useMemo(
    () =>
      solutionPath.length > 0
        ? resolveTreePath(variationRoots, solutionPath).node
        : null,
    [variationRoots, solutionPath]
  );

  return (
    <div className="space-y-4">
      {/* Teacher Compact Workbook Assignment Bar */}
      {isTeacherView && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-bold text-stone-700">
              📘 {cw.teacherAssignedCount}: {assignedLectures.length}
            </span>
            {assignedLectures.map((lec) => (
              <span
                key={lec.id}
                className="inline-flex items-center gap-1 rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-xs font-medium text-stone-800"
              >
                {lec.title}
                <button
                  type="button"
                  onClick={() =>
                    void unassignLectureFromClass(classDoc.id, lec.id)
                  }
                  className="ml-0.5 text-stone-400 hover:text-rose-600"
                  title={t.common.cancel}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          {unassignedLectures.length > 0 && (
            <div className="flex items-center gap-1.5">
              <select
                value={addLectureId}
                onChange={(e) => setAddLectureId(e.target.value)}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs"
              >
                <option value="">{cw.addLecturePlaceholder}</option>
                {unassignedLectures.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.title} ({l.puzzleIds.length})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!addLectureId || busy}
                onClick={() => void handleAssignLecture()}
                className="rounded-lg bg-stone-900 px-3 py-1 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
              >
                + {cw.addLectureBtn}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Clean 3-Pill Navigation Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setTab('review')}
            className={`rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
              tab === 'review'
                ? 'bg-stone-900 text-white'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            🔁 {cw.tabTodayReview} ({dueReviewPuzzles.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('lectures')}
            className={`rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
              tab === 'lectures'
                ? 'bg-stone-900 text-white'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            📘 {cw.tabLecturePractice} ({assignedPuzzles.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('rush')}
            className={`rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
              tab === 'rush'
                ? 'bg-amber-500 text-white'
                : 'bg-amber-50 text-amber-900 hover:bg-amber-100'
            }`}
          >
            ⚡ {cw.tabRush}
          </button>
        </div>

        {tab === 'lectures' && assignedLectures.length > 1 && (
          <select
            value={lectureFilter}
            onChange={(e) => setLectureFilter(e.target.value)}
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700"
          >
            <option value="all">{cw.allAssignedLectures}</option>
            {assignedLectures.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title} ({l.puzzleIds.length})
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Main Content */}
      {loading ? (
        <div className="rounded-2xl border border-stone-200 bg-white py-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : tab === 'rush' ? (
        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
          {rushPuzzles.length === 0 ? (
            <p className="py-10 text-center text-sm text-stone-500">
              {cw.emptyWorkbook}
            </p>
          ) : (
            <div className="space-y-3">
              {rushSummary && (
                <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-900">
                  <span>{rushSummary}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setRushSummary(null);
                      setRushKey((k) => k + 1);
                    }}
                    className="rounded-md bg-emerald-600 px-2.5 py-1 text-white hover:bg-emerald-700"
                  >
                    {cw.playAgainBtn}
                  </button>
                </div>
              )}
              <WarmupRunner
                key={rushKey}
                title={cw.tabRush}
                puzzles={rushPuzzles}
                mode="rush"
                durationSec={180}
                maxPlayerMoves={2}
                studentUid={profile.uid}
                displayName={profile.displayName}
                onComplete={(res) => void handleRushComplete(res)}
              />
            </div>
          )}
        </div>
      ) : !currentPoolPuzzle ? (
        <div className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center shadow-xs">
          <p className="text-2xl">🎉</p>
          <p className="mt-2 text-base font-bold text-stone-900">
            {tab === 'review' ? cw.allReviewedTodayTitle : cw.emptyWorkbook}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {tab === 'review' ? cw.allReviewedTodayDesc : cw.emptyWorkbookHint}
          </p>
          {tab === 'review' && assignedPuzzles.length > 0 && (
            <button
              type="button"
              onClick={() => setTab('lectures')}
              className="mt-4 rounded-full bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
            >
              {cw.browseAllBtn}
            </button>
          )}
        </div>
      ) : (
        /* Ultra-Clean Focused Puzzle Board + Clean Solution/Variation Toggle */
        <div className="mx-auto max-w-3xl space-y-4 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs sm:p-5">
          {/* Header Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-bold text-stone-700">
                  {puzzleIndex + 1} / {activeList.length}
                </span>
                {currentPoolPuzzle.sourceCategory && (
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                      currentPoolPuzzle.sourceCategory === 'teacher'
                        ? 'bg-teal-100 text-teal-900'
                        : currentPoolPuzzle.sourceCategory === 'pro'
                          ? 'bg-purple-100 text-purple-900'
                          : 'bg-sky-100 text-sky-900'
                    }`}
                  >
                    {
                      t.author.tagging.sourceCategories[
                        currentPoolPuzzle.sourceCategory
                      ]
                    }
                  </span>
                )}
                <span className="text-xs font-semibold text-stone-600">
                  {currentPoolPuzzle.toPlay === 'B'
                    ? `● ${cw.blackToPlay}`
                    : `○ ${cw.whiteToPlay}`}
                </span>
                {progress.vaultPuzzleIds.includes(currentPoolPuzzle.id) && (
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                    {cw.reviewRetryTag}
                  </span>
                )}
              </div>
              {isTeacherView && (
                <h3 className="mt-1 truncate text-sm font-bold text-stone-800">
                  {currentPoolPuzzle.title}
                </h3>
              )}
              {currentPoolPuzzle.objective && (
                <p className="mt-1 text-xs text-stone-500">
                  {currentPoolPuzzle.objective}
                </p>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setZoomLocal((z) => !z)}
                className="rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs font-semibold text-stone-600 hover:bg-stone-50"
              >
                {zoomLocal ? cw.fullBoardBtn : cw.localZoomBtn}
              </button>
              <button
                type="button"
                disabled={puzzleIndex <= 0}
                onClick={() => setPuzzleIndex((i) => Math.max(0, i - 1))}
                className="rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
              >
                ◀
              </button>
              <button
                type="button"
                disabled={puzzleIndex >= activeList.length - 1}
                onClick={() =>
                  setPuzzleIndex((i) => Math.min(activeList.length - 1, i + 1))
                }
                className="rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
              >
                ▶
              </button>
            </div>
          </div>

          {/* Feedback Banner */}
          {feedback && (
            <div
              className={`rounded-xl border px-3.5 py-2 text-xs font-semibold ${
                playState === 'solved'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {playState === 'solved' ? '✓ ' : '✗ '}
              {feedback}
            </div>
          )}

          {/* Clean Large Board */}
          <div className="mx-auto max-w-[540px]">
            <AuthorGoBoard
              boardSize={currentPoolPuzzle.boardSize}
              stones={boardRender.stones}
              lastMove={boardRender.lastMove}
              cropBounds={cropBounds}
              interactive={!showSolutionTree && playState === 'playing'}
              activeTool="play"
              playColor={boardRender.toPlay}
              onPointAction={(x, y) => void handleBoardClick(x, y)}
              ariaLabel={currentPoolPuzzle.title}
            />
          </div>

          {/* Clean Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => resetPuzzlePlay(currentPoolPuzzle)}
                className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
              >
                ↺ {cw.retryBtn}
              </button>
              {variationRoots.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setShowSolutionTree((v) => !v);
                    setSolutionPath([]);
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                    showSolutionTree
                      ? 'bg-stone-900 text-white'
                      : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  {showSolutionTree
                    ? cw.hideSolutionBtn
                    : `💡 ${cw.showSolutionBtn}`}
                </button>
              )}
            </div>

            {puzzleIndex < activeList.length - 1 && (
              <button
                type="button"
                onClick={() => setPuzzleIndex((i) => i + 1)}
                className="rounded-lg bg-stone-900 px-4 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
              >
                {cw.nextPuzzleBtn} →
              </button>
            )}
          </div>

          {/* Clean Solution & Variation Tree Panel (ONLY shown when toggled on) */}
          {showSolutionTree && variationRoots.length > 0 && (
            <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50/70 p-3">
              {currentPoolPuzzle.explanation && (
                <p className="text-xs text-stone-700">
                  {currentPoolPuzzle.explanation}
                </p>
              )}
              {activeSolutionNode?.comment && (
                <p className="rounded-lg bg-white px-3 py-1.5 text-xs text-stone-700">
                  {activeSolutionNode.comment}
                </p>
              )}
              <VariationTreeGraph
                roots={variationRoots}
                boardSize={currentPoolPuzzle.boardSize}
                activePath={solutionPath}
                onSelectPath={setSolutionPath}
                compact
              />
            </div>
          )}
        </div>
      )}

      {/* Seamless Internet Go School (IGS) Spaced-Repetition Homework Strip */}
      {(classDoc.igsHomeworkNote.trim() || igsLinks.length > 0) && (
        <div className="rounded-2xl border border-indigo-200/80 bg-gradient-to-r from-indigo-50/60 via-white to-stone-50 p-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-bold text-indigo-950">
                🧠 {cw.igsSectionTitle}
              </h3>
              <p className="mt-0.5 text-xs text-stone-600">
                {classDoc.igsHomeworkNote.trim() || cw.igsDefaultSubtitle}
              </p>
            </div>
            {igsLinks.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {igsLinks.map((lec) =>
                  lec.igsHomeworkUrl.trim() ? (
                    <a
                      key={lec.id}
                      href={lec.igsHomeworkUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      {lec.title} ↗
                    </a>
                  ) : null
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
