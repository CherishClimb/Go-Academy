import { useEffect, useMemo, useState } from 'react';
import { fmt, useI18n } from '../context/LanguageContext';
import type { WarmupPrizeId } from '../lib/warmupAdapter';
import {
  emptyProgress,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';

const BADGE_ORDER: readonly WarmupPrizeId[] = [
  'term_champion',
  'flawless_master',
  'speed_star',
  'challenge_finisher',
  'gold',
  'silver',
  'bronze',
  'sharpshooter',
  'on_fire',
  'lightning',
];

export type GrowthLadderKey = 'sprout' | 'risingStar' | 'fighter' | 'master' | 'sage';

const LADDER_TIERS: readonly { key: GrowthLadderKey; threshold: number }[] = [
  { key: 'sprout', threshold: 0 },
  { key: 'risingStar', threshold: 25 },
  { key: 'fighter', threshold: 75 },
  { key: 'master', threshold: 160 },
  { key: 'sage', threshold: 300 },
];

/**
 * Computes a warm, kid-visible growth score & ladder progress combining
 * classroom stars, finished games, class recaps, and award points.
 */
export function computeGrowthLadder(input: {
  stars: number;
  gamesPlayed: number;
  recaps: number;
  points: number;
}): {
  growthScore: number;
  currentKey: GrowthLadderKey;
  nextKey: GrowthLadderKey | null;
  pct: number;
  remainingToNext: number;
} {
  const growthScore =
    input.points +
    input.stars * 5 +
    input.gamesPlayed * 12 +
    input.recaps * 10;

  let idx = 0;
  for (let i = 0; i < LADDER_TIERS.length; i += 1) {
    if (growthScore >= LADDER_TIERS[i].threshold) idx = i;
  }
  const current = LADDER_TIERS[idx];
  const next = LADDER_TIERS[idx + 1] ?? null;
  if (!next) {
    return {
      growthScore,
      currentKey: current.key,
      nextKey: null,
      pct: 100,
      remainingToNext: 0,
    };
  }
  const span = Math.max(1, next.threshold - current.threshold);
  const pct = Math.min(
    100,
    Math.round(((growthScore - current.threshold) / span) * 100)
  );
  return {
    growthScore,
    currentKey: current.key,
    nextKey: next.key,
    pct,
    remainingToNext: Math.max(1, next.threshold - growthScore),
  };
}

export function StudentGrowthCard({
  uid,
  rank,
  gamesPlayed = 0,
  gamesWon = 0,
  lessonsCount,
}: {
  uid: string;
  rank?: string;
  gamesPlayed?: number;
  gamesWon?: number;
  lessonsCount?: number;
}) {
  const { locale, t } = useI18n();
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);

  useEffect(() => {
    return subscribeToStudentProgress(
      uid,
      (docData) => setProgress(docData),
      () => {}
    );
  }, [uid]);

  const earnedBadges = BADGE_ORDER.filter(
    (b) => (progress.badgeCounts[b] ?? 0) > 0
  );

  const effortScore = useMemo(
    () =>
      progress.totalPoints +
      progress.classroomStars * 5 +
      gamesPlayed * 12 +
      progress.stats.recapsCompleted * 10,
    [
      progress.totalPoints,
      progress.classroomStars,
      gamesPlayed,
      progress.stats.recapsCompleted,
    ]
  );

  const masteredCount = progress.masteredPuzzleIds.length;
  const vaultMistakesCount = progress.vaultPuzzleIds.length;

  return (
    <section className="rounded-2xl border border-amber-200/80 bg-gradient-to-br from-amber-50/70 via-white to-emerald-50/40 p-5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-extrabold text-stone-900">
          🏅 {t.growth.cardTitle}
        </h2>
        {rank && (
          <span className="inline-flex items-center gap-1 rounded-full bg-stone-900 px-3 py-1 text-xs font-extrabold text-amber-200">
            🎯 {t.home.myRankLabel}: {rank}
          </span>
        )}
      </div>

      {/* Two Clean Tracks: Effort + Mastered */}
      <div className="mt-3.5 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-amber-200/70 bg-white/90 px-4 py-3">
          <div className="flex items-center justify-between text-xs font-bold text-amber-950">
            <span>
              ⚡{' '}
              {locale === 'zh'
                ? '努力值'
                : locale === 'de'
                  ? 'Fleiß'
                  : 'Effort'}
            </span>
            <span className="font-mono text-sm">{effortScore}</span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-amber-100">
            <div
              className="h-full rounded-full bg-amber-500 transition-all"
              style={{ width: `${Math.min(100, Math.max(6, Math.round((effortScore % 100) || (effortScore > 0 ? 100 : 6))))}%` }}
            />
          </div>
        </div>

        <div className="rounded-xl border border-emerald-200/70 bg-white/90 px-4 py-3">
          <div className="flex items-center justify-between text-xs font-bold text-emerald-950">
            <span>
              ✅{' '}
              {locale === 'zh'
                ? '已掌握'
                : locale === 'de'
                  ? 'Gemeistert'
                  : 'Mastered'}
            </span>
            <span className="font-mono text-sm">
              {locale === 'zh'
                ? `${masteredCount} 题`
                : locale === 'de'
                  ? `${masteredCount}`
                  : `${masteredCount}`}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-emerald-100">
            <div
              className="h-full rounded-full bg-emerald-600 transition-all"
              style={{
                width: `${
                  masteredCount + vaultMistakesCount > 0
                    ? Math.round((masteredCount / (masteredCount + vaultMistakesCount)) * 100)
                    : 8
                }%`,
              }}
            />
          </div>
          {vaultMistakesCount > 0 && (
            <p className="mt-1 text-[11px] font-semibold text-rose-700">
              🔁{' '}
              {locale === 'zh'
                ? `${vaultMistakesCount} 题待复习`
                : locale === 'de'
                  ? `${vaultMistakesCount} offen`
                  : `${vaultMistakesCount} to review`}
            </p>
          )}
        </div>
      </div>

      {/* 4 Meaningful, Encouraging Kid Metrics (Zero Dead Drill Stats!) */}
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5">
          <p className="text-[11px] font-bold text-amber-900">
            ⭐ {t.growth.classroomStarsLabel}
          </p>
          <p className="mt-1 text-xl font-extrabold text-amber-800">
            {progress.classroomStars}
            <span className="ml-1 text-xs font-semibold">
              {t.growth.classroomStarsUnit}
            </span>
          </p>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-white p-3.5">
          <p className="text-[11px] font-bold text-emerald-900">
            ⚔️ {t.growth.classGamesRecord}
          </p>
          <p className="mt-1 text-xl font-extrabold text-emerald-700">
            {fmt(t.growth.gamesCompletedText, { count: gamesPlayed })}
          </p>
          {gamesWon > 0 && (
            <p className="mt-0.5 text-[11px] font-semibold text-emerald-600">
              🏆 {fmt(t.growth.gamesWonSub, { won: gamesWon })}
            </p>
          )}
        </div>

        <div className="rounded-xl border border-sky-200 bg-white p-3.5">
          <p className="text-[11px] font-bold text-sky-900">
            📚 {t.growth.lessonsLearnedLabel}
          </p>
          <p className="mt-1 text-xl font-extrabold text-sky-700">
            {lessonsCount ?? progress.stats.recapsCompleted}
          </p>
        </div>

        <div className="rounded-xl border border-indigo-200 bg-white p-3.5">
          <p className="text-[11px] font-bold text-indigo-900">
            🏆 {t.growth.recapsDone}
          </p>
          <p className="mt-1 text-xl font-extrabold text-indigo-700">
            {progress.stats.recapsCompleted}
          </p>
        </div>
      </div>

      {/* Trophy Cabinet + Recent Teacher Awards */}
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div className="rounded-xl border border-stone-200 bg-white p-3.5">
          <p className="text-xs font-bold text-stone-700">
            🏅 {t.growth.trophyCabinet}
          </p>
          {earnedBadges.length === 0 ? (
            <p className="mt-2 text-xs text-stone-400">
              {t.growth.noBadgesYet}
            </p>
          ) : (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {earnedBadges.map((b) => (
                <span
                  key={b}
                  className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-900"
                >
                  <span>{t.classPage.warmup.prizes[b]}</span>
                  <span className="font-mono text-[11px] font-extrabold">
                    ×{progress.badgeCounts[b]}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-stone-200 bg-white p-3.5">
          <p className="text-xs font-bold text-stone-700">
            🌟 {t.growth.recentAwardsTitle}
          </p>
          {progress.recentAwards.length === 0 ? (
            <p className="mt-2 text-xs text-stone-400">
              {t.growth.noAwardsYet}
            </p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {progress.recentAwards.slice(0, 4).map((award) => (
                <li
                  key={award.id}
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <span className="truncate font-medium text-stone-800">
                    {award.title}
                  </span>
                  <span className="shrink-0 font-mono font-bold text-emerald-700">
                    +{award.pointsEarned} {t.growth.pointsUnit}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
