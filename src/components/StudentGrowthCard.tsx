import { useEffect, useState } from 'react';
import { useI18n } from '../context/LanguageContext';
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

export function StudentGrowthCard({
  uid,
  gamesPlayed,
  gamesWon,
}: {
  uid: string;
  gamesPlayed?: number;
  gamesWon?: number;
}) {
  const { t } = useI18n();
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

  return (
    <section className="rounded-2xl border border-amber-200/80 bg-gradient-to-br from-amber-50/60 via-white to-stone-50 p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-bold text-stone-900">
          🏅 {t.growth.cardTitle}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-extrabold text-amber-900">
            ⭐ {progress.classroomStars} {t.growth.classroomStarsUnit}
          </span>
          <span className="rounded-full bg-stone-900 px-3 py-1 text-xs font-extrabold text-white">
            ✨ {progress.totalPoints} {t.growth.pointsUnit}
          </span>
        </div>
      </div>

      {/* Key Metrics */}
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3">
          <p className="text-[11px] font-semibold text-amber-900">
            ⭐ {t.growth.classroomStarsLabel}
          </p>
          <p className="mt-0.5 text-lg font-extrabold text-amber-900">
            {progress.classroomStars}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-3">
          <p className="text-[11px] text-stone-500">{t.growth.recapsDone}</p>
          <p className="mt-0.5 text-lg font-extrabold text-stone-900">
            {progress.stats.recapsCompleted}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-3">
          <p className="text-[11px] text-stone-500">{t.growth.vaultPending}</p>
          <p className="mt-0.5 text-lg font-extrabold text-rose-700">
            {progress.vaultPuzzleIds.length}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-3">
          <p className="text-[11px] text-stone-500">{t.growth.vaultMastered}</p>
          <p className="mt-0.5 text-lg font-extrabold text-emerald-700">
            {progress.masteredPuzzleIds.length}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-3">
          <p className="text-[11px] text-stone-500">
            {gamesPlayed !== undefined
              ? t.growth.classGamesRecord
              : t.growth.rushBest}
          </p>
          <p className="mt-0.5 text-lg font-extrabold text-indigo-700">
            {gamesPlayed !== undefined
              ? `${gamesWon ?? 0}W / ${gamesPlayed}`
              : progress.stats.rushBestScore}
          </p>
        </div>
      </div>

      {/* Trophy Cabinet + Recent Teacher Awards */}
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div className="rounded-xl border border-stone-200 bg-white p-3.5">
          <p className="text-xs font-bold text-stone-700">
            {t.growth.trophyCabinet}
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
            {t.growth.recentAwardsTitle}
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
