import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../config/firebase';
import { useI18n } from '../context/LanguageContext';
import { computeWeeklyClassPlay, sanitizeHttpUrl } from '../lib/studentClassState';
import { updateClass } from '../services/classService';
import { mapGameDoc } from '../services/gameService';
import type { ClassDoc, UserProfile } from '../types/models';
import type { GameDoc } from '../types/phase3';

interface ClassHomeworkPanelProps {
  classDoc: ClassDoc;
  profile: UserProfile;
  isTeacherView: boolean;
  onGoToGames: () => void;
}

const DEFAULT_IGS_URL = 'https://internetgoschool.com';

export function ClassHomeworkPanel({
  classDoc,
  profile,
  isTeacherView,
  onGoToGames,
}: ClassHomeworkPanelProps) {
  const { locale, t } = useI18n();

  // Scale-safe student-scoped games query: reads ONLY this student's own games (never scans classmates)
  const [myGames, setMyGames] = useState<GameDoc[]>([]);
  const [editing, setEditing] = useState(false);
  const [weeklyTargetInput, setWeeklyTargetInput] = useState<number>(
    classDoc.weeklyPlayTarget ?? 1
  );
  const [captureTargetInput, setCaptureTargetInput] = useState<string>(
    classDoc.captureGoTarget ? String(classDoc.captureGoTarget) : ''
  );
  const [igsUrlInput, setIgsUrlInput] = useState(classDoc.igsUrl ?? '');
  const [igsNoteInput, setIgsNoteInput] = useState(classDoc.igsHomeworkNote ?? '');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setWeeklyTargetInput(classDoc.weeklyPlayTarget ?? 1);
    setCaptureTargetInput(
      classDoc.captureGoTarget ? String(classDoc.captureGoTarget) : ''
    );
    setIgsUrlInput(classDoc.igsUrl ?? '');
    setIgsNoteInput(classDoc.igsHomeworkNote ?? '');
  }, [
    classDoc.weeklyPlayTarget,
    classDoc.captureGoTarget,
    classDoc.igsUrl,
    classDoc.igsHomeworkNote,
  ]);

  useEffect(() => {
    if (isTeacherView || !db || !profile.uid) {
      setMyGames([]);
      return;
    }
    const blackGames = new Map<string, GameDoc>();
    const whiteGames = new Map<string, GameDoc>();
    const emit = () => {
      const merged = new Map<string, GameDoc>();
      for (const [id, g] of blackGames) merged.set(id, g);
      for (const [id, g] of whiteGames) merged.set(id, g);
      setMyGames(Array.from(merged.values()));
    };

    const unsubB = onSnapshot(
      query(collection(db, 'games'), where('blackUid', '==', profile.uid)),
      (snap) => {
        blackGames.clear();
        for (const d of snap.docs) {
          blackGames.set(d.id, mapGameDoc(d.id, d.data() as Record<string, unknown>));
        }
        emit();
      },
      () => {}
    );
    const unsubW = onSnapshot(
      query(collection(db, 'games'), where('whiteUid', '==', profile.uid)),
      (snap) => {
        whiteGames.clear();
        for (const d of snap.docs) {
          whiteGames.set(d.id, mapGameDoc(d.id, d.data() as Record<string, unknown>));
        }
        emit();
      },
      () => {}
    );
    return () => {
      unsubB();
      unsubW();
    };
  }, [isTeacherView, profile.uid, classDoc.id]);

  const weeklyTarget = classDoc.weeklyPlayTarget ?? 1;
  const playStats = useMemo(
    () =>
      computeWeeklyClassPlay({
        games: myGames,
        uid: profile.uid,
        classId: classDoc.id,
      }),
    [myGames, profile.uid, classDoc.id]
  );

  const progressPct = Math.min(
    100,
    Math.round((playStats.completedThisWeek / Math.max(1, weeklyTarget)) * 100)
  );
  const targetMet = playStats.completedThisWeek >= weeklyTarget;
  const resolvedIgsUrl = sanitizeHttpUrl(classDoc.igsUrl) || DEFAULT_IGS_URL;

  const activeMatch = playStats.activeOrScheduled.find(
    (g) => g.status === 'active' || g.status === 'scoring'
  );
  const scheduledMatch = playStats.activeOrScheduled.find(
    (g) => g.status === 'scheduled'
  );

  async function handleSaveHomework(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    setSaveError(null);
    try {
      const trimmedUrl = igsUrlInput.trim();
      const safeUrl = sanitizeHttpUrl(trimmedUrl);
      if (trimmedUrl && !safeUrl) {
        throw new Error(
          locale === 'zh'
            ? 'IGS 链接必须以 http:// 或 https:// 开头。'
            : 'IGS link must start with http:// or https://.'
        );
      }
      const cap = captureTargetInput.trim()
        ? Math.max(1, Math.min(20, Number(captureTargetInput)))
        : null;
      await updateClass(classDoc.id, {
        weeklyPlayTarget: Math.max(1, Math.min(14, Math.floor(weeklyTargetInput || 1))),
        captureGoTarget: Number.isFinite(cap ?? NaN) ? cap : null,
        igsUrl: safeUrl,
        igsHomeworkNote: igsNoteInput.trim(),
      });
      setEditing(false);
      setNotice(
        locale === 'zh'
          ? '作业已更新'
          : locale === 'de'
            ? 'Hausaufgaben gespeichert'
            : 'Homework saved'
      );
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save homework.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-4" data-testid="homework-panel">
      {/* Header Row (Teacher quick-edit button only) */}
      {isTeacherView && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
          <div className="flex items-center gap-2 text-xs font-bold text-stone-800">
            <span>📝</span>
            <span>
              {locale === 'zh'
                ? '本周纯作业（仅课后对弈 + IGS）'
                : locale === 'de'
                  ? 'Hausaufgaben (nur Partien + IGS)'
                  : 'Homework (Play + IGS only)'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {notice && (
              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                ✓ {notice}
              </span>
            )}
            <button
              type="button"
              onClick={() => setEditing((v) => !v)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-stone-50 px-3 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-100"
            >
              {editing
                ? t.common.cancel
                : locale === 'zh'
                  ? '✏️ 编辑本周作业'
                  : locale === 'de'
                    ? '✏️ Bearbeiten'
                    : '✏️ Edit Homework'}
            </button>
          </div>
        </div>
      )}

      {saveError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
          {saveError}
        </div>
      )}

      {/* Teacher Inline Homework Editor */}
      {isTeacherView && editing && (
        <form
          onSubmit={handleSaveHomework}
          className="space-y-3 rounded-2xl border-2 border-amber-200 bg-amber-50/40 p-4 text-xs shadow-xs"
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="block font-bold text-stone-700">
                {locale === 'zh'
                  ? '每周对弈目标（盘）'
                  : locale === 'de'
                    ? 'Wochenziel (Partien)'
                    : 'Weekly Games Target'}
              </label>
              <input
                type="number"
                min={1}
                max={14}
                value={weeklyTargetInput}
                onChange={(e) => setWeeklyTargetInput(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </div>

            <div>
              <label className="block font-bold text-stone-700">
                {locale === 'zh'
                  ? '9×9 吃子棋默认目标（选填）'
                  : locale === 'de'
                    ? '9×9 Fang-Go Ziel (optional)'
                    : '9×9 Capture Go Default'}
              </label>
              <select
                value={captureTargetInput}
                onChange={(e) => setCaptureTargetInput(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="">
                  {locale === 'zh' ? '关闭（常规围棋）' : locale === 'de' ? 'Aus (Standard)' : 'Off (Standard Go)'}
                </option>
                {[1, 3, 5, 10].map((n) => (
                  <option key={n} value={String(n)}>
                    {locale === 'zh' ? `先吃 ${n} 子` : locale === 'de' ? `${n} Steine` : `${n} stones`}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-bold text-stone-700">
                {locale === 'zh'
                  ? 'IGS 作业链接（选填）'
                  : locale === 'de'
                    ? 'IGS-Link (optional)'
                    : 'IGS Link (optional)'}
              </label>
              <input
                type="url"
                value={igsUrlInput}
                onChange={(e) => setIgsUrlInput(e.target.value)}
                placeholder="https://internetgoschool.com/..."
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div>
            <label className="block font-bold text-stone-700">
              {locale === 'zh'
                ? 'IGS 刷题说明'
                : locale === 'de'
                  ? 'IGS-Aufgabe'
                  : 'IGS Homework Note'}
            </label>
            <input
              type="text"
              value={igsNoteInput}
              onChange={(e) => setIgsNoteInput(e.target.value)}
              placeholder={
                locale === 'zh'
                  ? '例如：本周完成征子与枷专项练习'
                  : locale === 'de'
                    ? 'z. B. Leiter & Netz auf IGS üben'
                    : 'e.g. Finish Ladder & Net drills on IGS'
              }
              className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-semibold text-stone-700"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="cursor-pointer rounded-lg bg-stone-900 px-4 py-1.5 font-bold text-white hover:bg-stone-800 disabled:opacity-50"
            >
              {t.common.save}
            </button>
          </div>
        </form>
      )}

      {/* PURE HOMEWORK: ONLY 2 CLEAN CARDS (① After-School Play & ② IGS) */}
      <div className="grid gap-4 md:grid-cols-2">
        {/* Card 1: After-School Play */}
        <article className="flex flex-col justify-between gap-4 rounded-2xl border-2 border-emerald-200/80 bg-gradient-to-br from-emerald-50/70 via-white to-white p-5 shadow-xs">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-600 text-base text-white">
                  ⚔️
                </span>
                <div>
                  <h2 className="text-sm font-extrabold text-stone-900">
                    {locale === 'zh'
                      ? '① 课后对弈'
                      : locale === 'de'
                        ? '① Partien spielen'
                        : '① After-School Play'}
                  </h2>
                  <p className="text-[11px] text-stone-500">
                    {locale === 'zh'
                      ? `每周目标：${weeklyTarget} 盘`
                      : locale === 'de'
                        ? `Wochenziel: ${weeklyTarget} ${weeklyTarget === 1 ? 'Partie' : 'Partien'}`
                        : `Weekly goal: ${weeklyTarget} ${weeklyTarget === 1 ? 'game' : 'games'}`}
                    {classDoc.captureGoTarget
                      ? locale === 'zh'
                        ? ` · 9×9 吃子棋 (${classDoc.captureGoTarget}子)`
                        : locale === 'de'
                          ? ` · 9×9 Fang-Go (${classDoc.captureGoTarget})`
                          : ` · 9×9 Capture (${classDoc.captureGoTarget})`
                      : ''}
                  </p>
                </div>
              </div>

              {!isTeacherView && (
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${
                    targetMet
                      ? 'bg-emerald-600 text-white'
                      : 'bg-emerald-100 text-emerald-900'
                  }`}
                >
                  {targetMet ? '✓ ' : ''}
                  {playStats.completedThisWeek}/{weeklyTarget}
                </span>
              )}
            </div>

            {!isTeacherView && (
              <div className="space-y-1">
                <div className="h-2 w-full overflow-hidden rounded-full bg-stone-100">
                  <div
                    className="h-full rounded-full bg-emerald-600 transition-all"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <p className="text-[11px] text-stone-500">
                  {targetMet
                    ? locale === 'zh'
                      ? '本周目标已达成！'
                      : locale === 'de'
                        ? 'Wochenziel erreicht!'
                        : 'Weekly goal reached!'
                    : locale === 'zh'
                      ? `本周还差 ${weeklyTarget - playStats.completedThisWeek} 盘`
                      : locale === 'de'
                        ? `Noch ${weeklyTarget - playStats.completedThisWeek} offen`
                        : `${weeklyTarget - playStats.completedThisWeek} more this week`}
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeMatch && (
              <Link
                to={`/academy/class/${classDoc.id}/game/${activeMatch.id}`}
                className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-extrabold text-white shadow-xs hover:bg-emerald-700"
              >
                ▶{' '}
                {locale === 'zh'
                  ? '继续当前对局'
                  : locale === 'de'
                    ? 'Laufende Partie'
                    : 'Resume Game'}
              </Link>
            )}
            <button
              type="button"
              onClick={onGoToGames}
              className={`cursor-pointer rounded-xl px-4 py-2 text-xs font-extrabold shadow-xs ${
                activeMatch
                  ? 'border border-stone-300 bg-white text-stone-800 hover:bg-stone-50'
                  : 'bg-stone-900 text-white hover:bg-stone-800'
              }`}
            >
              ⚔️{' '}
              {scheduledMatch
                ? locale === 'zh'
                  ? '查看约局 / 去对弈 →'
                  : locale === 'de'
                    ? 'Geplante Partie →'
                    : 'Open Match Lobby →'
                : locale === 'zh'
                  ? '去对弈 →'
                  : locale === 'de'
                    ? 'Zum Spielraum →'
                    : 'Play a Game →'}
            </button>
          </div>
        </article>

        {/* Card 2: Internet Go School Homework */}
        <article className="flex flex-col justify-between gap-4 rounded-2xl border-2 border-indigo-200/80 bg-gradient-to-br from-indigo-50/70 via-white to-white p-5 shadow-xs">
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-600 text-base text-white">
                🌐
              </span>
              <div>
                <h2 className="text-sm font-extrabold text-stone-900">
                  {locale === 'zh'
                    ? '② IGS 刷题'
                    : locale === 'de'
                      ? '② Internet Go School'
                      : '② IGS Homework'}
                </h2>
                <p className="text-[11px] text-stone-500">
                  Internet Go School
                </p>
              </div>
            </div>

            <p className="rounded-xl border border-indigo-100 bg-white/90 px-3.5 py-2.5 text-xs font-medium leading-relaxed text-stone-700">
              {classDoc.igsHomeworkNote.trim() ||
                (locale === 'zh'
                  ? '完成本周 IGS 练习题。'
                  : locale === 'de'
                    ? 'Wöchentliche Aufgaben auf IGS lösen.'
                    : 'Complete this week’s exercises on IGS.')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={resolvedIgsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-extrabold text-white shadow-xs hover:bg-indigo-700"
            >
              {locale === 'zh'
                ? '打开 IGS 刷题 ↗'
                : locale === 'de'
                  ? 'IGS öffnen ↗'
                  : 'Open IGS ↗'}
            </a>
          </div>
        </article>
      </div>
    </section>
  );
}
