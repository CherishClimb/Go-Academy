import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../config/firebase';
import { getExportableGameSgf } from '../services/gameAnalysisService';
import {
  fetchOriginalGameByKey,
  toOriginalAnalysisId,
  type OriginalGameCategory,
} from '../services/originalGameService';
import { ClassGamesPanel } from '../components/ClassGamesPanel';
import { CleanClassWorkbook } from '../components/CleanClassWorkbook';
import { LiveClassroomStage } from '../components/LiveClassroomStage';
import { StudentClassCurriculum } from '../components/StudentClassCurriculum';
import { StudentGrowthCard } from '../components/StudentGrowthCard';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  fetchActiveStudents,
  fetchUsersByIds,
} from '../services/authService';
import {
  addPreparedGameToClass,
  addStudentToClass,
  clearPreparedGamesFromClass,
  removePreparedGameFromClass,
  removeStudentFromClass,
  subscribeToClass,
  subscribeToClassesForUser,
  transferStudentBetweenClasses,
  updateClass,
} from '../services/classService';
import { revokeStudentTrial } from '../services/classroomService';
import { subscribeToClassGames } from '../services/gameService';
import { listLectures, type LectureDoc } from '../services/lectureService';
import { closeLivePoll } from '../services/livePollService';
import { stopClassWarmup } from '../services/warmupService';
import type { ClassDoc, CurriculumTier, UserProfile } from '../types/models';
import type { GameDoc } from '../types/phase3';

type ClassTab = 'live' | 'workbook' | 'games' | 'fourth';

const TIER_OPTIONS: CurriculumTier[] = [
  'beginner',
  '15k-9k',
  '8k-4k',
  '3k-1k',
  '1d-3d',
];

export function ClassPage() {
  const { classId } = useParams<{ classId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { profile } = useAuth();
  const { locale, t, tierLabel } = useI18n();

  const [classDoc, setClassDoc] = useState<ClassDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [subRetry, setSubRetry] = useState(0);

  const initialTabParam = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState<ClassTab>(() => {
    if (
      initialTabParam === 'live' ||
      initialTabParam === 'workbook' ||
      initialTabParam === 'games' ||
      initialTabParam === 'fourth'
    ) {
      return initialTabParam;
    }
    return 'live';
  });
  const [didAutoSelectTab, setDidAutoSelectTab] = useState(
    Boolean(initialTabParam)
  );
  const [workbookFocusLectureId, setWorkbookFocusLectureId] = useState<
    string | null
  >(null);
  const [incomingSgf, setIncomingSgf] = useState<{
    id: string;
    title: string;
    sgf: string;
    sourceCategory?: OriginalGameCategory;
    sourceFileName?: string | null;
  } | null>(null);
  const [incomingLectureId, setIncomingLectureId] = useState<string | null>(
    null
  );

  const [students, setStudents] = useState<UserProfile[]>([]);
  const [manageableClasses, setManageableClasses] = useState<ClassDoc[]>([]);
  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [lecturesReloadKey, setLecturesReloadKey] = useState(0);
  const [classGames, setClassGames] = useState<GameDoc[]>([]);

  const [selectedStudentUid, setSelectedStudentUid] = useState('');
  const [transferTargets, setTransferTargets] = useState<
    Record<string, string>
  >({});

  // Class settings fields (inside Tab 4 for teachers)
  const [name, setName] = useState('');
  const [tier, setTier] = useState<CurriculumTier>('beginner');
  const [zoomLink, setZoomLink] = useState('');
  const [igsHomeworkNote, setIgsHomeworkNote] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackIsError, setFeedbackIsError] = useState(false);

  const canManage =
    profile !== null &&
    classDoc !== null &&
    (profile.role === 'admin' ||
      (profile.role === 'teacher' && classDoc.teacherId === profile.uid));

  useEffect(() => {
    if (!classId || !profile?.uid) return;
    setLoading(true);
    setLoadError(null);
    let retryTimer: number | null = null;
    const unsub = subscribeToClass(
      classId,
      (docData) => {
        setClassDoc(docData);
        if (docData) {
          setName(docData.name);
          setTier(docData.tier);
          setZoomLink(docData.zoomLink);
          setIgsHomeworkNote(docData.igsHomeworkNote);
          setJoinCode(docData.joinCode ?? '');
        }
        setLoading(false);
      },
      (err) => {
        if (subRetry < 1) {
          retryTimer = window.setTimeout(() => setSubRetry((n) => n + 1), 650);
          return;
        }
        setLoadError(err.message);
        setLoading(false);
      }
    );
    return () => {
      unsub();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [classId, profile?.uid, subRetry]);

  const enrolledIdsKey = useMemo(
    () => (classDoc ? [...classDoc.studentIds].sort().join(',') : ''),
    [classDoc]
  );

  // Scale-safe class-scoped roster loading: fetches ONLY enrolled students while teaching,
  // and lazily fetches active academy students only when the teacher opens Roster & Settings (200-500 scale ready!).
  useEffect(() => {
    if (!profile || (profile.role !== 'teacher' && profile.role !== 'admin')) {
      return;
    }
    let cancelled = false;
    const enrolledIds = enrolledIdsKey ? enrolledIdsKey.split(',') : [];
    const loadRoster = async () => {
      try {
        if (activeTab === 'fourth') {
          const [enrolled, activeAll] = await Promise.all([
            fetchUsersByIds(enrolledIds),
            fetchActiveStudents(),
          ]);
          if (cancelled) return;
          const byId = new Map<string, UserProfile>();
          for (const u of activeAll) byId.set(u.uid, u);
          for (const u of enrolled) byId.set(u.uid, u);
          setStudents(Array.from(byId.values()));
        } else {
          const enrolled = await fetchUsersByIds(enrolledIds);
          if (!cancelled) setStudents(enrolled);
        }
      } catch {
        // non-fatal
      }
    };
    void loadRoster();

    const unsubClasses = subscribeToClassesForUser(
      profile,
      (list) => setManageableClasses(list),
      () => {}
    );
    return () => {
      cancelled = true;
      unsubClasses();
    };
  }, [profile, enrolledIdsKey, activeTab]);

  // Only subscribe to class games when viewing Games tab or Student Growth tab (saves Firestore reads!)
  useEffect(() => {
    if (!classId) return;
    if (activeTab !== 'games' && (canManage || activeTab !== 'fourth')) return;
    return subscribeToClassGames(
      classId,
      (list) => setClassGames(list),
      () => {}
    );
  }, [classId, activeTab, canManage]);

  const assignedLecturesKey = classDoc?.assignedLectureIds.join(',') ?? '';

  useEffect(() => {
    if (!profile) return;
    let cancelled = false;
    const isStaffUser = profile.role === 'teacher' || profile.role === 'admin';
    listLectures({ onlyPublished: !isStaffUser })
      .then((list) => {
        if (!cancelled) setLectures(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [profile, assignedLecturesKey, lecturesReloadKey]);

  // Smart default tab for students: if class is offline and no ?tab= was specified, open Lesson Recaps & Homework directly!
  useEffect(() => {
    if (!classDoc || canManage || didAutoSelectTab) return;
    setDidAutoSelectTab(true);
    if (!classDoc.isLive) {
      setActiveTab('workbook');
    }
  }, [classDoc, canManage, didAutoSelectTab]);

  // Keep ?tab=... deep links in sync when navigating from HomePage or GameRoomPage
  const tabQueryParam = searchParams.get('tab');
  useEffect(() => {
    if (
      tabQueryParam === 'live' ||
      tabQueryParam === 'workbook' ||
      tabQueryParam === 'games' ||
      tabQueryParam === 'fourth'
    ) {
      setActiveTab(tabQueryParam);
      setDidAutoSelectTab(true);
    }
  }, [tabQueryParam]);

  // Deep-link from Student SGF Library (`?reviewGameId=<gameId>`) -> auto-open on Live Big Board
  const reviewGameIdParam = searchParams.get('reviewGameId');
  useEffect(() => {
    if (!canManage || !classDoc || !reviewGameIdParam || !db) return;
    let cancelled = false;
    getDoc(doc(db, 'games', reviewGameIdParam))
      .then((snap) => {
        if (cancelled || !snap.exists()) return;
        const g = { ...snap.data(), id: snap.id } as GameDoc;
        const title = `${g.blackName} vs ${g.whiteName ?? 'White'}${
          g.result && g.result !== 'Pending' ? ` (${g.result})` : ''
        }`;
        setIncomingSgf({
          id: g.id,
          title,
          sgf: getExportableGameSgf(g),
          sourceCategory: 'student',
        });
        // Never auto-start class on deep-link; only clicking "Start Class" sets isLive: true.
        if (classDoc.isLive) {
          setActiveTab('live');
        }
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.delete('reviewGameId');
            return next;
          },
          { replace: true }
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canManage, classDoc, reviewGameIdParam, setSearchParams]);

  // Deep-link from Original SGF Library (`?reviewOriginalKey=<gameKey>`) -> auto-open on Live Big Board with annotated key moments
  const reviewOriginalKeyParam = searchParams.get('reviewOriginalKey');
  useEffect(() => {
    if (!canManage || !classDoc || !reviewOriginalKeyParam) return;
    let cancelled = false;
    fetchOriginalGameByKey(reviewOriginalKeyParam)
      .then((orig) => {
        if (cancelled || !orig) return;
        const players =
          orig.blackName || orig.whiteName
            ? `${orig.blackName || 'Black'} vs ${orig.whiteName || 'White'}`
            : orig.fileName.replace(/\.sgf$/i, '');
        const title = `${players}${orig.result ? ` (${orig.result})` : ''}`;
        setIncomingSgf({
          id: toOriginalAnalysisId(orig.gameKey),
          title,
          sgf: orig.sgf,
          sourceCategory: orig.category,
          sourceFileName: orig.fileName,
        });
        // Never auto-start class on deep-link; only clicking "Start Class" sets isLive: true.
        if (classDoc.isLive) {
          setActiveTab('live');
        }
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.delete('reviewOriginalKey');
            return next;
          },
          { replace: true }
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canManage, classDoc, reviewOriginalKeyParam, setSearchParams]);

  // Deep-link from 5x5 Matrix / Lectures (`?lectureId=<id>`) -> load when class is live without auto-starting class
  const lectureIdParam = searchParams.get('lectureId');
  useEffect(() => {
    if (!canManage || !classDoc || !lectureIdParam) return;
    setIncomingLectureId(lectureIdParam);
    if (classDoc.isLive) {
      setActiveTab('live');
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('lectureId');
        return next;
      },
      { replace: true }
    );
  }, [canManage, classDoc, lectureIdParam, setSearchParams]);

  const studentGameStats = useMemo(() => {
    if (!profile) return { played: 0, won: 0 };
    let played = 0;
    let won = 0;
    for (const g of classGames) {
      if (g.status !== 'finished') continue;
      const isB = g.blackUid === profile.uid;
      const isW = g.whiteUid === profile.uid;
      if (!isB && !isW) continue;
      played += 1;
      const res = (g.result ?? '').toUpperCase();
      if ((isB && res.startsWith('B+')) || (isW && res.startsWith('W+'))) {
        won += 1;
      }
    }
    return { played, won };
  }, [classGames, profile]);

  function notify(msg: string, isErr = false) {
    setFeedback(msg);
    setFeedbackIsError(isErr);
  }

  // Auto-dismiss non-error green feedback banners after 4s so they never push the live board down (Claude Section 4)
  useEffect(() => {
    if (!feedback || feedbackIsError) return;
    const timer = window.setTimeout(() => setFeedback(null), 4000);
    return () => window.clearTimeout(timer);
  }, [feedback, feedbackIsError]);

  if (!classId) {
    return (
      <main className="mx-auto max-w-5xl px-4 py-12 text-sm text-stone-600">
        {t.classPage.missingId}
      </main>
    );
  }

  if (loading) {
    return (
      <main className="flex min-h-[40vh] items-center justify-center text-sm text-stone-500">
        {t.classPage.loading}
      </main>
    );
  }

  if (loadError) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-red-900">
          <h1 className="text-base font-semibold">
            {t.classPage.unableToLoad}
          </h1>
          <p className="mt-2 font-mono text-xs">{loadError}</p>
          <Link
            to="/academy"
            className="mt-4 inline-block text-xs font-semibold underline"
          >
            {t.classPage.backToAcademy}
          </Link>
        </div>
      </main>
    );
  }

  if (!classDoc || !profile) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <div className="rounded-xl border border-stone-200 bg-white p-6">
          <h1 className="text-base font-bold text-stone-900">
            {t.classPage.notFound}
          </h1>
          <Link
            to="/academy"
            className="mt-3 inline-block text-xs font-semibold text-amber-700 hover:underline"
          >
            {t.classPage.backToAcademy}
          </Link>
        </div>
      </main>
    );
  }

  const studentById = new Map(students.map((s) => [s.uid, s]));
  const enrolledStudents: UserProfile[] = classDoc.studentIds
    .map((uid) => studentById.get(uid))
    .filter((s): s is UserProfile => s !== undefined);
  const availableStudentsToAdd = students.filter(
    (s) => s.status === 'active' && !classDoc.studentIds.includes(s.uid)
  );
  const transferDestinationClasses = manageableClasses.filter(
    (c) => c.id !== classDoc.id && !c.archived
  );

  async function handleStartClass() {
    if (!classDoc) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateClass(classDoc.id, { isLive: true });
      setActiveTab('live');
      notify(t.classPage.session.startedNotice);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to start class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleEndClass() {
    if (!classDoc || !profile) return;
    if (
      !window.confirm(
        locale === 'zh'
          ? '确认结束本次在线课堂吗？尚未提交的小测进度与投票将同步关闭。'
          : locale === 'de'
            ? 'Unterricht wirklich beenden? Noch nicht abgegebene Quizze und Abstimmungen werden geschlossen.'
            : 'End this live class now? Unsubmitted quizzes and active polls will be closed.'
      )
    ) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      // Gracefully end any active poll, recap, or trial before disconnecting realtime listeners
      const cleanupResults = await Promise.allSettled([
        closeLivePoll(classDoc.id),
        stopClassWarmup(classDoc.id),
        revokeStudentTrial(classDoc.id, profile.uid, true),
      ]);
      const hadCleanupError = cleanupResults.some((r) => r.status === 'rejected');
      await updateClass(classDoc.id, { isLive: false });
      notify(
        hadCleanupError
          ? `${t.classPage.session.endedNotice} (${
              locale === 'de'
                ? 'Hinweis: Einzelne Aufräumschritte waren bereits geschlossen.'
                : locale === 'zh'
                  ? '提示：部分已关闭的课堂组件未重复清理。'
                  : 'Note: Some sub-activities were already closed.'
            })`
          : t.classPage.session.endedNotice
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to end class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveClass(e: FormEvent) {
    e.preventDefault();
    if (!classDoc) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateClass(classDoc.id, {
        name,
        tier,
        zoomLink,
        igsHomeworkNote,
        joinCode,
      });
      notify(t.classPage.savedFeedback);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to save class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleArchive() {
    if (!classDoc) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateClass(classDoc.id, { archived: !classDoc.archived });
      notify(
        classDoc.archived
          ? t.classPage.restoredFeedback
          : t.classPage.archivedFeedback
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update archive status.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleAddStudent(e: FormEvent) {
    e.preventDefault();
    if (!classDoc || !selectedStudentUid) return;
    setBusy(true);
    setFeedback(null);
    try {
      await addStudentToClass(classDoc.id, selectedStudentUid);
      setSelectedStudentUid('');
      notify(t.classPage.addedFeedback);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to add student.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveStudent(studentUid: string) {
    if (!classDoc) return;
    setBusy(true);
    setFeedback(null);
    try {
      await removeStudentFromClass(classDoc.id, studentUid);
      notify(t.classPage.removedFeedback);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to remove student.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleTransferStudent(studentUid: string) {
    if (!classDoc) return;
    const toClassId = transferTargets[studentUid];
    if (!toClassId) return;
    setBusy(true);
    setFeedback(null);
    try {
      await transferStudentBetweenClasses({
        studentUid,
        fromClassId: classDoc.id,
        toClassId,
      });
      setTransferTargets((prev) => {
        const next = { ...prev };
        delete next[studentUid];
        return next;
      });
      notify(t.classPage.transferredFeedback);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to transfer student.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  const tabs: Array<{ id: ClassTab; icon: string; label: string }> = [
    { id: 'live', icon: '📺', label: t.classPage.tabs.live },
    { id: 'workbook', icon: '📘', label: t.classPage.tabs.workbook },
    { id: 'games', icon: '⚔️', label: t.classPage.tabs.games },
    {
      id: 'fourth',
      icon: canManage ? '⚙️' : '🌟',
      label: canManage ? t.classPage.tabs.admin : t.classPage.tabs.growth,
    },
  ];

  const compactLiveMode = classDoc.isLive && activeTab === 'live';

  return (
    <main
      className={`mx-auto max-w-6xl px-4 sm:px-6 ${
        compactLiveMode ? 'space-y-2.5 py-2.5' : 'space-y-5 py-6'
      }`}
    >
      {/* Prominent Live-Class Jump Banner when class is live and student/teacher is on another tab (Claude P1-7) */}
      {classDoc.isLive && activeTab !== 'live' && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border-2 border-emerald-400 bg-gradient-to-r from-emerald-600 to-teal-600 px-4 py-2.5 text-white shadow-sm">
          <div className="flex items-center gap-2 text-xs font-extrabold sm:text-sm">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-white" />
            <span>
              {locale === 'zh'
                ? '在线课堂正在进行中！点击回到大棋盘同步参与'
                : locale === 'de'
                  ? 'Der Live-Unterricht läuft gerade! Komm ans Brett!'
                  : 'Live class is running right now! Jump back to the board!'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('live')}
            className="cursor-pointer rounded-xl bg-white px-3.5 py-1.5 text-xs font-extrabold text-emerald-900 shadow-xs hover:bg-emerald-50"
          >
            📺{' '}
            {locale === 'zh'
              ? '进入课堂 →'
              : locale === 'de'
                ? 'Zum Unterricht →'
                : 'Join Live →'}
          </button>
        </div>
      )}

      {/* Slim Clean Class Header + 4-Tab Bar (auto-compacts during Live Classroom so iPad/laptop fits full board — Claude P1-1) */}
      <header className="rounded-2xl border border-stone-200 bg-white shadow-xs">
        <div
          className={`flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 ${
            compactLiveMode ? 'py-2' : 'py-4'
          }`}
        >
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/academy"
                className="text-xs font-semibold text-stone-500 hover:text-stone-900"
              >
                {t.classPage.backToAcademy}
              </Link>
              <span className="text-stone-300">·</span>
              {compactLiveMode && (
                <span className="truncate text-sm font-extrabold text-stone-900">
                  {classDoc.name}
                </span>
              )}
              {canManage && (
                <span className="rounded-md bg-stone-100 px-2 py-0.5 text-[11px] font-semibold text-stone-700">
                  {tierLabel(classDoc.tier)}
                </span>
              )}
              {classDoc.isLive ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                  {t.classPage.session.liveBadge}
                </span>
              ) : (
                <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-[11px] font-semibold text-stone-500">
                  {t.classPage.session.offlineBadge}
                </span>
              )}
              {classDoc.archived && (
                <span className="rounded-md bg-stone-200 px-2 py-0.5 text-[11px] font-semibold text-stone-600">
                  {t.classPage.archivedBadge}
                </span>
              )}
            </div>
            {!compactLiveMode && (
              <h1 className="mt-1 truncate text-xl font-bold text-stone-900">
                {classDoc.name}
              </h1>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canManage &&
              (classDoc.isLive ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleEndClass()}
                  className="cursor-pointer rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                >
                  ⏹ {t.classPage.session.endClassBtn}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStartClass()}
                  className="cursor-pointer rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50"
                >
                  🟢 {t.classPage.session.startClassBtn}
                </button>
              ))}
            {classDoc.zoomLink && (canManage || !compactLiveMode) && (
              <a
                href={classDoc.zoomLink}
                target="_blank"
                rel="noreferrer"
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
              >
                {t.classPage.openZoom}
              </a>
            )}
            {canManage && (
              <span className="rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs font-semibold text-stone-600">
                {classDoc.studentIds.length}{' '}
                {classDoc.studentIds.length === 1
                  ? t.classPage.enrolledSingular
                  : t.classPage.enrolledPlural}
              </span>
            )}
          </div>
        </div>

        {/* Clean 4-Tab Navigation */}
        <nav
          aria-label="Class sections"
          className="grid grid-cols-4 border-t border-stone-200 bg-stone-50/70"
        >
          {tabs.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex cursor-pointer items-center justify-center gap-1.5 border-b-2 px-3 font-bold transition ${
                  compactLiveMode ? 'py-2 text-xs' : 'py-3 text-xs sm:text-sm'
                } ${
                  active
                    ? 'border-stone-900 bg-white text-stone-900'
                    : 'border-transparent text-stone-500 hover:bg-white/60 hover:text-stone-800'
                }`}
              >
                <span>{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </header>

      {feedback && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-2.5 text-sm ${
            feedbackIsError
              ? 'border-red-200 bg-red-50 text-red-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          <span>{feedback}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs font-bold opacity-70 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      )}

      {/* TAB 1: LIVE CLASSROOM (Only attaches realtime listeners while classDoc.isLive === true!) */}
      {activeTab === 'live' &&
        (classDoc.isLive ? (
          <LiveClassroomStage
            classDoc={classDoc}
            profile={profile}
            isTeacherView={canManage}
            lectures={lectures}
            enrolledStudents={enrolledStudents}
            incomingSgf={incomingSgf}
            onClearIncomingSgf={() => setIncomingSgf(null)}
            incomingLectureId={incomingLectureId}
            onClearIncomingLectureId={() => setIncomingLectureId(null)}
            onLecturesChanged={() => setLecturesReloadKey((k) => k + 1)}
          />
        ) : (
          <section className="mx-auto max-w-2xl rounded-2xl border border-stone-200 bg-white px-6 py-12 text-center shadow-xs">
            <p className="text-3xl">{canManage ? '🎓' : '☕'}</p>
            <h2 className="mt-3 text-lg font-bold text-stone-900">
              {canManage
                ? t.classPage.session.teacherOfflineTitle
                : t.classPage.session.studentOfflineTitle}
            </h2>
            <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-stone-500">
              {canManage
                ? t.classPage.session.teacherOfflineDesc
                : t.classPage.session.studentOfflineDesc}
            </p>

            {canManage ? (
              <div className="mt-6 space-y-5">
                {classDoc.preparedGames.length > 0 && (
                  <div className="mx-auto max-w-lg rounded-xl border border-teal-200 bg-teal-50/50 p-3.5 text-left">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-bold text-teal-950">
                        📋{' '}
                        {fmt(t.sgfLibrary.classPrepTrayHeading, {
                          count: classDoc.preparedGames.length,
                        })}
                      </p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await clearPreparedGamesFromClass(classDoc.id);
                          } finally {
                            setBusy(false);
                          }
                        }}
                        className="cursor-pointer text-[11px] font-semibold text-teal-700 hover:text-rose-600"
                      >
                        {t.sgfLibrary.clearClassPrepBtn}
                      </button>
                    </div>
                    <p className="mt-1 text-[11px] text-teal-800/80">
                      {t.sgfLibrary.classPrepOfflineHint}
                    </p>
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {classDoc.preparedGames.map((pg) => (
                        <span
                          key={`${pg.source}:${pg.refId}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-teal-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-stone-800"
                        >
                          <span>
                            {pg.category === 'pro'
                              ? '🏆'
                              : pg.category === 'teacher'
                                ? '👨‍🏫'
                                : '👦'}
                          </span>
                          <span>{pg.title}</span>
                          {pg.eventName && (
                            <span className="text-stone-400">
                              · {pg.eventName}
                            </span>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                await removePreparedGameFromClass(
                                  classDoc.id,
                                  classDoc.preparedGames,
                                  pg.refId,
                                  pg.source
                                );
                              } finally {
                                setBusy(false);
                              }
                            }}
                            className="ml-0.5 cursor-pointer text-stone-400 hover:text-rose-600"
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStartClass()}
                    className="cursor-pointer rounded-xl bg-emerald-600 px-6 py-2.5 text-sm font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50"
                  >
                    🟢 {t.classPage.session.startClassBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('workbook')}
                    className="cursor-pointer rounded-xl border border-stone-300 bg-white px-4 py-2.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                  >
                    📘 {t.classPage.tabs.workbook}
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setActiveTab('workbook')}
                  className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-stone-800"
                >
                  📘 {t.classPage.session.goWorkbookBtn}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('games')}
                  className="cursor-pointer rounded-xl border border-stone-300 bg-white px-4 py-2.5 text-xs font-bold text-stone-800 hover:bg-stone-50"
                >
                  ⚔️ {t.classPage.session.goGamesBtn}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('fourth')}
                  className="cursor-pointer rounded-xl border border-stone-300 bg-white px-4 py-2.5 text-xs font-bold text-stone-800 hover:bg-stone-50"
                >
                  🌟 {t.classPage.session.goGrowthBtn}
                </button>
              </div>
            )}
          </section>
        ))}

      {/* TAB 2: PRACTICE WORKBOOK (SRS + Clean Solutions + IGS) */}
      {activeTab === 'workbook' && (
        <CleanClassWorkbook
          classDoc={classDoc}
          profile={profile}
          isTeacherView={canManage}
          allLectures={lectures}
          initialLectureId={workbookFocusLectureId}
        />
      )}

      {/* TAB 3: CLASS MATCH SCHEDULE & PLAY ROOM */}
      {activeTab === 'games' && (
        <ClassGamesPanel
          classDoc={classDoc}
          profile={profile}
          canManage={canManage}
          enrolledStudents={enrolledStudents}
          onReviewInClassroom={(payload) => {
            // Unified "Prep / Add to Class": NEVER triggers live class (only explicit "Start Class" can set isLive: true).
            void (async () => {
              try {
                await addPreparedGameToClass(classDoc.id, classDoc.preparedGames, {
                  refId: payload.id,
                  source: 'class_game',
                  category: 'student',
                  title: payload.title,
                });
                if (classDoc.isLive) {
                  setIncomingSgf(payload);
                  setActiveTab('live');
                } else {
                  notify(
                    locale === 'de'
                      ? 'Für den Unterricht vorgemerkt — beim nächsten Start direkt auf dem Brett verfügbar.'
                      : locale === 'zh'
                        ? '已加入本班备课清单，点击「开始上课」后即可直接调出讲解。'
                        : 'Added to class prep list — ready on the board once you start class.'
                  );
                }
              } catch (err: unknown) {
                notify(
                  `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to add game to class prep.'}`,
                  true
                );
              }
            })();
          }}
        />
      )}

      {/* TAB 4: STUDENT GROWTH + RELEASED CLASS CURRICULUM | TEACHER ADMIN & ROSTER */}
      {activeTab === 'fourth' && !canManage && (
        <div className="space-y-5">
          <StudentGrowthCard
            uid={profile.uid}
            gamesPlayed={studentGameStats.played}
            gamesWon={studentGameStats.won}
            lessonsCount={classDoc.assignedLectureIds.length}
          />
          <StudentClassCurriculum
            classDoc={classDoc}
            uid={profile.uid}
            lectures={lectures}
            onReviewLesson={(lectureId) => {
              setWorkbookFocusLectureId(lectureId);
              setActiveTab('workbook');
            }}
          />
        </div>
      )}

      {activeTab === 'fourth' && canManage && (
        <div className="space-y-5">
          {/* Quick Extra Teacher Links (Grand Challenge & Dedicated SGF Review) */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-5 py-4 shadow-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/academy/class/${classDoc.id}/warmup`}
                className="rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-900 hover:bg-amber-100"
              >
                🏆 {t.classPage.warmup.termChallenge.launchBtn}
              </Link>
              <Link
                to={`/academy/class/${classDoc.id}/review`}
                className="rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50"
              >
                {t.classPage.openReviewBtn}
              </Link>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleToggleArchive()}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-50"
            >
              {classDoc.archived ? t.common.restore : t.common.archive}
            </button>
          </div>

          {/* Class Roster Management */}
          <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-stone-900">
                  {t.classPage.rosterHeading}
                </h2>
                <p className="text-xs text-stone-500">
                  {t.classPage.rosterDesc}
                </p>
              </div>

              <form
                onSubmit={handleAddStudent}
                className="flex items-center gap-2"
              >
                <select
                  aria-label="Select student to add"
                  value={selectedStudentUid}
                  onChange={(e) => setSelectedStudentUid(e.target.value)}
                  className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs"
                >
                  <option value="">
                    {t.classPage.selectStudentPlaceholder}
                  </option>
                  {availableStudentsToAdd.map((s) => (
                    <option key={s.uid} value={s.uid}>
                      {s.displayName} ({s.rank})
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  disabled={busy || !selectedStudentUid}
                  className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
                >
                  {t.common.add}
                </button>
              </form>
            </div>

            {classDoc.studentIds.length === 0 ? (
              <p className="rounded-lg border border-dashed border-stone-200 py-6 text-center text-xs text-stone-500">
                {t.classPage.noStudentsEnrolled}
              </p>
            ) : (
              <ul className="divide-y divide-stone-100">
                {classDoc.studentIds.map((uid) => {
                  const student = studentById.get(uid);
                  return (
                    <li
                      key={uid}
                      className="flex flex-wrap items-center justify-between gap-3 py-3"
                    >
                      <div>
                        <p className="text-sm font-medium text-stone-900">
                          {student?.displayName ?? uid}
                        </p>
                        <p className="text-xs text-stone-500">
                          {student
                            ? `${student.email} · ${t.academy.rankLabel} ${student.rank}`
                            : t.classPage.profileLoading}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {transferDestinationClasses.length > 0 && (
                          <>
                            <select
                              aria-label={`Transfer destination for ${student?.displayName ?? uid}`}
                              value={transferTargets[uid] ?? ''}
                              onChange={(e) =>
                                setTransferTargets((prev) => ({
                                  ...prev,
                                  [uid]: e.target.value,
                                }))
                              }
                              className="rounded-md border border-stone-300 bg-white px-2 py-1 text-xs"
                            >
                              <option value="">
                                {t.classPage.transferToPlaceholder}
                              </option>
                              {transferDestinationClasses.map((dest) => (
                                <option key={dest.id} value={dest.id}>
                                  {dest.name}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={busy || !transferTargets[uid]}
                              onClick={() => void handleTransferStudent(uid)}
                              className="cursor-pointer rounded-md bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-40"
                            >
                              {t.common.transfer}
                            </button>
                          </>
                        )}

                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRemoveStudent(uid)}
                          className="cursor-pointer rounded-md border border-red-200 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                        >
                          {t.common.remove}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Class Details & Settings Form */}
          <form
            onSubmit={handleSaveClass}
            className="rounded-2xl border border-stone-200 bg-white p-6 shadow-xs"
          >
            <h2 className="text-base font-bold text-stone-900">
              {t.classPage.editDetailsHeading}
            </h2>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.classPage.classNameLabel}
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.classPage.tierLabel}
                </label>
                <select
                  value={tier}
                  onChange={(e) => setTier(e.target.value as CurriculumTier)}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
                >
                  {TIER_OPTIONS.map((item) => (
                    <option key={item} value={item}>
                      {tierLabel(item)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.classPage.zoomLabel}
                </label>
                <input
                  type="url"
                  value={zoomLink}
                  onChange={(e) => setZoomLink(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.classPage.joinCodeLabel}
                </label>
                <input
                  type="text"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm uppercase"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-stone-700">
                  {t.classPage.igsLabel}
                </label>
                <input
                  type="text"
                  value={igsHomeworkNote}
                  onChange={(e) => setIgsHomeworkNote(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="submit"
                disabled={busy}
                className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
              >
                {t.common.saveChanges}
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
