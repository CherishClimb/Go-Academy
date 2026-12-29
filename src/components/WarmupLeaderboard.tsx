import { useMemo } from 'react';
import { useI18n } from '../context/LanguageContext';
import {
  rankWarmupResults,
  type WarmupPrizeId,
  type WarmupResultEntry,
  type WarmupSessionKind,
} from '../lib/warmupAdapter';

function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

const PRIZE_STYLES: Record<WarmupPrizeId, string> = {
  gold: 'bg-amber-100 text-amber-900 border-amber-300',
  silver: 'bg-stone-200 text-stone-800 border-stone-300',
  bronze: 'bg-orange-100 text-orange-900 border-orange-300',
  sharpshooter: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  on_fire: 'bg-rose-100 text-rose-900 border-rose-300',
  lightning: 'bg-sky-100 text-sky-900 border-sky-300',
  term_champion: 'bg-gradient-to-r from-amber-200 to-yellow-100 text-amber-950 border-amber-400',
  speed_star: 'bg-indigo-100 text-indigo-900 border-indigo-300',
  flawless_master: 'bg-cyan-100 text-cyan-950 border-cyan-300',
  challenge_finisher: 'bg-purple-100 text-purple-900 border-purple-300',
};

export function PrizeBadge({ prize }: { prize: WarmupPrizeId }) {
  const { t } = useI18n();
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${PRIZE_STYLES[prize]}`}
    >
      {t.classPage.warmup.prizes[prize]}
    </span>
  );
}

export function WarmupLeaderboard({
  results,
  durationSec,
  sessionKind = 'recap',
  currentUid,
  studentSafeMode = false,
}: {
  results: readonly WarmupResultEntry[];
  durationSec: number;
  sessionKind?: WarmupSessionKind;
  currentUid?: string;
  /** Student-safe view (Decision 4A): shows medal cards without exposing other children's percentages or the full ranking table. */
  studentSafeMode?: boolean;
}) {
  const { t } = useI18n();
  const ranked = useMemo(
    () => rankWarmupResults(results, durationSec, sessionKind),
    [results, durationSec, sessionKind]
  );

  if (ranked.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-stone-200 py-6 text-center text-xs text-stone-500">
        {t.classPage.warmup.noResultsYet}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top 3 Podium Cards */}
      {ranked.length >= 1 && (
        <div className="grid gap-2.5 sm:grid-cols-3">
          {ranked.slice(0, 3).map((entry) => {
            const isMe = entry.studentUid === currentUid;
            const podiumStyle =
              entry.rank === 1
                ? 'border-amber-300 bg-amber-50/80'
                : entry.rank === 2
                  ? 'border-stone-300 bg-stone-50'
                  : 'border-orange-200 bg-orange-50/60';
            const medal =
              entry.rank === 1 ? '🏆' : entry.rank === 2 ? '🥈' : '🥉';
            return (
              <div
                key={entry.studentUid}
                className={`rounded-xl border p-3.5 shadow-xs ${podiumStyle} ${
                  isMe ? 'ring-2 ring-amber-500' : ''
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-lg">{medal}</span>
                  {(!studentSafeMode || isMe) && (
                    <span className="text-base font-extrabold text-stone-900">
                      {entry.accuracyPct}%
                    </span>
                  )}
                </div>
                <p className="mt-1 truncate text-sm font-bold text-stone-900">
                  {entry.displayName}
                  {isMe && (
                    <span className="ml-1 text-[10px] font-semibold uppercase text-amber-700">
                      ({t.common.you})
                    </span>
                  )}
                </p>
                {(!studentSafeMode || isMe) && (
                  <p className="mt-0.5 text-[11px] text-stone-600">
                    {entry.solvedCount}/{entry.totalPuzzles} · 🔥 {entry.streakBest} ·{' '}
                    {formatElapsed(entry.elapsedSec)}
                  </p>
                )}
                {entry.prizes.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {entry.prizes.map((p) => (
                      <PrizeBadge key={p} prize={p} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Full Accuracy Rank Table (Staff view only — hidden in studentSafeMode per Decision 4A) */}
      {!studentSafeMode && (
      <div className="overflow-x-auto rounded-xl border border-stone-200 bg-white">
        <table className="min-w-full divide-y divide-stone-200 text-left text-xs">
          <thead className="bg-stone-50 font-semibold uppercase tracking-wide text-stone-500">
            <tr>
              <th className="px-3 py-2">{t.classPage.warmup.colRank}</th>
              <th className="px-3 py-2">{t.classPage.warmup.colStudent}</th>
              <th className="px-3 py-2">{t.classPage.warmup.colAccuracy}</th>
              <th className="px-3 py-2">{t.classPage.warmup.colSolved}</th>
              <th className="px-3 py-2">{t.classPage.warmup.colStreak}</th>
              <th className="px-3 py-2">{t.classPage.warmup.colTime}</th>
              <th className="px-3 py-2">{t.classPage.warmup.colPrizes}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {ranked.map((entry) => {
              const isMe = entry.studentUid === currentUid;
              return (
                <tr
                  key={entry.studentUid}
                  className={isMe ? 'bg-amber-50/70' : undefined}
                >
                  <td className="px-3 py-2 font-bold text-stone-700">
                    {entry.rank}
                  </td>
                  <td className="px-3 py-2 font-semibold text-stone-900">
                    {entry.displayName}
                  </td>
                  <td className="px-3 py-2 font-bold text-emerald-700">
                    {entry.accuracyPct}%
                  </td>
                  <td className="px-3 py-2 text-stone-700">
                    {entry.solvedCount}/{entry.totalPuzzles}
                  </td>
                  <td className="px-3 py-2 text-stone-700">
                    🔥 {entry.streakBest}
                  </td>
                  <td className="px-3 py-2 font-mono text-stone-600">
                    {formatElapsed(entry.elapsedSec)}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {entry.prizes.map((p) => (
                        <PrizeBadge key={p} prize={p} />
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}
    </div>
  );
}
