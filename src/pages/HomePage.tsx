import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, query, where } from 'firebase/firestore';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from '../components/AuthorGoBoard';
import { MiniLibertyGame } from '../components/MiniLibertyGame';
import { computeGrowthLadder } from '../components/StudentGrowthCard';
import { VariationTreeGraph } from '../components/VariationTreeGraph';
import { db } from '../config/firebase';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  DAILY_GO_STORIES,
  DAILY_GO_TERMS,
  getDayIndex,
  getTodayDateKey,
} from '../data/dailyGoContent';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import {
  playCorrectChime,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import { buildUnifiedMoveTree, resolveTreePath } from '../lib/variationTree';
import { fromAcademyPuzzle, type WarmupMoveNode } from '../lib/warmupAdapter';
import { subscribeToClassesForUser } from '../services/classService';
import {
  DEFAULT_HOME_HUB_CONFIG,
  saveHomeHubConfig,
  subscribeToHomeHubConfig,
  type CustomGoStory,
  type CustomGoTerm,
  type HomeHubConfigDoc,
  type MiniGameDifficulty,
  type MiniGameModeId,
} from '../services/homeHubService';
import { fetchPuzzlesByIds, type PoolPuzzleDoc } from '../services/poolService';
import {
  emptyProgress,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { ClassDoc } from '../types/models';
import type { GameDoc } from '../types/phase3';

function getTimeGreetingKey():
  | 'greetingMorning'
  | 'greetingAfternoon'
  | 'greetingEvening' {
  const hour = new Date().getHours();
  if (hour < 12) return 'greetingMorning';
  if (hour < 18) return 'greetingAfternoon';
  return 'greetingEvening';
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

export function HomePage() {
  const { profile } = useAuth();
  const { locale, t, tierLabel } = useI18n();
  const isStaff = profile?.role === 'teacher' || profile?.role === 'admin';
  const isAdmin = profile?.role === 'admin';

  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [gamesCompleted, setGamesCompleted] = useState(0);
  const [homeConfig, setHomeConfig] = useState<HomeHubConfigDoc>(
    DEFAULT_HOME_HUB_CONFIG
  );

  // Teacher inline config drawer state
  const [showTeacherSettings, setShowTeacherSettings] = useState(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [configNotice, setConfigNotice] = useState<string | null>(null);
  const [dailyPoolMeta, setDailyPoolMeta] = useState<PoolPuzzleDoc[]>([]);
  const [newStoryTitle, setNewStoryTitle] = useState('');
  const [newStoryEra, setNewStoryEra] = useState('');
  const [newStoryBody, setNewStoryBody] = useState('');
  const [newStoryTakeaway, setNewStoryTakeaway] = useState('');
  const [newTermName, setNewTermName] = useState('');
  const [newTermSummary, setNewTermSummary] = useState('');
  const [newTermTip, setNewTermTip] = useState('');

  // Teacher-curated Daily Puzzle interactive state
  const todayKey = useMemo(() => getTodayDateKey(), []);
  const dayIdx = useMemo(() => getDayIndex(), []);
  const [puzzleOffset, setPuzzleOffset] = useState(0);
  const [activeDailyPuzzle, setActiveDailyPuzzle] =
    useState<PoolPuzzleDoc | null>(null);
  const [loadingDailyPuzzle, setLoadingDailyPuzzle] = useState(false);
  const [playedMoves, setPlayedMoves] = useState<GameMove[]>([]);
  const [branchCursor, setBranchCursor] = useState<WarmupMoveNode[]>([]);
  const [puzzleState, setPuzzleState] = useState<
    'playing' | 'waiting' | 'solved' | 'wrong'
  >('playing');
  const [showSolution, setShowSolution] = useState(false);
  const [solutionPath, setSolutionPath] = useState<number[]>([]);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [solvedToday, setSolvedToday] = useState(() => {
    try {
      return localStorage.getItem(`fwga_daily_solved_${todayKey}`) === '1';
    } catch {
      return false;
    }
  });
  const replyTimerRef = useRef<number | null>(null);

  // Daily Go Term & Daily Go Story offsets
  const [termOffset, setTermOffset] = useState(0);
  const [storyOffset, setStoryOffset] = useState(0);

  useEffect(() => {
    return () => {
      if (replyTimerRef.current !== null) {
        window.clearTimeout(replyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!profile) return;
    const unsubClasses = subscribeToClassesForUser(
      profile,
      (list) => setClasses(list.filter((c) => !c.archived)),
      () => {}
    );
    const unsubProgress = subscribeToStudentProgress(
      profile.uid,
      setProgress,
      () => {}
    );
    const unsubConfig = subscribeToHomeHubConfig(setHomeConfig);
    return () => {
      unsubClasses();
      unsubProgress();
      unsubConfig();
    };
  }, [profile]);

  const classIdsKey = useMemo(
    () => classes.map((c) => c.id).sort().join(','),
    [classes]
  );

  // Spark-safe one-shot fetch of student's finished class games
  useEffect(() => {
    if (!profile || isStaff || !db || classes.length === 0) {
      setGamesCompleted(0);
      return;
    }
    let cancelled = false;
    const ids = classes.map((c) => c.id).slice(0, 30);
    getDocs(query(collection(db, 'games'), where('classId', 'in', ids)))
      .then((snap) => {
        if (cancelled) return;
        let count = 0;
        for (const d of snap.docs) {
          const g = d.data() as GameDoc;
          if (
            g.status === 'finished' &&
            (g.blackUid === profile.uid || g.whiteUid === profile.uid)
          ) {
            count += 1;
          }
        }
        setGamesCompleted(count);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [profile, isStaff, classIdsKey]);

  // Determine which single verified pool puzzle to load for Today's Daily Puzzle
  const activeDailyId = useMemo(() => {
    const ids = homeConfig.dailyPuzzleIds;
    if (!homeConfig.dailyPuzzleEnabled || ids.length === 0) return null;
    if (
      puzzleOffset === 0 &&
      homeConfig.pinnedPuzzleId &&
      ids.includes(homeConfig.pinnedPuzzleId)
    ) {
      return homeConfig.pinnedPuzzleId;
    }
    return ids[(dayIdx + puzzleOffset) % ids.length];
  }, [homeConfig, dayIdx, puzzleOffset]);

  useEffect(() => {
    if (!activeDailyId) {
      setActiveDailyPuzzle(null);
      return;
    }
    let cancelled = false;
    setLoadingDailyPuzzle(true);
    fetchPuzzlesByIds([activeDailyId])
      .then((docs) => {
        if (cancelled) return;
        const p = docs[0] ?? null;
        setActiveDailyPuzzle(p);
        if (p) {
          const wp = fromAcademyPuzzle(p);
          setPlayedMoves([]);
          setBranchCursor(wp.moves);
          setPuzzleState('playing');
          setShowSolution(false);
          setSolutionPath([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDailyPuzzle(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeDailyId]);

  // Load metadata for all teacher-selected Daily Puzzles only when Teacher Settings drawer is open
  const dailyIdsKey = homeConfig.dailyPuzzleIds.join(',');
  useEffect(() => {
    if (!isStaff || !showTeacherSettings || homeConfig.dailyPuzzleIds.length === 0) {
      setDailyPoolMeta([]);
      return;
    }
    let cancelled = false;
    fetchPuzzlesByIds(homeConfig.dailyPuzzleIds)
      .then((docs) => {
        if (!cancelled) setDailyPoolMeta(docs);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isStaff, showTeacherSettings, dailyIdsKey]);

  const dailyVariationRoots = useMemo(
    () => (activeDailyPuzzle ? buildUnifiedMoveTree(activeDailyPuzzle) : []),
    [activeDailyPuzzle]
  );

  const dailyBoardRender = useMemo(() => {
    if (!activeDailyPuzzle) {
      return { stones: [], lastMove: null, toPlay: 'B' as const };
    }
    if (showSolution) {
      const resolved = resolveTreePath(dailyVariationRoots, solutionPath);
      const snap = replayVariationToStep(
        activeDailyPuzzle.boardSize,
        activeDailyPuzzle.stones,
        activeDailyPuzzle.toPlay,
        resolved.moves,
        resolved.moves.length
      );
      return { stones: snap.stones, lastMove: snap.lastMove, toPlay: snap.toPlay };
    }
    const snap = replayVariationToStep(
      activeDailyPuzzle.boardSize,
      activeDailyPuzzle.stones,
      activeDailyPuzzle.toPlay,
      playedMoves,
      playedMoves.length
    );
    return { stones: snap.stones, lastMove: snap.lastMove, toPlay: snap.toPlay };
  }, [
    activeDailyPuzzle,
    showSolution,
    solutionPath,
    dailyVariationRoots,
    playedMoves,
  ]);

  const dailyCropBounds = useMemo(() => {
    if (!activeDailyPuzzle || !zoomLocal || activeDailyPuzzle.boardSize <= 9) {
      return null;
    }
    const pts: BoardPoint[] = activeDailyPuzzle.stones.map((s) => ({
      x: s.x,
      y: s.y,
    }));
    for (const r of activeDailyPuzzle.rightMoves ?? []) {
      if ('x' in r && 'y' in r) pts.push({ x: r.x, y: r.y });
    }
    return pts.length > 0
      ? computeCropBounds(activeDailyPuzzle.boardSize, pts, 3)
      : null;
  }, [activeDailyPuzzle, zoomLocal]);

  const resetDailyPlay = () => {
    if (!activeDailyPuzzle) return;
    if (replyTimerRef.current !== null) {
      window.clearTimeout(replyTimerRef.current);
      replyTimerRef.current = null;
    }
    const wp = fromAcademyPuzzle(activeDailyPuzzle);
    setPlayedMoves([]);
    setBranchCursor(wp.moves);
    setPuzzleState('playing');
    setShowSolution(false);
    setSolutionPath([]);
  };

  const handleDailyBoardClick = (x: number, y: number) => {
    if (!activeDailyPuzzle || showSolution || puzzleState !== 'playing') return;
    if (dailyBoardRender.stones.some((s) => s.x === x && s.y === y)) return;

    playStoneClick();
    const move: GameMove = {
      type: 'play',
      color: dailyBoardRender.toPlay,
      x,
      y,
    };
    const nextMoves = [...playedMoves, move];
    const matched = branchCursor.find(
      (n) => !n.pass && n.x === x && n.y === y
    );

    if (!matched || matched.outcome === 'wrong') {
      setPlayedMoves(nextMoves);
      setPuzzleState('wrong');
      playWrongTone();
      return;
    }

    const reply = getPreferredReply(matched.children, 'right');
    setPlayedMoves(nextMoves);
    if (!reply) {
      setPuzzleState('solved');
      playCorrectChime();
      if (puzzleOffset === 0) {
        setSolvedToday(true);
        try {
          localStorage.setItem(`fwga_daily_solved_${todayKey}`, '1');
        } catch {
          // ignore
        }
      }
      return;
    }

    setPuzzleState('waiting');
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
        setPuzzleState('solved');
        playCorrectChime();
        if (puzzleOffset === 0) {
          setSolvedToday(true);
          try {
            localStorage.setItem(`fwga_daily_solved_${todayKey}`, '1');
          } catch {
            // ignore
          }
        }
      } else {
        setBranchCursor(reply.children);
        setPuzzleState('playing');
      }
    }, 300);
  };

  // Merge built-in verified terms + teacher custom terms
  const allTerms = useMemo(() => {
    const customMapped = homeConfig.customTerms.map((ct) => ({
      id: ct.id,
      name: ct.name,
      pronunciation: ct.pronunciation ?? '',
      summary: ct.summary,
      tip: ct.tip ?? '',
      boardSize: ct.boardSize ?? (7 as const),
      stones: ct.stones ?? [],
      highlightMove: ct.highlightMove ?? null,
    }));
    const builtinMapped = DAILY_GO_TERMS.map((bt) => ({
      id: bt.id,
      name: bt.name[locale],
      pronunciation: bt.pronunciation,
      summary: bt.summary[locale],
      tip: bt.tip[locale],
      boardSize: bt.boardSize,
      stones: bt.stones,
      highlightMove: bt.highlightMove ?? null,
    }));
    return [...customMapped, ...builtinMapped];
  }, [homeConfig.customTerms, locale]);

  // Merge built-in classic Go stories + teacher custom stories
  const allStories = useMemo(() => {
    const customMapped = homeConfig.customStories.map((cs) => ({
      id: cs.id,
      title: cs.title,
      era: cs.era ?? '',
      body: cs.body,
      takeaway: cs.takeaway ?? '',
    }));
    const builtinMapped = DAILY_GO_STORIES.map((bs) => ({
      id: bs.id,
      title: bs.title[locale],
      era: bs.era[locale],
      body: bs.body[locale],
      takeaway: bs.takeaway[locale],
    }));
    return [...customMapped, ...builtinMapped];
  }, [homeConfig.customStories, locale]);

  const activeTerm = allTerms[(dayIdx + termOffset) % allTerms.length];
  const activeStory = allStories[(dayIdx + storyOffset) % allStories.length];

  const totalBadges = useMemo(
    () =>
      Object.values(progress.badgeCounts).reduce(
        (sum, n) => sum + (typeof n === 'number' ? n : 0),
        0
      ),
    [progress.badgeCounts]
  );

  const ladder = useMemo(
    () =>
      computeGrowthLadder({
        stars: progress.classroomStars,
        gamesPlayed: gamesCompleted,
        recaps: progress.stats.recapsCompleted,
        points: progress.totalPoints,
      }),
    [
      progress.classroomStars,
      gamesCompleted,
      progress.stats.recapsCompleted,
      progress.totalPoints,
    ]
  );

  // Teacher settings save helper
  const updateConfig = async (
    patch: Partial<Omit<HomeHubConfigDoc, 'updatedAt' | 'updatedBy'>>
  ) => {
    if (!profile || !isStaff) return;
    setConfigBusy(true);
    setConfigNotice(null);
    try {
      await saveHomeHubConfig(patch, profile.uid);
      setConfigNotice(t.home.teacherConfig.savedNotice);
    } finally {
      setConfigBusy(false);
    }
  };

  const handleToggleMiniMode = (modeId: MiniGameModeId) => {
    const current = homeConfig.miniGameModes;
    const exists = current.includes(modeId);
    const next = exists
      ? current.filter((m) => m !== modeId)
      : [...current, modeId];
    if (next.length === 0) return;
    void updateConfig({ miniGameModes: next });
  };

  const handleAddCustomStory = () => {
    if (!newStoryTitle.trim() || !newStoryBody.trim()) return;
    const item: CustomGoStory = {
      id: `story_${Date.now()}`,
      title: newStoryTitle.trim(),
      era: newStoryEra.trim(),
      body: newStoryBody.trim(),
      takeaway: newStoryTakeaway.trim(),
    };
    setNewStoryTitle('');
    setNewStoryEra('');
    setNewStoryBody('');
    setNewStoryTakeaway('');
    void updateConfig({
      customStories: [item, ...homeConfig.customStories],
    });
  };

  const handleAddCustomTerm = () => {
    if (!newTermName.trim() || !newTermSummary.trim()) return;
    const item: CustomGoTerm = {
      id: `term_${Date.now()}`,
      name: newTermName.trim(),
      summary: newTermSummary.trim(),
      tip: newTermTip.trim(),
    };
    setNewTermName('');
    setNewTermSummary('');
    setNewTermTip('');
    void updateConfig({
      customTerms: [item, ...homeConfig.customTerms],
    });
  };

  const greetingText = profile
    ? fmt(t.home[getTimeGreetingKey()], { name: profile.displayName })
    : t.home.headline;

  const sortedClasses = useMemo(
    () =>
      [...classes].sort(
        (a, b) => Number(Boolean(b.isLive)) - Number(Boolean(a.isLive))
      ),
    [classes]
  );

  const tc = t.home.teacherConfig;

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      {/* 1. WARM PERSONAL HERO ("Kid's Own Go World") */}
      <section className="relative overflow-hidden rounded-3xl border border-amber-200/80 bg-gradient-to-br from-amber-50 via-white to-emerald-50/60 p-6 shadow-xs sm:p-8">
        <div className="flex flex-wrap items-center justify-between gap-6">
          <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-6">
            <img
              src="/logo-main.png"
              alt={t.nav.brand}
              className="h-28 w-auto shrink-0 object-contain drop-shadow-xs sm:h-36 md:h-40"
            />
            <div className="max-w-xl space-y-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <img
                  src="/wordmark.png"
                  alt={t.nav.brand}
                  className="h-9 w-auto object-contain sm:h-10"
                />
                {profile && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-stone-900 px-3 py-1 text-xs font-extrabold text-amber-200 shadow-xs">
                    🎯 {t.home.myRankLabel}: {profile.rank}
                  </span>
                )}
                {!isStaff && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-3 py-1 text-xs font-extrabold text-amber-950">
                    {t.growth.ladder[ladder.currentKey]}
                  </span>
                )}
              </div>

              <h1 className="text-2xl font-extrabold tracking-tight text-stone-900 sm:text-3xl">
                {greetingText}
              </h1>
              <p className="text-sm leading-relaxed text-stone-600">
                {isStaff ? t.home.teacherSubtitle : t.home.welcomeSubtitle}
              </p>

              {/* Encouraging Growth Progress Bar for Students */}
              {!isStaff && (
                <div className="max-w-md pt-1">
                  <div className="flex items-center justify-between text-[11px] font-bold text-stone-600">
                    <span>{t.growth.ladder[ladder.currentKey]}</span>
                    <span>
                      {ladder.nextKey
                        ? fmt(t.growth.ladder.nextTarget, {
                            next: t.growth.ladder[ladder.nextKey],
                            left: ladder.remainingToNext,
                          })
                        : t.growth.ladder.maxReached}
                    </span>
                  </div>
                  <div className="mt-1.5 h-2.5 w-full overflow-hidden rounded-full bg-amber-100/90">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-amber-400 via-amber-500 to-emerald-500 transition-all duration-500"
                      style={{ width: `${Math.max(8, ladder.pct)}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Student Stats OR Staff Quick Controls */}
          {!isStaff ? (
            <div className="grid grid-cols-3 gap-2.5 sm:gap-3">
              <div className="rounded-2xl border border-amber-200 bg-white/90 px-4 py-3 text-center shadow-xs">
                <p className="text-xl font-extrabold text-amber-600">
                  ⭐ {progress.classroomStars}
                </p>
                <p className="mt-0.5 text-[11px] font-bold text-stone-600">
                  {t.home.starsCountLabel}
                </p>
              </div>
              <div className="rounded-2xl border border-emerald-200 bg-white/90 px-4 py-3 text-center shadow-xs">
                <p className="text-xl font-extrabold text-emerald-700">
                  ⚔️ {gamesCompleted}
                </p>
                <p className="mt-0.5 text-[11px] font-bold text-stone-600">
                  {t.home.gamesDoneLabel}
                </p>
              </div>
              <div className="rounded-2xl border border-indigo-200 bg-white/90 px-4 py-3 text-center shadow-xs">
                <p className="text-xl font-extrabold text-indigo-700">
                  🏅 {totalBadges}
                </p>
                <p className="mt-0.5 text-[11px] font-bold text-stone-600">
                  {t.home.badgesCountLabel}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowTeacherSettings((v) => !v)}
                className="cursor-pointer rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2 text-xs font-bold text-emerald-950 hover:bg-emerald-100"
              >
                {showTeacherSettings ? tc.closeBtn : tc.openBtn}
              </button>
              <Link
                to="/curriculum"
                className="rounded-xl border border-stone-300 bg-white px-4 py-2 text-xs font-bold text-stone-800 hover:bg-stone-50"
              >
                📚 {t.nav.curriculum}
              </Link>
              <Link
                to="/sgf-library"
                className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-xs font-bold text-amber-950 hover:bg-amber-100"
              >
                📂 {t.sgfLibrary.navLabel}
              </Link>
              {isAdmin && (
                <Link
                  to="/admin"
                  className="rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-700"
                >
                  ⚙️ {t.nav.admin}
                </Link>
              )}
            </div>
          )}
        </div>
      </section>

      {/* TEACHER-ONLY INLINE HOME HUB SETTINGS PANEL */}
      {isStaff && showTeacherSettings && (
        <section className="space-y-4 rounded-2xl border-2 border-emerald-200 bg-white p-5 shadow-xs text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 pb-3">
            <h2 className="text-sm font-extrabold text-stone-900">
              ⚙️ {tc.heading}
            </h2>
            {configNotice && (
              <span className="rounded-full bg-emerald-100 px-3 py-0.5 font-bold text-emerald-800">
                ✓ {configNotice}
              </span>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {/* Daily Puzzle Settings */}
            <div className="space-y-2.5 rounded-xl border border-stone-200 bg-stone-50/60 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <label className="flex cursor-pointer items-center gap-2 font-bold text-stone-900">
                  <input
                    type="checkbox"
                    checked={homeConfig.dailyPuzzleEnabled}
                    disabled={configBusy}
                    onChange={(e) =>
                      void updateConfig({
                        dailyPuzzleEnabled: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-stone-900"
                  />
                  🎯 {tc.enableDailyPuzzle}
                </label>
                <Link
                  to="/curriculum?tab=pool"
                  className="rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-stone-800"
                >
                  {tc.goPoolPickBtn}
                </Link>
              </div>
              <p className="text-[11px] text-stone-600">
                {fmt(tc.dailyCountLabel, {
                  count: homeConfig.dailyPuzzleIds.length,
                })}
              </p>
              {homeConfig.dailyPuzzleIds.length > 0 && (
                <ul className="max-h-40 space-y-1.5 overflow-y-auto">
                  {homeConfig.dailyPuzzleIds.map((pid) => {
                    const meta = dailyPoolMeta.find((p) => p.id === pid);
                    const isPinned = homeConfig.pinnedPuzzleId === pid;
                    return (
                      <li
                        key={pid}
                        className="flex items-center justify-between gap-2 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5"
                      >
                        <span className="truncate font-medium text-stone-800">
                          {meta?.title || pid}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={configBusy}
                            onClick={() =>
                              void updateConfig({
                                pinnedPuzzleId: isPinned ? null : pid,
                              })
                            }
                            className={`cursor-pointer rounded px-2 py-0.5 text-[10px] font-bold ${
                              isPinned
                                ? 'bg-amber-500 text-white'
                                : 'border border-stone-200 text-stone-600 hover:bg-stone-100'
                            }`}
                          >
                            {isPinned ? tc.pinnedBadge : tc.pinBtn}
                          </button>
                          <button
                            type="button"
                            disabled={configBusy}
                            onClick={() =>
                              void updateConfig({
                                dailyPuzzleIds:
                                  homeConfig.dailyPuzzleIds.filter(
                                    (id) => id !== pid
                                  ),
                                ...(isPinned ? { pinnedPuzzleId: null } : {}),
                              })
                            }
                            className="cursor-pointer rounded border border-rose-200 px-1.5 py-0.5 text-[10px] font-bold text-rose-600 hover:bg-rose-50"
                          >
                            ✕
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Mini Playground Settings */}
            <div className="space-y-3 rounded-xl border border-stone-200 bg-stone-50/60 p-3.5">
              <label className="flex cursor-pointer items-center gap-2 font-bold text-stone-900">
                <input
                  type="checkbox"
                  checked={homeConfig.miniGameEnabled}
                  disabled={configBusy}
                  onChange={(e) =>
                    void updateConfig({ miniGameEnabled: e.target.checked })
                  }
                  className="h-4 w-4 accent-emerald-600"
                />
                🎮 {tc.enableMiniGame}
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-stone-600">
                  {tc.modesLabel}
                </span>
                {(
                  [
                    ['liberties', `🎈 ${t.home.miniGame.modeLiberties}`],
                    ['capture', `⚡ ${t.home.miniGame.modeCapture}`],
                  ] as const
                ).map(([mId, label]) => {
                  const on = homeConfig.miniGameModes.includes(mId);
                  return (
                    <button
                      key={mId}
                      type="button"
                      disabled={configBusy}
                      onClick={() => handleToggleMiniMode(mId)}
                      className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold ${
                        on
                          ? 'bg-emerald-600 text-white'
                          : 'border border-stone-300 bg-white text-stone-600'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-stone-600">
                  {tc.difficultyLabel}
                </span>
                {(
                  [
                    ['easy', tc.diffEasy],
                    ['normal', tc.diffNormal],
                  ] as [MiniGameDifficulty, string][]
                ).map(([diff, label]) => (
                  <button
                    key={diff}
                    type="button"
                    disabled={configBusy}
                    onClick={() =>
                      void updateConfig({ miniGameDifficulty: diff })
                    }
                    className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold ${
                      homeConfig.miniGameDifficulty === diff
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-300 bg-white text-stone-600'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Add Custom Go Stories & Terms */}
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50/60 p-3.5">
              <p className="font-bold text-stone-900">
                🏮 {tc.customStoryHeading} ({homeConfig.customStories.length})
              </p>
              <div className="grid gap-1.5 sm:grid-cols-2">
                <input
                  type="text"
                  value={newStoryTitle}
                  onChange={(e) => setNewStoryTitle(e.target.value)}
                  placeholder={tc.storyTitlePlaceholder}
                  className="rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                />
                <input
                  type="text"
                  value={newStoryEra}
                  onChange={(e) => setNewStoryEra(e.target.value)}
                  placeholder={tc.storyEraPlaceholder}
                  className="rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                />
              </div>
              <textarea
                rows={2}
                value={newStoryBody}
                onChange={(e) => setNewStoryBody(e.target.value)}
                placeholder={tc.storyBodyPlaceholder}
                className="w-full rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newStoryTakeaway}
                  onChange={(e) => setNewStoryTakeaway(e.target.value)}
                  placeholder={tc.storyTakeawayPlaceholder}
                  className="min-w-0 flex-1 rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={
                    configBusy || !newStoryTitle.trim() || !newStoryBody.trim()
                  }
                  onClick={handleAddCustomStory}
                  className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                >
                  {tc.addStoryBtn}
                </button>
              </div>
              {homeConfig.customStories.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-1">
                  {homeConfig.customStories.map((cs) => (
                    <span
                      key={cs.id}
                      className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-950"
                    >
                      {cs.title}
                      <button
                        type="button"
                        onClick={() =>
                          void updateConfig({
                            customStories: homeConfig.customStories.filter(
                              (x) => x.id !== cs.id
                            ),
                          })
                        }
                        className="cursor-pointer text-amber-800 hover:text-rose-600"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50/60 p-3.5">
              <p className="font-bold text-stone-900">
                📖 {tc.customTermHeading} ({homeConfig.customTerms.length})
              </p>
              <input
                type="text"
                value={newTermName}
                onChange={(e) => setNewTermName(e.target.value)}
                placeholder={tc.termNamePlaceholder}
                className="w-full rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
              <textarea
                rows={2}
                value={newTermSummary}
                onChange={(e) => setNewTermSummary(e.target.value)}
                placeholder={tc.termSummaryPlaceholder}
                className="w-full rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newTermTip}
                  onChange={(e) => setNewTermTip(e.target.value)}
                  placeholder={tc.termTipPlaceholder}
                  className="min-w-0 flex-1 rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={
                    configBusy || !newTermName.trim() || !newTermSummary.trim()
                  }
                  onClick={handleAddCustomTerm}
                  className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                >
                  {tc.addTermBtn}
                </button>
              </div>
              {homeConfig.customTerms.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-1">
                  {homeConfig.customTerms.map((ct) => (
                    <span
                      key={ct.id}
                      className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2.5 py-0.5 text-[11px] font-semibold text-sky-950"
                    >
                      {ct.name}
                      <button
                        type="button"
                        onClick={() =>
                          void updateConfig({
                            customTerms: homeConfig.customTerms.filter(
                              (x) => x.id !== ct.id
                            ),
                          })
                        }
                        className="cursor-pointer text-sky-800 hover:text-rose-600"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* 2. PROMINENT CLASS CARDS */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold text-stone-900">
            🏫 {isStaff ? t.home.teacherClassesTitle : t.home.myClassesTitle}
          </h2>
          <Link
            to="/academy"
            className="text-xs font-semibold text-stone-500 hover:text-stone-900"
          >
            {t.home.ctaActive} →
          </Link>
        </div>

        {sortedClasses.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-amber-300 bg-amber-50/40 px-6 py-8 text-center">
            <p className="text-2xl">🌱</p>
            <p className="mt-2 text-sm font-bold text-stone-900">
              {t.home.noClassesStudentTitle}
            </p>
            <p className="mt-1 text-xs text-stone-600">
              {t.home.noClassesStudentDesc}
            </p>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {sortedClasses.map((cls) => (
              <div
                key={cls.id}
                className={`flex flex-col justify-between gap-4 rounded-2xl border-2 p-5 shadow-xs transition ${
                  cls.isLive
                    ? 'border-emerald-400 bg-gradient-to-br from-emerald-50/90 via-white to-emerald-50/40 ring-2 ring-emerald-200/70'
                    : 'border-stone-200 bg-white hover:border-amber-300'
                }`}
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-[11px] font-bold text-indigo-900">
                      {tierLabel(cls.tier)}
                    </span>
                    {cls.isLive ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3 py-0.5 text-[11px] font-extrabold text-white shadow-xs">
                        <span className="h-2 w-2 animate-pulse rounded-full bg-white" />
                        {t.classPage.session.liveBadge}
                      </span>
                    ) : (
                      <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-[11px] font-semibold text-stone-500">
                        {t.classPage.session.offlineBadge}
                      </span>
                    )}
                  </div>
                  <h3 className="mt-2.5 text-lg font-extrabold text-stone-900">
                    {cls.name}
                  </h3>
                </div>

                {cls.isLive ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to={`/academy/class/${cls.id}?tab=live`}
                      className="flex-1 rounded-xl bg-emerald-600 px-4 py-2.5 text-center text-xs font-extrabold text-white shadow-xs transition hover:bg-emerald-700 sm:text-sm"
                    >
                      {t.home.liveClassBannerBtn}
                    </Link>
                    {cls.zoomLink && (
                      <a
                        href={cls.zoomLink}
                        target="_blank"
                        rel="noreferrer"
                        className="rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs font-bold text-blue-800 hover:bg-blue-100"
                      >
                        Zoom ↗
                      </a>
                    )}
                  </div>
                ) : !isStaff ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to={`/academy/class/${cls.id}?tab=workbook`}
                      className="rounded-xl bg-stone-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-stone-800"
                    >
                      {t.home.quickNotesBtn}
                    </Link>
                    <Link
                      to={`/academy/class/${cls.id}?tab=games`}
                      className="rounded-xl border border-stone-300 bg-white px-3.5 py-2 text-xs font-bold text-stone-800 hover:bg-stone-50"
                    >
                      {t.home.quickPlayBtn}
                    </Link>
                    <Link
                      to={`/academy/class/${cls.id}?tab=fourth`}
                      className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-950 hover:bg-amber-100"
                    >
                      {t.home.quickGrowthBtn}
                    </Link>
                  </div>
                ) : (
                  <div className="flex items-center justify-end">
                    <Link
                      to={`/academy/class/${cls.id}`}
                      className="rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
                    >
                      {t.home.enterClassBtn}
                    </Link>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 3. INTERACTIVE ROW: Teacher-Curated Daily Puzzle + Teacher-Configured Mini Playground */}
      {(homeConfig.dailyPuzzleEnabled || homeConfig.miniGameEnabled) && (
        <section
          className={`grid gap-5 ${
            homeConfig.dailyPuzzleEnabled && homeConfig.miniGameEnabled
              ? 'lg:grid-cols-2'
              : 'lg:grid-cols-1'
          }`}
        >
          {/* Teacher-Curated Verified Daily Puzzle */}
          {homeConfig.dailyPuzzleEnabled && (
            <div className="flex flex-col justify-between rounded-2xl border border-amber-200/80 bg-gradient-to-br from-amber-50/50 via-white to-orange-50/30 p-5 shadow-xs">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500 text-base text-white shadow-xs">
                      🎯
                    </span>
                    <div>
                      <h2 className="text-sm font-extrabold text-stone-900">
                        {t.home.dailyPuzzle.title}
                      </h2>
                      <p className="text-[11px] text-stone-500">
                        {t.home.dailyPuzzle.subtitle}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {solvedToday && activeDailyPuzzle && (
                      <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[10px] font-extrabold text-emerald-800">
                        {t.home.dailyPuzzle.solvedBadge}
                      </span>
                    )}
                    {activeDailyPuzzle && activeDailyPuzzle.boardSize > 9 && (
                      <button
                        type="button"
                        onClick={() => setZoomLocal((z) => !z)}
                        className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-stone-600 hover:bg-stone-50"
                      >
                        {zoomLocal
                          ? t.classPage.cleanWorkbook.fullBoardBtn
                          : t.classPage.cleanWorkbook.localZoomBtn}
                      </button>
                    )}
                  </div>
                </div>

                {loadingDailyPuzzle ? (
                  <div className="py-16 text-center text-xs text-stone-500">
                    {t.common.loading}
                  </div>
                ) : !activeDailyPuzzle ? (
                  <div className="my-6 rounded-xl border border-dashed border-amber-300 bg-white/80 px-5 py-10 text-center">
                    <p className="text-2xl">✨</p>
                    <p className="mt-2 text-sm font-bold text-stone-900">
                      {t.home.dailyPuzzle.emptyStudentTitle}
                    </p>
                    <p className="mt-1 text-xs text-stone-500">
                      {t.home.dailyPuzzle.emptyStudentDesc}
                    </p>
                    {isStaff && (
                      <Link
                        to="/curriculum?tab=pool"
                        className="mt-4 inline-block rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
                      >
                        {t.home.dailyPuzzle.emptyTeacherBtn}
                      </Link>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 rounded-xl border border-amber-100 bg-white/90 px-3 py-2 text-xs">
                      {activeDailyPuzzle.sourceCategory && (
                        <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-bold text-sky-900">
                          {
                            t.author.tagging.sourceCategories[
                              activeDailyPuzzle.sourceCategory
                            ]
                          }
                        </span>
                      )}
                      <span className="font-bold text-stone-800">
                        {activeDailyPuzzle.toPlay === 'B'
                          ? `● ${t.classPage.cleanWorkbook.blackToPlay}`
                          : `○ ${t.classPage.cleanWorkbook.whiteToPlay}`}
                      </span>
                      {activeDailyPuzzle.objective && (
                        <span className="text-stone-600">
                          · {activeDailyPuzzle.objective}
                        </span>
                      )}
                    </div>

                    <div className="mx-auto mt-3 max-w-[270px]">
                      <AuthorGoBoard
                        boardSize={activeDailyPuzzle.boardSize}
                        stones={dailyBoardRender.stones}
                        lastMove={dailyBoardRender.lastMove}
                        cropBounds={dailyCropBounds}
                        interactive={!showSolution && puzzleState === 'playing'}
                        activeTool="play"
                        playColor={dailyBoardRender.toPlay}
                        onPointAction={(x, y) => handleDailyBoardClick(x, y)}
                        ariaLabel={t.home.dailyPuzzle.title}
                      />
                    </div>

                    {puzzleState === 'solved' && (
                      <div className="mt-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-900">
                        🎉 {t.home.dailyPuzzle.solvedPraise}
                      </div>
                    )}

                    {puzzleState === 'wrong' && (
                      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-[11px] font-semibold text-rose-800">
                        <span>{t.home.dailyPuzzle.wrongTryAgain}</span>
                        <button
                          type="button"
                          onClick={resetDailyPlay}
                          className="shrink-0 cursor-pointer rounded bg-white px-2 py-0.5 font-bold text-rose-800 hover:bg-rose-100"
                        >
                          {t.home.dailyPuzzle.retryBtn}
                        </button>
                      </div>
                    )}

                    {showSolution && dailyVariationRoots.length > 0 && (
                      <div className="mt-2.5 max-h-40 overflow-auto rounded-xl border border-stone-200 bg-white p-2">
                        <VariationTreeGraph
                          roots={dailyVariationRoots}
                          boardSize={activeDailyPuzzle.boardSize}
                          activePath={solutionPath}
                          onSelectPath={setSolutionPath}
                          compact
                        />
                      </div>
                    )}
                  </>
                )}
              </div>

              {activeDailyPuzzle && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 border-t border-amber-100 pt-2.5 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={resetDailyPlay}
                      className="cursor-pointer rounded-lg border border-stone-200 bg-white px-2.5 py-1 font-semibold text-stone-700 hover:bg-stone-50"
                    >
                      ↺ {t.home.dailyPuzzle.retryBtn}
                    </button>
                    {dailyVariationRoots.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowSolution((v) => !v);
                          setSolutionPath([]);
                        }}
                        className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 font-bold text-amber-900 hover:bg-amber-50"
                      >
                        {showSolution
                          ? t.home.dailyPuzzle.hideAnswerBtn
                          : `💡 ${t.home.dailyPuzzle.showAnswerBtn}`}
                      </button>
                    )}
                  </div>
                  {homeConfig.dailyPuzzleIds.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setPuzzleOffset((n) => n + 1)}
                      className="cursor-pointer rounded-lg bg-stone-900 px-2.5 py-1 font-bold text-white hover:bg-stone-800"
                    >
                      {t.home.dailyPuzzle.tryAnotherBtn}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Teacher-Configured Mini Go Playground */}
          {homeConfig.miniGameEnabled && (
            <MiniLibertyGame
              enabledModes={homeConfig.miniGameModes}
              difficulty={homeConfig.miniGameDifficulty}
            />
          )}
        </section>
      )}

      {/* 4. CULTURE & KNOWLEDGE ROW: Daily Go Term + Daily Go Story */}
      <section className="grid gap-5 lg:grid-cols-2">
        {/* Card A: Go Word of the Day (Verified Go diagrams + Teacher custom terms) */}
        <div className="flex flex-col justify-between rounded-2xl border border-sky-200/80 bg-gradient-to-br from-sky-50/60 via-white to-indigo-50/40 p-5 shadow-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-sky-600 text-base text-white shadow-xs">
                  📖
                </span>
                <div>
                  <h2 className="text-sm font-extrabold text-stone-900">
                    {t.home.dailyTerm.title}
                  </h2>
                  <p className="text-[11px] text-stone-500">
                    {t.home.dailyTerm.subtitle}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTermOffset((n) => n + 1)}
                className="cursor-pointer rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-bold text-sky-900 hover:bg-sky-50"
              >
                {t.home.dailyTerm.anotherBtn}
              </button>
            </div>

            <div className="mt-3.5 grid gap-4 sm:grid-cols-[minmax(0,1fr)_170px] sm:items-center">
              <div className="space-y-2">
                <div>
                  <h3 className="text-base font-extrabold text-sky-950">
                    {activeTerm.name}
                  </h3>
                  {activeTerm.pronunciation && (
                    <p className="text-[11px] font-semibold text-sky-700">
                      {activeTerm.pronunciation}
                    </p>
                  )}
                </div>
                <p className="text-xs leading-relaxed text-stone-700">
                  {activeTerm.summary}
                </p>
                {activeTerm.tip && (
                  <p className="rounded-xl bg-sky-50/90 px-3 py-2 text-[11px] font-medium leading-relaxed text-sky-950">
                    ✨ {activeTerm.tip}
                  </p>
                )}
              </div>

              {activeTerm.stones.length > 0 && (
                <div className="mx-auto w-full max-w-[170px]">
                  <AuthorGoBoard
                    boardSize={activeTerm.boardSize}
                    stones={activeTerm.stones}
                    lastMove={activeTerm.highlightMove}
                    interactive={false}
                    ariaLabel={activeTerm.name}
                  />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Card B: Daily Go Story (Classic cultural tales + Teacher custom stories!) */}
        <div className="flex flex-col justify-between rounded-2xl border border-rose-200/80 bg-gradient-to-br from-rose-50/50 via-white to-amber-50/50 p-5 shadow-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-rose-500 text-base text-white shadow-xs">
                  🏮
                </span>
                <div>
                  <h2 className="text-sm font-extrabold text-stone-900">
                    {t.home.dailyStory.title}
                  </h2>
                  <p className="text-[11px] text-stone-500">
                    {t.home.dailyStory.subtitle}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setStoryOffset((n) => n + 1)}
                className="cursor-pointer rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-bold text-rose-900 hover:bg-rose-50"
              >
                {t.home.dailyStory.anotherBtn}
              </button>
            </div>

            <div className="mt-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-extrabold text-stone-900">
                  {activeStory.title}
                </h3>
                {activeStory.era && (
                  <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-[10px] font-bold text-rose-900">
                    {activeStory.era}
                  </span>
                )}
              </div>
              <p className="text-xs leading-relaxed text-stone-700">
                {activeStory.body}
              </p>
            </div>
          </div>

          {activeStory.takeaway && (
            <p className="mt-3.5 rounded-xl border border-amber-200/70 bg-amber-50/80 px-3.5 py-2 text-xs font-semibold text-amber-950">
              🌟 {t.home.dailyStory.takeawayPrefix}
              {activeStory.takeaway}
            </p>
          )}
        </div>
      </section>
    </main>
  );
}
