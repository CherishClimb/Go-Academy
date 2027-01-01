import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardPoint,
} from '../components/AuthorGoBoard';
import { VariationTreeGraph } from '../components/VariationTreeGraph';
import { WarmupRunner } from '../components/WarmupRunner';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { sanitizeStudentText } from '../lib/localizePuzzleText';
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
import {
  fromAcademyPuzzle,
  isSolvable,
  judgeStudentMove,
  toStudentPuzzles,
  type WarmupDurationSec,
  type WarmupMoveDepth,
  type WarmupMoveNode,
  type WarmupPuzzle,
  type WarmupResultEntry,
} from '../lib/warmupAdapter';
import { subscribeToClass } from '../services/classService';
import { listLectures, type LectureDoc } from '../services/lectureService';
import { fetchPuzzlesByIds, type PoolPuzzleDoc } from '../services/poolService';
import {
  emptyProgress,
  recordWorkbookPuzzleOutcome,
  recordWorkbookRushSession,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { ClassDoc } from '../types/models';

type WorkbookTab = 'practice' | 'rush' | 'vault';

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

function shuffleArray<T>(items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function StudentWorkbookPage() {
  const { classId } = useParams<{ classId: string }>();
  const { profile } = useAuth();
  const { t } = useI18n();

  const [classDoc, setClassDoc] = useState<ClassDoc | null>(null);
  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [assignedPuzzles, setAssignedPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [vaultPuzzles, setVaultPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<WorkbookTab>('practice');
  const [lectureFilter, setLectureFilter] = useState<string>('all');

  // Rush configuration & results
  const [rushDuration, setRushDuration] = useState<WarmupDurationSec>(180);
  const [rushDepth, setRushDepth] = useState<WarmupMoveDepth>(2);
  const [rushRunKey, setRushRunKey] = useState(0);
  const [rushFeedback, setRushFeedback] = useState<string | null>(null);
  const [lastRushResult, setLastRushResult] =
    useState<WarmupResultEntry | null>(null);
  const [rushInspectPuzzle, setRushInspectPuzzle] =
    useState<PoolPuzzleDoc | null>(null);

  // Subscribe to class document
  useEffect(() => {
    if (!classId) return;
    setLoading(true);
    return subscribeToClass(
      classId,
      (docData) => {
        setClassDoc(docData);
        setLoading(false);
      },
      (err) => {
        setError(err.message);
        setLoading(false);
      }
    );
  }, [classId]);

  // Subscribe to student's single-doc Academy Progress
  useEffect(() => {
    if (!profile) return;
    return subscribeToStudentProgress(
      profile.uid,
      (docData) => setProgress(docData),
      () => {}
    );
  }, [profile]);

  // Fetch lectures & puzzles referenced by classDoc.assignedLectureIds[]
  useEffect(() => {
    if (!profile || !classDoc) return;
    let cancelled = false;
    const isStaff = profile.role === 'teacher' || profile.role === 'admin';
    listLectures({ onlyPublished: !isStaff })
      .then(async (allLectures) => {
        if (cancelled) return;
        const assignedSet = new Set(classDoc.assignedLectureIds);
        const classLectures = allLectures.filter((l) => assignedSet.has(l.id));
        setLectures(classLectures);
        const allIds = Array.from(
          new Set(classLectures.flatMap((l) => l.puzzleIds))
        );
        if (allIds.length === 0) {
          setAssignedPuzzles([]);
          return;
        }
        const docs = await fetchPuzzlesByIds(allIds);
        if (!cancelled) setAssignedPuzzles(docs);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Failed to load class workbook.'
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [profile, classDoc]);

  // Fetch any Vault puzzles (reusing already-loaded assignedPuzzles where possible)
  useEffect(() => {
    const vaultIds = progress.vaultPuzzleIds;
    if (vaultIds.length === 0) {
      setVaultPuzzles([]);
      return;
    }
    const byId = new Map(assignedPuzzles.map((p) => [p.id, p]));
    const missingIds = vaultIds.filter((id) => !byId.has(id));
    if (missingIds.length === 0) {
      setVaultPuzzles(
        vaultIds
          .map((id) => byId.get(id))
          .filter((p): p is PoolPuzzleDoc => p !== undefined)
      );
      return;
    }
    let cancelled = false;
    fetchPuzzlesByIds(missingIds)
      .then((fetched) => {
        if (cancelled) return;
        for (const p of fetched) byId.set(p.id, p);
        setVaultPuzzles(
          vaultIds
            .map((id) => byId.get(id))
            .filter((p): p is PoolPuzzleDoc => p !== undefined)
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [progress.vaultPuzzleIds, assignedPuzzles]);

  const practicePuzzles = useMemo(() => {
    if (lectureFilter === 'all') return assignedPuzzles;
    const lec = lectures.find((l) => l.id === lectureFilter);
    if (!lec) return assignedPuzzles;
    const allowed = new Set(lec.puzzleIds);
    return assignedPuzzles.filter((p) => allowed.has(p.id));
  }, [assignedPuzzles, lectures, lectureFilter]);

  const rushWarmupPuzzles = useMemo<WarmupPuzzle[]>(() => {
    return shuffleArray(toStudentPuzzles(assignedPuzzles));
    // Re-shuffle when rushRunKey increments
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignedPuzzles, rushRunKey]);

  const puzzleById = useMemo(() => {
    const map = new Map<string, PoolPuzzleDoc>();
    for (const p of assignedPuzzles) map.set(p.id, p);
    for (const p of vaultPuzzles) map.set(p.id, p);
    return map;
  }, [assignedPuzzles, vaultPuzzles]);

  const handleRushComplete = useCallback(
    (result: WarmupResultEntry) => {
      setLastRushResult(result);
      if (!profile) return;
      void recordWorkbookRushSession({
        uid: profile.uid,
        solvedCount: result.solvedCount,
        cleanFirstTryCount: result.cleanFirstTryCount,
        missedPuzzleIds: result.missedPuzzleIds,
      })
        .then(({ pointsAdded }) => {
          setRushFeedback(
            fmt(t.workbook.rushSavedMsg, { pts: pointsAdded })
          );
        })
        .catch(() => {});
    },
    [profile, t.workbook.rushSavedMsg]
  );

  if (loading) {
    return (
      <main className="flex min-h-[45vh] items-center justify-center text-sm text-stone-500">
        {t.common.loading}
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to={`/academy/class/${classId}`}
          className="text-xs font-semibold text-stone-500 hover:text-stone-900"
        >
          {t.workbook.backToClass}
        </Link>
        <div className="flex items-center gap-2 text-xs">
          <span className="rounded-full bg-amber-100 px-2.5 py-0.5 font-bold text-amber-900">
            ⭐ {progress.totalPoints} {t.growth.pointsUnit}
          </span>
          <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 font-bold text-emerald-800">
            {t.workbook.masteredBadge} {progress.masteredPuzzleIds.length}
          </span>
        </div>
      </div>

      {/* Header + 3 Mode Tabs (Practice / Rush / Study Vault) */}
      <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-stone-900">
              📘 {classDoc ? `${classDoc.name} · ` : ''}
              {t.workbook.pageTitle}
            </h1>
            <p className="mt-1 text-xs text-stone-600">
              {t.workbook.pageSubtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActiveTab('practice')}
              className={`cursor-pointer rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                activeTab === 'practice'
                  ? 'bg-stone-900 text-white'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              {fmt(t.workbook.tabPractice, { count: assignedPuzzles.length })}
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('rush');
                setLastRushResult(null);
                setRushFeedback(null);
              }}
              className={`cursor-pointer rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                activeTab === 'rush'
                  ? 'bg-amber-600 text-white'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              ⚡ {t.workbook.tabRush}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('vault')}
              className={`cursor-pointer rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                activeTab === 'vault'
                  ? 'bg-rose-700 text-white'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              🔒 {fmt(t.workbook.tabVault, { count: vaultPuzzles.length })}
            </button>
          </div>
        </div>
      </section>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-xs text-red-900">
          {error}
        </div>
      )}

      {/* TAB 1: PRACTICE (Untimed + Full 6-8 Move PV & Horizontal Tree) */}
      {activeTab === 'practice' && (
        <div className="space-y-4">
          {lectures.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setLectureFilter('all')}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
                  lectureFilter === 'all'
                    ? 'bg-stone-900 text-white'
                    : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                {t.workbook.allLecturesOption} ({assignedPuzzles.length})
              </button>
              {lectures.map((lec) => (
                <button
                  key={lec.id}
                  type="button"
                  onClick={() => setLectureFilter(lec.id)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
                    lectureFilter === lec.id
                      ? 'bg-indigo-700 text-white'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {lec.title} ({lec.puzzleIds.length})
                </button>
              ))}
            </div>
          )}

          {practicePuzzles.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
              <p className="text-sm font-bold text-stone-800">
                {t.workbook.emptyAssignedTitle}
              </p>
              <p className="mt-1 text-xs text-stone-500">
                {t.workbook.emptyAssignedDesc}
              </p>
            </div>
          ) : (
            <InteractiveWorkbookPlayer
              puzzles={practicePuzzles}
              progress={progress}
              uid={profile?.uid ?? ''}
              isVaultMode={false}
            />
          )}
        </div>
      )}

      {/* TAB 2: RUSH (3 Lives, Timed, with Full PV inspection on missed puzzles) */}
      {activeTab === 'rush' && (
        <div className="space-y-4">
          {rushWarmupPuzzles.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
              <p className="text-sm font-bold text-stone-800">
                {t.workbook.emptyAssignedTitle}
              </p>
              <p className="mt-1 text-xs text-stone-500">
                {t.workbook.emptyAssignedDesc}
              </p>
            </div>
          ) : lastRushResult ? (
            <div className="mx-auto max-w-2xl space-y-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-extrabold text-stone-900">
                  ⚡ {t.workbook.rushTitle}
                </h2>
                <button
                  type="button"
                  onClick={() => {
                    setLastRushResult(null);
                    setRushFeedback(null);
                    setRushRunKey((k) => k + 1);
                  }}
                  className="cursor-pointer rounded-lg bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-700"
                >
                  {t.classPage.warmup.runner.playAgainBtn}
                </button>
              </div>

              {rushFeedback && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-900">
                  {rushFeedback}
                </div>
              )}

              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="rounded-xl bg-stone-50 p-3">
                  <p className="text-[11px] text-stone-500">
                    {t.classPage.warmup.runner.yourAccuracy}
                  </p>
                  <p className="mt-0.5 text-xl font-extrabold text-stone-900">
                    {lastRushResult.accuracyPct}%
                  </p>
                </div>
                <div className="rounded-xl bg-stone-50 p-3">
                  <p className="text-[11px] text-stone-500">
                    {t.classPage.warmup.runner.yourSolved}
                  </p>
                  <p className="mt-0.5 text-xl font-extrabold text-emerald-700">
                    {lastRushResult.solvedCount}
                  </p>
                </div>
                <div className="rounded-xl bg-stone-50 p-3">
                  <p className="text-[11px] text-stone-500">
                    {t.classPage.warmup.runner.yourStreak}
                  </p>
                  <p className="mt-0.5 text-xl font-extrabold text-amber-700">
                    🔥 {lastRushResult.streakBest}
                  </p>
                </div>
              </div>

              {lastRushResult.missedPuzzleIds.length > 0 && (
                <div className="space-y-2 border-t border-stone-100 pt-3">
                  <p className="text-xs font-bold text-rose-700">
                    {t.workbook.inVaultBadge} ({lastRushResult.missedPuzzleIds.length})
                  </p>
                  <div className="space-y-1.5">
                    {lastRushResult.missedPuzzleIds.map((pid) => {
                      const docItem = puzzleById.get(pid);
                      return (
                        <div
                          key={pid}
                          className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/40 px-3 py-2 text-xs"
                        >
                          <span className="truncate font-semibold text-stone-900">
                            {docItem?.title ?? pid}
                          </span>
                          {docItem && (
                            <button
                              type="button"
                              onClick={() => setRushInspectPuzzle(docItem)}
                              className="shrink-0 cursor-pointer rounded bg-stone-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-stone-800"
                            >
                              {t.workbook.rushInspectBtn}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-stone-600">
                    {t.workbook.rushDurationLabel}:
                  </span>
                  {([180, 300] as const).map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => {
                        setRushDuration(sec);
                        setRushRunKey((k) => k + 1);
                      }}
                      className={`cursor-pointer rounded px-2.5 py-1 font-semibold ${
                        rushDuration === sec
                          ? 'bg-stone-900 text-white'
                          : 'border border-stone-300 bg-white text-stone-700'
                      }`}
                    >
                      {
                        t.classPage.warmup.durations[
                          String(sec) as keyof typeof t.classPage.warmup.durations
                        ]
                      }
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-stone-600">
                    {t.workbook.rushDepthLabel}:
                  </span>
                  {([1, 2, 3, 0] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => {
                        setRushDepth(d);
                        setRushRunKey((k) => k + 1);
                      }}
                      className={`cursor-pointer rounded px-2 py-1 font-semibold ${
                        rushDepth === d
                          ? 'bg-indigo-700 text-white'
                          : 'border border-stone-300 bg-white text-stone-700'
                      }`}
                    >
                      {
                        t.classPage.warmup.depths[
                          String(d) as keyof typeof t.classPage.warmup.depths
                        ]
                      }
                    </button>
                  ))}
                </div>
              </div>

              <WarmupRunner
                key={`wb-rush-${rushRunKey}`}
                title={t.workbook.rushTitle}
                puzzles={rushWarmupPuzzles}
                mode="rush"
                durationSec={rushDuration}
                maxPlayerMoves={rushDepth}
                studentUid={profile?.uid ?? ''}
                displayName={profile?.displayName ?? 'Student'}
                onComplete={handleRushComplete}
              />
            </div>
          )}
        </div>
      )}

      {/* TAB 3: STUDY VAULT (Missed Puzzles + Mastery Recovery + Full PV) */}
      {activeTab === 'vault' && (
        <div>
          {vaultPuzzles.length === 0 ? (
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-10 text-center">
              <p className="text-base font-bold text-emerald-900">
                {t.workbook.emptyVaultTitle}
              </p>
              <p className="mt-1 text-xs text-emerald-800">
                {t.workbook.emptyVaultDesc}
              </p>
            </div>
          ) : (
            <InteractiveWorkbookPlayer
              puzzles={vaultPuzzles}
              progress={progress}
              uid={profile?.uid ?? ''}
              isVaultMode
            />
          )}
        </div>
      )}

      {/* Full PV Inspection Modal for Rush Missed Puzzles */}
      {rushInspectPuzzle && (
        <FullPvModal
          puzzle={rushInspectPuzzle}
          onClose={() => setRushInspectPuzzle(null)}
        />
      )}
    </main>
  );
}

/* ============================================================================
 * INTERACTIVE PRACTICE / VAULT PLAYER (with Full 6-8+ Move PV + Variation Tree)
 * ========================================================================== */
function InteractiveWorkbookPlayer({
  puzzles,
  progress,
  uid,
  isVaultMode,
}: {
  puzzles: readonly PoolPuzzleDoc[];
  progress: AcademyProgressDoc;
  uid: string;
  isVaultMode: boolean;
}) {
  const { locale, t } = useI18n();
  const [selectedId, setSelectedId] = useState<string>(puzzles[0]?.id ?? '');
  const [zoomLocal, setZoomLocal] = useState(true);
  const [showFullPv, setShowFullPv] = useState(false);

  // Interactive solve state
  const [playedMoves, setPlayedMoves] = useState<GameMove[]>([]);
  const [branchCursor, setBranchCursor] = useState<WarmupMoveNode[]>([]);
  const [playState, setPlayState] = useState<
    'playing' | 'waiting' | 'solved' | 'wrong'
  >('playing');
  const [hadMistake, setHadMistake] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Full 6-8 move PV tree playback state
  const [pvPath, setPvPath] = useState<number[]>([]);
  const [pvFreeMoves, setPvFreeMoves] = useState<GameMove[]>([]);

  const timerRef = useRef<number | null>(null);

  const currentIdx = useMemo(() => {
    const idx = puzzles.findIndex((p) => p.id === selectedId);
    return idx >= 0 ? idx : 0;
  }, [puzzles, selectedId]);

  const currentPuzzle = puzzles[currentIdx] ?? null;

  const warmupVersion = useMemo(
    () => (currentPuzzle ? fromAcademyPuzzle(currentPuzzle) : null),
    [currentPuzzle]
  );

  const canSolve = warmupVersion !== null && isSolvable(warmupVersion);

  const unifiedTree = useMemo(
    () => (currentPuzzle ? buildUnifiedMoveTree(currentPuzzle) : []),
    [currentPuzzle]
  );

  // Reset puzzle board state when switching puzzles
  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setPlayedMoves([]);
    setBranchCursor(warmupVersion?.moves ?? []);
    setPlayState('playing');
    setHadMistake(false);
    setFeedback(null);
    setShowFullPv(false);
    setPvPath([]);
    setPvFreeMoves([]);
  }, [currentPuzzle?.id, warmupVersion]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const masteredSet = useMemo(
    () => new Set(progress.masteredPuzzleIds),
    [progress.masteredPuzzleIds]
  );
  const vaultSet = useMemo(
    () => new Set(progress.vaultPuzzleIds),
    [progress.vaultPuzzleIds]
  );

  const pvResolved = useMemo(
    () => resolveTreePath(unifiedTree, pvPath),
    [unifiedTree, pvPath]
  );
  const pvAllMoves = useMemo(
    () => [...pvResolved.moves, ...pvFreeMoves],
    [pvResolved.moves, pvFreeMoves]
  );

  const activeMoves = showFullPv ? pvAllMoves : playedMoves;

  const snapshot = useMemo(() => {
    if (!currentPuzzle) {
      return { stones: [], toPlay: 'B' as const, lastMove: null, error: null };
    }
    return replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      activeMoves,
      activeMoves.length
    );
  }, [currentPuzzle, activeMoves]);

  const pvBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (!showFullPv || pvFreeMoves.length > 0) return [];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const out: BoardBranchMarker[] = [];
    pvResolved.children.forEach((child, idx) => {
      if (!child.pass && child.x !== undefined && child.y !== undefined) {
        out.push({
          x: child.x,
          y: child.y,
          label: letters[idx] ?? String(idx + 1),
          outcome: child.outcome,
        });
      }
    });
    return out;
  }, [showFullPv, pvFreeMoves.length, pvResolved.children]);

  const cropBounds = useMemo(() => {
    if (!currentPuzzle || !zoomLocal || currentPuzzle.boardSize <= 9) return null;
    if (currentPuzzle.focusBox) return currentPuzzle.focusBox;
    const pts: BoardPoint[] = currentPuzzle.stones.map((s) => ({
      x: s.x,
      y: s.y,
    }));
    for (const m of warmupVersion?.moves ?? []) {
      if (m.x !== undefined && m.y !== undefined) pts.push({ x: m.x, y: m.y });
    }
    return computeCropBounds(currentPuzzle.boardSize, pts, 3);
  }, [currentPuzzle, zoomLocal, warmupVersion]);

  function finishCleanSolve(puzzleId: string, usedMistake: boolean) {
    setPlayState('solved');
    playCorrectChime();
    if (!usedMistake && uid) {
      void recordWorkbookPuzzleOutcome({
        uid,
        puzzleId,
        solvedClean: true,
        fromVault: isVaultMode,
      })
        .then(({ pointsAdded, clearedFromVault }) => {
          setFeedback(
            clearedFromVault
              ? t.workbook.vaultClearedMsg
              : fmt(t.workbook.correctCleanMsg, { pts: pointsAdded })
          );
        })
        .catch(() => setFeedback(t.classPage.warmup.runner.statusCorrect));
    } else {
      setFeedback(t.classPage.warmup.runner.statusCorrect);
    }
  }

  function markMiss(puzzleId: string, customComment?: string) {
    setPlayState('wrong');
    playWrongTone();
    setHadMistake(true);
    setFeedback(customComment || t.workbook.wrongAddedVaultMsg);
    if (uid) {
      void recordWorkbookPuzzleOutcome({
        uid,
        puzzleId,
        solvedClean: false,
        fromVault: isVaultMode,
      }).catch(() => {});
    }
  }

  function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    if (!currentPuzzle || !warmupVersion) return;

    // Mode A: Full PV Exploration Mode
    if (showFullPv) {
      if (button === 'right') {
        if (pvFreeMoves.length > 0) setPvFreeMoves((p) => p.slice(0, -1));
        else if (pvPath.length > 0) setPvPath((p) => p.slice(0, -1));
        return;
      }
      if (pvFreeMoves.length === 0) {
        const childIdx = pvResolved.children.findIndex(
          (c) => !c.pass && c.x === x && c.y === y
        );
        if (childIdx >= 0) {
          setPvPath((prev) => [...prev, childIdx]);
          return;
        }
      }
      const nextMove: GameMove = { type: 'play', color: snapshot.toPlay, x, y };
      const candidate = [...pvAllMoves, nextMove];
      const check = replayVariationToStep(
        currentPuzzle.boardSize,
        currentPuzzle.stones,
        currentPuzzle.toPlay,
        candidate,
        candidate.length
      );
      if (check.error) return;
      setPvFreeMoves((prev) => [...prev, nextMove]);
      return;
    }

    // Mode B: Interactive Solving Mode
    if (button === 'right' || playState !== 'playing') return;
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
      setFeedback(check.error);
      return;
    }

    const verdict = judgeStudentMove(warmupVersion.unlistedPolicy, branchCursor, x, y);
    if (verdict.kind === 'unconfirmed') {
      const { statusUncovered, statusNotReady } = t.classPage.warmup.runner;
      setFeedback(canSolve ? statusUncovered : statusNotReady);
      return;
    }
    playStoneClick();
    setPlayedMoves(nextMoves);

    const matched = verdict.node;
    if (!matched) {
      markMiss(currentPuzzle.id);
      return;
    }

    const studentMoveNum = Math.floor(playedMoves.length / 2) + 1;
    // Complete after 2 right moves (or leaf) in Practice/Vault; full 6-8 move PV is 1 click away!
    if (
      matched.outcome === 'right' &&
      (matched.children.length === 0 || studentMoveNum >= 2)
    ) {
      finishCleanSolve(currentPuzzle.id, hadMistake);
      return;
    }
    if (matched.outcome === 'wrong' && matched.children.length === 0) {
      markMiss(currentPuzzle.id, matched.comment);
      return;
    }

    const replyKind = matched.outcome === 'wrong' ? 'wrong' : 'right';
    const reply = getPreferredReply(matched.children, replyKind);
    if (!reply) {
      if (replyKind === 'right') finishCleanSolve(currentPuzzle.id, hadMistake);
      else markMiss(currentPuzzle.id, matched.comment);
      return;
    }

    setPlayState('waiting');
    timerRef.current = window.setTimeout(() => {
      const replyMove: GameMove = reply.pass
        ? { type: 'pass', color: reply.color }
        : { type: 'play', color: reply.color, x: reply.x!, y: reply.y! };
      playStoneClick();
      setPlayedMoves((prev) => [...prev, replyMove]);
      if (reply.children.length === 0) {
        if (replyKind === 'right') finishCleanSolve(currentPuzzle.id, hadMistake);
        else markMiss(currentPuzzle.id, reply.comment ?? matched.comment);
      } else {
        setBranchCursor(reply.children);
        setPlayState('playing');
      }
    }, 320);
  }

  function handleRetry() {
    if (!warmupVersion) return;
    setShowFullPv(false);
    setPlayedMoves([]);
    setBranchCursor(warmupVersion.moves);
    setPlayState('playing');
    setFeedback(null);
  }

  function handleStepBack() {
    if (pvFreeMoves.length > 0) setPvFreeMoves((p) => p.slice(0, -1));
    else if (pvPath.length > 0) setPvPath((p) => p.slice(0, -1));
  }

  function handleStepForward() {
    if (pvFreeMoves.length > 0 || pvResolved.children.length === 0) return;
    setPvPath((p) => [...p, 0]);
  }

  function handleJumpEnd() {
    if (pvFreeMoves.length > 0) return;
    const next = [...pvPath];
    let children = pvResolved.children;
    let guard = 0;
    while (children.length > 0 && guard < 40) {
      next.push(0);
      children = children[0].children;
      guard += 1;
    }
    setPvPath(next);
  }

  if (!currentPuzzle) return null;

  return (
    <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
      {/* Left Puzzle List */}
      <aside className="max-h-[680px] overflow-y-auto rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
        <p className="pb-2 text-xs font-bold text-stone-700">
          {currentIdx + 1} / {puzzles.length}
        </p>
        <ul className="space-y-1">
          {puzzles.map((p, idx) => {
            const isSelected = p.id === currentPuzzle.id;
            const isMastered = masteredSet.has(p.id);
            const isInVault = vaultSet.has(p.id);
            return (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(p.id)}
                  className={`w-full cursor-pointer rounded-lg border p-2 text-left transition ${
                    isSelected
                      ? 'border-amber-500 bg-amber-50'
                      : 'border-transparent hover:bg-stone-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate text-xs font-semibold text-stone-900">
                      #{idx + 1}{' '}
                      {p.toPlay === 'B'
                        ? t.author.blackToPlayShort
                        : t.author.whiteToPlayShort}
                    </span>
                    {isMastered && (
                      <span className="shrink-0 text-[10px] font-bold text-emerald-700">
                        ✓
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    {p.sourceCategory && (
                      <span
                        className={`rounded px-1 py-0.25 text-[9px] font-bold ${
                          p.sourceCategory === 'teacher'
                            ? 'bg-teal-100 text-teal-900'
                            : p.sourceCategory === 'pro'
                              ? 'bg-purple-100 text-purple-900'
                              : 'bg-sky-100 text-sky-900'
                        }`}
                      >
                        {t.author.tagging.sourceCategories[p.sourceCategory]}
                      </span>
                    )}
                    {isInVault && (
                      <span className="rounded bg-rose-100 px-1 py-0.25 text-[9px] font-bold text-rose-800">
                        {t.workbook.inVaultBadge}
                      </span>
                    )}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      {/* Main Board + Full 6-8 Move PV Tree Panel */}
      <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-block h-3.5 w-3.5 rounded-full border ${
                  currentPuzzle.toPlay === 'B'
                    ? 'border-stone-900 bg-stone-900'
                    : 'border-stone-400 bg-white'
                }`}
              />
              <h2 className="text-sm font-bold text-stone-900">
                #{puzzles.indexOf(currentPuzzle) + 1}{' '}
                {currentPuzzle.toPlay === 'B'
                  ? t.author.blackToPlayShort
                  : t.author.whiteToPlayShort}
              </h2>
              {currentPuzzle.sourceCategory && (
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                    currentPuzzle.sourceCategory === 'teacher'
                      ? 'bg-teal-100 text-teal-900'
                      : currentPuzzle.sourceCategory === 'pro'
                        ? 'bg-purple-100 text-purple-900'
                        : 'bg-sky-100 text-sky-900'
                  }`}
                >
                  {t.author.tagging.sourceCategories[currentPuzzle.sourceCategory]}
                </span>
              )}
              {masteredSet.has(currentPuzzle.id) && (
                <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                  {t.workbook.masteredBadge}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-stone-500">
              {currentPuzzle.objective || t.workbook.solveHint}
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            {currentPuzzle.boardSize > 9 && (
              <button
                type="button"
                onClick={() => setZoomLocal((z) => !z)}
                className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
              >
                {zoomLocal
                  ? t.author.tagging.studio.zoomFull
                  : t.author.tagging.studio.zoomLocal}
              </button>
            )}
            <button
              type="button"
              disabled={currentIdx <= 0}
              onClick={() => setSelectedId(puzzles[currentIdx - 1].id)}
              className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-35"
            >
              {t.workbook.prevBtn}
            </button>
            <button
              type="button"
              disabled={currentIdx >= puzzles.length - 1}
              onClick={() => setSelectedId(puzzles[currentIdx + 1].id)}
              className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-35"
            >
              {t.workbook.nextBtn}
            </button>
          </div>
        </div>

        <div
          className={`grid gap-4 ${
            showFullPv ? 'md:grid-cols-[minmax(0,440px)_minmax(0,1fr)]' : ''
          }`}
        >
          {/* Go Board Column */}
          <div className={showFullPv ? 'space-y-2.5' : 'mx-auto w-full max-w-[480px] space-y-2.5'}>
            <AuthorGoBoard
              boardSize={currentPuzzle.boardSize}
              stones={snapshot.stones}
              lastMove={snapshot.lastMove}
              branchMarkers={pvBranchMarkers}
              cropBounds={cropBounds}
              interactive={showFullPv || playState === 'playing'}
              activeTool="play"
              playColor={snapshot.toPlay}
              onPointAction={handleBoardClick}
              ariaLabel={currentPuzzle.title}
            />

            {/* Stepper bar when viewing full 6-8+ move PV */}
            {showFullPv && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-stone-50 px-2.5 py-1.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={pvAllMoves.length === 0}
                    onClick={() => {
                      setPvPath([]);
                      setPvFreeMoves([]);
                    }}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs hover:bg-stone-100 disabled:opacity-35"
                  >
                    |&lt;
                  </button>
                  <button
                    type="button"
                    disabled={pvAllMoves.length === 0}
                    onClick={handleStepBack}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-3 py-0.5 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-35"
                  >
                    &lt;
                  </button>
                  <button
                    type="button"
                    disabled={
                      pvFreeMoves.length > 0 || pvResolved.children.length === 0
                    }
                    onClick={handleStepForward}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-3 py-0.5 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-35"
                  >
                    &gt;
                  </button>
                  <button
                    type="button"
                    disabled={
                      pvFreeMoves.length > 0 || pvResolved.children.length === 0
                    }
                    onClick={handleJumpEnd}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs hover:bg-stone-100 disabled:opacity-35"
                  >
                    &gt;|
                  </button>
                </div>
                <span className="font-mono text-xs font-semibold text-stone-600">
                  #{pvAllMoves.length}
                </span>
              </div>
            )}

            {/* Action + Feedback Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="text-xs font-semibold">
                {feedback ? (
                  <span
                    className={
                      playState === 'solved'
                        ? 'text-emerald-700'
                        : playState === 'wrong'
                          ? 'text-rose-700'
                          : 'text-amber-800'
                    }
                  >
                    {feedback}
                  </span>
                ) : (
                  <span className="font-normal text-stone-500">
                    {canSolve ? t.workbook.solveHint : t.classPage.warmup.runner.statusNotReady}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!showFullPv && (playState === 'wrong' || playState === 'solved') && (
                  <button
                    type="button"
                    onClick={handleRetry}
                    className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                  >
                    {t.workbook.retryBtn}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canSolve}
                  onClick={() => {
                    const next = !showFullPv;
                    setShowFullPv(next);
                    if (next) {
                      setPvPath([]);
                      setPvFreeMoves([]);
                    }
                  }}
                  className={`cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-bold transition disabled:opacity-40 ${
                    showFullPv
                      ? 'border border-stone-300 bg-stone-100 text-stone-800 hover:bg-stone-200'
                      : 'bg-amber-600 text-white hover:bg-amber-700'
                  }`}
                >
                  {showFullPv
                    ? t.workbook.hideFullPvBtn
                    : t.workbook.showFullPvBtn}
                </button>
              </div>
            </div>
          </div>

          {/* Right Column: Full 6-8 Move PV Tree & Explanation */}
          {showFullPv && (
            <div className="space-y-3">
              <p className="text-[11px] text-stone-500">
                {t.workbook.fullPvHint}
              </p>
              <VariationTreeGraph
                roots={unifiedTree}
                boardSize={currentPuzzle.boardSize}
                activePath={pvPath}
                onSelectPath={(path) => {
                  setPvFreeMoves([]);
                  setPvPath(path);
                }}
              />
              {(currentPuzzle.explanation || currentPuzzle.aiSummary) && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3 text-xs text-stone-700">
                  <p className="font-semibold text-amber-900">
                    {t.author.tagging.studio.explanationLabel}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap leading-relaxed">
                    {sanitizeStudentText(
                      currentPuzzle.explanation || currentPuzzle.aiSummary || '',
                      locale
                    )}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * FULL PV MODAL (for inspecting missed Rush puzzles)
 * ========================================================================== */
function FullPvModal({
  puzzle,
  onClose,
}: {
  puzzle: PoolPuzzleDoc;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [path, setPath] = useState<number[]>([]);
  const tree = useMemo(() => buildUnifiedMoveTree(puzzle), [puzzle]);
  const resolved = useMemo(() => resolveTreePath(tree, path), [tree, path]);
  const snap = useMemo(
    () =>
      replayVariationToStep(
        puzzle.boardSize,
        puzzle.stones,
        puzzle.toPlay,
        resolved.moves,
        resolved.moves.length
      ),
    [puzzle, resolved.moves]
  );
  const markers: BoardBranchMarker[] = [];
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  resolved.children.forEach((c, idx) => {
    if (!c.pass && c.x !== undefined && c.y !== undefined) {
      markers.push({
        x: c.x,
        y: c.y,
        label: letters[idx] ?? String(idx + 1),
        outcome: c.outcome,
      });
    }
  });
  const crop =
    puzzle.boardSize > 9
      ? puzzle.focusBox ?? computeCropBounds(puzzle.boardSize, puzzle.stones, 3)
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/50 p-4"
      onClick={onClose}
    >
      <div
        className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-stone-900">
            {puzzle.title} — {t.workbook.fullPvHeading}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
          >
            {t.common.close}
          </button>
        </div>

        <div className="grid gap-4 md:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
          <div className="space-y-2">
            <AuthorGoBoard
              boardSize={puzzle.boardSize}
              stones={snap.stones}
              lastMove={snap.lastMove}
              branchMarkers={markers}
              cropBounds={crop}
              activeTool="play"
              onPointAction={(x, y, btn) => {
                if (btn === 'right') {
                  setPath((p) => p.slice(0, -1));
                  return;
                }
                const idx = resolved.children.findIndex(
                  (c) => !c.pass && c.x === x && c.y === y
                );
                if (idx >= 0) setPath((p) => [...p, idx]);
              }}
            />
            <div className="flex items-center justify-between rounded-lg bg-stone-50 px-2.5 py-1.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={path.length === 0}
                  onClick={() => setPath([])}
                  className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs disabled:opacity-35"
                >
                  |&lt;
                </button>
                <button
                  type="button"
                  disabled={path.length === 0}
                  onClick={() => setPath((p) => p.slice(0, -1))}
                  className="cursor-pointer rounded border border-stone-300 bg-white px-3 py-0.5 font-mono text-xs font-bold disabled:opacity-35"
                >
                  &lt;
                </button>
                <button
                  type="button"
                  disabled={resolved.children.length === 0}
                  onClick={() => setPath((p) => [...p, 0])}
                  className="cursor-pointer rounded border border-stone-300 bg-white px-3 py-0.5 font-mono text-xs font-bold disabled:opacity-35"
                >
                  &gt;
                </button>
              </div>
              <span className="font-mono text-xs text-stone-600">
                #{path.length}
              </span>
            </div>
          </div>

          <VariationTreeGraph
            roots={tree}
            boardSize={puzzle.boardSize}
            activePath={path}
            onSelectPath={setPath}
          />
        </div>
      </div>
    </div>
  );
}

export default StudentWorkbookPage;
