import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { FootprintPuzzleReviewer } from './FootprintPuzzleReviewer';
import { StudentGrowthCard } from './StudentGrowthCard';
import { useI18n } from '../context/LanguageContext';
import {
  buildFootprintTimeline,
  hydrateSummaryPuzzleSnapshot,
  type FootprintTimelineEntry,
} from '../lib/studentClassState';
import {
  deleteLessonSummary,
  publishLessonSummary,
} from '../services/lessonSummaryService';
import type { LectureDoc } from '../services/lectureService';
import { fetchPuzzlesByIds, type PoolPuzzleDoc } from '../services/poolService';
import {
  emptyProgress,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  ClassDoc,
  LessonSummaryDoc,
  LessonSummaryReviewedGame,
  UserProfile,
} from '../types/models';
import type { GameDoc } from '../types/phase3';

function downloadSgf(sgf: string, title: string) {
  const blob = new Blob([sgf], { type: 'application/x-go-sgf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, '_')}.sgf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

interface StudentFootprintPanelProps {
  classDoc: ClassDoc;
  profile: UserProfile;
  isTeacherView: boolean;
  summaries: readonly LessonSummaryDoc[];
  allLectures: readonly LectureDoc[];
  classGames: readonly GameDoc[];
  gamesPlayed: number;
  gamesWon: number;
}

export function StudentFootprintPanel({
  classDoc,
  profile,
  isTeacherView,
  summaries,
  allLectures,
  classGames,
  gamesPlayed,
  gamesWon,
}: StudentFootprintPanelProps) {
  const { locale, t } = useI18n();

  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [section, setSection] = useState<'summaries' | 'mistakes'>('summaries');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [reviewingKey, setReviewingKey] = useState<string | null>(null);
  const [legacyPuzzleCache, setLegacyPuzzleCache] = useState<
    Record<string, PoolPuzzleDoc[]>
  >({});
  const [vaultPuzzles, setVaultPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [loadingLegacy, setLoadingLegacy] = useState(false);

  // Teacher "Publish Class Summary" form state
  const [showPublishForm, setShowPublishForm] = useState(false);
  const [pubDate, setPubDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [pubLectureId, setPubLectureId] = useState('');
  const [pubTitle, setPubTitle] = useState('');
  const [pubNotes, setPubNotes] = useState('');
  const [pubGameIds, setPubGameIds] = useState<string[]>([]);
  const [pubBusy, setPubBusy] = useState(false);
  const [pubNotice, setPubNotice] = useState<string | null>(null);
  const [pubError, setPubError] = useState<string | null>(null);

  useEffect(() => {
    return subscribeToStudentProgress(profile.uid, setProgress, () => {});
  }, [profile.uid]);

  const assignedLectures = useMemo(() => {
    const byId = new Map(allLectures.map((l) => [l.id, l]));
    return classDoc.assignedLectureIds
      .map((id) => byId.get(id))
      .filter((l): l is LectureDoc => l !== undefined);
  }, [allLectures, classDoc.assignedLectureIds]);

  const timeline = useMemo(
    () => buildFootprintTimeline(summaries, assignedLectures),
    [summaries, assignedLectures]
  );

  // Load vault mistake puzzles only when student switches to Mistakes sub-view
  useEffect(() => {
    if (progress.vaultPuzzleIds.length === 0) {
      setVaultPuzzles([]);
      return;
    }
    if (section !== 'mistakes') {
      return;
    }
    let cancelled = false;
    fetchPuzzlesByIds(progress.vaultPuzzleIds)
      .then((docs) => {
        if (!cancelled) setVaultPuzzles(docs);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [section, progress.vaultPuzzleIds]);

  // Load legacy lecture puzzles on demand when a legacy entry is opened for review
  const reviewingEntry = useMemo(
    () => timeline.find((e) => e.key === reviewingKey) ?? null,
    [timeline, reviewingKey]
  );

  useEffect(() => {
    if (
      !reviewingEntry ||
      reviewingEntry.kind !== 'legacy_lecture' ||
      !reviewingEntry.legacyLecture
    ) {
      return;
    }
    const lec = reviewingEntry.legacyLecture;
    if (legacyPuzzleCache[lec.id] || lec.puzzleIds.length === 0) return;
    let cancelled = false;
    setLoadingLegacy(true);
    fetchPuzzlesByIds(lec.puzzleIds)
      .then((docs) => {
        if (!cancelled) {
          setLegacyPuzzleCache((prev) => ({ ...prev, [lec.id]: docs }));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingLegacy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reviewingEntry, legacyPuzzleCache]);

  const activeReviewPuzzles = useMemo<AuthorDraftPuzzle[]>(() => {
    if (!reviewingEntry) return [];
    if (reviewingEntry.kind === 'summary' && reviewingEntry.summary) {
      return reviewingEntry.summary.puzzleSnapshots.map(
        hydrateSummaryPuzzleSnapshot
      );
    }
    if (reviewingEntry.legacyLecture) {
      return legacyPuzzleCache[reviewingEntry.legacyLecture.id] ?? [];
    }
    return [];
  }, [reviewingEntry, legacyPuzzleCache]);

  const recentFinishedGames = useMemo(
    () => classGames.filter((g) => g.status === 'finished').slice(0, 10),
    [classGames]
  );

  function handleSelectPublishLecture(lecId: string) {
    setPubLectureId(lecId);
    const lec = allLectures.find((l) => l.id === lecId);
    if (lec) {
      setPubTitle(lec.title);
      if (lec.teacherNotes.trim()) setPubNotes(lec.teacherNotes);
    }
  }

  async function handlePublishSummary(e: FormEvent) {
    e.preventDefault();
    if (!pubTitle.trim()) return;
    setPubBusy(true);
    setPubNotice(null);
    setPubError(null);
    try {
      const lec = pubLectureId
        ? allLectures.find((l) => l.id === pubLectureId) ?? null
        : null;
      const puzzles =
        lec && lec.puzzleIds.length > 0
          ? await fetchPuzzlesByIds(lec.puzzleIds)
          : [];
      const reviewedGames: LessonSummaryReviewedGame[] = recentFinishedGames
        .filter((g) => pubGameIds.includes(g.id))
        .map((g) => ({
          gameId: g.id,
          title: `${g.blackName} vs ${g.whiteName ?? 'White'}${g.result ? ` (${g.result})` : ''}`,
          boardSize: g.boardSize,
          blackName: g.blackName,
          whiteName: g.whiteName ?? 'White',
          ...(g.result ? { result: g.result } : {}),
          ...(g.sgf ? { sgf: g.sgf } : {}),
        }));

      await publishLessonSummary({
        classId: classDoc.id,
        actorUid: profile.uid,
        sessionDate: pubDate,
        title: pubTitle.trim(),
        teacherNotes: pubNotes.trim(),
        sourceLectureId: lec?.id ?? null,
        moduleName: lec?.moduleName,
        igsHomeworkUrl: lec?.igsHomeworkUrl,
        igsHomeworkNote: lec?.igsHomeworkNote,
        puzzles,
        reviewedGames,
      });

      setShowPublishForm(false);
      setPubLectureId('');
      setPubTitle('');
      setPubNotes('');
      setPubGameIds([]);
      setPubNotice(
        locale === 'zh'
          ? '已归档到学习足迹'
          : locale === 'de'
            ? 'Im Lernpfad gespeichert'
            : 'Saved to Learning Footprint'
      );
    } catch (err: unknown) {
      setPubError(err instanceof Error ? err.message : 'Failed to publish summary.');
    } finally {
      setPubBusy(false);
    }
  }

  async function handleDeleteSummary(entry: FootprintTimelineEntry) {
    if (!entry.summary) return;
    const ok = window.confirm(
      locale === 'zh'
        ? `确定删除「${entry.title}」这条课堂总结吗？删除后学生将无法再查看该记录。`
        : locale === 'de'
          ? `Zusammenfassung „${entry.title}“ wirklich löschen?`
          : `Delete class summary "${entry.title}"? Students will no longer see it.`
    );
    if (!ok) return;
    setPubError(null);
    try {
      await deleteLessonSummary(classDoc.id, entry.summary.id);
      if (reviewingKey === entry.key) setReviewingKey(null);
      if (expandedKey === entry.key) setExpandedKey(null);
    } catch (err: unknown) {
      setPubError(err instanceof Error ? err.message : 'Failed to delete summary.');
    }
  }

  return (
    <div className="space-y-5" data-testid="footprint-panel">
      {/* 1. Student Growth & Rank Card (Students only) */}
      {!isTeacherView && (
        <StudentGrowthCard
          uid={profile.uid}
          rank={profile.rank}
          gamesPlayed={gamesPlayed}
          gamesWon={gamesWon}
          lessonsCount={timeline.length}
        />
      )}

      {/* 2. Permanent Chronological Class Summaries & Mistakes Archive */}
      <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSection('summaries')}
              className={`cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-extrabold transition ${
                section === 'summaries'
                  ? 'bg-stone-900 text-white'
                  : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
              }`}
            >
              📚{' '}
              {locale === 'zh'
                ? `课堂总结 (${timeline.length})`
                : locale === 'de'
                  ? `Rückblicke (${timeline.length})`
                  : `Class Summaries (${timeline.length})`}
            </button>

            {!isTeacherView && progress.vaultPuzzleIds.length > 0 && (
              <button
                type="button"
                onClick={() => setSection('mistakes')}
                className={`cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-extrabold transition ${
                  section === 'mistakes'
                    ? 'bg-rose-600 text-white'
                    : 'bg-rose-50 text-rose-800 hover:bg-rose-100'
                }`}
              >
                🔁{' '}
                {locale === 'zh'
                  ? `错题复习 (${progress.vaultPuzzleIds.length})`
                  : locale === 'de'
                    ? `Fehler (${progress.vaultPuzzleIds.length})`
                    : `Mistakes (${progress.vaultPuzzleIds.length})`}
              </button>
            )}
          </div>

          {isTeacherView && (
            <div className="flex items-center gap-2">
              {pubNotice && (
                <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                  ✓ {pubNotice}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowPublishForm((v) => !v)}
                className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
              >
                {showPublishForm
                  ? t.common.cancel
                  : locale === 'zh'
                    ? '+ 发布课堂总结'
                    : locale === 'de'
                      ? '+ Rückblick veröffentlichen'
                      : '+ Publish Summary'}
              </button>
            </div>
          )}
        </div>

        {pubError && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
            {pubError}
          </div>
        )}

        {/* Teacher Publish Permanent Lesson Summary Form */}
        {isTeacherView && showPublishForm && (
          <form
            onSubmit={handlePublishSummary}
            className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 text-xs"
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="block font-bold text-stone-700">
                  {locale === 'zh' ? '上课日期' : locale === 'de' ? 'Datum' : 'Date'}
                </label>
                <input
                  type="date"
                  required
                  value={pubDate}
                  onChange={(e) => setPubDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block font-bold text-stone-700">
                  {locale === 'zh'
                    ? '关联讲义快照（选填，原讲义后续修改/删除不影响此归档）'
                    : locale === 'de'
                      ? 'Lektion als Snapshot (optional)'
                      : 'Snapshot Lecture (optional)'}
                </label>
                <select
                  value={pubLectureId}
                  onChange={(e) => handleSelectPublishLecture(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                >
                  <option value="">
                    {locale === 'zh' ? '不关联讲义（纯文字/棋谱总结）' : 'None'}
                  </option>
                  {allLectures.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.title} ({l.puzzleIds.length})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block font-bold text-stone-700">
                {locale === 'zh' ? '本课标题 *' : locale === 'de' ? 'Titel *' : 'Title *'}
              </label>
              <input
                type="text"
                required
                value={pubTitle}
                onChange={(e) => setPubTitle(e.target.value)}
                placeholder={
                  locale === 'zh'
                    ? '例如：第 1 课 · 征子与双打吃'
                    : 'e.g. Lesson 1 · Ladders & Double Atari'
                }
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </div>

            <div>
              <label className="block font-bold text-stone-700">
                {locale === 'zh' ? '课堂要点' : locale === 'de' ? 'Merksätze' : 'Key Takeaways'}
              </label>
              <textarea
                rows={3}
                value={pubNotes}
                onChange={(e) => setPubNotes(e.target.value)}
                placeholder={
                  locale === 'zh'
                    ? '简明记录今天的核心知识点…'
                    : 'Concise takeaways from today’s lesson…'
                }
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </div>

            {recentFinishedGames.length > 0 && (
              <div className="space-y-1.5">
                <p className="font-bold text-stone-700">
                  {locale === 'zh'
                    ? '附带本课复盘棋谱（选填）'
                    : locale === 'de'
                      ? 'Besprochene Partien anhängen'
                      : 'Attach Reviewed Games (optional)'}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {recentFinishedGames.map((g) => {
                    const checked = pubGameIds.includes(g.id);
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() =>
                          setPubGameIds((prev) =>
                            checked
                              ? prev.filter((id) => id !== g.id)
                              : [...prev, g.id]
                          )
                        }
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                          checked
                            ? 'bg-emerald-700 text-white'
                            : 'border border-stone-200 bg-white text-stone-700'
                        }`}
                      >
                        {checked ? '✓ ' : ''}
                        {g.blackName} vs {g.whiteName ?? 'W'}
                        {g.result ? ` (${g.result})` : ''}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowPublishForm(false)}
                className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-semibold text-stone-700"
              >
                {t.common.cancel}
              </button>
              <button
                type="submit"
                disabled={pubBusy || !pubTitle.trim()}
                className="cursor-pointer rounded-lg bg-emerald-600 px-4 py-1.5 font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {pubBusy
                  ? t.common.loading
                  : locale === 'zh'
                    ? '发布并归档'
                    : locale === 'de'
                      ? 'Veröffentlichen'
                      : 'Publish Summary'}
              </button>
            </div>
          </form>
        )}

        {/* Section A: Mistakes Review */}
        {section === 'mistakes' ? (
          <FootprintPuzzleReviewer
            puzzles={vaultPuzzles}
            profile={profile}
            isTeacherView={isTeacherView}
            progress={progress}
            isMistakesMode
          />
        ) : timeline.length === 0 ? (
          <div className="rounded-xl border border-dashed border-stone-200 bg-stone-50/60 px-4 py-10 text-center">
            <p className="text-2xl">👣</p>
            <p className="mt-2 text-sm font-bold text-stone-700">
              {locale === 'zh'
                ? '还没有已发布的课堂总结'
                : locale === 'de'
                  ? 'Noch keine Rückblicke'
                  : 'No class summaries yet'}
            </p>
          </div>
        ) : (
          <ol className="space-y-3" data-testid="footprint-timeline">
            {timeline.map((entry, idx) => {
              const isExpanded = expandedKey === entry.key || reviewingKey === entry.key;
              const isReviewing = reviewingKey === entry.key;

              return (
                <li
                  key={entry.key}
                  data-testid="footprint-entry"
                  className="rounded-xl border border-stone-200 bg-stone-50/50 transition hover:border-amber-300"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedKey((prev) =>
                          prev === entry.key ? null : entry.key
                        )
                      }
                      className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-left"
                    >
                      <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-xs font-extrabold text-white">
                        {timeline.length - idx}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          {entry.sessionDate && (
                            <span className="rounded bg-stone-200/80 px-1.5 py-0.5 font-mono font-bold text-stone-700">
                              {entry.sessionDate}
                            </span>
                          )}
                          {entry.moduleName && (
                            <span className="rounded border border-stone-200 bg-white px-1.5 py-0.5 font-semibold text-stone-600">
                              {entry.moduleName}
                            </span>
                          )}
                          {entry.puzzleCount > 0 && (
                            <span className="font-semibold text-emerald-700">
                              🧩 {entry.puzzleCount}
                            </span>
                          )}
                          {entry.reviewedGames.length > 0 && (
                            <span className="font-semibold text-sky-700">
                              ⚔️ {entry.reviewedGames.length}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 truncate text-sm font-bold text-stone-900">
                          {entry.title}
                        </p>
                        {entry.teacherNotes.trim() && !isExpanded && (
                          <p className="mt-0.5 line-clamp-1 text-xs text-stone-500">
                            {entry.teacherNotes}
                          </p>
                        )}
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {entry.puzzleCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedKey(entry.key);
                            setReviewingKey((prev) =>
                              prev === entry.key ? null : entry.key
                            );
                          }}
                          className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
                        >
                          {isReviewing
                            ? locale === 'zh'
                              ? '收起题板'
                              : locale === 'de'
                                ? 'Schließen'
                                : 'Hide'
                            : locale === 'zh'
                              ? '复习本课'
                              : locale === 'de'
                                ? 'Üben'
                                : 'Review'}
                        </button>
                      )}
                      {isTeacherView && entry.kind === 'summary' && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteSummary(entry)}
                          className="cursor-pointer rounded-lg border border-rose-200 bg-white px-2 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-50"
                          title={t.common.delete}
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="space-y-3 border-t border-stone-200/70 bg-white px-4 py-3.5 text-xs">
                      {entry.teacherNotes.trim() && (
                        <p className="whitespace-pre-line leading-relaxed text-stone-700">
                          {entry.teacherNotes}
                        </p>
                      )}

                      {entry.reviewedGames.length > 0 && (
                        <div className="space-y-1.5">
                          <p className="font-bold text-stone-800">
                            ⚔️{' '}
                            {locale === 'zh'
                              ? '本课复盘棋谱'
                              : locale === 'de'
                                ? 'Besprochene Partien'
                                : 'Reviewed Games'}
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {entry.reviewedGames.map((rg) => (
                              <div
                                key={rg.gameId}
                                className="inline-flex items-center gap-2 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5"
                              >
                                <span className="font-semibold text-stone-800">
                                  {rg.title}
                                </span>
                                {rg.sgf && (
                                  <button
                                    type="button"
                                    onClick={() => downloadSgf(rg.sgf!, rg.title)}
                                    className="cursor-pointer font-bold text-sky-700 hover:underline"
                                  >
                                    SGF ↓
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {isReviewing && (
                        <div className="pt-1">
                          {loadingLegacy ? (
                            <p className="py-4 text-center text-stone-400">
                              {t.common.loading}
                            </p>
                          ) : (
                            <FootprintPuzzleReviewer
                              puzzles={activeReviewPuzzles}
                              profile={profile}
                              isTeacherView={isTeacherView}
                              progress={progress}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
