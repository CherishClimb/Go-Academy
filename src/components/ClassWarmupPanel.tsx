import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { Link } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardPoint,
} from './AuthorGoBoard';
import { VariationTreeGraph } from './VariationTreeGraph';
import { WarmupLeaderboard } from './WarmupLeaderboard';
import { fmt, useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import { importIssueText } from '../lib/importIssue';
import type { GameMove } from '../lib/goEngine';
import {
  PUZZLE_LEVELS,
  PUZZLE_SOURCE_CATEGORIES,
  PUZZLE_STAGES,
} from '../lib/puzzleTags';
import { resolveTreePath } from '../lib/variationTree';
import {
  aggregateTopMissed,
  toStudentPuzzles,
  isPlayable,
  parseUploadedWarmupJson,
  rankWarmupResults,
  type WarmupDurationSec,
  type WarmupMode,
  type WarmupMoveDepth,
  type WarmupPuzzle,
} from '../lib/warmupAdapter';
import { listLectures, type LectureDoc } from '../services/lectureService';
import {
  fetchPuzzlesByIds,
  queryProblemPool,
  type PoolPuzzleDoc,
} from '../services/poolService';
import {
  awardClassRecapSession,
  fetchClassHistoricalVaultCounts,
} from '../services/progressService';
import {
  markWarmupAwardsSaved,
  startClassWarmup,
  stopClassWarmup,
  subscribeToActiveWarmup,
  subscribeToWarmupResults,
  type ActiveWarmupDoc,
  type WarmupResultDoc,
  type WarmupSourceType,
} from '../services/warmupService';
import type { ClassDoc } from '../types/models';
import type {
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
} from '../types/puzzle';

const DURATIONS: readonly WarmupDurationSec[] = [60, 180, 300, 600];
const CHALLENGE_DURATIONS: readonly WarmupDurationSec[] = [600, 900, 1200];
const MOVE_DEPTHS: readonly WarmupMoveDepth[] = [1, 2, 3, 4, 5, 0];

export function ClassWarmupPanel({
  classDoc,
  canManage,
  currentUid,
}: {
  classDoc: ClassDoc;
  canManage: boolean;
  currentUid: string;
}) {
  const { t, locale } = useI18n();
  const uploadRef = useRef<HTMLInputElement | null>(null);

  const [warmup, setWarmup] = useState<ActiveWarmupDoc | null>(null);
  const [results, setResults] = useState<WarmupResultDoc[]>([]);
  const [warmupPuzzles, setWarmupPuzzles] = useState<WarmupPuzzle[]>([]);
  const [launcherMode, setLauncherMode] = useState<'none' | 'recap' | 'challenge'>('none');

  // Term Grand Challenge state
  const [termPuzzles, setTermPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [termLectureTitleByPuzzle, setTermLectureTitleByPuzzle] = useState<
    Record<string, string>
  >({});
  const [vaultCounts, setVaultCounts] = useState<Map<string, number>>(
    () => new Map()
  );
  const [loadingTermPool, setLoadingTermPool] = useState(false);
  const [selectedChallengeIds, setSelectedChallengeIds] = useState<string[]>([]);
  const [challengeTitle, setChallengeTitle] = useState('');
  const [challengeDuration, setChallengeDuration] =
    useState<WarmupDurationSec>(900);
  const [challengeMode, setChallengeMode] = useState<WarmupMode>('set');
  const [challengeDepth, setChallengeDepth] = useState<WarmupMoveDepth>(2);

  // Launcher form state
  const [sourceType, setSourceType] = useState<WarmupSourceType>('lecture');
  const [durationSec, setDurationSec] = useState<WarmupDurationSec>(180);
  const [maxPlayerMoves, setMaxPlayerMoves] = useState<WarmupMoveDepth>(2);
  const [mode, setMode] = useState<WarmupMode>('rush');
  const [title, setTitle] = useState('');

  // Source 1: Lecture picker
  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [selectedLectureId, setSelectedLectureId] = useState('');

  // Source 2: Pool filter picker
  const [poolSource, setPoolSource] = useState<'all' | PuzzleSourceCategory>('all');
  const [poolLevel, setPoolLevel] = useState<'all' | PuzzleLevel>(classDoc.tier);
  const [poolStage, setPoolStage] = useState<'all' | PuzzleStage>('all');
  const [poolCount, setPoolCount] = useState(8);

  // Source 3: Uploaded JSON set
  const [uploadedPuzzles, setUploadedPuzzles] = useState<WarmupPuzzle[]>([]);
  const [uploadedFileName, setUploadedFileName] = useState('');

  const [busy, setBusy] = useState(false);
  const [awarding, setAwarding] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [reviewPuzzle, setReviewPuzzle] = useState<WarmupPuzzle | null>(null);
  const [reviewPath, setReviewPath] = useState<number[]>([]);
  const [reviewFreeMoves, setReviewFreeMoves] = useState<GameMove[]>([]);
  const [reviewZoomLocal, setReviewZoomLocal] = useState(true);

  useEffect(() => {
    return subscribeToActiveWarmup(
      classDoc.id,
      (docData) => setWarmup(docData),
      () => {}
    );
  }, [classDoc.id]);

  useEffect(() => {
    if (!warmup?.sessionId) {
      setResults([]);
      return;
    }
    return subscribeToWarmupResults(
      classDoc.id,
      warmup.sessionId,
      (list) => setResults(list),
      () => {}
    );
  }, [classDoc.id, warmup?.sessionId]);

  // Load puzzle definitions only when teacher needs Top Missed inspection
  useEffect(() => {
    if (!canManage || !warmup) {
      setWarmupPuzzles([]);
      return;
    }
    if (warmup.inlinePuzzles.length > 0) {
      setWarmupPuzzles(warmup.inlinePuzzles);
      return;
    }
    if (warmup.puzzleIds.length > 0 && results.length > 0) {
      let cancelled = false;
      fetchPuzzlesByIds(warmup.puzzleIds)
        .then((docs) => {
          if (!cancelled) setWarmupPuzzles(toStudentPuzzles(docs));
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
  }, [canManage, warmup, results.length]);

  // Fetch lectures on demand when recap launcher opens
  useEffect(() => {
    if (launcherMode !== 'recap' || !canManage) return;
    let cancelled = false;
    listLectures()
      .then((list) => {
        if (!cancelled) setLectures(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [launcherMode, canManage]);

  // Fetch all term puzzles (from classDoc.assignedLectureIds[]) + historical class Study Vault counts
  useEffect(() => {
    if (launcherMode !== 'challenge' || !canManage) return;
    let cancelled = false;
    setLoadingTermPool(true);
    setChallengeTitle((prev) => prev || t.classPage.warmup.termChallenge.defaultTitle);
    Promise.all([
      listLectures(),
      fetchClassHistoricalVaultCounts(classDoc.studentIds),
    ])
      .then(async ([allLecs, vCounts]) => {
        if (cancelled) return;
        setVaultCounts(vCounts);
        const assignedSet = new Set(classDoc.assignedLectureIds);
        const classLecs = allLecs.filter((l) => assignedSet.has(l.id));
        const lecTitleMap: Record<string, string> = {};
        const allIds: string[] = [];
        const seen = new Set<string>();
        for (const lec of classLecs) {
          for (const pid of lec.puzzleIds) {
            if (!seen.has(pid)) {
              seen.add(pid);
              allIds.push(pid);
              lecTitleMap[pid] = lec.title;
            }
          }
        }
        setTermLectureTitleByPuzzle(lecTitleMap);
        if (allIds.length === 0) {
          setTermPuzzles([]);
          setSelectedChallengeIds([]);
          return;
        }
        const docs = await fetchPuzzlesByIds(allIds);
        if (cancelled) return;
        const playable = docs.filter(isPlayable);
        // Sort with highest historically-missed problems at the top for easy curation
        const sorted = [...playable].sort(
          (a, b) => (vCounts.get(b.id) ?? 0) - (vCounts.get(a.id) ?? 0)
        );
        setTermPuzzles(sorted);
        setSelectedChallengeIds(sorted.slice(0, Math.min(20, sorted.length)).map((p) => p.id));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingTermPool(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    launcherMode,
    canManage,
    classDoc.assignedLectureIds,
    classDoc.studentIds,
    t.classPage.warmup.termChallenge.defaultTitle,
  ]);

  const topMissed = useMemo(() => aggregateTopMissed(results), [results]);
  const puzzleById = useMemo(
    () => new Map(warmupPuzzles.map((p) => [p.id, p])),
    [warmupPuzzles]
  );

  async function handleUploadJson(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setFeedback(null);
    try {
      const text = await file.text();
      const { puzzles: parsed, skipped } = parseUploadedWarmupJson(text);
      if (parsed.length > 50) {
        throw new Error('Max 50 puzzles per uploaded warm-up set.');
      }
      setUploadedPuzzles(parsed);
      setUploadedFileName(file.name);
      if (skipped > 0) {
        setFeedback(
          locale === 'zh'
            ? `已载入 ${parsed.length} 题；另有 ${skipped} 题没有已确认的正解，未载入。`
            : locale === 'de'
              ? `${parsed.length} Aufgabe(n) geladen; ${skipped} ohne bestätigte Lösung ausgelassen.`
              : `${parsed.length} problem(s) loaded; ${skipped} without a confirmed answer left out.`
        );
      }
      if (!title.trim()) setTitle(file.name.replace(/\.json$/i, ''));
    } catch (err: unknown) {
      setFeedback(`Error: ${importIssueText(err, locale)}`);
    }
  }

  async function handleStartWarmup(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      let puzzleIds: string[] = [];
      let inlinePuzzles: WarmupPuzzle[] = [];
      let sourceLabel = '';
      let finalTitle = title.trim();

      if (sourceType === 'lecture') {
        const lec = lectures.find((l) => l.id === selectedLectureId);
        if (!lec || lec.puzzleIds.length === 0) {
          throw new Error('Please choose a lecture that contains at least 1 puzzle.');
        }
        puzzleIds = (await fetchPuzzlesByIds(lec.puzzleIds)).filter(isPlayable).map((p) => p.id);
        if (puzzleIds.length === 0) {
          throw new Error(t.classPage.warmup.runner.nothingSolvable);
        }
        sourceLabel = lec.title;
        if (!finalTitle) finalTitle = lec.title;
      } else if (sourceType === 'pool') {
        const poolDocs = await queryProblemPool({
          kind: 'puzzle',
          sourceCategory: poolSource === 'all' ? undefined : poolSource,
          level: poolLevel === 'all' ? undefined : poolLevel,
          stage: poolStage === 'all' ? undefined : poolStage,
          maxResults: 60,
        });
        const playable = poolDocs.filter(isPlayable);
        if (playable.length === 0) {
          throw new Error(
            'No playable puzzles found in Problem Pool for those filters.'
          );
        }
        puzzleIds = playable.slice(0, poolCount).map((p) => p.id);
        sourceLabel =
          poolLevel === 'all'
            ? t.author.tagging.filterAllLevels
            : t.common.puzzleLevels[poolLevel];
        if (!finalTitle) finalTitle = `${sourceLabel} Recap`;
      } else {
        if (uploadedPuzzles.length === 0) {
          throw new Error('Please upload a problem set JSON file first.');
        }
        inlinePuzzles = uploadedPuzzles;
        sourceLabel = uploadedFileName || 'Uploaded JSON';
        if (!finalTitle) finalTitle = sourceLabel;
      }

      await startClassWarmup({
        classId: classDoc.id,
        actorUid: currentUid,
        sessionKind: 'recap',
        title: finalTitle,
        mode,
        durationSec,
        maxPlayerMoves,
        sourceType,
        sourceLabel,
        puzzleIds,
        inlinePuzzles,
      });

      setLauncherMode('none');
      setFeedback(t.classPage.warmup.startedMsg);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to start warm-up.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStartTermChallenge(e: FormEvent) {
    e.preventDefault();
    if (selectedChallengeIds.length === 0) return;
    setBusy(true);
    setFeedback(null);
    try {
      await startClassWarmup({
        classId: classDoc.id,
        actorUid: currentUid,
        sessionKind: 'challenge',
        title:
          challengeTitle.trim() ||
          t.classPage.warmup.termChallenge.defaultTitle,
        mode: challengeMode,
        durationSec: challengeDuration,
        maxPlayerMoves: challengeDepth,
        sourceType: 'term',
        sourceLabel: classDoc.name,
        puzzleIds: selectedChallengeIds,
        inlinePuzzles: [],
      });
      setLauncherMode('none');
      setFeedback(t.classPage.warmup.termChallenge.startedMsg);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to start Term Grand Challenge.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  function handleAutoPickMissed(count = 20) {
    const sorted = [...termPuzzles].sort(
      (a, b) => (vaultCounts.get(b.id) ?? 0) - (vaultCounts.get(a.id) ?? 0)
    );
    setSelectedChallengeIds(
      sorted.slice(0, Math.min(count, sorted.length)).map((p) => p.id)
    );
  }

  function handleAutoPickRandom(count = 20) {
    const arr = [...termPuzzles];
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    setSelectedChallengeIds(
      arr.slice(0, Math.min(count, arr.length)).map((p) => p.id)
    );
  }

  function toggleChallengePuzzle(pid: string) {
    setSelectedChallengeIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid]
    );
  }

  async function handleStopWarmup() {
    setBusy(true);
    setFeedback(null);
    try {
      await stopClassWarmup(classDoc.id);
      setFeedback(t.classPage.warmup.stoppedMsg);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to stop warm-up.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmAwards() {
    if (!warmup || results.length === 0) return;
    setAwarding(true);
    setFeedback(null);
    try {
      const ranked = rankWarmupResults(
        results,
        warmup.durationSec,
        warmup.sessionKind
      );
      const { awardedCount } = await awardClassRecapSession({
        classId: classDoc.id,
        sessionId: warmup.sessionId,
        sessionKind: warmup.sessionKind,
        title: warmup.title,
        rankedEntries: ranked,
        actorUid: currentUid,
      });
      await markWarmupAwardsSaved(classDoc.id);
      setFeedback(
        fmt(t.classPage.warmup.awardSavedMsg, {
          count: awardedCount || ranked.length,
        })
      );
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to save awards.'}`
      );
    } finally {
      setAwarding(false);
    }
  }

  const totalCount = warmup
    ? warmup.inlinePuzzles.length || warmup.puzzleIds.length
    : 0;

  return (
    <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold text-stone-900">
              🏁 {t.classPage.warmup.sectionTitle}
            </h2>
            {warmup && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase ${
                  warmup.active
                    ? warmup.sessionKind === 'challenge'
                      ? 'bg-purple-100 text-purple-900'
                      : 'bg-emerald-100 text-emerald-800'
                    : 'bg-stone-200 text-stone-600'
                }`}
              >
                {warmup.active
                  ? warmup.sessionKind === 'challenge'
                    ? t.classPage.warmup.termChallenge.activeBadge
                    : t.classPage.warmup.activeBadge
                  : t.classPage.warmup.closedBadge}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-stone-500">
            {t.classPage.warmup.recapFlowHint}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {warmup && (
            <Link
              to={`/academy/class/${classDoc.id}/warmup`}
              className={`rounded-lg px-4 py-2 text-xs font-bold text-white shadow-xs ${
                warmup.active
                  ? 'bg-amber-600 hover:bg-amber-700'
                  : 'bg-stone-800 hover:bg-stone-900'
              }`}
            >
              {warmup.active
                ? t.classPage.warmup.joinBtn
                : t.classPage.warmup.practiceAgainBtn}
            </Link>
          )}
          {canManage && warmup?.active && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStopWarmup()}
              className="cursor-pointer rounded-lg border border-red-200 bg-white px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-50"
            >
              {t.classPage.warmup.stopBtn}
            </button>
          )}
          {canManage && (
            <>
              <button
                type="button"
                onClick={() =>
                  setLauncherMode((prev) =>
                    prev === 'recap' ? 'none' : 'recap'
                  )
                }
                className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-stone-800"
              >
                {launcherMode === 'recap'
                  ? t.common.cancel
                  : t.classPage.warmup.launcherBtn}
              </button>
              <button
                type="button"
                onClick={() =>
                  setLauncherMode((prev) =>
                    prev === 'challenge' ? 'none' : 'challenge'
                  )
                }
                className="cursor-pointer rounded-lg bg-purple-700 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-purple-800"
              >
                {launcherMode === 'challenge'
                  ? t.common.cancel
                  : t.classPage.warmup.termChallenge.launchBtn}
              </button>
            </>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`rounded-lg border px-3.5 py-2 text-xs ${
            feedback.startsWith('Error:')
              ? 'border-red-200 bg-red-50 text-red-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {feedback}
        </div>
      )}

      {/* Teacher Class Recap Launcher */}
      {launcherMode === 'recap' && canManage && (
        <form
          onSubmit={handleStartWarmup}
          className="space-y-4 rounded-xl border border-amber-200 bg-amber-50/40 p-4"
        >
          {/* Timer Presets (1 / 3 / 5 / 10 min) */}
          <div className="space-y-1.5">
            <div className="grid gap-1.5 sm:grid-cols-4">
              {DURATIONS.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => setDurationSec(sec)}
                  className={`cursor-pointer rounded-lg px-2.5 py-2 text-xs font-semibold transition ${
                    durationSec === sec
                      ? 'bg-stone-900 text-white shadow-xs'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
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
          </div>

          {/* Move Depth Selector (1 / 2 / 3 / 4 / 5 / Full KataGo Optimal Line) */}
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-stone-700">
              {t.classPage.warmup.depthLabel}
            </label>
            <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
              {MOVE_DEPTHS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setMaxPlayerMoves(d)}
                  className={`cursor-pointer rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
                    maxPlayerMoves === d
                      ? 'bg-indigo-700 text-white shadow-xs'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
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
            <p className="text-[11px] text-stone-500">
              {t.classPage.warmup.runner.katagoNote}
            </p>
          </div>

          {/* Mode + Source selector */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid grid-cols-2 rounded-lg bg-white p-1 border border-stone-200 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setMode('rush')}
                className={`cursor-pointer rounded-md py-1.5 ${
                  mode === 'rush'
                    ? 'bg-amber-600 text-white'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {t.classPage.warmup.modes.rush}
              </button>
              <button
                type="button"
                onClick={() => setMode('set')}
                className={`cursor-pointer rounded-md py-1.5 ${
                  mode === 'set'
                    ? 'bg-amber-600 text-white'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {t.classPage.warmup.modes.set}
              </button>
            </div>

            <div className="grid grid-cols-3 rounded-lg bg-white p-1 border border-stone-200 text-xs font-semibold">
              {(['lecture', 'pool', 'upload'] as const).map(
                (src) => (
                  <button
                    key={src}
                    type="button"
                    onClick={() => setSourceType(src)}
                    className={`cursor-pointer rounded-md py-1.5 ${
                      sourceType === src
                        ? 'bg-stone-900 text-white'
                        : 'text-stone-600 hover:text-stone-900'
                    }`}
                  >
                    {t.classPage.warmup.sources[src]}
                  </button>
                )
              )}
            </div>
          </div>

          {/* Source-specific controls */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.classPage.warmup.titleLabel}
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t.classPage.warmup.titlePlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs"
              />
            </div>

            {sourceType === 'lecture' && (
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.classPage.warmup.sources.lecture}
                </label>
                <select
                  value={selectedLectureId}
                  onChange={(e) => setSelectedLectureId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs"
                >
                  <option value="">
                    {t.classPage.warmup.selectLecturePlaceholder}
                  </option>
                  {lectures.map((lec) => (
                    <option key={lec.id} value={lec.id}>
                      [{t.common.puzzleLevels[lec.level]}] {lec.title} (
                      {lec.puzzleIds.length})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {sourceType === 'pool' && (
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                <div>
                  <label className="block text-[11px] font-medium text-stone-700">
                    {t.author.tagging.sourceCategoryLabel}
                  </label>
                  <select
                    value={poolSource}
                    onChange={(e) =>
                      setPoolSource(
                        e.target.value as 'all' | PuzzleSourceCategory
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                  >
                    <option value="all">{t.author.tagging.filterAllSources}</option>
                    {PUZZLE_SOURCE_CATEGORIES.map((src) => (
                      <option key={src} value={src}>
                        {t.author.tagging.sourceCategories[src]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-stone-700">
                    {t.author.tagging.levelLabel}
                  </label>
                  <select
                    value={poolLevel}
                    onChange={(e) =>
                      setPoolLevel(e.target.value as 'all' | PuzzleLevel)
                    }
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                  >
                    <option value="all">{t.author.tagging.filterAllLevels}</option>
                    {PUZZLE_LEVELS.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {t.common.puzzleLevels[lvl]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-stone-700">
                    {t.author.tagging.stageLabel}
                  </label>
                  <select
                    value={poolStage}
                    onChange={(e) =>
                      setPoolStage(e.target.value as 'all' | PuzzleStage)
                    }
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                  >
                    <option value="all">{t.author.tagging.filterAllStages}</option>
                    {PUZZLE_STAGES.map((s) => (
                      <option key={s} value={s}>
                        {t.author.tagging.stages[s]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-stone-700">
                    {t.classPage.warmup.poolCountLabel}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    value={poolCount}
                    onChange={(e) => setPoolCount(Number(e.target.value) || 8)}
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                  />
                </div>
              </div>
            )}

            {sourceType === 'upload' && (
              <div className="space-y-1">
                <input
                  ref={uploadRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void handleUploadJson(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => uploadRef.current?.click()}
                  className="mt-5 cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-800 hover:bg-stone-100"
                >
                  {uploadedPuzzles.length > 0
                    ? `${uploadedFileName} — ${fmt(
                        t.classPage.warmup.uploadedCount,
                        { count: uploadedPuzzles.length }
                      )}`
                    : t.classPage.warmup.sources.upload}
                </button>
                <p className="text-[11px] text-stone-500">
                  {t.classPage.warmup.uploadHint}
                </p>
              </div>
            )}
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="cursor-pointer rounded-lg bg-amber-600 px-5 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50"
            >
              {t.classPage.warmup.startSubmit}
            </button>
          </div>
        </form>
      )}

      {/* Teacher End-of-Term Practical Grand Challenge Builder */}
      {launcherMode === 'challenge' && canManage && (
        <form
          onSubmit={handleStartTermChallenge}
          className="space-y-4 rounded-xl border border-purple-200 bg-gradient-to-br from-purple-50/70 via-white to-amber-50/50 p-4"
        >
          <div>
            <h3 className="text-sm font-extrabold text-purple-950">
              🏆 {t.classPage.warmup.termChallenge.heading}
            </h3>
            <p className="mt-0.5 text-xs text-stone-600">
              {t.classPage.warmup.termChallenge.subtitle}
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.classPage.warmup.titleLabel}
              </label>
              <input
                type="text"
                value={challengeTitle}
                onChange={(e) => setChallengeTitle(e.target.value)}
                placeholder={t.classPage.warmup.termChallenge.defaultTitle}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.workbook.rushDurationLabel}
              </label>
              <div className="mt-1 grid grid-cols-3 gap-1.5">
                {CHALLENGE_DURATIONS.map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => setChallengeDuration(sec)}
                    className={`cursor-pointer rounded-lg px-2 py-1.5 text-[11px] font-semibold transition ${
                      challengeDuration === sec
                        ? 'bg-purple-700 text-white shadow-xs'
                        : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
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
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid grid-cols-2 rounded-lg border border-stone-200 bg-white p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setChallengeMode('set')}
                className={`cursor-pointer rounded-md py-1.5 ${
                  challengeMode === 'set'
                    ? 'bg-purple-700 text-white'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {t.classPage.warmup.modes.set}
              </button>
              <button
                type="button"
                onClick={() => setChallengeMode('rush')}
                className={`cursor-pointer rounded-md py-1.5 ${
                  challengeMode === 'rush'
                    ? 'bg-purple-700 text-white'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {t.classPage.warmup.modes.rush}
              </button>
            </div>

            <div className="grid grid-cols-6 gap-1">
              {MOVE_DEPTHS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setChallengeDepth(d)}
                  className={`cursor-pointer rounded-lg px-1 py-1.5 text-[11px] font-semibold ${
                    challengeDepth === d
                      ? 'bg-indigo-700 text-white'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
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

          {/* Term Puzzle Selector + Auto-Pick Presets */}
          {loadingTermPool ? (
            <p className="py-6 text-center text-xs text-stone-500">
              {t.common.loading}
            </p>
          ) : termPuzzles.length === 0 ? (
            <p className="rounded-lg border border-dashed border-purple-200 bg-white px-4 py-6 text-center text-xs text-stone-600">
              {t.classPage.warmup.termChallenge.noTermPuzzles}
            </p>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleAutoPickMissed(20)}
                    className="cursor-pointer rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-700"
                  >
                    {fmt(t.classPage.warmup.termChallenge.autoPickMissedBtn, {
                      count: Math.min(20, termPuzzles.length),
                    })}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAutoPickRandom(20)}
                    className="cursor-pointer rounded-md border border-stone-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                  >
                    {fmt(t.classPage.warmup.termChallenge.autoPickRandomBtn, {
                      count: Math.min(20, termPuzzles.length),
                    })}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedChallengeIds(termPuzzles.map((p) => p.id))
                    }
                    className="cursor-pointer rounded-md border border-stone-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                  >
                    {t.classPage.warmup.termChallenge.selectAllBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedChallengeIds([])}
                    className="cursor-pointer rounded-md border border-stone-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-500 hover:bg-stone-100"
                  >
                    {t.classPage.warmup.termChallenge.clearSelectionBtn}
                  </button>
                </div>

                <span className="text-xs font-bold text-purple-900">
                  {fmt(t.classPage.warmup.termChallenge.selectedCount, {
                    selected: selectedChallengeIds.length,
                    total: termPuzzles.length,
                  })}
                </span>
              </div>

              <div className="max-h-56 divide-y divide-stone-100 overflow-y-auto rounded-lg border border-stone-200 bg-white">
                {termPuzzles.map((p) => {
                  const checked = selectedChallengeIds.includes(p.id);
                  const missCount = vaultCounts.get(p.id) ?? 0;
                  return (
                    <label
                      key={p.id}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs ${
                        checked ? 'bg-purple-50/70' : 'hover:bg-stone-50'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleChallengePuzzle(p.id)}
                          className="h-3.5 w-3.5 rounded accent-purple-700"
                        />
                        <span className="truncate font-semibold text-stone-900">
                          {p.title}
                        </span>
                        {termLectureTitleByPuzzle[p.id] && (
                          <span className="hidden truncate rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-600 sm:inline">
                            📘 {termLectureTitleByPuzzle[p.id]}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {p.sourceCategory && (
                          <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                            {t.author.tagging.sourceCategories[p.sourceCategory]}
                          </span>
                        )}
                        {missCount > 0 && (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800">
                            {fmt(t.classPage.warmup.termChallenge.vaultMissBadge, {
                              count: missCount,
                            })}
                          </span>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy || selectedChallengeIds.length === 0}
              className="cursor-pointer rounded-lg bg-purple-700 px-5 py-2 text-xs font-bold text-white shadow-xs hover:bg-purple-800 disabled:opacity-40"
            >
              {fmt(t.classPage.warmup.termChallenge.startBtn, {
                count: selectedChallengeIds.length,
              })}
            </button>
          </div>
        </form>
      )}

      {/* Active Warm-up Info + Live Accuracy Rank List */}
      {!warmup ? (
        <p className="rounded-xl border border-dashed border-stone-200 py-6 text-center text-xs text-stone-500">
          {t.classPage.warmup.noActiveStudent}
        </p>
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-stone-50 px-4 py-3 text-xs">
            <div>
              <p className="font-bold text-stone-900">{warmup.title}</p>
              <p className="text-stone-500">
                {
                  t.classPage.warmup.durations[
                    String(
                      warmup.durationSec
                    ) as keyof typeof t.classPage.warmup.durations
                  ]
                }{' '}
                · {t.classPage.warmup.modes[warmup.mode]} · {totalCount}{' '}
                {t.curriculum.lectures.puzzlesCount.replace('{count}', '').trim()}
              </p>
            </div>
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wide text-stone-500">
                {t.classPage.warmup.leaderboardTitle}
              </h3>
              {canManage && results.length > 0 && (
                warmup.awardsSaved ? (
                  <span className="rounded-full bg-emerald-100 px-3 py-1 text-[11px] font-bold text-emerald-800">
                    {t.classPage.warmup.awardSavedBadge}
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={awarding}
                    onClick={() => void handleConfirmAwards()}
                    className={`cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-bold text-white shadow-xs disabled:opacity-50 ${
                      warmup.sessionKind === 'challenge'
                        ? 'bg-purple-700 hover:bg-purple-800'
                        : 'bg-emerald-600 hover:bg-emerald-700'
                    }`}
                  >
                    {awarding
                      ? t.classPage.warmup.awardSaving
                      : warmup.sessionKind === 'challenge'
                        ? t.classPage.warmup.termChallenge.awardSaveBtn
                        : t.classPage.warmup.awardSaveBtn}
                  </button>
                )
              )}
            </div>
            <WarmupLeaderboard
              results={results}
              durationSec={warmup.durationSec}
              sessionKind={warmup.sessionKind}
              currentUid={currentUid}
            />
          </div>

          {/* Teacher Top Missed Problems for 10-min Class Review */}
          {canManage && topMissed.length > 0 && (
            <div className="space-y-2 border-t border-stone-100 pt-4">
              <h3 className="text-xs font-bold uppercase tracking-wide text-rose-700">
                {t.classPage.warmup.topMissedTitle}
              </h3>
              <div className="grid gap-2 sm:grid-cols-2">
                {topMissed.slice(0, 6).map(({ puzzleId, missCount }) => {
                  const p = puzzleById.get(puzzleId);
                  return (
                    <div
                      key={puzzleId}
                      className="flex items-center justify-between gap-2 rounded-lg border border-rose-200/80 bg-rose-50/40 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-stone-900">
                          {p?.title ?? puzzleId}
                        </p>
                        <p className="text-[11px] text-rose-700">
                          {fmt(t.classPage.warmup.missedByCount, {
                            count: missCount,
                          })}
                        </p>
                      </div>
                      {p && (
                        <button
                          type="button"
                          onClick={() => {
                            setReviewPuzzle(p);
                            setReviewPath([]);
                            setReviewFreeMoves([]);
                            setReviewZoomLocal(true);
                          }}
                          className="shrink-0 cursor-pointer rounded-md bg-stone-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-stone-800"
                        >
                          {t.classPage.warmup.inspectBtn}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Teacher 5-Minute Walkthrough Modal (Full 6-8+ Move PV + Horizontal Variation Tree) */}
      {reviewPuzzle &&
        (() => {
          const resolved = resolveTreePath(reviewPuzzle.moves, reviewPath);
          const allMoves = [...resolved.moves, ...reviewFreeMoves];
          const snap = replayVariationToStep(
            reviewPuzzle.boardSize,
            reviewPuzzle.stones,
            reviewPuzzle.toPlay,
            allMoves,
            allMoves.length
          );
          const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
          const branchMarkers: BoardBranchMarker[] = [];
          if (reviewFreeMoves.length === 0) {
            resolved.children.forEach((child, idx) => {
              if (!child.pass && child.x !== undefined && child.y !== undefined) {
                branchMarkers.push({
                  x: child.x,
                  y: child.y,
                  label: letters[idx] ?? String(idx + 1),
                  outcome: child.outcome,
                });
              }
            });
          }

          const rightRoots: BoardPoint[] =
            allMoves.length === 0
              ? reviewPuzzle.moves.flatMap((m): BoardPoint[] =>
                  m.outcome === 'right' && m.x !== undefined && m.y !== undefined
                    ? [{ x: m.x, y: m.y }]
                    : []
                )
              : [];
          const wrongRoots: BoardPoint[] =
            allMoves.length === 0
              ? reviewPuzzle.moves.flatMap((m): BoardPoint[] =>
                  m.outcome === 'wrong' && m.x !== undefined && m.y !== undefined
                    ? [{ x: m.x, y: m.y }]
                    : []
                )
              : [];

          const cropBounds =
            reviewZoomLocal && reviewPuzzle.boardSize > 9
              ? computeCropBounds(
                  reviewPuzzle.boardSize,
                  [
                    ...reviewPuzzle.stones.map((s) => ({ x: s.x, y: s.y })),
                    ...rightRoots,
                    ...wrongRoots,
                  ],
                  2
                )
              : null;

          const handleStepBack = () => {
            if (reviewFreeMoves.length > 0) {
              setReviewFreeMoves((prev) => prev.slice(0, -1));
            } else if (reviewPath.length > 0) {
              setReviewPath((prev) => prev.slice(0, -1));
            }
          };

          const handleStepForward = () => {
            if (reviewFreeMoves.length > 0 || resolved.children.length === 0) {
              return;
            }
            setReviewPath((prev) => [...prev, 0]);
          };

          const handleJumpEnd = () => {
            if (reviewFreeMoves.length > 0) return;
            const nextPath = [...reviewPath];
            let children = resolved.children;
            let guard = 0;
            while (children.length > 0 && guard < 40) {
              nextPath.push(0);
              children = children[0].children;
              guard += 1;
            }
            setReviewPath(nextPath);
          };

          const handleBoardAction = (
            x: number,
            y: number,
            button: 'left' | 'right'
          ) => {
            if (button === 'right') {
              handleStepBack();
              return;
            }
            if (reviewFreeMoves.length === 0) {
              const childIdx = resolved.children.findIndex(
                (c) => !c.pass && c.x === x && c.y === y
              );
              if (childIdx >= 0) {
                setReviewPath((prev) => [...prev, childIdx]);
                return;
              }
            }
            const nextMove: GameMove = {
              type: 'play',
              color: snap.toPlay,
              x,
              y,
            };
            const candidate = [...allMoves, nextMove];
            const check = replayVariationToStep(
              reviewPuzzle.boardSize,
              reviewPuzzle.stones,
              reviewPuzzle.toPlay,
              candidate,
              candidate.length
            );
            if (check.error) return;
            setReviewFreeMoves((prev) => [...prev, nextMove]);
          };

          return (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/50 p-4"
              onClick={() => setReviewPuzzle(null)}
            >
              <div
                className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white p-5 shadow-xl"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="mb-3 flex flex-wrap items-start justify-between gap-2 border-b border-stone-100 pb-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-stone-900">
                      {reviewPuzzle.title}
                    </h3>
                    {reviewPuzzle.objective && (
                      <p className="text-xs text-stone-600">
                        {reviewPuzzle.objective}
                      </p>
                    )}
                    <p className="mt-0.5 text-[11px] text-stone-400">
                      {t.classPage.warmup.walkthroughHint}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {reviewPuzzle.boardSize > 9 && (
                      <button
                        type="button"
                        onClick={() => setReviewZoomLocal((prev) => !prev)}
                        className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                      >
                        {reviewZoomLocal
                          ? t.author.tagging.studio.zoomFull
                          : t.author.tagging.studio.zoomLocal}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setReviewPuzzle(null)}
                      className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                    >
                      {t.common.close}
                    </button>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-[minmax(0,440px)_minmax(0,1fr)]">
                  {/* Left: Interactive Walkthrough Go Board + Stepper */}
                  <div className="space-y-2.5">
                    <AuthorGoBoard
                      boardSize={reviewPuzzle.boardSize}
                      stones={snap.stones}
                      lastMove={snap.lastMove}
                      rightMoves={rightRoots}
                      wrongMoves={wrongRoots}
                      branchMarkers={branchMarkers}
                      cropBounds={cropBounds}
                      activeTool="play"
                      onPointAction={handleBoardAction}
                    />

                    {/* Stepper Controls (|< < > >|) */}
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-stone-50 px-2.5 py-1.5">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={allMoves.length === 0}
                          onClick={() => {
                            setReviewPath([]);
                            setReviewFreeMoves([]);
                          }}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs hover:bg-stone-100 disabled:opacity-35"
                        >
                          |&lt;
                        </button>
                        <button
                          type="button"
                          disabled={allMoves.length === 0}
                          onClick={handleStepBack}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-3 py-0.5 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-35"
                        >
                          &lt;
                        </button>
                        <button
                          type="button"
                          disabled={
                            reviewFreeMoves.length > 0 ||
                            resolved.children.length === 0
                          }
                          onClick={handleStepForward}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-3 py-0.5 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-35"
                        >
                          &gt;
                        </button>
                        <button
                          type="button"
                          disabled={
                            reviewFreeMoves.length > 0 ||
                            resolved.children.length === 0
                          }
                          onClick={handleJumpEnd}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs hover:bg-stone-100 disabled:opacity-35"
                        >
                          &gt;|
                        </button>
                      </div>
                      <span className="font-mono text-xs font-semibold text-stone-600">
                        #{allMoves.length}
                        {reviewFreeMoves.length > 0 ? ' (free)' : ''}
                      </span>
                    </div>
                  </div>

                  {/* Right: Horizontal Variation Tree + Explanation */}
                  <div className="space-y-3">
                    <VariationTreeGraph
                      roots={reviewPuzzle.moves}
                      boardSize={reviewPuzzle.boardSize}
                      activePath={reviewPath}
                      onSelectPath={(path) => {
                        setReviewFreeMoves([]);
                        setReviewPath(path);
                      }}
                    />

                    {reviewPuzzle.explanation && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3 text-xs text-stone-700">
                        <p className="font-semibold text-amber-900">
                          {t.author.tagging.studio.explanationLabel}
                        </p>
                        <p className="mt-1 whitespace-pre-wrap leading-relaxed">
                          {reviewPuzzle.explanation}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          );
        })()}
    </section>
  );
}
