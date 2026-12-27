import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { AuthorGoBoard } from '../components/AuthorGoBoard';
import { MiniLibertyGame } from '../components/MiniLibertyGame';
import { computeGrowthLadder } from '../components/StudentGrowthCard';
import { db } from '../config/firebase';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  DAILY_FUN_PUZZLES,
  DAILY_GO_TERMS,
  getDayIndex,
  getTodayDateKey,
} from '../data/dailyGoContent';
import { playCorrectChime, playStoneClick, playWrongTone } from '../lib/stoneSound';
import { subscribeToClassesForUser } from '../services/classService';
import {
  emptyProgress,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { ClassDoc } from '../types/models';
import type { GameDoc } from '../types/phase3';

function getTimeGreetingKey(): 'greetingMorning' | 'greetingAfternoon' | 'greetingEvening' {
  const hour = new Date().getHours();
  if (hour < 12) return 'greetingMorning';
  if (hour < 18) return 'greetingAfternoon';
  return 'greetingEvening';
}

export function HomePage() {
  const { profile } = useAuth();
  const { locale, t, tierLabel } = useI18n();
  const isStaff = profile?.role === 'teacher' || profile?.role === 'admin';
  const isAdmin = profile?.role === 'admin';

  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [gamesCompleted, setGamesCompleted] = useState(0);

  // Daily Puzzle state (rotates by calendar day, with optional "Try Another")
  const todayKey = useMemo(() => getTodayDateKey(), []);
  const defaultPuzzleIdx = useMemo(
    () => getDayIndex() % DAILY_FUN_PUZZLES.length,
    []
  );
  const [puzzleOffset, setPuzzleOffset] = useState(0);
  const [puzzleStatus, setPuzzleStatus] = useState<'playing' | 'solved' | 'wrong'>(
    'playing'
  );
  const [showPuzzleHint, setShowPuzzleHint] = useState(false);
  const [showPuzzleAnswer, setShowPuzzleAnswer] = useState(false);
  const [solvedToday, setSolvedToday] = useState(() => {
    try {
      return localStorage.getItem(`fwga_daily_solved_${todayKey}`) === '1';
    } catch {
      return false;
    }
  });

  // Daily Go Term state (rotates by calendar day, with "Another Term")
  const defaultTermIdx = useMemo(
    () => getDayIndex() % DAILY_GO_TERMS.length,
    []
  );
  const [termOffset, setTermOffset] = useState(0);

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
    return () => {
      unsubClasses();
      unsubProgress();
    };
  }, [profile]);

  const classIdsKey = useMemo(
    () => classes.map((c) => c.id).sort().join(','),
    [classes]
  );

  // Spark-safe one-shot fetch of student's finished class games so HomePage shows real completed count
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

  const activePuzzle =
    DAILY_FUN_PUZZLES[
      (defaultPuzzleIdx + puzzleOffset) % DAILY_FUN_PUZZLES.length
    ];
  const activeTerm =
    DAILY_GO_TERMS[(defaultTermIdx + termOffset) % DAILY_GO_TERMS.length];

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
    [progress.classroomStars, gamesCompleted, progress.stats.recapsCompleted, progress.totalPoints]
  );

  const handleDailyPuzzleClick = (x: number, y: number) => {
    if (puzzleStatus === 'solved') return;
    if (activePuzzle.stones.some((s) => s.x === x && s.y === y)) return;
    playStoneClick();
    const hit = activePuzzle.rightMoves.some((m) => m.x === x && m.y === y);
    if (hit) {
      playCorrectChime();
      setPuzzleStatus('solved');
      setShowPuzzleAnswer(true);
      if (puzzleOffset === 0) {
        setSolvedToday(true);
        try {
          localStorage.setItem(`fwga_daily_solved_${todayKey}`, '1');
        } catch {
          // ignore
        }
      }
    } else {
      playWrongTone();
      setPuzzleStatus('wrong');
    }
  };

  const handleNextDailyPuzzle = () => {
    setPuzzleOffset((n) => n + 1);
    setPuzzleStatus('playing');
    setShowPuzzleHint(false);
    setShowPuzzleAnswer(false);
  };

  const greetingText = profile
    ? fmt(t.home[getTimeGreetingKey()], { name: profile.displayName })
    : t.home.headline;

  const sortedClasses = useMemo(
    () => [...classes].sort((a, b) => Number(Boolean(b.isLive)) - Number(Boolean(a.isLive))),
    [classes]
  );

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      {/* 1. WARM PERSONAL HERO ("Kid's Own Go World") */}
      <section className="relative overflow-hidden rounded-3xl border border-amber-200/80 bg-gradient-to-br from-amber-50 via-white to-emerald-50/60 p-6 shadow-xs sm:p-8">
        <div className="flex flex-wrap items-start justify-between gap-5">
          <div className="max-w-2xl space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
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

          {/* Real Live Encouraging Metrics for Students OR Quick Staff Actions */}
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
              <Link
                to="/author"
                className="rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                ✏️ {t.nav.author}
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

      {/* 2. PROMINENT CLASS CARDS (1-Click Enter Live Classroom / Notes / Play) */}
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

      {/* 3. KID'S DAILY FUN CORNER: Daily Puzzle + Mini Go Playground + Go Word of the Day */}
      <section className="grid gap-5 lg:grid-cols-3">
        {/* Card A: Daily Fun Puzzle */}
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
              {solvedToday && (
                <span className="shrink-0 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[10px] font-extrabold text-emerald-800">
                  {t.home.dailyPuzzle.solvedBadge}
                </span>
              )}
            </div>

            <div className="mt-3 rounded-xl bg-white/90 px-3 py-2 text-center border border-amber-100">
              <p className="text-xs font-extrabold text-stone-900">
                {activePuzzle.title[locale]}
              </p>
              <p className="mt-0.5 text-[11px] text-stone-600">
                {activePuzzle.objective[locale]}
              </p>
            </div>

            <div className="mx-auto mt-3 max-w-[240px]">
              <AuthorGoBoard
                boardSize={activePuzzle.boardSize}
                stones={
                  puzzleStatus === 'solved'
                    ? [
                        ...activePuzzle.stones,
                        {
                          x: activePuzzle.rightMoves[0].x,
                          y: activePuzzle.rightMoves[0].y,
                          color: activePuzzle.toPlay,
                        },
                      ]
                    : activePuzzle.stones
                }
                rightMoves={showPuzzleAnswer ? activePuzzle.rightMoves : []}
                interactive={puzzleStatus !== 'solved'}
                activeTool="play"
                playColor={activePuzzle.toPlay}
                onPointAction={(x, y) => handleDailyPuzzleClick(x, y)}
                ariaLabel={activePuzzle.title[locale]}
              />
            </div>

            {showPuzzleHint && puzzleStatus !== 'solved' && (
              <p className="mt-2 rounded-lg bg-amber-50 px-3 py-1.5 text-[11px] font-medium text-amber-950">
                💡 {activePuzzle.hint[locale]}
              </p>
            )}

            {puzzleStatus === 'solved' && (
              <div className="mt-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-900">
                🎉 {activePuzzle.praise[locale]}
              </div>
            )}

            {puzzleStatus === 'wrong' && (
              <div className="mt-2 flex items-center justify-between rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-[11px] font-semibold text-rose-800">
                <span>{t.home.dailyPuzzle.wrongTryAgain}</span>
                <button
                  type="button"
                  onClick={() => setPuzzleStatus('playing')}
                  className="cursor-pointer rounded bg-white px-2 py-0.5 font-bold text-rose-800 hover:bg-rose-100"
                >
                  {t.home.dailyPuzzle.retryBtn}
                </button>
              </div>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 border-t border-amber-100 pt-2.5 text-[11px]">
            <div className="flex items-center gap-1.5">
              {puzzleStatus !== 'solved' && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowPuzzleHint((v) => !v)}
                    className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 font-semibold text-amber-900 hover:bg-amber-50"
                  >
                    {t.home.dailyPuzzle.hintBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPuzzleAnswer((v) => !v)}
                    className="cursor-pointer rounded-lg border border-stone-200 bg-white px-2.5 py-1 font-semibold text-stone-600 hover:bg-stone-50"
                  >
                    {t.home.dailyPuzzle.showAnswerBtn}
                  </button>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={handleNextDailyPuzzle}
              className="cursor-pointer rounded-lg bg-stone-900 px-2.5 py-1 font-bold text-white hover:bg-stone-800"
            >
              {t.home.dailyPuzzle.tryAnotherBtn}
            </button>
          </div>
        </div>

        {/* Card B: Lightweight Kid-Friendly Mini Go Game */}
        <MiniLibertyGame />

        {/* Card C: Go Word of the Day (with mini visual diagram!) */}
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
            </div>

            <div className="mt-3 rounded-xl border border-sky-100 bg-white/90 p-3">
              <h3 className="text-base font-extrabold text-sky-950">
                {activeTerm.name[locale]}
              </h3>
              <p className="text-[11px] font-semibold text-sky-700">
                {activeTerm.pronunciation}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-stone-700">
                {activeTerm.summary[locale]}
              </p>
            </div>

            <div className="mx-auto mt-3 max-w-[200px]">
              <AuthorGoBoard
                boardSize={activeTerm.boardSize}
                stones={activeTerm.stones}
                lastMove={activeTerm.highlightMove ?? null}
                interactive={false}
                ariaLabel={activeTerm.name[locale]}
              />
            </div>

            <p className="mt-2.5 rounded-xl bg-sky-50/90 px-3 py-2 text-[11px] font-medium leading-relaxed text-sky-950">
              ✨ {activeTerm.tip[locale]}
            </p>
          </div>

          <div className="mt-3 flex justify-end border-t border-sky-100 pt-2.5">
            <button
              type="button"
              onClick={() => setTermOffset((n) => n + 1)}
              className="cursor-pointer rounded-lg border border-sky-300 bg-white px-3 py-1 text-[11px] font-bold text-sky-900 hover:bg-sky-50"
            >
              {t.home.dailyTerm.anotherBtn}
            </button>
          </div>
        </div>
      </section>
    </main>
  );
}
