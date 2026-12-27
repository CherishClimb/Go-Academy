import { useMemo, useState } from 'react';
import { fmt, useI18n } from '../context/LanguageContext';
import type { LectureDoc } from '../services/lectureService';
import type { ClassDoc } from '../types/models';

interface StudentClassCurriculumProps {
  classDoc: ClassDoc;
  uid: string;
  lectures: readonly LectureDoc[];
  onReviewLesson: (lectureId: string) => void;
}

export function StudentClassCurriculum({
  classDoc,
  lectures,
  onReviewLesson,
}: StudentClassCurriculumProps) {
  const { t, tierLabel } = useI18n();
  const sc = t.growth.curriculum;
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const releasedLessons = useMemo(() => {
    const byId = new Map(lectures.map((l) => [l.id, l]));
    return classDoc.assignedLectureIds
      .map((id) => byId.get(id))
      .filter((l): l is LectureDoc => l !== undefined);
  }, [classDoc.assignedLectureIds, lectures]);

  const totalPositions = useMemo(
    () =>
      Array.from(new Set(releasedLessons.flatMap((l) => l.puzzleIds))).length,
    [releasedLessons]
  );

  return (
    <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-xs sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-extrabold text-stone-900">
              📚 {sc.sectionTitle}
            </h2>
            <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-800">
              {tierLabel(classDoc.tier)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-stone-500">{sc.subtitle}</p>
        </div>

        <div className="text-right">
          <p className="text-xs font-bold text-stone-900">
            {fmt(sc.lessonsReleasedCount, { count: releasedLessons.length })}
          </p>
          {totalPositions > 0 && (
            <p className="text-[11px] font-medium text-emerald-700">
              {fmt(sc.masterySummary, { total: totalPositions })}
            </p>
          )}
        </div>
      </div>

      {/* Released Lesson Footprint List */}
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
            const isExpanded = expandedId === lesson.id;
            const hasNotes = lesson.teacherNotes.trim().length > 0;

            return (
              <li
                key={lesson.id}
                className="rounded-xl border border-stone-200 bg-stone-50/50 transition hover:border-amber-300"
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
                    <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-xs font-extrabold text-white">
                      {idx + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded border border-stone-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                          {lesson.moduleName}
                        </span>
                        <span className="text-[11px] font-medium text-stone-500">
                          {fmt(sc.lessonMasteredCount, { total })}
                        </span>
                      </div>
                      <p className="mt-1 truncate text-sm font-bold text-stone-900">
                        {lesson.title}
                      </p>
                      {hasNotes && !isExpanded && (
                        <p className="mt-0.5 line-clamp-1 text-xs text-stone-500">
                          📝 {lesson.teacherNotes}
                        </p>
                      )}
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

                {/* Expandable Full Teacher Lesson Notes */}
                {isExpanded && (
                  <div className="border-t border-stone-200/70 bg-white/70 px-4 py-3 text-xs text-stone-700">
                    {hasNotes ? (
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
                        🌐 {lesson.igsHomeworkNote}
                      </p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
