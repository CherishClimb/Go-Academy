import { useEffect, useMemo, useState } from 'react';
import { fmt, useI18n } from '../context/LanguageContext';
import type { LectureDoc } from '../services/lectureService';
import {
  emptyProgress,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { ClassDoc } from '../types/models';

interface StudentClassCurriculumProps {
  classDoc: ClassDoc;
  uid: string;
  lectures: readonly LectureDoc[];
  onReviewLesson: (lectureId: string) => void;
}

export function StudentClassCurriculum({
  classDoc,
  uid,
  lectures,
  onReviewLesson,
}: StudentClassCurriculumProps) {
  const { t, tierLabel } = useI18n();
  const sc = t.growth.curriculum;
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    return subscribeToStudentProgress(uid, setProgress, () => {});
  }, [uid]);

  const releasedLessons = useMemo(() => {
    const byId = new Map(lectures.map((l) => [l.id, l]));
    return classDoc.assignedLectureIds
      .map((id) => byId.get(id))
      .filter((l): l is LectureDoc => l !== undefined);
  }, [classDoc.assignedLectureIds, lectures]);

  const masteredSet = useMemo(
    () => new Set(progress.masteredPuzzleIds),
    [progress.masteredPuzzleIds]
  );
  const vaultSet = useMemo(
    () => new Set(progress.vaultPuzzleIds),
    [progress.vaultPuzzleIds]
  );

  const overallStats = useMemo(() => {
    const allIds = Array.from(
      new Set(releasedLessons.flatMap((l) => l.puzzleIds))
    );
    const mastered = allIds.filter((id) => masteredSet.has(id)).length;
    const pct =
      allIds.length > 0 ? Math.round((mastered / allIds.length) * 100) : 0;
    return { totalPuzzles: allIds.length, mastered, pct };
  }, [releasedLessons, masteredSet]);

  return (
    <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-xs sm:p-6">
      {/* Header + Progress Bar */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold text-stone-900">
              📚 {sc.sectionTitle}
            </h2>
            <span className="rounded-md bg-stone-100 px-2 py-0.5 text-[11px] font-semibold text-stone-700">
              {tierLabel(classDoc.tier)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-stone-500">{sc.subtitle}</p>
        </div>

        <div className="text-right">
          <p className="text-xs font-bold text-stone-900">
            {fmt(sc.lessonsReleasedCount, { count: releasedLessons.length })}
          </p>
          {overallStats.totalPuzzles > 0 && (
            <p className="text-[11px] text-emerald-700">
              {fmt(sc.masterySummary, {
                mastered: overallStats.mastered,
                total: overallStats.totalPuzzles,
                pct: overallStats.pct,
              })}
            </p>
          )}
        </div>
      </div>

      {overallStats.totalPuzzles > 0 && (
        <div className="h-2 w-full overflow-hidden rounded-full bg-stone-100">
          <div
            className="h-full rounded-full bg-emerald-500 transition-all duration-300"
            style={{ width: `${overallStats.pct}%` }}
          />
        </div>
      )}

      {/* Released Lesson List */}
      {releasedLessons.length === 0 ? (
        <div className="rounded-xl border border-dashed border-stone-200 bg-stone-50/50 px-4 py-10 text-center">
          <p className="text-2xl">📖</p>
          <p className="mt-2 text-sm font-semibold text-stone-700">
            {sc.emptyTitle}
          </p>
          <p className="mt-1 text-xs text-stone-500">{sc.emptyDesc}</p>
        </div>
      ) : (
        <ol className="space-y-2.5">
          {releasedLessons.map((lesson, idx) => {
            const total = lesson.puzzleIds.length;
            const done = lesson.puzzleIds.filter((id) =>
              masteredSet.has(id)
            ).length;
            const pendingVault = lesson.puzzleIds.filter((id) =>
              vaultSet.has(id)
            ).length;
            const isComplete = total > 0 && done === total;
            const isExpanded = expandedId === lesson.id;

            return (
              <li
                key={lesson.id}
                className={`rounded-xl border transition ${
                  isComplete
                    ? 'border-emerald-200 bg-emerald-50/30'
                    : 'border-stone-200 bg-stone-50/50'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedId((prev) =>
                        prev === lesson.id ? null : lesson.id
                      )
                    }
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-left"
                  >
                    <span
                      className={`mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-extrabold ${
                        isComplete
                          ? 'bg-emerald-600 text-white'
                          : 'bg-stone-900 text-white'
                      }`}
                    >
                      {isComplete ? '✓' : idx + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-stone-600 border border-stone-200">
                          {lesson.moduleName}
                        </span>
                        <span className="text-[11px] font-medium text-stone-500">
                          {fmt(sc.lessonMasteredCount, { done, total })}
                        </span>
                        {pendingVault > 0 && (
                          <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800">
                            {fmt(sc.needsReviewBadge, { count: pendingVault })}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 truncate text-sm font-bold text-stone-900">
                        {lesson.title}
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    {lesson.igsHomeworkUrl.trim() && (
                      <a
                        href={lesson.igsHomeworkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-800 hover:bg-indigo-100"
                      >
                        IGS ↗
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => onReviewLesson(lesson.id)}
                      className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
                    >
                      📖 {sc.reviewLessonBtn}
                    </button>
                  </div>
                </div>

                {/* Expandable Teacher Lesson Notes / Summary */}
                {(isExpanded || lesson.teacherNotes.trim().length > 0) &&
                  (isExpanded ? (
                    <div className="border-t border-stone-200/70 px-4 py-3 text-xs text-stone-700">
                      {lesson.teacherNotes.trim() ? (
                        <div>
                          <p className="font-bold text-stone-800">
                            📝 {sc.lessonNotesTitle}
                          </p>
                          <p className="mt-1 whitespace-pre-line leading-relaxed text-stone-600">
                            {lesson.teacherNotes}
                          </p>
                        </div>
                      ) : (
                        <p className="text-stone-400">{sc.noNotesHint}</p>
                      )}
                      {lesson.igsHomeworkNote.trim() && (
                        <p className="mt-2 rounded-lg bg-indigo-50 px-3 py-1.5 text-indigo-900">
                          🧠 {lesson.igsHomeworkNote}
                        </p>
                      )}
                    </div>
                  ) : null)}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
