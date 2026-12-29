import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PrizeBadge, WarmupLeaderboard } from '../components/WarmupLeaderboard';
import { WarmupRunner } from '../components/WarmupRunner';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../context/LanguageContext';
import {
  fromAcademyPuzzle,
  rankWarmupResults,
  type WarmupPuzzle,
  type WarmupResultEntry,
} from '../lib/warmupAdapter';
import { fetchPuzzlesByIds } from '../services/poolService';
import {
  submitWarmupResult,
  subscribeToActiveWarmup,
  subscribeToWarmupResults,
  type ActiveWarmupDoc,
  type WarmupResultDoc,
} from '../services/warmupService';

export function WarmupPage() {
  const { classId } = useParams<{ classId: string }>();
  const { profile } = useAuth();
  const { t } = useI18n();

  const [warmup, setWarmup] = useState<ActiveWarmupDoc | null>(null);
  const [results, setResults] = useState<WarmupResultDoc[]>([]);
  const [puzzles, setPuzzles] = useState<WarmupPuzzle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [runKey, setRunKey] = useState(0);
  const [finishedResult, setFinishedResult] =
    useState<WarmupResultEntry | null>(null);
  const [finishReason, setFinishReason] = useState<
    'completed' | 'time' | 'lives'
  >('completed');
  const [savingResult, setSavingResult] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!classId) return;
    setLoading(true);
    setError(null);
    return subscribeToActiveWarmup(
      classId,
      (docData) => {
        setWarmup(docData);
        setLoading(false);
      },
      (err) => {
        setError(err.message);
        setLoading(false);
      }
    );
  }, [classId]);

  useEffect(() => {
    if (!classId || !warmup?.sessionId) {
      setResults([]);
      return;
    }
    return subscribeToWarmupResults(
      classId,
      warmup.sessionId,
      (list) => setResults(list),
      () => {}
    );
  }, [classId, warmup?.sessionId]);

  useEffect(() => {
    if (!warmup) {
      setPuzzles([]);
      return;
    }
    if (warmup.inlinePuzzles.length > 0) {
      setPuzzles(warmup.inlinePuzzles);
      return;
    }
    if (warmup.puzzleIds.length > 0) {
      let cancelled = false;
      fetchPuzzlesByIds(warmup.puzzleIds)
        .then((poolDocs) => {
          if (cancelled) return;
          setPuzzles(poolDocs.map(fromAcademyPuzzle));
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(
              err instanceof Error ? err.message : 'Failed to load puzzles.'
            );
          }
        });
      return () => {
        cancelled = true;
      };
    }
    setPuzzles([]);
  }, [warmup]);

  const myRankedEntry = useMemo(() => {
    if (!warmup || !profile) return null;
    const ranked = rankWarmupResults(
      results,
      warmup.durationSec,
      warmup.sessionKind
    );
    return ranked.find((r) => r.studentUid === profile.uid) ?? null;
  }, [results, warmup, profile]);

  async function handleRunComplete(
    entry: WarmupResultEntry,
    reason: 'completed' | 'time' | 'lives'
  ) {
    if (!classId || !warmup) {
      setFinishedResult(entry);
      setFinishReason(reason);
      return;
    }
    setSavingResult(true);
    setSaveError(null);
    try {
      await submitWarmupResult({
        classId,
        sessionId: warmup.sessionId,
        result: entry,
      });
      // Only switch away from WarmupRunner AFTER persistence is acknowledged (Codex M8)
      setFinishedResult(entry);
      setFinishReason(reason);
    } catch (err: unknown) {
      setSaveError(
        err instanceof Error ? err.message : 'Failed to submit result.'
      );
      // Rethrow so WarmupRunner retains sessionStorage checkpoint & shows Retry Save button
      throw err;
    } finally {
      setSavingResult(false);
    }
  }

  if (!classId || !profile) return null;

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
      <div>
        <Link
          to={`/academy/class/${classId}`}
          className="text-xs font-semibold text-stone-500 hover:text-stone-900"
        >
          {t.classPage.warmup.runner.backToClass}
        </Link>
      </div>

      {loading ? (
        <div className="rounded-xl border border-stone-200 bg-white py-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : error ? (
        <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-xs text-red-900">
          {error}
        </div>
      ) : !warmup || puzzles.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center text-sm text-stone-500">
          {t.classPage.warmup.noActiveStudent}
        </div>
      ) : !finishedResult && warmup.active ? (
        <WarmupRunner
          key={`${warmup.sessionId}-${runKey}`}
          title={warmup.title}
          puzzles={puzzles}
          mode={warmup.mode}
          durationSec={warmup.durationSec}
          maxPlayerMoves={warmup.maxPlayerMoves}
          studentUid={profile.uid}
          sessionId={warmup.sessionId}
          displayName={profile.displayName}
          onComplete={handleRunComplete}
        />
      ) : (
        <div className="space-y-6">
          {finishedResult && (
            <section className="rounded-2xl border border-amber-200 bg-white p-6 shadow-xs">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <span className="inline-block rounded-full bg-emerald-100 px-3 py-0.5 text-xs font-bold uppercase text-emerald-800">
                    {finishReason === 'time'
                      ? t.classPage.warmup.runner.finishedTimeUp
                      : finishReason === 'lives'
                        ? t.classPage.warmup.runner.finishedOutOfLives
                        : t.classPage.warmup.runner.finishedTitle}
                  </span>
                  <h1 className="mt-2 text-2xl font-extrabold text-stone-900">
                    {warmup.title}
                  </h1>
                </div>

                {warmup.active && (
                  <button
                    type="button"
                    onClick={() => {
                      setFinishedResult(null);
                      setRunKey((k) => k + 1);
                    }}
                    className="cursor-pointer rounded-lg border border-stone-300 bg-white px-4 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-100"
                  >
                    {t.classPage.warmup.runner.playAgainBtn}
                  </button>
                )}
              </div>

              <div className="mt-5 grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl bg-emerald-50 p-4 text-center">
                  <p className="text-xs font-medium text-emerald-800">
                    {t.classPage.warmup.runner.yourAccuracy}
                  </p>
                  <p className="mt-1 text-3xl font-extrabold text-emerald-900">
                    {finishedResult.accuracyPct}%
                  </p>
                </div>
                <div className="rounded-xl bg-stone-50 p-4 text-center">
                  <p className="text-xs font-medium text-stone-600">
                    {t.classPage.warmup.runner.yourSolved}
                  </p>
                  <p className="mt-1 text-3xl font-extrabold text-stone-900">
                    {finishedResult.solvedCount}/{finishedResult.totalPuzzles}
                  </p>
                </div>
                <div className="rounded-xl bg-amber-50 p-4 text-center">
                  <p className="text-xs font-medium text-amber-900">
                    {t.classPage.warmup.runner.yourStreak}
                  </p>
                  <p className="mt-1 text-3xl font-extrabold text-amber-900">
                    🔥 {finishedResult.streakBest}
                  </p>
                </div>
              </div>

              {/* Earned Virtual Prizes */}
              <div className="mt-5 rounded-xl border border-amber-200/80 bg-amber-50/40 p-4">
                <p className="text-xs font-bold uppercase tracking-wide text-amber-900">
                  {t.classPage.warmup.runner.yourPrizesTitle}
                </p>
                {myRankedEntry && myRankedEntry.prizes.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {myRankedEntry.prizes.map((p) => (
                      <PrizeBadge key={p} prize={p} />
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-stone-600">
                    {t.classPage.warmup.runner.noPrizeYet}
                  </p>
                )}
              </div>

              <p className="mt-3 text-xs text-stone-500">
                {savingResult
                  ? t.classPage.warmup.runner.savingResult
                  : saveError
                    ? `Error: ${saveError}`
                    : t.classPage.warmup.runner.savedResult}
              </p>
            </section>
          )}

          {/* Live Class Accuracy Rank List */}
          <section className="space-y-3 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
            <h2 className="text-base font-bold text-stone-900">
              {t.classPage.warmup.leaderboardTitle}
            </h2>
            <WarmupLeaderboard
              results={results}
              durationSec={warmup.durationSec}
              sessionKind={warmup.sessionKind}
              currentUid={profile.uid}
              studentSafeMode={profile.role === 'student'}
            />
          </section>
        </div>
      )}
    </main>
  );
}

export default WarmupPage;
