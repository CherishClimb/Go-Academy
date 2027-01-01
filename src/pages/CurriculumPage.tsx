import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardPoint,
  type BoardStone,
} from '../components/AuthorGoBoard';
import { PoolAnswerEditor, type AnswerSaveResult } from '../components/PoolAnswerEditor';
import { VariationReviewModal } from '../components/VariationReviewModal';
import { VariationTreeGraph } from '../components/VariationTreeGraph';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  normalizeBlackScoreLead,
  replayVariationToStep,
} from '../lib/authorPlayback';
import {
  buildUnifiedMoveTree,
  flattenVariationBranches,
  resolveTreePath,
} from '../lib/variationTree';
import { getNodePosition, type BoardNode, type GameMove } from '../lib/goEngine';
import { classifyPoolSection, readPuzzleList } from '../lib/packExport';
import {
  CURRICULUM_UNITS_CATALOG,
  getCurriculumUnitTitle,
  puzzleMatchesCurriculumUnit,
} from '../lib/curriculumTagMap';
import {
  AI_HIGHLIGHTS,
  getPuzzleLevels,
  PUZZLE_LEVELS,
  PUZZLE_SOURCE_CATEGORIES,
  PUZZLE_STAGES,
  PUZZLE_TOPICS,
} from '../lib/puzzleTags';
import { parseSgf, type ParsedSgf } from '../lib/sgf';
import { parseSolvedJsonForPoolImport } from '../lib/sgfAutoSolve';
import { importIssueText, knownIssueText } from '../lib/importIssue';
import { describePoolSaveError, PoolConflictError, positionKey } from '../lib/poolPayload';
import {
  bookVolumes,
  CLASSICAL_DAN,
  inBookOrder,
  KYU_TO_DAN,
  levelsByPosition,
  levelsByVolume,
  type BookEntry,
  type BookVolume,
  type LevelUpdate,
} from '../lib/bookLevels';
import { latestRequest, positionInList } from '../lib/listBrowsing';
import { withEditedTree } from '../lib/solvedTree';
import {
  assignLectureToClass,
  subscribeToClassesForUser,
} from '../services/classService';
import {
  DEFAULT_HOME_HUB_CONFIG,
  saveHomeHubConfig,
  subscribeToHomeHubConfig,
  type HomeHubConfigDoc,
} from '../services/homeHubService';
import {
  addPuzzlesBatchToLecture,
  addPuzzleToLecture,
  cloneLectureTemplate,
  createLecture,
  deleteLecture,
  listLectures,
  removeFeaturedGameFromLecture,
  removePuzzleFromLecture,
  reorderLectures,
  updateLecture,
  type LectureDoc,
} from '../services/lectureService';
import {
  aggregatePicksByPoint,
  closeLivePoll,
  publishLivePoll,
  setLivePollReveal,
  subscribeToLivePicks,
  subscribeToLivePoll,
  type LivePickDoc,
  type LivePollDoc,
} from '../services/livePollService';
import {
  fetchOriginalGame,
  parseOriginalGamesBundle,
  saveOriginalGamesBatch,
  toOriginalGameKey,
  type OriginalGameEntry,
} from '../services/originalGameService';
import {
  batchUpdatePoolLevels,
  deleteClassicalBookFromPool,
  fetchBookPuzzles,
  deletePuzzleFromPool,
  deletePuzzlesBatchFromPool,
  fetchPuzzlesByIds,
  queryProblemPool,
  saveBatchToPool,
  updatePoolAnswers,
  updatePoolTags,
  syncVariationsToPool,
  type PoolPuzzleDoc,
} from '../services/poolService';
import type {
  AuthorDraftPuzzle,
  CurriculumData,
  CurriculumLevel,
  CurriculumPillar,
  CurriculumUnit,
  PoolSection,
} from '../types/curriculum';
import type { ClassDoc } from '../types/models';
import type {
  AiHighlight,
  DefaultPuzzleTopic,
  PuzzleKind,
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
  VariationMoveNode,
} from '../types/puzzle';

type MainTab = 'lectures' | 'pool' | 'studies' | 'matrix';

interface CurriculumOverlay {
  locale: string;
  rows?: Partial<Record<CurriculumLevel, string>>;
  columns?: Partial<Record<CurriculumPillar, string>>;
  units?: Record<
    string,
    {
      title?: string;
      summary?: string;
      objectives?: string[];
    }
  >;
}

const LEVEL_BADGE_STYLES: Record<CurriculumLevel, string> = {
  beginner: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  '15k-9k': 'bg-sky-50 text-sky-800 border-sky-200',
  '8k-4k': 'bg-amber-50 text-amber-900 border-amber-200',
  '3k-1k': 'bg-orange-50 text-orange-900 border-orange-200',
  '1d-3d': 'bg-stone-900 text-amber-200 border-stone-800',
};

const MODULE_SUGGESTIONS = [
  'Opening Principles / 布局原则',
  'Joseki & Direction / 定式与方向',
  'Middle Game & Fighting / 中盘攻防',
  'Life & Death (Tsumego) / 死活',
  'Capturing Races (Semeai) / 对杀',
  'Tesuji & Shape / 手筋与棋形',
  'Endgame / 官子',
];

/** The editable tags of a puzzle, as the preview's input fields hold them. */
function tagFieldsOf(puzzle: PoolPuzzleDoc) {
  return {
    levels: getPuzzleLevels(puzzle),
    stage: puzzle.stage ?? ('' as const),
    topics: [...(puzzle.topic ?? [])],
    highlights: [...(puzzle.aiHighlight ?? [])],
    source: puzzle.sourceCategory ?? ('' as const),
    poolSection: classifyPoolSection(puzzle),
    players: (puzzle.playerTags ?? []).join(', '),
    event: puzzle.gameEvent ?? '',
    date: puzzle.gameDate ?? '',
    objective: puzzle.objective ?? '',
    explanation: puzzle.explanation ?? '',
  };
}

function invalidNote(
  invalid: readonly { index: number; reason: string }[],
  locale: 'zh' | 'en' | 'de'
): string {
  if (invalid.length === 0) return '';
  const first = `#${invalid[0].index}: ${importIssueText(invalid[0].reason, locale)}`;
  if (locale === 'zh') return ` ⚠️ 有 ${invalid.length} 题数据有误，已跳过（${first}）。`;
  if (locale === 'de') return ` ⚠️ ${invalid.length} fehlerhafte Aufgabe(n) ausgelassen (${first}).`;
  return ` ⚠️ ${invalid.length} invalid problem(s) skipped (${first}).`;
}

function isDefaultTopic(tag: string): tag is DefaultPuzzleTopic {
  return (PUZZLE_TOPICS as readonly string[]).includes(tag);
}

export function CurriculumPage() {
  const { profile } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const isStaff = profile?.role === 'teacher' || profile?.role === 'admin';
  const isAdmin = profile?.role === 'admin';

  // Redirect legacy /curriculum?tab=pool links cleanly to the unified Problem Bank
  useEffect(() => {
    if (searchParams.get('tab') === 'pool') {
      const next = new URLSearchParams();
      next.set('tab', 'pool');
      const q = searchParams.get('q');
      if (q) next.set('q', q);
      navigate(`/problem-bank?${next.toString()}`, { replace: true });
    }
  }, [searchParams, navigate]);

  const [activeTab, setActiveTab] = useState<MainTab>(() => {
    const param = searchParams.get('tab');
    if (param === 'studies' || param === 'matrix') {
      return param;
    }
    return 'lectures';
  });
  const [focusLectureId, setFocusLectureId] = useState<string | null>(null);

  // Shared lectures & classes lists (loaded on demand — Spark free-tier safe)
  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [lecturesLoading, setLecturesLoading] = useState(false);
  const [lecturesError, setLecturesError] = useState<string | null>(null);

  useEffect(() => {
    if (!profile || !isStaff) return;
    return subscribeToClassesForUser(
      profile,
      (list) => setClasses(list.filter((c) => !c.archived)),
      () => {}
    );
  }, [profile, isStaff]);

  const loadLecturesList = useCallback(async () => {
    setLecturesLoading(true);
    setLecturesError(null);
    try {
      const list = await listLectures({ onlyPublished: !isStaff });
      setLectures(list);
    } catch (err: unknown) {
      setLecturesError(
        err instanceof Error ? err.message : 'Failed to load lectures.'
      );
    } finally {
      setLecturesLoading(false);
    }
  }, [isStaff]);

  useEffect(() => {
    void loadLecturesList();
  }, [loadLecturesList]);

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
      {/* Top Header + Tabs */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-stone-200 bg-white px-6 py-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('lectures')}
            className={`cursor-pointer rounded-lg px-4 py-2 text-sm font-semibold transition ${
              activeTab === 'lectures'
                ? 'bg-stone-900 text-white'
                : 'text-stone-700 hover:bg-stone-100'
            }`}
          >
            {t.curriculum.tabs.lectures} ({lectures.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('matrix')}
            className={`cursor-pointer rounded-lg px-4 py-2 text-sm font-semibold transition ${
              activeTab === 'matrix'
                ? 'bg-stone-900 text-white'
                : 'text-stone-700 hover:bg-stone-100'
            }`}
          >
            {t.curriculum.tabs.matrix}
          </button>

          {isStaff && (
            <button
              type="button"
              onClick={() => setActiveTab('studies')}
              className={`cursor-pointer rounded-lg px-4 py-2 text-sm font-semibold transition ${
                activeTab === 'studies'
                  ? 'bg-indigo-700 text-white'
                  : 'text-stone-700 hover:bg-stone-100'
              }`}
            >
              {t.curriculum.tabs.studies}
            </button>
          )}
        </div>

        {isStaff && (
          <Link
            to="/problem-bank?tab=pool"
            className="rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700"
          >
            {t.nav.problemBank} →
          </Link>
        )}
      </section>

      {activeTab === 'lectures' && (
        <LecturesView
          lectures={lectures}
          classes={classes}
          loading={lecturesLoading}
          error={lecturesError}
          isStaff={isStaff}
          isAdmin={isAdmin}
          uid={profile?.uid ?? ''}
          focusLectureId={focusLectureId}
          onClearFocusLecture={() => setFocusLectureId(null)}
          onRefresh={() => void loadLecturesList()}
          onJumpToPool={(initialLevel?: PuzzleLevel) => {
            const q = initialLevel ? `&level=${encodeURIComponent(initialLevel)}` : '';
            navigate(`/problem-bank?tab=pool${q}`);
          }}
        />
      )}

      {activeTab === 'studies' && isStaff && (
        <ProblemPoolView
          kind="study"
          uid={profile?.uid ?? ''}
          lectures={lectures}
          classes={classes}
          initialLevelFilter="all"
          onRefreshLectures={() => void loadLecturesList()}
        />
      )}

      {activeTab === 'matrix' && (
        <MatrixView
          isStaff={isStaff}
          isAdmin={isAdmin}
          uid={profile?.uid ?? ''}
          lectures={lectures}
          classes={classes}
          onRefreshLectures={() => void loadLecturesList()}
          onOpenLecture={(lectureId) => {
            setFocusLectureId(lectureId);
            setActiveTab('lectures');
          }}
        />
      )}
    </main>
  );
}

/* ============================================================================
 * TAB 1: LECTURE SYSTEM (Guojuan IGS Structure + Live Lecture Player)
 * ========================================================================== */
function LecturesView({
  lectures,
  classes,
  loading,
  error,
  isStaff,
  isAdmin,
  uid,
  focusLectureId,
  onClearFocusLecture,
  onRefresh,
  onJumpToPool,
}: {
  lectures: LectureDoc[];
  classes: ClassDoc[];
  loading: boolean;
  error: string | null;
  isStaff: boolean;
  isAdmin: boolean;
  uid: string;
  focusLectureId?: string | null;
  onClearFocusLecture?: () => void;
  onRefresh: () => void;
  onJumpToPool: (initialLevel?: PuzzleLevel) => void;
}) {
  const { t } = useI18n();
  const [levelFilter, setLevelFilter] = useState<'all' | PuzzleLevel>('all');
  const [kindFilter, setKindFilter] = useState<'all' | 'templates' | 'custom'>(
    'all'
  );
  const [showCreate, setShowCreate] = useState(false);
  const [openLectureId, setOpenLectureId] = useState<string | null>(
    focusLectureId ?? null
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (focusLectureId) {
      setOpenLectureId(focusLectureId);
      onClearFocusLecture?.();
    }
  }, [focusLectureId, onClearFocusLecture]);

  // Create lecture form (restricted to 5 taught Academy tiers)
  const [title, setTitle] = useState('');
  const [level, setLevel] = useState<PuzzleLevel>('beginner');
  const [moduleName, setModuleName] = useState('Opening Principles / 布局原则');
  const [stage, setStage] = useState<PuzzleStage | ''>('');
  const [order, setOrder] = useState(1);
  const [teacherNotes, setTeacherNotes] = useState('');
  const [igsHomeworkUrl, setIgsHomeworkUrl] = useState('');
  const [igsHomeworkNote, setIgsHomeworkNote] = useState('');
  const [published, setPublished] = useState(true);
  const [isTemplate, setIsTemplate] = useState(false);

  const openLecture = useMemo(
    () =>
      openLectureId
        ? lectures.find((l) => l.id === openLectureId) ?? null
        : null,
    [lectures, openLectureId]
  );

  const templateTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of lectures) {
      if (l.isTemplate) map.set(l.id, l.title);
    }
    return map;
  }, [lectures]);

  const classNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of classes) map.set(c.id, c.name);
    return map;
  }, [classes]);

  const masterTemplates = useMemo(
    () => lectures.filter((l) => Boolean(l.isTemplate)),
    [lectures]
  );

  const customLecturesCount = lectures.length - masterTemplates.length;

  const groupedByLevel = useMemo(() => {
    const filtered = lectures.filter((l) => {
      if (levelFilter !== 'all' && l.level !== levelFilter) return false;
      if (kindFilter === 'templates' && !l.isTemplate) return false;
      if (kindFilter === 'custom' && l.isTemplate) return false;
      return true;
    });

    const byLevel = new Map<PuzzleLevel, Map<string, LectureDoc[]>>();
    for (const lec of filtered) {
      let modMap = byLevel.get(lec.level);
      if (!modMap) {
        modMap = new Map();
        byLevel.set(lec.level, modMap);
      }
      const list = modMap.get(lec.moduleName) ?? [];
      list.push(lec);
      modMap.set(lec.moduleName, list);
    }
    return byLevel;
  }, [lectures, levelFilter, kindFilter]);

  async function handleQuickPrepNext(template: LectureDoc, cls: ClassDoc) {
    if (!uid) return;
    setBusy(true);
    setFeedback(null);
    try {
      const newId = await cloneLectureTemplate({
        template,
        targetClassId: cls.id,
        targetClassName: cls.name,
        actorUid: uid,
        published: true,
      });
      await assignLectureToClass(cls.id, newId);
      onRefresh();
      setOpenLectureId(newId);
      setFeedback(
        fmt(t.curriculum.lectures.clonedNotice, {
          title: `${template.title} (${cls.name})`,
        })
      );
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to clone template.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateLecture(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || !uid) return;
    setBusy(true);
    setFeedback(null);
    try {
      await createLecture(
        {
          title,
          level,
          stage: stage || undefined,
          moduleName,
          order,
          teacherNotes,
          igsHomeworkUrl,
          igsHomeworkNote,
          published,
          isTemplate: isAdmin ? isTemplate : false,
        },
        uid
      );
      setTitle('');
      setTeacherNotes('');
      setIgsHomeworkUrl('');
      setIgsHomeworkNote('');
      setIsTemplate(false);
      setShowCreate(false);
      setFeedback(t.curriculum.lectures.createdMsg);
      onRefresh();
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to create lecture.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  if (openLecture) {
    return (
      <LecturePlayer
        lecture={openLecture}
        allLectures={lectures}
        classes={classes}
        isStaff={isStaff}
        isAdmin={isAdmin}
        uid={uid}
        onBack={() => setOpenLectureId(null)}
        onOpenLectureId={(id) => setOpenLectureId(id)}
        onLectureChanged={onRefresh}
        onJumpToPool={onJumpToPool}
      />
    );
  }

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
        <div>
          <h1 className="text-xl font-bold text-stone-900">
            {t.curriculum.lectures.heading}
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            {t.curriculum.lectures.subtitle}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-100"
          >
            {t.curriculum.lectures.refreshBtn}
          </button>
          {isStaff && (
            <button
              type="button"
              onClick={() => setShowCreate((prev) => !prev)}
              className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-stone-800"
            >
              {showCreate
                ? t.common.cancel
                : t.curriculum.lectures.newLectureBtn}
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            feedback.startsWith('Error:')
              ? 'border-red-200 bg-red-50 text-red-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {feedback}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-xs text-red-900">
          {error}
        </div>
      )}

      {/* Create Lecture Form */}
      {showCreate && isStaff && (
        <form
          onSubmit={handleCreateLecture}
          className="rounded-2xl border border-amber-200 bg-amber-50/40 p-6 shadow-xs"
        >
          <h2 className="text-sm font-bold text-stone-900">
            {t.curriculum.lectures.createHeading}
          </h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.curriculum.lectures.titleLabel}
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t.curriculum.lectures.titlePlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.curriculum.lectures.levelLabel}
              </label>
              <select
                value={level}
                onChange={(e) => setLevel(e.target.value as PuzzleLevel)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
              >
                {PUZZLE_LEVELS.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {t.common.puzzleLevels[lvl]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.curriculum.lectures.moduleLabel}
              </label>
              <input
                type="text"
                required
                list="igs-module-suggestions"
                value={moduleName}
                onChange={(e) => setModuleName(e.target.value)}
                placeholder={t.curriculum.lectures.modulePlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
              />
              <datalist id="igs-module-suggestions">
                {MODULE_SUGGESTIONS.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.curriculum.lectures.stageLabel}
                </label>
                <select
                  value={stage}
                  onChange={(e) =>
                    setStage(e.target.value as PuzzleStage | '')
                  }
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="">—</option>
                  {PUZZLE_STAGES.map((s) => (
                    <option key={s} value={s}>
                      {t.author.tagging.stages[s]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.curriculum.lectures.orderLabel}
                </label>
                <input
                  type="number"
                  min={1}
                  value={order}
                  onChange={(e) => setOrder(Number(e.target.value) || 1)}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.curriculum.lectures.igsUrlLabel}
              </label>
              <input
                type="url"
                value={igsHomeworkUrl}
                onChange={(e) => setIgsHomeworkUrl(e.target.value)}
                placeholder="https://internetgoschool.com/..."
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.curriculum.lectures.igsNoteLabel}
              </label>
              <input
                type="text"
                value={igsHomeworkNote}
                onChange={(e) => setIgsHomeworkNote(e.target.value)}
                placeholder={t.curriculum.lectures.igsNotePlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-stone-700">
                {t.curriculum.lectures.notesLabel}
              </label>
              <textarea
                rows={2}
                value={teacherNotes}
                onChange={(e) => setTeacherNotes(e.target.value)}
                placeholder={t.curriculum.lectures.notesPlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
              />
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-stone-700">
                <input
                  type="checkbox"
                  checked={published}
                  onChange={(e) => setPublished(e.target.checked)}
                  className="h-4 w-4 rounded border-stone-300"
                />
                {t.curriculum.lectures.publishNow}
              </label>

              {isAdmin && (
                <label className="flex cursor-pointer items-center gap-2 text-xs font-bold text-amber-900">
                  <input
                    type="checkbox"
                    checked={isTemplate}
                    onChange={(e) => setIsTemplate(e.target.checked)}
                    className="h-4 w-4 rounded border-amber-400 accent-amber-600"
                  />
                  {t.curriculum.lectures.markAsTemplateLabel}
                </label>
              )}
            </div>

            <button
              type="submit"
              disabled={busy}
              className="cursor-pointer rounded-lg bg-stone-900 px-5 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
            >
              {t.curriculum.lectures.createSubmit}
            </button>
          </div>
        </form>
      )}

      {/* Class Standard Syllabus Progress Tracker (matches Master Templates vs Class Assignments & Clones!) */}
      {isStaff && classes.length > 0 && (
        <div className="rounded-2xl border border-amber-200/80 bg-gradient-to-r from-amber-50/60 via-white to-stone-50 p-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-extrabold text-stone-900">
              {t.curriculum.lectures.progressHeading}
            </h2>
            <span className="text-[11px] font-semibold text-amber-900">
              {t.curriculum.lectures.filterTemplates}: {masterTemplates.length}
            </span>
          </div>
          {masterTemplates.length === 0 ? (
            <p className="mt-1.5 text-xs text-stone-500">
              {t.curriculum.lectures.progressEmptyTemplates}
            </p>
          ) : (
            <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {classes.map((cls) => {
                const tierTemplates = masterTemplates.filter(
                  (tm) => tm.level === cls.tier
                );
                const assignedSet = new Set(cls.assignedLectureIds);
                const coveredTemplateIds = new Set<string>();
                for (const l of lectures) {
                  if (!assignedSet.has(l.id)) continue;
                  if (l.isTemplate) coveredTemplateIds.add(l.id);
                  if (l.templateId) coveredTemplateIds.add(l.templateId);
                }
                const doneCount = tierTemplates.filter((tm) =>
                  coveredTemplateIds.has(tm.id)
                ).length;
                const totalCount = tierTemplates.length;
                const pct =
                  totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
                const nextTemplate =
                  tierTemplates.find((tm) => !coveredTemplateIds.has(tm.id)) ??
                  null;

                return (
                  <div
                    key={cls.id}
                    className="flex flex-col justify-between gap-2 rounded-xl border border-stone-200 bg-white p-3 text-xs"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate font-bold text-stone-900">
                          🏫 {cls.name}
                        </span>
                        <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-900">
                          {t.common.puzzleLevels[cls.tier]}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-stone-600">
                        {fmt(t.curriculum.lectures.progressSummary, {
                          done: doneCount,
                          total: totalCount,
                          pct,
                        })}
                      </p>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                        <div
                          className="h-full rounded-full bg-emerald-500 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                    {nextTemplate ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleQuickPrepNext(nextTemplate, cls)}
                        className="cursor-pointer truncate rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-left text-[11px] font-bold text-amber-950 hover:bg-amber-100 disabled:opacity-50"
                      >
                        {fmt(t.curriculum.lectures.prepNextLessonBtn, {
                          title: nextTemplate.title,
                        })}
                      </button>
                    ) : totalCount > 0 ? (
                      <span className="text-[11px] font-semibold text-emerald-700">
                        {t.curriculum.lectures.allTemplatesDone}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Kind Filter (All / Master Templates / Customized Copies) + 5 Taught-Level Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setKindFilter('all')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold ${
              kindFilter === 'all'
                ? 'bg-stone-900 text-white'
                : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
            }`}
          >
            {t.curriculum.lectures.filterAllKinds} ({lectures.length})
          </button>
          <button
            type="button"
            onClick={() => setKindFilter('templates')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold ${
              kindFilter === 'templates'
                ? 'bg-amber-600 text-white'
                : 'border border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100'
            }`}
          >
            {t.curriculum.lectures.filterTemplates} ({masterTemplates.length})
          </button>
          <button
            type="button"
            onClick={() => setKindFilter('custom')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold ${
              kindFilter === 'custom'
                ? 'bg-sky-700 text-white'
                : 'border border-sky-200 bg-sky-50 text-sky-900 hover:bg-sky-100'
            }`}
          >
            {t.curriculum.lectures.filterCustom} ({customLecturesCount})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setLevelFilter('all')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
              levelFilter === 'all'
                ? 'bg-stone-900 text-white'
                : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
            }`}
          >
            {t.curriculum.lectures.allLevels}
          </button>
          {PUZZLE_LEVELS.map((lvl) => (
            <button
              key={lvl}
              type="button"
              onClick={() => setLevelFilter(lvl)}
              className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
                levelFilter === lvl
                  ? 'bg-indigo-700 text-white'
                  : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
              }`}
            >
              {t.common.puzzleLevels[lvl]}
            </button>
          ))}
        </div>
      </div>

      {/* Grouped Lectures List */}
      {loading ? (
        <div className="rounded-xl border border-stone-200 bg-white py-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : groupedByLevel.size === 0 ? (
        <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
          <p className="text-sm font-semibold text-stone-800">
            {t.curriculum.lectures.emptyTitle}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {isStaff
              ? t.curriculum.lectures.emptyStaff
              : t.curriculum.lectures.emptyStudent}
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {PUZZLE_LEVELS.filter((lvl) => groupedByLevel.has(lvl)).map((lvl) => {
            const modMap = groupedByLevel.get(lvl)!;
            return (
              <div
                key={lvl}
                className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-xs"
              >
                <div className="flex items-center gap-2 border-b border-stone-100 pb-3">
                  <span className="rounded-md bg-indigo-100 px-2.5 py-0.5 text-xs font-bold text-indigo-900">
                    {t.common.puzzleLevels[lvl]}
                  </span>
                </div>

                {Array.from(modMap.entries()).map(([mod, list]) => (
                  <div key={mod} className="space-y-2.5">
                    <h3 className="text-xs font-bold uppercase tracking-wide text-stone-500">
                      {mod}
                    </h3>
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {list.map((lec) => (
                        <button
                          key={lec.id}
                          type="button"
                          onClick={() => setOpenLectureId(lec.id)}
                          className="group flex cursor-pointer flex-col justify-between rounded-xl border border-stone-200 bg-stone-50/40 p-4 text-left transition hover:border-amber-400 hover:bg-amber-50/40"
                        >
                          <div>
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap items-center gap-1">
                                {lec.isTemplate && (
                                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-extrabold text-amber-950">
                                    {t.curriculum.lectures.templateBadge}
                                  </span>
                                )}
                                {!lec.isTemplate && lec.templateId && (
                                  <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-bold text-sky-900">
                                    {t.curriculum.lectures.customCopyBadge}
                                  </span>
                                )}
                                {lec.classId && classNameById.get(lec.classId) && (
                                  <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800">
                                    🏫 {classNameById.get(lec.classId)}
                                  </span>
                                )}
                                <span className="text-[11px] font-semibold text-stone-500">
                                  {fmt(t.curriculum.lectures.puzzlesCount, {
                                    count: lec.puzzleIds.length,
                                  })}
                                </span>
                              </div>
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                                  lec.published
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-stone-200 text-stone-600'
                                }`}
                              >
                                {lec.published
                                  ? t.curriculum.lectures.publishedBadge
                                  : t.curriculum.lectures.draftBadge}
                              </span>
                            </div>
                            <h4 className="mt-2 text-sm font-bold text-stone-900 group-hover:text-amber-800">
                              {lec.title}
                            </h4>
                            {!lec.isTemplate &&
                              lec.templateId &&
                              templateTitleById.get(lec.templateId) && (
                                <p className="mt-0.5 truncate text-[10px] font-medium text-sky-700">
                                  {fmt(t.curriculum.lectures.fromTemplateLabel, {
                                    title: templateTitleById.get(lec.templateId)!,
                                  })}
                                </p>
                              )}
                            {lec.teacherNotes && (
                              <p className="mt-1 line-clamp-2 text-xs text-stone-600">
                                {lec.teacherNotes}
                              </p>
                            )}
                          </div>

                          <div className="mt-3 flex items-center justify-between text-[11px] text-stone-500">
                            <span>
                              {lec.stage
                                ? t.author.tagging.stages[lec.stage]
                                : ''}
                            </span>
                            <span className="font-semibold text-stone-900">
                              {t.common.open} →
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {/* Lightweight High Dan (4d+) Exchange & Guest Study Banner (Austausch) */}
      <div className="rounded-2xl border border-amber-200 bg-amber-50/50 p-5 sm:flex sm:items-center sm:justify-between sm:gap-4">
        <div>
          <span className="inline-block rounded-full bg-stone-900 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-amber-200">
            {t.curriculum.lectures.highDanBadge}
          </span>
          <h2 className="mt-2 text-base font-bold text-stone-900">
            {t.curriculum.lectures.highDanTitle}
          </h2>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-stone-600">
            {t.curriculum.lectures.highDanDesc}
          </p>
        </div>
        {isStaff && (
          <button
            type="button"
            onClick={() => onJumpToPool('4d+')}
            className="mt-3 shrink-0 cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 sm:mt-0"
          >
            {t.curriculum.lectures.highDanPoolBtn}
          </button>
        )}
      </div>
    </section>
  );
}

/* ============================================================================
 * LECTURE PLAYER (Spark-safe: fetches ONLY lecture.puzzleIds[])
 * ========================================================================== */
function LecturePlayer({
  lecture,
  allLectures,
  classes,
  isStaff,
  isAdmin,
  uid,
  onBack,
  onOpenLectureId,
  onLectureChanged,
  onJumpToPool,
}: {
  lecture: LectureDoc;
  allLectures: LectureDoc[];
  classes: ClassDoc[];
  isStaff: boolean;
  isAdmin: boolean;
  uid: string;
  onBack: () => void;
  onOpenLectureId: (id: string) => void;
  onLectureChanged: () => void;
  onJumpToPool: () => void;
}) {
  const { t } = useI18n();
  const canEditThisLecture = isStaff && (!lecture.isTemplate || isAdmin);
  const origUploadRef = useRef<HTMLInputElement | null>(null);
  const [targetClassId, setTargetClassId] = useState<string>(
    () => classes[0]?.id ?? ''
  );
  const [cloneClassId, setCloneClassId] = useState<string>(
    () => classes.find((c) => c.tier === lecture.level)?.id ?? ''
  );
  const [cloneNotice, setCloneNotice] = useState<string | null>(null);
  const [editingDetails, setEditingDetails] = useState(false);
  const [editTitle, setEditTitle] = useState(lecture.title);
  const [editNotes, setEditNotes] = useState(lecture.teacherNotes);
  const [editIgsUrl, setEditIgsUrl] = useState(lecture.igsHomeworkUrl);
  const [editIgsNote, setEditIgsNote] = useState(lecture.igsHomeworkNote);

  useEffect(() => {
    setEditTitle(lecture.title);
    setEditNotes(lecture.teacherNotes);
    setEditIgsUrl(lecture.igsHomeworkUrl);
    setEditIgsNote(lecture.igsHomeworkNote);
    setEditingDetails(false);
    setCloneNotice(null);
  }, [lecture.id, lecture.title, lecture.teacherNotes, lecture.igsHomeworkUrl, lecture.igsHomeworkNote]);

  const sourceTemplateTitle = useMemo(
    () =>
      lecture.templateId
        ? allLectures.find((l) => l.id === lecture.templateId)?.title ?? null
        : null,
    [allLectures, lecture.templateId]
  );
  const [livePoll, setLivePoll] = useState<LivePollDoc | null>(null);
  const [livePicks, setLivePicks] = useState<LivePickDoc[]>([]);
  const [showPickNames, setShowPickNames] = useState(true);
  const [pushingLive, setPushingLive] = useState(false);

  useEffect(() => {
    if (!targetClassId && classes.length > 0) {
      setTargetClassId(classes[0].id);
    }
  }, [classes, targetClassId]);

  useEffect(() => {
    if (!isStaff || !targetClassId) {
      setLivePoll(null);
      return;
    }
    return subscribeToLivePoll(
      targetClassId,
      (docData) => setLivePoll(docData),
      () => {}
    );
  }, [isStaff, targetClassId]);

  useEffect(() => {
    if (!isStaff || !targetClassId || !livePoll?.pollId || !livePoll.active) {
      setLivePicks([]);
      return;
    }
    return subscribeToLivePicks(
      targetClassId,
      livePoll.pollId,
      (list) => setLivePicks(list),
      () => {}
    );
  }, [isStaff, targetClassId, livePoll?.pollId, livePoll?.active]);
  const [puzzles, setPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [busy, setBusy] = useState(false);

  // Tree-based playback state for current puzzle in the lecture
  const [activePath, setActivePath] = useState<number[]>([]);
  const [freeMoves, setFreeMoves] = useState<GameMove[]>([]);

  // Auto-loaded Original SGF for current puzzle (cached 1 read/game via originalGameService)
  const [origSgf, setOrigSgf] = useState<{
    fileName: string;
    parsed: ParsedSgf;
    mainLine: BoardNode[];
  } | null>(null);
  const [showOrigSgf, setShowOrigSgf] = useState(false);
  const [origStep, setOrigStep] = useState(0);
  const [origUploadFeedback, setOrigUploadFeedback] = useState<string | null>(
    null
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchPuzzlesByIds(lecture.puzzleIds)
      .then((list) => {
        if (cancelled) return;
        setPuzzles(list);
        setCurrentIdx(0);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : 'Failed to load lecture puzzles.'
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [lecture.id, lecture.puzzleIds]);

  const currentPuzzle = puzzles[currentIdx] ?? null;

  const moveTree = useMemo(
    () => (currentPuzzle ? buildUnifiedMoveTree(currentPuzzle) : []),
    [currentPuzzle]
  );

  useEffect(() => {
    setActivePath([]);
    setFreeMoves([]);
    setShowOrigSgf(false);
    setOrigUploadFeedback(null);
  }, [currentPuzzle?.id]);

  // Auto-fetch original SGF whenever a puzzle has sourceGame
  useEffect(() => {
    const sourceGame = currentPuzzle?.sourceGame;
    if (!sourceGame) {
      setOrigSgf(null);
      return;
    }
    let cancelled = false;
    fetchOriginalGame(sourceGame)
      .then((docData) => {
        if (cancelled) return;
        if (!docData?.sgf) {
          setOrigSgf(null);
          return;
        }
        const parsed = parseSgf(docData.sgf);
        const mainLine: BoardNode[] = [];
        let cur: BoardNode | undefined =
          parsed.tree.nodes[parsed.tree.rootNodeId];
        while (cur) {
          mainLine.push(cur);
          const nextId: string | undefined = cur.children[0];
          cur = nextId ? parsed.tree.nodes[nextId] : undefined;
        }
        setOrigSgf({ fileName: docData.fileName, parsed, mainLine });
        const maxStep = Math.max(0, mainLine.length - 1);
        const targetMove = currentPuzzle.moveNumber ?? maxStep;
        setOrigStep(Math.max(0, Math.min(maxStep, targetMove)));
      })
      .catch(() => {
        if (!cancelled) setOrigSgf(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentPuzzle?.sourceGame, currentPuzzle?.moveNumber]);

  const origBoardSnapshot = useMemo(() => {
    if (!origSgf || origSgf.mainLine.length === 0) return null;
    const clamped = Math.max(0, Math.min(origSgf.mainLine.length - 1, origStep));
    const node = origSgf.mainLine[clamped];
    const pos = getNodePosition(origSgf.parsed.tree, node.id, {
    allowResumeAfterPasses: true,
  });
    const stones: BoardStone[] = [];
    for (let y = 0; y < pos.boardSize; y += 1) {
      for (let x = 0; x < pos.boardSize; x += 1) {
        const c = pos.board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }
    const lastMove: BoardPoint | null =
      node.move && node.move.type === 'play'
        ? { x: node.move.x, y: node.move.y }
        : null;
    return {
      boardSize: pos.boardSize,
      stones,
      lastMove,
      step: clamped,
      maxStep: origSgf.mainLine.length - 1,
    };
  }, [origSgf, origStep]);

  const resolvedTree = useMemo(
    () => resolveTreePath(moveTree, activePath),
    [moveTree, activePath]
  );

  const displayedMoves = useMemo(
    () => [...resolvedTree.moves, ...freeMoves],
    [resolvedTree.moves, freeMoves]
  );

  const snapshot = useMemo(() => {
    if (!currentPuzzle) {
      return { stones: [], toPlay: 'B' as const, lastMove: null, error: null };
    }
    return replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      displayedMoves,
      displayedMoves.length
    );
  }, [currentPuzzle, displayedMoves]);

  const nextBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (freeMoves.length > 0) return [];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const markers: BoardBranchMarker[] = [];
    resolvedTree.children.forEach((child, idx) => {
      if (!child.pass && child.x !== undefined && child.y !== undefined) {
        markers.push({
          x: child.x,
          y: child.y,
          label: letters[idx] ?? String(idx + 1),
          outcome: child.outcome,
        });
      }
    });
    return markers;
  }, [resolvedTree.children, freeMoves.length]);

  const rightPoints = useMemo<BoardPoint[]>(
    () =>
      (currentPuzzle?.rightMoves ?? []).flatMap((m) =>
        'type' in m ? [] : [{ x: m.x, y: m.y }]
      ),
    [currentPuzzle]
  );

  const cropBounds = useMemo(() => {
    if (!currentPuzzle || !zoomLocal || currentPuzzle.boardSize <= 9) return null;
    if (currentPuzzle.focusBox) return currentPuzzle.focusBox;
    const pts: BoardPoint[] = [
      ...currentPuzzle.stones.map((s) => ({ x: s.x, y: s.y })),
      ...rightPoints,
    ];
    return computeCropBounds(currentPuzzle.boardSize, pts, 2);
  }, [currentPuzzle, zoomLocal, rightPoints]);

  const displayedWinrate = useMemo(() => {
    if (!currentPuzzle) return null;
    const node = resolvedTree.node;
    if (node && node.blackWinrate !== undefined) {
      return {
        blackWinrate: node.blackWinrate,
        blackScoreLead: node.blackScoreLead,
      };
    }
    const firstRootWithWr = moveTree.find((n) => n.blackWinrate !== undefined);
    const fallbackScore = normalizeBlackScoreLead(
      currentPuzzle.scoreLead,
      currentPuzzle.toPlay
    );
    if (firstRootWithWr?.blackWinrate !== undefined) {
      return {
        blackWinrate: firstRootWithWr.blackWinrate,
        blackScoreLead: firstRootWithWr.blackScoreLead ?? fallbackScore,
      };
    }
    return null;
  }, [currentPuzzle, resolvedTree.node, moveTree]);

  function handleStepBack() {
    if (freeMoves.length > 0) {
      setFreeMoves((prev) => prev.slice(0, -1));
      return;
    }
    if (activePath.length > 0) {
      setActivePath((prev) => prev.slice(0, -1));
    }
  }

  function handleStepForward() {
    if (freeMoves.length > 0 || resolvedTree.children.length === 0) return;
    setActivePath((prev) => [...prev, 0]);
  }

  function handleJumpEnd() {
    if (freeMoves.length > 0) return;
    const nextPath = [...activePath];
    let children = resolvedTree.children;
    let guard = 0;
    while (children.length > 0 && guard < 40) {
      nextPath.push(0);
      children = children[0].children;
      guard += 1;
    }
    setActivePath(nextPath);
  }

  function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    if (!currentPuzzle) return;
    if (button === 'right') {
      handleStepBack();
      return;
    }

    // If clicking a known next branch (A/B/C) on the tree, navigate cleanly into that branch!
    if (freeMoves.length === 0) {
      const childIdx = resolvedTree.children.findIndex(
        (c) => !c.pass && c.x === x && c.y === y
      );
      if (childIdx >= 0) {
        setActivePath((prev) => [...prev, childIdx]);
        return;
      }
    }

    // Otherwise allow live free exploration on the teaching board
    const nextMove: GameMove = { type: 'play', color: snapshot.toPlay, x, y };
    const candidate = [...displayedMoves, nextMove];
    const check = replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      candidate,
      candidate.length
    );
    if (check.error) return;
    setFreeMoves((prev) => [...prev, nextMove]);
  }

  async function handleUploadOriginalSgfInLecture(
    e: ChangeEvent<HTMLInputElement>
  ) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || !uid || !currentPuzzle) return;
    setOrigUploadFeedback(null);
    setBusy(true);
    try {
      const entries: OriginalGameEntry[] = [];
      for (const file of files) {
        const text = (await file.text()).replace(/^\uFEFF/, '');
        if (file.name.toLowerCase().endsWith('.json')) {
          entries.push(...parseOriginalGamesBundle(text));
        } else {
          const parsed = parseSgf(text);
          const baseEntry: OriginalGameEntry = {
            gameKey: toOriginalGameKey(file.name, text),
            fileName: file.name,
            sgf: text,
            boardSize: parsed.metadata.boardSize,
            blackName: parsed.metadata.blackName,
            whiteName: parsed.metadata.whiteName,
            result: parsed.metadata.result,
          };
          entries.push(baseEntry);
          // If uploading a single SGF directly for this puzzle, also link under currentPuzzle.sourceGame
          if (
            files.length === 1 &&
            currentPuzzle.sourceGame &&
            toOriginalGameKey(currentPuzzle.sourceGame) !== baseEntry.gameKey
          ) {
            entries.push({
              ...baseEntry,
              gameKey: toOriginalGameKey(currentPuzzle.sourceGame),
              fileName: currentPuzzle.sourceGame,
            });
          }
        }
      }

      await saveOriginalGamesBatch(entries, uid);

      // Immediately open the matching SGF for the current puzzle
      const targetKey = currentPuzzle.sourceGame
        ? toOriginalGameKey(currentPuzzle.sourceGame)
        : entries[0]?.gameKey;
      const matched =
        entries.find((item) => item.gameKey === targetKey) ??
        (files.length === 1 ? entries[0] : undefined);
      if (matched) {
        const parsed = parseSgf(matched.sgf);
        const mainLine: BoardNode[] = [];
        let cur: BoardNode | undefined =
          parsed.tree.nodes[parsed.tree.rootNodeId];
        while (cur) {
          mainLine.push(cur);
          const nextId: string | undefined = cur.children[0];
          cur = nextId ? parsed.tree.nodes[nextId] : undefined;
        }
        setOrigSgf({ fileName: matched.fileName, parsed, mainLine });
        const maxStep = Math.max(0, mainLine.length - 1);
        setOrigStep(
          Math.max(0, Math.min(maxStep, currentPuzzle.moveNumber ?? maxStep))
        );
        setShowOrigSgf(true);
      }

      setOrigUploadFeedback(
        fmt(t.curriculum.lectures.uploadedOriginalSgfMsg, {
          count: entries.length,
        })
      );
    } catch (err: unknown) {
      setOrigUploadFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to upload original SGF.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  const livePickMarkers = useMemo(
    () => (livePoll?.active ? aggregatePicksByPoint(livePicks) : []),
    [livePoll?.active, livePicks]
  );

  async function handlePushLecturePuzzleToClass() {
    if (!targetClassId || !uid || !currentPuzzle) return;
    setPushingLive(true);
    setOrigUploadFeedback(null);
    try {
      await publishLivePoll({
        classId: targetClassId,
        actorUid: uid,
        title: currentPuzzle.title,
        boardSize: currentPuzzle.boardSize,
        toPlay: snapshot.toPlay,
        objective: currentPuzzle.objective,
        stones: snapshot.stones,
        lastMove: snapshot.lastMove,
        rightPoints: displayedMoves.length === 0 ? rightPoints : [],
        cropBounds,
      });
      setOrigUploadFeedback(t.livePick.pushedMsg);
    } catch (err: unknown) {
      setOrigUploadFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to push live pick.'}`
      );
    } finally {
      setPushingLive(false);
    }
  }

  async function handleReorder(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= lecture.puzzleIds.length) return;
    const nextIds = [...lecture.puzzleIds];
    [nextIds[idx], nextIds[target]] = [nextIds[target], nextIds[idx]];
    setBusy(true);
    try {
      await updateLecture(lecture.id, { puzzleIds: nextIds });
      setCurrentIdx(target);
      onLectureChanged();
    } finally {
      setBusy(false);
    }
  }

  async function handleRemovePuzzle(puzzleId: string) {
    setBusy(true);
    try {
      await removePuzzleFromLecture(lecture.id, puzzleId);
      onLectureChanged();
    } finally {
      setBusy(false);
    }
  }

  async function handleTogglePublish() {
    setBusy(true);
    try {
      await updateLecture(lecture.id, { published: !lecture.published });
      onLectureChanged();
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleTemplate() {
    if (!isAdmin) return;
    setBusy(true);
    try {
      await updateLecture(lecture.id, { isTemplate: !lecture.isTemplate });
      onLectureChanged();
    } finally {
      setBusy(false);
    }
  }

  async function handleCloneForCustomization() {
    if (!uid) return;
    setBusy(true);
    setCloneNotice(null);
    try {
      const targetCls = cloneClassId
        ? classes.find((c) => c.id === cloneClassId) ?? null
        : null;
      const newId = await cloneLectureTemplate({
        template: lecture,
        targetClassId: targetCls?.id ?? null,
        targetClassName: targetCls?.name ?? null,
        actorUid: uid,
        published: true,
      });
      if (targetCls) {
        await assignLectureToClass(targetCls.id, newId);
      }
      onLectureChanged();
      onOpenLectureId(newId);
    } catch (err: unknown) {
      setCloneNotice(
        `Error: ${err instanceof Error ? err.message : 'Failed to clone lecture.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveLectureDetails(e: FormEvent) {
    e.preventDefault();
    if (!canEditThisLecture || !editTitle.trim()) return;
    setBusy(true);
    try {
      await updateLecture(lecture.id, {
        title: editTitle,
        teacherNotes: editNotes,
        igsHomeworkUrl: editIgsUrl,
        igsHomeworkNote: editIgsNote,
      });
      setEditingDetails(false);
      setCloneNotice(t.curriculum.lectures.savedDetailsNotice);
      onLectureChanged();
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteLecture() {
    setBusy(true);
    try {
      await deleteLecture(lecture.id);
      onLectureChanged();
      onBack();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="cursor-pointer text-xs font-semibold text-stone-600 hover:text-stone-900"
        >
          {t.curriculum.lectures.backToList}
        </button>

        {isStaff && (
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleToggleTemplate()}
                className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold ${
                  lecture.isTemplate
                    ? 'border border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100'
                    : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                {lecture.isTemplate
                  ? t.curriculum.lectures.toggleTemplateOffBtn
                  : t.curriculum.lectures.toggleTemplateOnBtn}
              </button>
            )}
            {canEditThisLecture && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setEditingDetails((v) => !v)}
                  className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {editingDetails
                    ? t.common.cancel
                    : t.curriculum.lectures.editDetailsBtn}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTogglePublish()}
                  className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {lecture.published
                    ? t.curriculum.lectures.unpublishBtn
                    : t.curriculum.lectures.publishBtn}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDeleteLecture()}
                  className="cursor-pointer rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50"
                >
                  {t.common.delete}
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {cloneNotice && (
        <div
          className={`rounded-xl border px-4 py-2 text-xs ${
            cloneNotice.startsWith('Error:')
              ? 'border-red-200 bg-red-50 text-red-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {cloneNotice}
        </div>
      )}

      {/* Master Syllabus Protection & 1-Click Clone-to-Customize Bar */}
      {isStaff && lecture.isTemplate && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-amber-300 bg-amber-50/80 px-4 py-3 text-xs">
          <div className="max-w-xl">
            <span className="inline-block rounded-full bg-amber-600 px-2.5 py-0.5 text-[11px] font-bold text-white">
              {t.curriculum.lectures.templateBadge}
            </span>
            <p className="mt-1 text-amber-950">
              {t.curriculum.lectures.templateProtectedHint}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {classes.length > 0 && (
              <select
                value={cloneClassId}
                onChange={(e) => setCloneClassId(e.target.value)}
                className="rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-800"
              >
                <option value="">
                  {t.curriculum.lectures.cloneTargetClassNone}
                </option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    🏫 {c.name} ({t.common.puzzleLevels[c.tier]})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCloneForCustomization()}
              className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-stone-800 disabled:opacity-50"
            >
              {cloneClassId
                ? t.curriculum.lectures.cloneAndAssignBtn
                : t.curriculum.lectures.cloneBtn}
            </button>
          </div>
        </div>
      )}

      {/* Inline Lecture Details Editor (Notes, Title, IGS Homework) */}
      {editingDetails && canEditThisLecture && (
        <form
          onSubmit={handleSaveLectureDetails}
          className="space-y-3 rounded-2xl border border-stone-200 bg-white p-5 text-xs shadow-xs"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="block font-semibold text-stone-700">
                {t.curriculum.lectures.titleLabel}
              </label>
              <input
                type="text"
                required
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-1.5 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700">
                {t.curriculum.lectures.igsUrlLabel}
              </label>
              <input
                type="url"
                value={editIgsUrl}
                onChange={(e) => setEditIgsUrl(e.target.value)}
                placeholder="https://internetgoschool.com/..."
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-1.5 text-xs"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700">
                {t.curriculum.lectures.igsNoteLabel}
              </label>
              <input
                type="text"
                value={editIgsNote}
                onChange={(e) => setEditIgsNote(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-1.5 text-xs"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block font-semibold text-stone-700">
                {t.curriculum.lectures.notesLabel}
              </label>
              <textarea
                rows={3}
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-1.5 text-xs"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingDetails(false)}
              className="cursor-pointer rounded-lg border border-stone-300 px-3 py-1.5 font-semibold text-stone-700 hover:bg-stone-100"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="cursor-pointer rounded-lg bg-emerald-600 px-4 py-1.5 font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {t.curriculum.lectures.saveDetailsBtn}
            </button>
          </div>
        </form>
      )}

      {/* Lecture Header */}
      <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              {lecture.isTemplate && (
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-extrabold text-amber-950">
                  {t.curriculum.lectures.templateBadge}
                </span>
              )}
              {!lecture.isTemplate && sourceTemplateTitle && (
                <span className="rounded-full bg-sky-100 px-2.5 py-0.5 text-xs font-bold text-sky-900">
                  {fmt(t.curriculum.lectures.fromTemplateLabel, {
                    title: sourceTemplateTitle,
                  })}
                </span>
              )}
              <span className="rounded bg-indigo-100 px-2 py-0.5 text-xs font-bold text-indigo-900">
                {t.common.puzzleLevels[lecture.level]}
              </span>
              <span className="rounded bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-700">
                {lecture.moduleName}
              </span>
              {lecture.stage && (
                <span className="rounded bg-stone-900 px-2 py-0.5 text-xs font-semibold text-white">
                  {t.author.tagging.stages[lecture.stage]}
                </span>
              )}
            </div>
            <h1 className="mt-2 text-xl font-bold text-stone-900">
              {lecture.title}
            </h1>
          </div>

          {lecture.igsHomeworkUrl && (
            <a
              href={lecture.igsHomeworkUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700"
            >
              {t.curriculum.lectures.openIgsLink}
            </a>
          )}
        </div>

        {(lecture.teacherNotes || lecture.igsHomeworkNote) && (
          <div className="mt-4 grid gap-3 border-t border-stone-100 pt-3 sm:grid-cols-2 text-xs">
            {lecture.teacherNotes && (
              <div className="rounded-lg bg-stone-50 p-3">
                <p className="font-semibold text-stone-700">
                  {t.curriculum.lectures.teacherNotesHeading}
                </p>
                <p className="mt-1 text-stone-600">{lecture.teacherNotes}</p>
              </div>
            )}
            {lecture.igsHomeworkNote && (
              <div className="rounded-lg bg-amber-50/70 p-3">
                <p className="font-semibold text-amber-900">
                  {t.classPage.igsTitle}
                </p>
                <p className="mt-1 text-stone-700">{lecture.igsHomeworkNote}</p>
              </div>
            )}
          </div>
        )}

        {/* Featured Pro/Teacher Games attached to this Lecture (lightweight pointers only — 0 SGF bytes here!) */}
        {lecture.featuredGames.length > 0 && (
          <div className="mt-4 border-t border-stone-100 pt-3">
            <p className="text-xs font-bold text-indigo-900">
              🏆{' '}
              {fmt(t.sgfLibrary.featuredGamesHeading, {
                count: lecture.featuredGames.length,
              })}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {lecture.featuredGames.map((fg) => (
                <div
                  key={fg.gameKey}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1 text-xs font-semibold text-indigo-950"
                >
                  <span>{fg.category === 'pro' ? '🏆' : '👨‍🏫'}</span>
                  <span>{fg.title}</span>
                  {fg.eventName && (
                    <span className="text-[11px] font-normal text-indigo-700">
                      · {fg.eventName}
                    </span>
                  )}
                  {fg.result && (
                    <span className="rounded bg-white/80 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                      {fg.result}
                    </span>
                  )}
                  {canEditThisLecture && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await removeFeaturedGameFromLecture(
                            lecture,
                            fg.gameKey
                          );
                          onLectureChanged();
                        } finally {
                          setBusy(false);
                        }
                      }}
                      title={t.common.close}
                      className="ml-0.5 cursor-pointer text-[11px] text-indigo-400 hover:text-rose-600"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {loading ? (
        <div className="rounded-xl border border-stone-200 bg-white py-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : error ? (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-xs text-red-900">
          {error}
        </div>
      ) : puzzles.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
          <p className="text-sm text-stone-600">
            {t.curriculum.lectures.emptyLecturePuzzles}
          </p>
          {isStaff && (
            <button
              type="button"
              onClick={onJumpToPool}
              className="mt-3 cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800"
            >
              {t.curriculum.lectures.goToPoolToAdd}
            </button>
          )}
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
          {/* Lecture Puzzle List */}
          <aside className="rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
            <p className="pb-2 text-xs font-bold text-stone-700">
              {fmt(t.curriculum.lectures.puzzleProgress, {
                current: currentIdx + 1,
                total: puzzles.length,
              })}
            </p>
            <ul className="space-y-1">
              {puzzles.map((p, idx) => (
                <li
                  key={p.id}
                  className={`rounded-lg border p-2 ${
                    idx === currentIdx
                      ? 'border-amber-500 bg-amber-50'
                      : 'border-transparent hover:bg-stone-50'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setCurrentIdx(idx)}
                    className="w-full cursor-pointer text-left"
                  >
                    <p className="truncate text-xs font-semibold text-stone-900">
                      {idx + 1}. {p.title}
                    </p>
                    <p className="truncate text-[11px] text-stone-500">
                      {p.objective}
                    </p>
                  </button>
                  {canEditThisLecture && (
                    <div className="mt-1.5 flex items-center gap-1 text-[10px]">
                      <button
                        type="button"
                        disabled={busy || idx === 0}
                        onClick={() => void handleReorder(idx, -1)}
                        className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 text-stone-600 hover:bg-white disabled:opacity-30"
                      >
                        {t.curriculum.lectures.moveUp}
                      </button>
                      <button
                        type="button"
                        disabled={busy || idx === puzzles.length - 1}
                        onClick={() => void handleReorder(idx, 1)}
                        className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 text-stone-600 hover:bg-white disabled:opacity-30"
                      >
                        {t.curriculum.lectures.moveDown}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRemovePuzzle(p.id)}
                        className="ml-auto cursor-pointer text-red-600 hover:underline"
                      >
                        {t.common.remove}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </aside>

          {/* Interactive Teaching Board Stage */}
          {currentPuzzle && (
            <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                <div>
                  <h2 className="text-base font-bold text-stone-900">
                    {currentIdx + 1}. {currentPuzzle.title}
                  </h2>
                  {((currentPuzzle.playerTags &&
                    currentPuzzle.playerTags.length > 0) ||
                    currentPuzzle.gameEvent ||
                    currentPuzzle.gameDate) && (
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                      {(currentPuzzle.playerTags ?? []).map((player) => (
                        <span
                          key={player}
                          className="rounded-full bg-purple-100 px-2 py-0.5 font-bold text-purple-900"
                        >
                          👤 {player}
                        </span>
                      ))}
                      {currentPuzzle.gameEvent && (
                        <span className="font-semibold text-stone-700">
                          🏆 {currentPuzzle.gameEvent}
                        </span>
                      )}
                      {currentPuzzle.gameDate && (
                        <span className="font-mono text-stone-500">
                          📅 {currentPuzzle.gameDate}
                        </span>
                      )}
                    </div>
                  )}
                  <p className="text-xs text-stone-600">
                    {currentPuzzle.objective}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {isStaff && classes.length > 0 && (
                    <div className="flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50/70 px-1.5 py-0.5">
                      <select
                        aria-label={t.livePick.pushSelectClass}
                        value={targetClassId}
                        onChange={(e) => setTargetClassId(e.target.value)}
                        className="rounded border border-emerald-200 bg-white px-1.5 py-0.5 text-[11px]"
                      >
                        {classes.map((cls) => (
                          <option key={cls.id} value={cls.id}>
                            {cls.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={pushingLive || !targetClassId}
                        onClick={() => void handlePushLecturePuzzleToClass()}
                        className="cursor-pointer rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                      >
                        {t.livePick.pushToClassBtn}
                      </button>
                    </div>
                  )}
                  <input
                    ref={origUploadRef}
                    type="file"
                    accept=".sgf,.json,application/json"
                    multiple
                    onChange={(e) => void handleUploadOriginalSgfInLecture(e)}
                    className="hidden"
                  />
                  {origSgf ? (
                    <button
                      type="button"
                      onClick={() => setShowOrigSgf((s) => !s)}
                      className={`cursor-pointer rounded px-2.5 py-1 text-xs font-bold transition ${
                        showOrigSgf
                          ? 'bg-amber-600 text-white'
                          : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                      }`}
                    >
                      {showOrigSgf
                        ? t.curriculum.lectures.hideOriginalSgfBtn
                        : fmt(t.curriculum.lectures.showOriginalSgfBtn, {
                            num: currentPuzzle.moveNumber ?? origStep,
                          })}
                    </button>
                  ) : (
                    isStaff && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => origUploadRef.current?.click()}
                        className="cursor-pointer rounded border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                      >
                        {t.curriculum.lectures.uploadOriginalSgfBtn}
                      </button>
                    )
                  )}
                  {currentPuzzle.boardSize > 9 && (
                    <button
                      type="button"
                      onClick={() => setZoomLocal((z) => !z)}
                      className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                    >
                      {zoomLocal
                        ? t.author.tagging.studio.zoomFull
                        : t.author.tagging.studio.zoomLocal}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={currentIdx === 0}
                    onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                    className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                  >
                    {t.curriculum.lectures.prevPuzzle}
                  </button>
                  <button
                    type="button"
                    disabled={currentIdx >= puzzles.length - 1}
                    onClick={() =>
                      setCurrentIdx((i) => Math.min(puzzles.length - 1, i + 1))
                    }
                    className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                  >
                    {t.curriculum.lectures.nextPuzzle}
                  </button>
                </div>
              </div>

              {origUploadFeedback && (
                <div
                  className={`mb-3 rounded-lg border px-3 py-1.5 text-xs ${
                    origUploadFeedback.startsWith('Error:')
                      ? 'border-red-200 bg-red-50 text-red-900'
                      : 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  }`}
                >
                  {origUploadFeedback}
                </div>
              )}

              {displayedWinrate && (
                <div className="mb-3 rounded-lg border border-stone-200 bg-stone-50 px-3 py-1.5">
                  <div className="flex items-center justify-between text-[11px] font-semibold">
                    <span>
                      {fmt(t.author.tagging.studio.winrateBlack, {
                        pct: displayedWinrate.blackWinrate.toFixed(1),
                      })}
                    </span>
                    {displayedWinrate.blackScoreLead !== undefined && (
                      <span className="font-mono text-[10px] text-stone-600">
                        {displayedWinrate.blackScoreLead >= 0
                          ? fmt(t.author.tagging.studio.scoreBlackLead, {
                              pts: displayedWinrate.blackScoreLead.toFixed(1),
                            })
                          : fmt(t.author.tagging.studio.scoreWhiteLead, {
                              pts: Math.abs(
                                displayedWinrate.blackScoreLead
                              ).toFixed(1),
                            })}
                      </span>
                    )}
                    <span>
                      {fmt(t.author.tagging.studio.winrateWhite, {
                        pct: (100 - displayedWinrate.blackWinrate).toFixed(1),
                      })}
                    </span>
                  </div>
                  <div className="mt-1 flex h-2 overflow-hidden rounded-full border border-stone-300 bg-white">
                    <div
                      className="h-full bg-stone-900 transition-all"
                      style={{ width: `${displayedWinrate.blackWinrate}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Clean 2-Column Teaching Stage: Go Board (left) + Interactive Move Tree (right) */}
              <div className="grid gap-4 xl:grid-cols-[minmax(0,480px)_minmax(0,1fr)]">
                <div>
                  <AuthorGoBoard
                    boardSize={currentPuzzle.boardSize}
                    stones={snapshot.stones}
                    lastMove={snapshot.lastMove}
                    branchMarkers={nextBranchMarkers}
                    studentPicks={livePickMarkers}
                    showPickNames={showPickNames}
                    cropBounds={cropBounds}
                    interactive
                    activeTool="play"
                    playColor={snapshot.toPlay}
                    onPointAction={handleBoardClick}
                  />

                  {/* Playback controls */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={displayedMoves.length === 0}
                        onClick={() => {
                          setActivePath([]);
                          setFreeMoves([]);
                        }}
                        className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 font-mono text-xs hover:bg-stone-100 disabled:opacity-40"
                      >
                        |&lt;
                      </button>
                      <button
                        type="button"
                        disabled={displayedMoves.length === 0}
                        onClick={handleStepBack}
                        className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-40"
                      >
                        &lt;
                      </button>
                      <button
                        type="button"
                        disabled={
                          freeMoves.length > 0 ||
                          resolvedTree.children.length === 0
                        }
                        onClick={handleStepForward}
                        className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-40"
                      >
                        &gt;
                      </button>
                      <button
                        type="button"
                        disabled={
                          freeMoves.length > 0 ||
                          resolvedTree.children.length === 0
                        }
                        onClick={handleJumpEnd}
                        className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 font-mono text-xs hover:bg-stone-100 disabled:opacity-40"
                      >
                        &gt;|
                      </button>
                    </div>

                    <div className="flex items-center gap-2 text-xs">
                      {freeMoves.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setFreeMoves([])}
                          className="cursor-pointer rounded bg-amber-100 px-2 py-0.5 font-semibold text-amber-900 hover:bg-amber-200"
                        >
                          {t.author.tagging.studio.resetVariation}
                        </button>
                      )}
                      <span className="font-mono text-stone-600">
                        #{displayedMoves.length}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Right: Live Picks (if active) + Clean Horizontal Interactive Move Tree + Explanation */}
                <div className="min-w-0 space-y-3">
                  {isStaff && livePoll?.active && targetClassId && (
                    <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-extrabold text-emerald-950">
                          🎯{' '}
                          {fmt(t.livePick.picksHeading, {
                            count: livePicks.length,
                          })}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setShowPickNames((s) => !s)}
                            className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-stone-700"
                          >
                            {showPickNames
                              ? t.livePick.showNamesBtn
                              : t.livePick.hideNamesBtn}
                          </button>
                          {!livePoll.revealToStudents ? (
                            <button
                              type="button"
                              onClick={() =>
                                void setLivePollReveal(targetClassId, true)
                              }
                              className="cursor-pointer rounded bg-indigo-700 px-2 py-0.5 text-[10px] font-bold text-white"
                            >
                              {t.livePick.revealBtn}
                            </button>
                          ) : (
                            <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                              {t.livePick.revealedBadge}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => void closeLivePoll(targetClassId)}
                            className="cursor-pointer rounded border border-red-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-red-700"
                          >
                            {t.livePick.closePollBtn}
                          </button>
                        </div>
                      </div>
                      {livePicks.length === 0 ? (
                        <p className="text-[11px] text-emerald-900/70">
                          {t.livePick.noPicksYet}
                        </p>
                      ) : (
                        <ul className="max-h-32 divide-y divide-emerald-100 overflow-y-auto rounded-lg bg-white px-2.5">
                          {livePicks.map((p) => (
                            <li
                              key={p.studentUid}
                              className="flex items-center justify-between gap-2 py-1"
                            >
                              <span className="truncate font-semibold text-stone-900">
                                {showPickNames ? p.displayName : 'Student'}
                              </span>
                              <span className="flex items-center gap-1 font-mono text-[11px] font-bold">
                                <span>{p.gtp}</span>
                                {p.isCorrect === true && (
                                  <span className="text-emerald-700">✓</span>
                                )}
                                {p.isCorrect === false && (
                                  <span className="text-rose-700">✕</span>
                                )}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <VariationTreeGraph
                    roots={moveTree}
                    boardSize={currentPuzzle.boardSize}
                    activePath={activePath}
                    onSelectPath={(path) => {
                      setActivePath(path);
                      setFreeMoves([]);
                    }}
                  />

                  {(currentPuzzle.explanation || currentPuzzle.aiSummary) && (
                    <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50/70 p-3 text-xs text-stone-700">
                      {currentPuzzle.explanation && (
                        <p className="leading-relaxed">
                          {currentPuzzle.explanation}
                        </p>
                      )}
                      {currentPuzzle.aiSummary && (
                        <p className="text-stone-500">
                          {currentPuzzle.aiSummary}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Auto-loaded Original Game SGF Reference Panel */}
                  {showOrigSgf && origSgf && origBoardSnapshot && (
                    <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/40 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                        <span className="font-bold text-stone-900">
                          📖 ● {origSgf.parsed.metadata.blackName || 'B'} vs ○{' '}
                          {origSgf.parsed.metadata.whiteName || 'W'}
                          {origSgf.parsed.metadata.result
                            ? ` · ${origSgf.parsed.metadata.result}`
                            : ''}
                        </span>
                        <span className="font-mono text-[11px] text-stone-600">
                          #{origBoardSnapshot.step} / {origBoardSnapshot.maxStep}
                        </span>
                      </div>
                      <div className="mx-auto max-w-[360px]">
                        <AuthorGoBoard
                          boardSize={origBoardSnapshot.boardSize}
                          stones={origBoardSnapshot.stones}
                          lastMove={origBoardSnapshot.lastMove}
                          ariaLabel={origSgf.fileName}
                        />
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={origBoardSnapshot.maxStep}
                        value={origBoardSnapshot.step}
                        onChange={(e) => setOrigStep(Number(e.target.value))}
                        className="h-1.5 w-full cursor-pointer accent-stone-900"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setOrigStep(0)}
                            className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 font-mono text-[11px]"
                          >
                            |&lt;
                          </button>
                          <button
                            type="button"
                            onClick={() => setOrigStep((s) => Math.max(0, s - 5))}
                            className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 font-mono text-[11px]"
                          >
                            -5
                          </button>
                          <button
                            type="button"
                            onClick={() => setOrigStep((s) => Math.max(0, s - 1))}
                            className="cursor-pointer rounded border border-stone-300 bg-white px-2.5 py-0.5 font-mono text-[11px] font-bold"
                          >
                            &lt;
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setOrigStep((s) =>
                                Math.min(origBoardSnapshot.maxStep, s + 1)
                              )
                            }
                            className="cursor-pointer rounded border border-stone-300 bg-white px-2.5 py-0.5 font-mono text-[11px] font-bold"
                          >
                            &gt;
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setOrigStep((s) =>
                                Math.min(origBoardSnapshot.maxStep, s + 5)
                              )
                            }
                            className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 font-mono text-[11px]"
                          >
                            +5
                          </button>
                        </div>
                        {currentPuzzle.moveNumber !== undefined && (
                          <button
                            type="button"
                            onClick={() =>
                              setOrigStep(
                                Math.min(
                                  origBoardSnapshot.maxStep,
                                  currentPuzzle.moveNumber!
                                )
                              )
                            }
                            className="cursor-pointer rounded bg-amber-200 px-2 py-0.5 text-[11px] font-semibold text-amber-950"
                          >
                            #{currentPuzzle.moveNumber}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/* ============================================================================
 * TAB 2: PROBLEM POOL (Spark-safe on-demand query + 1-click Add to Lecture)
 * ========================================================================== */
export function ProblemPoolView({
  kind,
  uid,
  lectures,
  classes,
  initialLevelFilter,
  initialSearch,
  onRefreshLectures,
}: {
  kind: PuzzleKind;
  uid: string;
  lectures: LectureDoc[];
  classes: ClassDoc[];
  initialLevelFilter: 'all' | PuzzleLevel;
  initialSearch?: string;
  onRefreshLectures: () => void;
}) {
  const { t, locale } = useI18n();
  const isStudy = kind === 'study';
  const studyInputRef = useRef<HTMLInputElement | null>(null);
  const varInputRef = useRef<HTMLInputElement | null>(null);
  const [reviewingVariations, setReviewingVariations] = useState<
    AuthorDraftPuzzle[] | null
  >(null);
  const [pool, setPool] = useState<PoolPuzzleDoc[]>([]);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [levelFilter, setLevelFilter] = useState<'all' | PuzzleLevel>(
    initialLevelFilter
  );

  useEffect(() => {
    setLevelFilter(initialLevelFilter);
  }, [initialLevelFilter]);
  const [sectionTab, setSectionTab] = useState<PoolSection>('real_game');
  const [activeBookId, setActiveBookId] = useState<string | null>(null);
  const [bookBatchLevel, setBookBatchLevel] = useState<PuzzleLevel>('1d-3d');
  const [volumePlan, setVolumePlan] = useState<{
    bookId: string;
    volumes: BookVolume[];
    withoutVolume: number;
  } | null>(null);
  const [batchLevelingBook, setBatchLevelingBook] = useState(false);
  const [poolPage, setPoolPage] = useState(1);
  const POOL_PAGE_SIZE = 48;
  const [sourceFilter, setSourceFilter] = useState<'all' | PuzzleSourceCategory>('all');
  const [playerFilter, setPlayerFilter] = useState<string>('all');
  const [assignmentFilter, setAssignmentFilter] = useState<string>('all');
  const [stageFilter, setStageFilter] = useState<'all' | PuzzleStage>('all');
  const [unitFilter, setUnitFilter] = useState<string>('all');
  const [topicFilter, setTopicFilter] = useState<string>('all');
  const [highlightFilter, setHighlightFilter] = useState<'all' | AiHighlight>(
    'all'
  );
  const [search, setSearch] = useState(initialSearch ?? '');
  useEffect(() => {
    if (initialSearch) setSearch(initialSearch);
  }, [initialSearch]);
  const [selectedLectureByPuzzle, setSelectedLectureByPuzzle] = useState<
    Record<string, string>
  >({});
  const [selectedPoolIds, setSelectedPoolIds] = useState<Set<string>>(
    () => new Set()
  );
  const [batchTargetLectureId, setBatchTargetLectureId] = useState('');
  const [batchAdding, setBatchAdding] = useState(false);
  const [previewPuzzle, setPreviewPuzzle] = useState<PoolPuzzleDoc | null>(null);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [unsavedLine, setUnsavedLine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [homeHubConfig, setHomeHubConfig] = useState<HomeHubConfigDoc>(
    DEFAULT_HOME_HUB_CONFIG
  );

  useEffect(() => {
    if (isStudy) return;
    return subscribeToHomeHubConfig(setHomeHubConfig);
  }, [isStudy]);

  async function handleToggleDailyPuzzle(puzzle: PoolPuzzleDoc) {
    if (!uid) return;
    setBusy(true);
    setFeedback(null);
    try {
      const exists = homeHubConfig.dailyPuzzleIds.includes(puzzle.id);
      const nextIds = exists
        ? homeHubConfig.dailyPuzzleIds.filter((id) => id !== puzzle.id)
        : [puzzle.id, ...homeHubConfig.dailyPuzzleIds];
      await saveHomeHubConfig(
        {
          dailyPuzzleIds: nextIds,
          ...(exists && homeHubConfig.pinnedPuzzleId === puzzle.id
            ? { pinnedPuzzleId: null }
            : {}),
        },
        uid
      );
      setFeedback(
        fmt(
          exists
            ? t.curriculum.pool.dailyRemovedMsg
            : t.curriculum.pool.dailyAddedMsg,
          { puzzle: puzzle.title }
        )
      );
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to update Daily Puzzle.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  // Inline tag editor state for the currently opened previewPuzzle
  const [tagLevels, setTagLevels] = useState<PuzzleLevel[]>([]);
  const [tagStage, setTagStage] = useState<PuzzleStage | ''>('');
  const [tagTopics, setTagTopics] = useState<string[]>([]);
  const [tagCustomTopic, setTagCustomTopic] = useState('');
  const [tagHighlights, setTagHighlights] = useState<AiHighlight[]>([]);
  const [tagSource, setTagSource] = useState<PuzzleSourceCategory | ''>('');
  const [tagPoolSection, setTagPoolSection] = useState<PoolSection>('real_game');
  const [tagPlayersText, setTagPlayersText] = useState('');
  const [tagEvent, setTagEvent] = useState('');
  const [tagDate, setTagDate] = useState('');
  const [tagObjective, setTagObjective] = useState('');
  const [tagExplanation, setTagExplanation] = useState('');
  const [savingTags, setSavingTags] = useState(false);

  function loadTagFields(puzzle: PoolPuzzleDoc) {
    const f = tagFieldsOf(puzzle);
    setTagLevels(f.levels);
    setTagStage(f.stage);
    setTagTopics(f.topics);
    setTagCustomTopic('');
    setTagHighlights(f.highlights);
    setTagSource(f.source);
    setTagPoolSection(f.poolSection);
    setTagPlayersText(f.players);
    setTagEvent(f.event);
    setTagDate(f.date);
    setTagObjective(f.objective);
    setTagExplanation(f.explanation);
  }

  // Only when another puzzle is opened: saving answers must not discard tags being edited.
  useEffect(() => {
    if (previewPuzzle) loadTagFields(previewPuzzle);
  }, [previewPuzzle?.id]);

  const unsavedTags =
    previewPuzzle !== null &&
    (tagCustomTopic.trim() !== '' ||
      JSON.stringify(tagFieldsOf(previewPuzzle)) !==
        JSON.stringify({
          levels: tagLevels,
          stage: tagStage,
          topics: tagTopics,
          highlights: tagHighlights,
          source: tagSource,
          poolSection: tagPoolSection,
          players: tagPlayersText,
          event: tagEvent,
          date: tagDate,
          objective: tagObjective,
          explanation: tagExplanation,
        }));

  async function handleSavePreviewTags() {
    if (!previewPuzzle || !uid) return;
    setSavingTags(true);
    setFeedback(null);
    setError(null);
    try {
      const players = tagPlayersText
        .split(/[,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const primaryLevel = tagLevels[0];
      const updated: PoolPuzzleDoc = {
        ...previewPuzzle,
        level: primaryLevel,
        levels: tagLevels.length > 0 ? tagLevels : undefined,
        stage: tagStage || undefined,
        topic: tagTopics.length > 0 ? tagTopics : undefined,
        aiHighlight: tagHighlights.length > 0 ? tagHighlights : undefined,
        sourceCategory: tagSource || undefined,
        poolSection: tagPoolSection,
        playerTags: players.length > 0 ? players : undefined,
        gameEvent: tagEvent.trim() || undefined,
        gameDate: tagDate.trim() || undefined,
        objective: tagObjective.trim(),
        explanation: tagExplanation.trim() || undefined,
      };
      const saved = await updatePoolTags(previewPuzzle, updated, uid);
      setPool((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
      // The open editor keeps the answers it shows: if they were changed elsewhere, saving them
      // must notice that instead of taking the new ones for its own starting point.
      const { moves, rightMoves, wrongMoves, otherMoves } = previewPuzzle;
      setPreviewPuzzle({ ...saved, moves, rightMoves, wrongMoves, otherMoves });
      loadTagFields(saved);
      setFeedback(
        fmt(t.curriculum.pool.tagsSavedMsg, { puzzle: updated.title })
      );
    } catch (err: unknown) {
      setError(describePoolSaveError(err, locale));
      // So that opening the problem again shows what is stored now.
      if (err instanceof PoolConflictError) await refreshInList(previewPuzzle.id).catch(() => {});
    } finally {
      setSavingTags(false);
    }
  }

  /** Reads one problem again and updates the list. Null when it no longer exists. */
  async function refreshInList(puzzleId: string): Promise<PoolPuzzleDoc | null> {
    const [newest = null] = await fetchPuzzlesByIds([puzzleId]);
    setPool((prev) =>
      prev.flatMap((item) => (item.id !== puzzleId ? [item] : newest ? [newest] : []))
    );
    return newest;
  }

  /** Writes the edited answers to the pool; the list and the open preview follow at once. */
  async function handleSavePreviewAnswers(roots: VariationMoveNode[]): Promise<AnswerSaveResult> {
    if (!previewPuzzle || !uid) return 'failed';
    setSavingTags(true);
    setFeedback(null);
    setError(null);
    try {
      const saved = await updatePoolAnswers(previewPuzzle, withEditedTree(previewPuzzle, roots), uid);
      const { id, moves, rightMoves, wrongMoves, otherMoves } = saved;
      setPool((prev) => prev.map((item) => (item.id === id ? saved : item)));
      // Likewise the tags stay as shown, so that later only really edited ones are written.
      setPreviewPuzzle((cur) =>
        cur?.id === id ? { ...cur, moves, rightMoves, wrongMoves, otherMoves } : cur
      );
      return 'saved';
    } catch (err: unknown) {
      if (err instanceof PoolConflictError && err.reason === 'changed') return 'conflict';
      if (err instanceof PoolConflictError && err.reason === 'replaced') return 'replaced';
      setError(describePoolSaveError(err, locale));
      return 'failed';
    } finally {
      setSavingTags(false);
    }
  }

  async function handleReloadPreview(): Promise<PoolPuzzleDoc | null> {
    if (!previewPuzzle) return null;
    setSavingTags(true);
    try {
      const newest = await refreshInList(previewPuzzle.id);
      if (!newest) throw new PoolConflictError('deleted');
      if (positionKey(newest) !== positionKey(previewPuzzle)) {
        // Another problem by now: nothing shown or typed for the old one may reach it.
        setPreviewPuzzle(newest);
        loadTagFields(newest);
        setUnsavedLine(false);
        return newest;
      }
      const { id, moves, rightMoves, wrongMoves, otherMoves } = newest;
      setPreviewPuzzle((cur) =>
        cur?.id === id ? { ...cur, moves, rightMoves, wrongMoves, otherMoves } : cur
      );
      return newest;
    } catch (err: unknown) {
      setError(describePoolSaveError(err, locale));
      return null;
    } finally {
      setSavingTags(false);
    }
  }

  // Imports and saves reload the pool when they finish; by then the filters may have changed, so
  // every load uses the current ones, and only the newest load may show its result.
  const poolFiltersRef = useRef({ kind, levelFilter, stageFilter });
  poolFiltersRef.current = { kind, levelFilter, stageFilter };
  const [beginPoolLoad] = useState(() => latestRequest());
  const fetchPool = useCallback(async () => {
    const isNewest = beginPoolLoad();
    const filters = poolFiltersRef.current;
    setLoading(true);
    setError(null);
    try {
      const items = await queryProblemPool({
        kind: filters.kind,
        level: filters.levelFilter === 'all' ? undefined : filters.levelFilter,
        stage: filters.stageFilter === 'all' ? undefined : filters.stageFilter,
        maxResults: 3000,
      });
      if (isNewest()) setPool(items);
    } catch (err: unknown) {
      if (!isNewest()) return;
      setError(
        err instanceof Error ? err.message : 'Failed to query Problem Pool.'
      );
    } finally {
      if (isNewest()) setLoading(false);
    }
  }, [beginPoolLoad, kind, levelFilter, stageFilter]);

  async function handleImportStudiesJson(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !uid) return;
    setImporting(true);
    setFeedback(null);
    setError(null);
    try {
      const rawText = (await file.text()).replace(/^\uFEFF/, '');
      const { puzzles, invalid } = readPuzzleList(rawText);
      const tagged: AuthorDraftPuzzle[] = puzzles.map((item) => ({
        ...item,
        kind: 'study',
        status: 'ready',
      }));
      const saved = await saveBatchToPool(tagged, uid);
      setFeedback(fmt(t.curriculum.studies.importedMsg, { count: saved }) + invalidNote(invalid, locale));
      await fetchPool();
    } catch (err: unknown) {
      setError(knownIssueText(err, locale) ?? describePoolSaveError(err, locale));
    } finally {
      setImporting(false);
    }
  }

  async function handleSelectVariationsFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setFeedback(null);
    setError(null);
    try {
      const rawText = (await file.text()).replace(/^\uFEFF/, '');

      // 1) Support direct import of Fun with Tsumego JSON (`*_tsumego.json`) OR Academy collection JSON (`*_progress.json` / `*_solved.json`)!
      const bookImport = parseSolvedJsonForPoolImport(rawText, file.name, locale);
      if (bookImport) {
        if (!uid) {
          throw new Error(
            locale === 'zh' ? '请先登录后再导入题库。' : 'Please sign in first.'
          );
        }
        if (bookImport.drafts.length === 0) {
          throw new Error(
            locale === 'zh'
              ? `文件共 ${bookImport.totalInFile} 题，但没有一题有正解可导入。`
              : locale === 'de'
                ? `Die Datei enthält ${bookImport.totalInFile} Aufgabe(n), aber keine mit einer richtigen Antwort.`
                : `The file has ${bookImport.totalInFile} problem(s), none with a correct answer.`
          );
        }
        const left: string[] = [];
        if (bookImport.skippedUnsolved > 0) {
          left.push(
            locale === 'zh'
              ? `${bookImport.skippedUnsolved} 题还没有答案`
              : locale === 'de'
                ? `${bookImport.skippedUnsolved} ohne Antwort`
                : `${bookImport.skippedUnsolved} without an answer`
          );
        }
        if (bookImport.skippedNoRight > 0) {
          left.push(
            locale === 'zh'
              ? `${bookImport.skippedNoRight} 题没有正解`
              : locale === 'de'
                ? `${bookImport.skippedNoRight} ohne richtige Antwort`
                : `${bookImport.skippedNoRight} without a correct answer`
          );
        }
        if (bookImport.invalid.length > 0) {
          left.push(
            locale === 'zh'
              ? `${bookImport.invalid.length} 题数据损坏或编号重复`
              : locale === 'de'
                ? `${bookImport.invalid.length} beschädigt oder doppelt`
                : `${bookImport.invalid.length} damaged or duplicate`
          );
        }
        const suspicion = !bookImport.suspectedTitle
          ? ''
          : locale === 'zh'
            ? `\n\n⚠️ 书名可能写错了：文件写的是「${bookImport.collectionTitle}」，但题目标题都是「${bookImport.suspectedTitle}」。建议先取消，在标注工作台里改好书名和题集编号再导入。`
            : locale === 'de'
              ? `\n\n⚠️ Der Buchname ist vermutlich falsch: angegeben ist „${bookImport.collectionTitle}“, die Titel nennen „${bookImport.suspectedTitle}“. Besser abbrechen und Name und Sammlungs-ID zuerst korrigieren.`
              : `\n\n⚠️ The book name looks wrong: the file says "${bookImport.collectionTitle}", the titles say "${bookImport.suspectedTitle}". Better cancel and correct the name and collection ID first.`;
        const count = bookImport.drafts.length;
        const ok = window.confirm(
          (locale === 'zh'
            ? `检测到题包「${bookImport.collectionTitle}」：${count} 题可以导入${left.length > 0 ? `，不导入：${left.join('、')}` : ''}。\n\n确定作为独立书目收录到「📚 经典死活名谱」吗？重复导入会原地更新，不会产生重复题。`
            : locale === 'de'
              ? `Buchpaket „${bookImport.collectionTitle}“: ${count} Aufgabe(n) importierbar${left.length > 0 ? `, ausgelassen: ${left.join(', ')}` : ''}.\n\nAls eigenes Buch übernehmen? Erneutes Importieren aktualisiert vorhandene Aufgaben.`
              : `Book pack "${bookImport.collectionTitle}": ${count} problem(s) can be imported${left.length > 0 ? `, left out: ${left.join(', ')}` : ''}.\n\nAdd it as its own book? Importing again updates existing problems.`) +
            suspicion
        );
        if (!ok) return;

        setImporting(true);
        try {
          const saved = await saveBatchToPool(bookImport.drafts, uid, (done, total) =>
            setFeedback(`${done} / ${total} …`)
          );
          await fetchPool();
          setSectionTab('classical');
          setActiveBookId(bookImport.collectionId);
          setFeedback(
            locale === 'zh'
              ? `✅ 已将 ${saved} 道题目作为独立书目「${bookImport.collectionTitle}」导入「📚 经典死活名谱」！`
              : locale === 'de'
                ? `✅ ${saved} Aufgabe(n) als Buch „${bookImport.collectionTitle}“ importiert.`
                : `✅ Imported ${saved} problem(s) as "${bookImport.collectionTitle}" into Classical Books!`
          );
        } finally {
          setImporting(false);
        }
        return;
      }

      // 2) Legacy Academy variation review pack (`{ puzzles: [...] }` or `AuthorDraftPuzzle[]`)
      const { puzzles, invalid } = readPuzzleList(rawText);
      if (invalid.length > 0) setError(invalidNote(invalid, locale).trim());
      setReviewingVariations(puzzles);
    } catch (err: unknown) {
      setFeedback(null);
      setError(knownIssueText(err, locale) ?? describePoolSaveError(err, locale));
    }
  }

  async function handleSyncReviewedVariations(reviewed: AuthorDraftPuzzle[]) {
    if (!uid) return;
    setError(null);
    setFeedback(null);
    try {
      const count = await syncVariationsToPool(reviewed, uid);
      setReviewingVariations(null);
      setFeedback(fmt(t.curriculum.pool.varModal.syncedMsg, { count }));
      await fetchPool();
    } catch (err: unknown) {
      setError(describePoolSaveError(err, locale));
    }
  }

  useEffect(() => {
    void fetchPool();
  }, [fetchPool]);

  const allTopicsInPool = useMemo(() => {
    const set = new Set<string>(PUZZLE_TOPICS);
    for (const p of pool) {
      for (const tag of p.topic ?? []) set.add(tag);
    }
    return Array.from(set);
  }, [pool]);

  const sectionCounts = useMemo(() => {
    const counts: Record<PoolSection, number> = {
      real_game: 0,
      original: 0,
      classical: 0,
    };
    for (const p of pool) {
      counts[classifyPoolSection(p)] += 1;
    }
    return counts;
  }, [pool]);

  const classicalBooks = useMemo(() => {
    const map = new Map<
      string,
      {
        id: string;
        title: string;
        author: string;
        puzzles: PoolPuzzleDoc[];
        levelCounts: Partial<Record<PuzzleLevel, number>>;
      }
    >();
    for (const p of pool) {
      if (classifyPoolSection(p) !== 'classical') continue;
      const cid = p.collectionId || 'classical-misc';
      const title =
        p.collectionTitle ||
        (locale === 'zh'
          ? '未分组经典死活'
          : locale === 'de'
            ? 'Klassiker (Allgemein)'
            : 'General Classical Tsumego');
      const existing = map.get(cid);
      const primaryLvl = getPuzzleLevels(p)[0];
      if (existing) {
        existing.puzzles.push(p);
        if (!existing.author && p.collectionAuthor) {
          existing.author = p.collectionAuthor;
        }
        if (primaryLvl) {
          existing.levelCounts[primaryLvl] =
            (existing.levelCounts[primaryLvl] ?? 0) + 1;
        }
      } else {
        map.set(cid, {
          id: cid,
          title,
          author: p.collectionAuthor ?? '',
          puzzles: [p],
          levelCounts: primaryLvl ? { [primaryLvl]: 1 } : {},
        });
      }
    }
    const list = Array.from(map.values());
    for (const book of list) {
      book.puzzles = inBookOrder(book.puzzles);
    }
    return list.sort((a, b) => b.puzzles.length - a.puzzles.length);
  }, [pool, locale]);

  const activeClassicalBook = useMemo(
    () =>
      activeBookId
        ? classicalBooks.find((b) => b.id === activeBookId) ?? null
        : null,
    [classicalBooks, activeBookId]
  );

  useEffect(() => {
    if (
      activeBookId &&
      !classicalBooks.some((b) => b.id === activeBookId)
    ) {
      setActiveBookId(null);
    }
  }, [activeBookId, classicalBooks]);

  const sourceCounts = useMemo(() => {
    const map: Record<PuzzleSourceCategory, number> = {
      teacher: 0,
      pro: 0,
      student: 0,
    };
    for (const p of pool) {
      if (!isStudy && classifyPoolSection(p) !== 'real_game') continue;
      if (p.sourceCategory) map[p.sourceCategory] += 1;
    }
    return map;
  }, [pool, isStudy]);

  const playerCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of pool) {
      if (!isStudy && classifyPoolSection(p) !== 'real_game') continue;
      if (sourceFilter !== 'all' && p.sourceCategory !== sourceFilter) continue;
      for (const name of p.playerTags ?? []) {
        map.set(name, (map.get(name) ?? 0) + 1);
      }
    }
    return Array.from(map.entries()).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
    );
  }, [pool, sourceFilter, isStudy]);

  useEffect(() => {
    if (
      playerFilter !== 'all' &&
      !playerCounts.some(([name]) => name === playerFilter)
    ) {
      setPlayerFilter('all');
    }
  }, [playerFilter, playerCounts]);

  // Map each puzzleId -> assigned Lectures & assigned Classes (via classDoc.assignedLectureIds[])
  const { lecturesByPuzzleId, classesByPuzzleId } = useMemo(() => {
    const lecMap = new Map<string, LectureDoc[]>();
    for (const lec of lectures) {
      for (const pid of lec.puzzleIds) {
        const list = lecMap.get(pid) ?? [];
        list.push(lec);
        lecMap.set(pid, list);
      }
    }

    const clsMap = new Map<string, ClassDoc[]>();
    for (const cls of classes) {
      const assignedLecSet = new Set(cls.assignedLectureIds);
      for (const lec of lectures) {
        if (!assignedLecSet.has(lec.id)) continue;
        for (const pid of lec.puzzleIds) {
          const list = clsMap.get(pid) ?? [];
          if (!list.some((c) => c.id === cls.id)) list.push(cls);
          clsMap.set(pid, list);
        }
      }
    }

    return { lecturesByPuzzleId: lecMap, classesByPuzzleId: clsMap };
  }, [lectures, classes]);

  const visiblePool = useMemo(() => {
    const q = search.trim().toLowerCase();
    const baseList =
      !isStudy && sectionTab === 'classical' && activeClassicalBook
        ? activeClassicalBook.puzzles
        : pool;
    return baseList.filter((p) => {
      if (!isStudy) {
        if (classifyPoolSection(p) !== sectionTab) return false;
        if (sectionTab === 'real_game') {
          if (sourceFilter !== 'all' && p.sourceCategory !== sourceFilter) {
            return false;
          }
          if (
            playerFilter !== 'all' &&
            !(p.playerTags ?? []).includes(playerFilter)
          ) {
            return false;
          }
        }
      } else {
        if (sourceFilter !== 'all' && p.sourceCategory !== sourceFilter) {
          return false;
        }
        if (
          playerFilter !== 'all' &&
          !(p.playerTags ?? []).includes(playerFilter)
        ) {
          return false;
        }
      }
      if (assignmentFilter === 'unassigned') {
        const assignedLecs = lecturesByPuzzleId.get(p.id) ?? [];
        if (assignedLecs.length > 0) return false;
      } else if (assignmentFilter.startsWith('class:')) {
        const targetClassId = assignmentFilter.slice('class:'.length);
        const assignedCls = classesByPuzzleId.get(p.id) ?? [];
        if (!assignedCls.some((c) => c.id === targetClassId)) return false;
      } else if (assignmentFilter.startsWith('lecture:')) {
        const targetLecId = assignmentFilter.slice('lecture:'.length);
        const assignedLecs = lecturesByPuzzleId.get(p.id) ?? [];
        if (!assignedLecs.some((l) => l.id === targetLecId)) return false;
      }
      if (topicFilter !== 'all' && !(p.topic ?? []).includes(topicFilter)) {
        return false;
      }
      if (
        unitFilter !== 'all' &&
        !puzzleMatchesCurriculumUnit(p, unitFilter)
      ) {
        return false;
      }
      if (
        highlightFilter !== 'all' &&
        !(p.aiHighlight ?? []).includes(highlightFilter)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.playerTags ?? []).some((name) => name.toLowerCase().includes(q)) ||
        (p.gameEvent ?? '').toLowerCase().includes(q) ||
        (p.gameDate ?? '').toLowerCase().includes(q) ||
        (p.topic ?? []).some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [
    pool,
    isStudy,
    sectionTab,
    activeClassicalBook,
    sourceFilter,
    playerFilter,
    assignmentFilter,
    lecturesByPuzzleId,
    classesByPuzzleId,
    unitFilter,
    topicFilter,
    highlightFilter,
    search,
  ]);

  const totalPoolPages = Math.max(1, Math.ceil(visiblePool.length / POOL_PAGE_SIZE));
  const safePoolPage = Math.min(poolPage, totalPoolPages);
  const pagedVisiblePool = useMemo(() => {
    const start = (safePoolPage - 1) * POOL_PAGE_SIZE;
    return visiblePool.slice(start, start + POOL_PAGE_SIZE);
  }, [visiblePool, safePoolPage]);

  useEffect(() => {
    setPoolPage(1);
  }, [
    sectionTab,
    activeBookId,
    sourceFilter,
    playerFilter,
    assignmentFilter,
    levelFilter,
    stageFilter,
    unitFilter,
    topicFilter,
    highlightFilter,
    search,
  ]);

  const visibleIds = useMemo(() => visiblePool.map((p) => p.id), [visiblePool]);
  const previewPos = previewPuzzle
    ? positionInList(visibleIds, previewPuzzle.id, previewIndex)
    : null;

  /** False when the teacher wants to stay with changes that are not saved yet. */
  function mayLeavePreview(): boolean {
    if (savingTags) return false;
    if (!unsavedLine && !(uid && unsavedTags)) return true;
    return window.confirm(
      locale === 'zh'
        ? '这道题还有没保存的变化或标签，离开就会丢失。确定离开吗？'
        : locale === 'de'
          ? 'Es gibt nicht gespeicherte Züge oder Tags. Trotzdem verlassen?'
          : 'This puzzle has unsaved moves or tags. Leave anyway?'
    );
  }

  function openPreview(puzzle: PoolPuzzleDoc) {
    const index = visibleIds.indexOf(puzzle.id);
    setUnsavedLine(false);
    setPreviewIndex(Math.max(0, index));
    if (index >= 0) setPoolPage(Math.floor(index / POOL_PAGE_SIZE) + 1);
    setPreviewPuzzle(puzzle);
  }

  function closePreview() {
    if (mayLeavePreview()) setPreviewPuzzle(null);
  }

  function stepPreview(id: string | null | undefined) {
    const target = id ? visiblePool.find((p) => p.id === id) : undefined;
    if (target && mayLeavePreview()) openPreview(target);
  }

  const onPreviewKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onPreviewKey.current = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
    const el = e.target as HTMLElement | null;
    if (el?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    stepPreview(e.key === 'ArrowLeft' ? previewPos?.previousId : previewPos?.nextId);
  };
  const previewOpen = previewPuzzle !== null;
  useEffect(() => {
    if (!previewOpen) return;
    const listener = (e: KeyboardEvent) => onPreviewKey.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [previewOpen]);

  const bookSelection = activeClassicalBook
    ? activeClassicalBook.puzzles.filter((p) => selectedPoolIds.has(p.id))
    : [];
  const bookFiltered = levelFilter !== 'all' || stageFilter !== 'all';

  /**
   * Levels the open book. The complete book is read from the database first, because the list on
   * screen may be filtered; the teacher confirms the real number before anything is written.
   */
  async function levelBook(
    describe: (count: number) => string,
    plan: (book: BookEntry[]) => LevelUpdate[],
    onlySelected?: readonly BookEntry[]
  ) {
    if (!activeClassicalBook || !uid) return;
    setBatchLevelingBook(true);
    setFeedback(null);
    setError(null);
    let writing = false;
    try {
      const book = onlySelected ?? (await fetchBookPuzzles(activeClassicalBook.id));
      const updates = plan([...book]);
      if (updates.length === 0 || !window.confirm(describe(updates.length))) return;
      writing = true;
      const count = await batchUpdatePoolLevels(updates, uid);
      setVolumePlan(null);
      await fetchPool();
      setFeedback(
        locale === 'zh'
          ? `✅ 已更新《${activeClassicalBook.title}》${count} 题的级别。`
          : locale === 'de'
            ? `✅ Stufe von ${count} Aufgabe(n) aus „${activeClassicalBook.title}“ aktualisiert.`
            : `✅ Updated the level of ${count} puzzle(s) in "${activeClassicalBook.title}".`
      );
    } catch (err: unknown) {
      // Part of the book may already have its new level.
      if (writing) await fetchPool();
      setError(describePoolSaveError(err, locale));
    } finally {
      setBatchLevelingBook(false);
    }
  }

  async function openVolumePlan() {
    if (!activeClassicalBook) return;
    const { id, title } = activeClassicalBook;
    setBatchLevelingBook(true);
    setError(null);
    try {
      const plan = bookVolumes(await fetchBookPuzzles(id), title);
      if (plan.volumes.length === 0) {
        setFeedback(
          locale === 'zh'
            ? '这本书的题目标题里没有卷号（如「上卷」「第2卷」），无法按卷定级。'
            : locale === 'de'
              ? 'Die Titel dieses Buches nennen keine Bände.'
              : 'The titles in this book name no volumes.'
        );
        return;
      }
      setVolumePlan({ bookId: id, ...plan });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not load the book.');
    } finally {
      setBatchLevelingBook(false);
    }
  }

  async function handleAddToLecture(puzzle: PoolPuzzleDoc) {
    const lectureId = selectedLectureByPuzzle[puzzle.id];
    if (!lectureId) return;
    const targetLecture = lectures.find((l) => l.id === lectureId);
    setBusy(true);
    setFeedback(null);
    try {
      await addPuzzleToLecture(lectureId, puzzle.id);
      onRefreshLectures();
      setFeedback(
        fmt(t.curriculum.pool.addedToLectureMsg, {
          puzzle: puzzle.title,
          lecture: targetLecture?.title ?? lectureId,
        })
      );
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to add to lecture.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  function listReferencingLectureTitles(puzzleIds: readonly string[]): string[] {
    const titles = new Set<string>();
    for (const pid of puzzleIds) {
      for (const lec of lecturesByPuzzleId.get(pid) ?? []) {
        titles.add(lec.title);
      }
    }
    return Array.from(titles);
  }

  async function handleDeleteFromPool(puzzle: PoolPuzzleDoc) {
    const refLectures = listReferencingLectureTitles([puzzle.id]);
    const refWarn =
      refLectures.length > 0
        ? locale === 'zh'
          ? `\n\n⚠️ 注意：该题正被 ${refLectures.length} 份讲义引用（${refLectures.slice(0, 5).join('、')}${refLectures.length > 5 ? '…' : ''}），删除后将从这些讲义中消失！`
          : `\n\n⚠️ Warning: Referenced by ${refLectures.length} lecture(s): ${refLectures.slice(0, 5).join(', ')}.`
        : '';
    const ok = window.confirm(
      locale === 'zh'
        ? `确定从题库池永久删除「${puzzle.title}」吗？${refWarn}`
        : `Permanently delete "${puzzle.title}" from the Problem Pool?${refWarn}`
    );
    if (!ok) return;

    setBusy(true);
    setFeedback(null);
    try {
      await deletePuzzleFromPool(puzzle.id);
      setPool((prev) => prev.filter((item) => item.id !== puzzle.id));
      setSelectedPoolIds((prev) => {
        if (!prev.has(puzzle.id)) return prev;
        const next = new Set(prev);
        next.delete(puzzle.id);
        return next;
      });
      setFeedback(
        fmt(t.curriculum.pool.deletedFromPoolMsg, { puzzle: puzzle.title })
      );
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to delete puzzle.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleBatchDeleteSelected() {
    const ids = Array.from(selectedPoolIds);
    if (ids.length === 0) return;
    const refLectures = listReferencingLectureTitles(ids);
    const refWarn =
      refLectures.length > 0
        ? locale === 'zh'
          ? `\n\n⚠️ 注意：其中有题目正被 ${refLectures.length} 份讲义引用（${refLectures.slice(0, 5).join('、')}${refLectures.length > 5 ? '…' : ''}）！`
          : `\n\n⚠️ Warning: Some selected puzzles are used in ${refLectures.length} lecture(s): ${refLectures.slice(0, 5).join(', ')}.`
        : '';
    const ok = window.confirm(
      locale === 'zh'
        ? `确定从题库池永久删除已选中的 ${ids.length} 道题目吗？此操作不可撤销。${refWarn}`
        : `Permanently delete ${ids.length} selected puzzle(s) from the Problem Pool? This cannot be undone.${refWarn}`
    );
    if (!ok) return;

    setBusy(true);
    setFeedback(null);
    setError(null);
    try {
      const deleted = await deletePuzzlesBatchFromPool(ids);
      const removedSet = new Set(ids);
      setPool((prev) => prev.filter((item) => !removedSet.has(item.id)));
      setSelectedPoolIds(new Set());
      setFeedback(
        locale === 'zh'
          ? `✅ 已从题库池批量删除 ${deleted} 道题目。`
          : `✅ Deleted ${deleted} puzzle(s) from the Problem Pool.`
      );
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Failed to batch delete puzzles.'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteClassicalBook(book: {
    id: string;
    title: string;
    puzzles: PoolPuzzleDoc[];
  }) {
    const knownIds = book.puzzles.map((p) => p.id);
    const refLectures = listReferencingLectureTitles(knownIds);
    const refWarn =
      refLectures.length > 0
        ? locale === 'zh'
          ? `\n\n⚠️ 注意：本书有题目正被 ${refLectures.length} 份讲义引用（${refLectures.slice(0, 5).join('、')}${refLectures.length > 5 ? '…' : ''}）！`
          : `\n\n⚠️ Warning: Puzzles in this book are used in ${refLectures.length} lecture(s): ${refLectures.slice(0, 5).join(', ')}.`
        : '';
    const ok = window.confirm(
      locale === 'zh'
        ? `确定永久删除整本名谱题包《${book.title}》（当前已加载 ${book.puzzles.length} 题，将一并清空云端该书全部题目）吗？此操作不可撤销。${refWarn}`
        : `Permanently delete the entire book pack "${book.title}" (${book.puzzles.length} loaded puzzles + any remaining docs in this pack)? This cannot be undone.${refWarn}`
    );
    if (!ok) return;

    setBusy(true);
    setFeedback(null);
    setError(null);
    try {
      const { deletedCount, deletedIds } = await deleteClassicalBookFromPool(
        book.id,
        knownIds
      );
      const removedSet = new Set(deletedIds);
      setPool((prev) =>
        prev.filter(
          (item) =>
            !removedSet.has(item.id) &&
            (book.id === 'classical-misc' || item.collectionId !== book.id)
        )
      );
      setSelectedPoolIds((prev) => {
        const next = new Set(prev);
        for (const id of deletedIds) next.delete(id);
        return next;
      });
      if (activeBookId === book.id) setActiveBookId(null);
      setFeedback(
        locale === 'zh'
          ? `✅ 已彻底删除整本名谱题包《${book.title}》（共删除 ${deletedCount} 道题目）。`
          : `✅ Deleted entire book pack "${book.title}" (${deletedCount} puzzles removed).`
      );
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Failed to delete book pack.'
      );
    } finally {
      setBusy(false);
    }
  }

  const topicLabel = (tag: string) =>
    isDefaultTopic(tag) ? t.author.tagging.topics[tag] : tag;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
        <div>
          <h1 className="text-xl font-bold text-stone-900">
            {isStudy ? t.curriculum.studies.heading : t.curriculum.pool.heading}
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            {isStudy ? t.curriculum.studies.subtitle : t.curriculum.pool.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isStudy ? (
            <>
              <input
                ref={studyInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleImportStudiesJson}
                className="hidden"
              />
              <button
                type="button"
                disabled={importing}
                onClick={() => studyInputRef.current?.click()}
                className="cursor-pointer rounded-lg bg-indigo-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-800 disabled:opacity-50"
              >
                {importing
                  ? t.curriculum.studies.importing
                  : t.curriculum.studies.importBtn}
              </button>
            </>
          ) : (
            <>
              <input
                ref={varInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleSelectVariationsFile}
                className="hidden"
              />
              <button
                type="button"
                disabled={importing}
                onClick={() => varInputRef.current?.click()}
                className="cursor-pointer rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {importing
                  ? locale === 'zh'
                    ? '正在导入题包…'
                    : 'Importing…'
                  : locale === 'zh'
                    ? '+ 导入题集 / JSON'
                    : locale === 'de'
                      ? '+ Aufgaben-JSON importieren'
                      : '+ Import Solved JSON'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void fetchPool()}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-100"
          >
            {t.curriculum.pool.loadBtn}
          </button>
        </div>
      </div>

      {/* 3-Section Problem Pool Switcher: Real-Game Picks · Academy Originals · Classical Books */}
      {!isStudy && (
        <div className="grid gap-2.5 sm:grid-cols-3">
          {(
            [
              {
                id: 'real_game' as const,
                icon: '⚔️',
                title:
                  locale === 'de'
                    ? 'Partie-Aufgaben'
                    : locale === 'en'
                      ? 'Real-Game Picks'
                      : '实战精选',
                subtitle:
                  locale === 'de'
                    ? 'Aus Lehrer-, Profi- & Schülerpartien'
                    : locale === 'en'
                      ? 'Extracted from real games'
                      : '从职业 / 老师 / 学生实战提炼',
                countLabel:
                  locale === 'zh'
                    ? `${sectionCounts.real_game} 题`
                    : `${sectionCounts.real_game}`,
                activeRing: 'border-indigo-600 bg-indigo-50/70 text-indigo-950',
                badgeBg: 'bg-indigo-600 text-white',
              },
              {
                id: 'original' as const,
                icon: '✨',
                title:
                  locale === 'de'
                    ? 'Akademie-Originale'
                    : locale === 'en'
                      ? 'Academy Originals'
                      : '学院原创',
                subtitle:
                  locale === 'de'
                    ? 'Handgefertigte eigene Aufgaben'
                    : locale === 'en'
                      ? 'Handcrafted teacher originals'
                      : '老师在出题模式亲手创作',
                countLabel:
                  locale === 'zh'
                    ? `${sectionCounts.original} 题`
                    : `${sectionCounts.original}`,
                activeRing: 'border-emerald-600 bg-emerald-50/70 text-emerald-950',
                badgeBg: 'bg-emerald-600 text-white',
              },
              {
                id: 'classical' as const,
                icon: '📚',
                title:
                  locale === 'de'
                    ? 'Klassiker-Bände'
                    : locale === 'en'
                      ? 'Classical Books'
                      : '经典死活名谱',
                subtitle:
                  locale === 'de'
                    ? 'Geordnete Einzelbände (nie gemischt)'
                    : locale === 'en'
                      ? 'Independent book packs (never scattered)'
                      : '按独立书目题包收录，绝不打散',
                countLabel:
                  locale === 'zh'
                    ? `${classicalBooks.length} 本 · ${sectionCounts.classical} 题`
                    : `${classicalBooks.length} books · ${sectionCounts.classical}`,
                activeRing: 'border-amber-600 bg-amber-50/70 text-amber-950',
                badgeBg: 'bg-amber-600 text-white',
              },
            ] as const
          ).map((sec) => {
            const on = sectionTab === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                onClick={() => {
                  setSectionTab(sec.id);
                  if (sec.id !== 'classical') setActiveBookId(null);
                  setSelectedPoolIds(new Set());
                }}
                className={`flex cursor-pointer items-center justify-between gap-2 rounded-2xl border p-3.5 text-left transition ${
                  on
                    ? `${sec.activeRing} shadow-xs`
                    : 'border-stone-200 bg-white text-stone-800 hover:border-stone-300 hover:bg-stone-50'
                }`}
              >
                <div className="min-w-0">
                  <p className="text-sm font-bold">
                    {sec.icon} {sec.title}
                  </p>
                  <p className="mt-0.5 truncate text-[11px] text-stone-500">
                    {sec.subtitle}
                  </p>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                    on ? sec.badgeBg : 'bg-stone-100 text-stone-700'
                  }`}
                >
                  {sec.countLabel}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Three-Source Quick Tabs (shown inside Real-Game Picks) */}
      {!isStudy && sectionTab === 'real_game' && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSourceFilter('all')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold transition ${
              sourceFilter === 'all'
                ? 'bg-stone-900 text-white'
                : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
            }`}
          >
            {t.author.tagging.filterAllSources} ({sectionCounts.real_game})
          </button>
          {PUZZLE_SOURCE_CATEGORIES.map((src) => {
            const active = sourceFilter === src;
            const activeClass =
              src === 'teacher'
                ? 'bg-teal-700 text-white'
                : src === 'pro'
                  ? 'bg-purple-700 text-white'
                  : 'bg-sky-700 text-white';
            return (
              <button
                key={src}
                type="button"
                onClick={() => setSourceFilter(src)}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold transition ${
                  active
                    ? activeClass
                    : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                {t.author.tagging.sourceCategories[src]} ({sourceCounts[src]})
              </button>
            );
          })}
        </div>
      )}

      {/* Player Name Quick Filter Bar (inside Real-Game Picks) */}
      {!isStudy && sectionTab === 'real_game' && playerCounts.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-purple-200/80 bg-purple-50/40 px-3 py-2">
          <span className="text-[11px] font-bold text-purple-950">
            👤 {t.curriculum.pool.filterPlayersLabel}:
          </span>
          <button
            type="button"
            onClick={() => setPlayerFilter('all')}
            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
              playerFilter === 'all'
                ? 'bg-purple-700 text-white'
                : 'border border-purple-200 bg-white text-purple-900 hover:bg-purple-100'
            }`}
          >
            {t.curriculum.pool.allPlayers}
          </button>
          {playerCounts.slice(0, 14).map(([name, count]) => (
            <button
              key={name}
              type="button"
              onClick={() =>
                setPlayerFilter((prev) => (prev === name ? 'all' : name))
              }
              className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                playerFilter === name
                  ? 'bg-purple-700 text-white shadow-xs'
                  : 'border border-purple-200 bg-white text-purple-900 hover:bg-purple-100'
              }`}
            >
              {name} ({count})
            </button>
          ))}
          {playerCounts.length > 14 && (
            <select
              aria-label={t.curriculum.pool.filterPlayersLabel}
              value={playerFilter}
              onChange={(e) => setPlayerFilter(e.target.value)}
              className="rounded-lg border border-purple-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-purple-900"
            >
              <option value="all">{t.curriculum.pool.allPlayers}</option>
              {playerCounts.map(([name, count]) => (
                <option key={name} value={name}>
                  {name} ({count})
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {/* Classical Books Independent Pack Header (when viewing inside a specific book) */}
      {!isStudy && sectionTab === 'classical' && activeClassicalBook && (
        <div className="space-y-2.5 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setActiveBookId(null);
                  setSelectedPoolIds(new Set());
                }}
                className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-bold text-amber-950 hover:bg-amber-100"
              >
                ← {locale === 'zh' ? '返回全部名谱' : 'All Books'}
              </button>
              <div>
                <h3 className="text-sm font-bold text-amber-950">
                  📖 {activeClassicalBook.title}
                  {activeClassicalBook.author ? (
                    <span className="ml-2 text-xs font-normal text-amber-800">
                      {activeClassicalBook.author}
                    </span>
                  ) : null}
                </h3>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-amber-600 px-2.5 py-0.5 text-xs font-bold text-white">
                {fmt(
                  bookFiltered
                    ? t.curriculum.pool.bookCountFiltered
                    : t.curriculum.pool.bookCount,
                  { count: activeClassicalBook.puzzles.length }
                )}
              </span>
              <button
                type="button"
                disabled={busy || batchLevelingBook}
                onClick={() => void handleDeleteClassicalBook(activeClassicalBook)}
                className="cursor-pointer rounded-lg border border-red-300 bg-white px-2.5 py-1 text-xs font-bold text-red-700 hover:bg-red-50 disabled:opacity-40"
              >
                🗑️ {locale === 'zh' ? '删除整本题包' : 'Delete Pack'}
              </button>
            </div>
          </div>

          {/* One-Click Batch Leveling right inside the Classical Book pack */}
          {uid && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-amber-200/80 pt-2 text-[11px]">
              <span className="font-bold text-amber-950">
                🏷 {locale === 'zh' ? '一键定级：' : 'Batch Rank:'}
              </span>
              <select
                value={bookBatchLevel}
                disabled={batchLevelingBook}
                onChange={(e) =>
                  setBookBatchLevel(e.target.value as PuzzleLevel)
                }
                className="rounded-lg border border-amber-300 bg-white px-2 py-1 text-xs font-semibold text-stone-900"
              >
                {PUZZLE_LEVELS.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {t.common.puzzleLevels[lvl]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={batchLevelingBook}
                onClick={() => {
                  const level = t.common.puzzleLevels[bookBatchLevel];
                  const same = (list: readonly BookEntry[]) =>
                    list.map((p) => ({ id: p.id, levels: [bookBatchLevel] }));
                  if (bookSelection.length > 0) {
                    void levelBook(
                      (n) => fmt(t.curriculum.pool.confirmLevelSelected, { count: n, level }),
                      same,
                      bookSelection
                    );
                  } else {
                    void levelBook(
                      (n) => fmt(t.curriculum.pool.confirmLevelBook, { count: n, level }),
                      same
                    );
                  }
                }}
                className="cursor-pointer rounded-lg bg-amber-700 px-2.5 py-1 text-xs font-bold text-white hover:bg-amber-800 disabled:opacity-40"
              >
                {batchLevelingBook
                  ? t.common.loading
                  : bookSelection.length > 0
                    ? fmt(t.curriculum.pool.levelSelectedBtn, { count: bookSelection.length })
                    : t.curriculum.pool.levelBookBtn}
              </button>
              {(
                [
                  [KYU_TO_DAN, '15k → 4d+'],
                  [CLASSICAL_DAN, '3k → 4d+'],
                ] as const
              ).map(([bands, range]) => (
                <button
                  key={range}
                  type="button"
                  disabled={batchLevelingBook}
                  onClick={() =>
                    void levelBook(
                      (n) => fmt(t.curriculum.pool.confirmLevelOrder, { count: n, range }),
                      (book) => levelsByPosition(book, bands)
                    )
                  }
                  className="cursor-pointer rounded-lg border border-amber-400 bg-white px-2.5 py-1 text-xs font-bold text-amber-950 hover:bg-amber-100 disabled:opacity-40"
                >
                  {fmt(t.curriculum.pool.levelOrderBtn, { range })}
                </button>
              ))}
              <button
                type="button"
                disabled={batchLevelingBook}
                onClick={() => void openVolumePlan()}
                className="cursor-pointer rounded-lg border border-amber-400 bg-white px-2.5 py-1 text-xs font-bold text-amber-950 hover:bg-amber-100 disabled:opacity-40"
              >
                {t.curriculum.pool.levelVolumesBtn}
              </button>
            </div>
          )}

          {uid && volumePlan && volumePlan.bookId === activeClassicalBook.id && (
            <div className="space-y-2 rounded-lg border border-amber-300 bg-white p-3 text-xs">
              <div className="flex flex-wrap gap-2">
                {volumePlan.volumes.map((vol) => (
                  <label
                    key={vol.key}
                    className="flex items-center gap-1.5 rounded border border-amber-200 px-2 py-1"
                  >
                    <span className="font-bold text-stone-800">{vol.key}</span>
                    <span className="text-stone-500">({vol.count})</span>
                    <select
                      value={vol.level}
                      disabled={batchLevelingBook}
                      onChange={(e) => {
                        const level = e.target.value as PuzzleLevel;
                        setVolumePlan((prev) =>
                          prev && {
                            ...prev,
                            volumes: prev.volumes.map((v) =>
                              v.key === vol.key ? { ...v, level } : v
                            ),
                          }
                        );
                      }}
                      className="rounded border border-stone-300 bg-white px-1 py-0.5 font-semibold"
                    >
                      {PUZZLE_LEVELS.map((lvl) => (
                        <option key={lvl} value={lvl}>
                          {t.common.puzzleLevels[lvl]}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              {volumePlan.withoutVolume > 0 && (
                <p className="text-stone-600">
                  {fmt(t.curriculum.pool.levelNoVolume, { count: volumePlan.withoutVolume })}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={batchLevelingBook}
                  onClick={() =>
                    void levelBook(
                      (n) => fmt(t.curriculum.pool.confirmLevelVolumes, { count: n }),
                      (book) => levelsByVolume(book, volumePlan.volumes)
                    )
                  }
                  className="cursor-pointer rounded-lg bg-amber-700 px-2.5 py-1 font-bold text-white hover:bg-amber-800 disabled:opacity-40"
                >
                  {t.curriculum.pool.levelVolumesApply}
                </button>
                <button
                  type="button"
                  onClick={() => setVolumePlan(null)}
                  className="cursor-pointer rounded-lg border border-stone-300 px-2.5 py-1 font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {t.common.cancel}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Filters (hidden on Classical Books shelf overview; shown inside a book or in Real-Game / Originals) */}
      {(isStudy || sectionTab !== 'classical' || activeClassicalBook) && (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-stone-200 bg-white p-3 shadow-xs">
        <select
          aria-label={t.curriculum.pool.filterAllAssignments}
          value={assignmentFilter}
          onChange={(e) => setAssignmentFilter(e.target.value)}
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium"
        >
          <option value="all">{t.curriculum.pool.filterAllAssignments}</option>
          <option value="unassigned">{t.curriculum.pool.filterUnassigned}</option>
          {classes.length > 0 && (
            <optgroup label={t.curriculum.pool.filterGroupClasses}>
              {classes.map((cls) => (
                <option key={cls.id} value={`class:${cls.id}`}>
                  🏫 {cls.name}
                </option>
              ))}
            </optgroup>
          )}
          {lectures.length > 0 && (
            <optgroup label={t.curriculum.pool.filterGroupLectures}>
              {lectures.map((lec) => (
                <option key={lec.id} value={`lecture:${lec.id}`}>
                  📘 [{t.common.puzzleLevels[lec.level]}] {lec.title}
                </option>
              ))}
            </optgroup>
          )}
        </select>

        <select
          aria-label={t.author.tagging.levelLabel}
          value={levelFilter}
          onChange={(e) => setLevelFilter(e.target.value as 'all' | PuzzleLevel)}
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{t.author.tagging.filterAllLevels}</option>
          {PUZZLE_LEVELS.map((lvl) => (
            <option key={lvl} value={lvl}>
              {t.common.puzzleLevels[lvl]}
            </option>
          ))}
        </select>

        <select
          aria-label={t.author.tagging.stageLabel}
          value={stageFilter}
          onChange={(e) => setStageFilter(e.target.value as 'all' | PuzzleStage)}
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{t.author.tagging.filterAllStages}</option>
          {PUZZLE_STAGES.map((s) => (
            <option key={s} value={s}>
              {t.author.tagging.stages[s]}
            </option>
          ))}
        </select>

        {!isStudy && (
          <select
            aria-label={t.curriculum.matrixPanel.filterByUnitLabel}
            value={unitFilter}
            onChange={(e) => setUnitFilter(e.target.value)}
            className="max-w-[230px] rounded-lg border border-indigo-200 bg-indigo-50/40 px-2.5 py-1.5 text-xs font-medium text-indigo-950"
          >
            <option value="all">{t.curriculum.matrixPanel.allUnitsFilter}</option>
            {CURRICULUM_UNITS_CATALOG.map((u) => (
              <option key={u.id} value={u.id}>
                [{u.levelTag}] {getCurriculumUnitTitle(u, locale)}
              </option>
            ))}
          </select>
        )}

        <select
          aria-label={t.author.tagging.topicLabel}
          value={topicFilter}
          onChange={(e) => setTopicFilter(e.target.value)}
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{t.curriculum.pool.allTopics}</option>
          {allTopicsInPool.map((tag) => (
            <option key={tag} value={tag}>
              {topicLabel(tag)}
            </option>
          ))}
        </select>

        <select
          aria-label={t.author.tagging.aiHighlightLabel}
          value={highlightFilter}
          onChange={(e) =>
            setHighlightFilter(e.target.value as 'all' | AiHighlight)
          }
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{t.author.tagging.filterAllHighlights}</option>
          {(['妙手', '恶手', '官子亏目'] as const).map((h) => (
            <option key={h} value={h}>
              {t.author.tagging.highlights[h]}
            </option>
          ))}
        </select>

        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t.curriculum.pool.searchPlaceholder}
          className="min-w-[180px] flex-1 rounded-lg border border-stone-300 px-3 py-1.5 text-xs"
        />

        <span className="text-xs text-stone-500">
          {fmt(
            isStudy
              ? t.curriculum.studies.showingCount
              : t.curriculum.pool.showingCount,
            { count: visiblePool.length }
          )}
        </span>
      </div>
      )}

      {/* Multi-Select Batch Action Bar (Add to Lecture + Batch Delete) */}
      {visiblePool.length > 0 &&
        (isStudy || sectionTab !== 'classical' || activeClassicalBook) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/60 px-3.5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-indigo-950">
              {fmt(t.curriculum.pool.batchSelectedCount, {
                count: selectedPoolIds.size,
              })}
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedPoolIds(new Set(pagedVisiblePool.map((p) => p.id)))
              }
              className="cursor-pointer rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] font-semibold text-indigo-900 hover:bg-indigo-100"
            >
              {fmt(t.curriculum.pool.selectPageBtn, { count: pagedVisiblePool.length })}
            </button>
            {visiblePool.length > pagedVisiblePool.length && (
              <button
                type="button"
                onClick={() =>
                  setSelectedPoolIds(new Set(visiblePool.map((p) => p.id)))
                }
                className="cursor-pointer rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] font-semibold text-indigo-900 hover:bg-indigo-100"
              >
                {fmt(t.curriculum.pool.selectAllBtn, { count: visiblePool.length })}
              </button>
            )}
            {selectedPoolIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedPoolIds(new Set())}
                className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] font-semibold text-stone-600 hover:bg-stone-100"
              >
                {t.sgfLibrary.clearSelectionBtn}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {lectures.length > 0 && (
              <>
                <select
                  value={batchTargetLectureId}
                  onChange={(e) => setBatchTargetLectureId(e.target.value)}
                  className="max-w-[260px] rounded-lg border border-indigo-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
                >
                  <option value="">
                    {t.curriculum.pool.batchPickLecturePlaceholder}
                  </option>
                  {lectures.map((lec) => (
                    <option key={lec.id} value={lec.id}>
                      📘 [{t.common.puzzleLevels[lec.level]}] {lec.title} (
                      {lec.puzzleIds.length})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={
                    batchAdding ||
                    busy ||
                    selectedPoolIds.size === 0 ||
                    !batchTargetLectureId
                  }
                  onClick={async () => {
                    if (selectedPoolIds.size === 0 || !batchTargetLectureId) return;
                    setBatchAdding(true);
                    setFeedback(null);
                    try {
                      const ids = Array.from(selectedPoolIds);
                      await addPuzzlesBatchToLecture(batchTargetLectureId, ids);
                      const targetLec = lectures.find(
                        (l) => l.id === batchTargetLectureId
                      );
                      setSelectedPoolIds(new Set());
                      onRefreshLectures();
                      setFeedback(
                        fmt(t.curriculum.pool.batchAddedToLectureNotice, {
                          count: ids.length,
                          lecture: targetLec?.title ?? '',
                        })
                      );
                    } catch (err: unknown) {
                      setFeedback(
                        `Error: ${err instanceof Error ? err.message : 'Failed to batch add puzzles.'}`
                      );
                    } finally {
                      setBatchAdding(false);
                    }
                  }}
                  className="cursor-pointer rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white shadow-2xs hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  📖{' '}
                  {fmt(t.curriculum.pool.batchAddToLectureBtn, {
                    count: selectedPoolIds.size,
                  })}
                </button>
              </>
            )}
            <button
              type="button"
              disabled={busy || batchAdding || selectedPoolIds.size === 0}
              onClick={() => void handleBatchDeleteSelected()}
              className="cursor-pointer rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-bold text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              🗑️{' '}
              {locale === 'zh'
                ? `批量删除已选 (${selectedPoolIds.size})`
                : `Delete Selected (${selectedPoolIds.size})`}
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            feedback.startsWith('Error:')
              ? 'border-red-200 bg-red-50 text-red-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {feedback}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-xs text-red-900">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-stone-200 bg-white py-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : !isStudy && sectionTab === 'classical' && !activeClassicalBook ? (
        classicalBooks.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-amber-300 bg-amber-50/40 p-10 text-center text-xs text-amber-950">
            <p className="text-sm font-bold">
              {locale === 'zh'
                ? '📚 还没有收录经典死活名谱题包'
                : '📚 No classical book packs imported yet'}
            </p>
            <p className="mt-1.5 text-amber-900/80">
              {locale === 'zh'
                ? '可在「3. 题集标注答案」跑完《官子谱》《碁经众妙》等整本古谱后，点击右上角「📤 导出 ▾ → 🏛️ 将已选题目导入学院题库池」，即可按独立书目题包自动归档在这里。'
                : 'Solve a classical SGF book in tab 3 and use Export → Import into Academy Pool to archive it here as an independent book pack.'}
            </p>
          </div>
        ) : (
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {classicalBooks.map((book) => (
              <div
                key={book.id}
                onClick={() => setActiveBookId(book.id)}
                className="group flex cursor-pointer flex-col justify-between rounded-2xl border border-amber-200/90 bg-white p-4 shadow-xs transition hover:border-amber-500 hover:shadow-md"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                        📚 {locale === 'zh' ? '独立名谱题包' : 'Classical Book Pack'}
                      </span>
                      <h3 className="mt-1.5 truncate text-base font-bold text-stone-900 group-hover:text-amber-800">
                        {book.title}
                      </h3>
                      {book.author && (
                        <p className="text-xs text-stone-500">{book.author}</p>
                      )}
                    </div>
                    <span className="shrink-0 rounded-xl bg-amber-600 px-2.5 py-1 text-xs font-bold text-white">
                      {locale === 'zh'
                        ? `${book.puzzles.length} 题`
                        : `${book.puzzles.length}`}
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-1 pt-1">
                    {PUZZLE_LEVELS.filter((lvl) => (book.levelCounts[lvl] ?? 0) > 0).map(
                      (lvl) => (
                        <span
                          key={lvl}
                          className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-semibold text-stone-700"
                        >
                          {t.common.puzzleLevels[lvl]} · {book.levelCounts[lvl]}
                        </span>
                      )
                    )}
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between gap-2 border-t border-stone-100 pt-2.5 text-xs font-bold text-amber-800">
                  <span>
                    {locale === 'zh'
                      ? '按原书顺序浏览与编入讲义 →'
                      : 'Browse in book order →'}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteClassicalBook(book);
                    }}
                    className="cursor-pointer rounded-md border border-red-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-40"
                  >
                    🗑️ {locale === 'zh' ? '删除整本' : 'Delete'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      ) : visiblePool.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center text-xs text-stone-500">
          {isStudy
            ? t.curriculum.studies.emptyStudies
            : t.curriculum.pool.emptyPool}
        </div>
      ) : (
        <>
        <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
          {pagedVisiblePool.map((p) => {
            const rightPts: BoardPoint[] = (p.rightMoves ?? []).flatMap((m) =>
              'type' in m ? [] : [{ x: m.x, y: m.y }]
            );
            const wrongPts: BoardPoint[] = (p.wrongMoves ?? []).flatMap((m) =>
              'type' in m ? [] : [{ x: m.x, y: m.y }]
            );
            const focusPts = [...rightPts, ...wrongPts];
            const branchCount = p.moves
              ? flattenVariationBranches(p.moves, p.boardSize).length
              : 0;
            const assignedLecs = lecturesByPuzzleId.get(p.id) ?? [];
            const assignedCls = classesByPuzzleId.get(p.id) ?? [];
            const assignedLecIdSet = new Set(assignedLecs.map((l) => l.id));
            const cardCrop =
              p.focusBox
                ? p.focusBox
                : p.boardSize > 9
                  ? computeCropBounds(
                      p.boardSize,
                      focusPts.length > 0 ? focusPts : p.stones,
                      focusPts.length > 0 ? 4 : 2
                    )
                  : null;
            const caption = p.sourceGame
              ? `${p.sourceGame}${p.moveNumber !== undefined ? ` · #${p.moveNumber}` : ''}`
              : p.title;

            const isCardChecked = selectedPoolIds.has(p.id);
            return (
              <div
                key={p.id}
                className={`flex flex-col justify-between rounded-xl border p-2.5 shadow-xs transition ${
                  isCardChecked
                    ? 'border-indigo-400 bg-indigo-50/30 ring-1 ring-indigo-300'
                    : 'border-stone-200 bg-white hover:border-stone-300'
                }`}
              >
                {/* Tags row + multi-select checkbox + side-to-play dot + clear Variation/Joseki pill */}
                <div className="mb-1.5 flex flex-wrap items-center gap-1">
                  <input
                    type="checkbox"
                    checked={isCardChecked}
                    onChange={() =>
                      setSelectedPoolIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(p.id)) next.delete(p.id);
                        else next.add(p.id);
                        return next;
                      })
                    }
                    className="h-3.5 w-3.5 cursor-pointer accent-indigo-600"
                  />
                  <span
                    title={
                      p.toPlay === 'B'
                        ? t.author.blackToPlayShort
                        : t.author.whiteToPlayShort
                    }
                    className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full border ${
                      p.toPlay === 'B'
                        ? 'border-stone-900 bg-stone-900'
                        : 'border-stone-400 bg-white'
                    }`}
                  />
                  {p.sourceCategory && (
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        p.sourceCategory === 'teacher'
                          ? 'bg-teal-100 text-teal-900'
                          : p.sourceCategory === 'pro'
                            ? 'bg-purple-100 text-purple-900'
                            : 'bg-sky-100 text-sky-900'
                      }`}
                    >
                      {t.author.tagging.sourceCategories[p.sourceCategory]}
                    </span>
                  )}
                  {getPuzzleLevels(p).map((lvl) => (
                    <span
                      key={lvl}
                      className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-900"
                    >
                      {t.common.puzzleLevels[lvl]}
                    </span>
                  ))}
                  {p.stage && (
                    <span className="rounded bg-stone-900 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      {t.author.tagging.stages[p.stage]}
                    </span>
                  )}
                  {(p.aiHighlight ?? []).map((h) => (
                    <span
                      key={h}
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        h === '妙手'
                          ? 'bg-emerald-100 text-emerald-800'
                          : h === '恶手'
                            ? 'bg-rose-100 text-rose-800'
                            : 'bg-amber-100 text-amber-900'
                      }`}
                    >
                      {t.author.tagging.highlights[h]}
                    </span>
                  ))}
                  {branchCount > 0 && (
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        isStudy
                          ? 'bg-indigo-600 text-white'
                          : 'bg-emerald-600 text-white'
                      }`}
                    >
                      {fmt(
                        isStudy
                          ? t.curriculum.pool.josekiCountBadge
                          : t.curriculum.pool.variationCountBadge,
                        { count: branchCount }
                      )}
                    </span>
                  )}
                  {(p.topic ?? []).slice(0, 2).map((tag) => (
                    <span
                      key={tag}
                      className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-900"
                    >
                      {topicLabel(tag)}
                    </span>
                  ))}
                </div>

                {/* Compact Go problem board (click to enlarge) */}
                <button
                  type="button"
                  onClick={() => {
                    openPreview(p);
                  }}
                  className="mx-auto block w-full max-w-[210px] cursor-pointer overflow-hidden rounded-lg transition hover:opacity-95"
                  aria-label={caption}
                >
                  <AuthorGoBoard
                    boardSize={p.boardSize}
                    stones={p.stones}
                    rightMoves={rightPts}
                    wrongMoves={wrongPts}
                    cropBounds={cardCrop}
                    ariaLabel={caption}
                  />
                </button>

                {/* Small subtle source/filename + Pro Player / Event / Date under the Go board */}
                {((p.playerTags && p.playerTags.length > 0) ||
                  p.gameEvent ||
                  p.gameDate) && (
                  <div className="mt-1.5 space-y-0.5">
                    {p.playerTags && p.playerTags.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        {p.playerTags.map((player) => (
                          <button
                            key={player}
                            type="button"
                            onClick={() =>
                              setPlayerFilter((prev) =>
                                prev === player ? 'all' : player
                              )
                            }
                            className="cursor-pointer rounded-full bg-purple-100 px-1.5 py-0.5 text-[10px] font-bold text-purple-900 hover:bg-purple-200"
                          >
                            👤 {player}
                          </button>
                        ))}
                      </div>
                    )}
                    {(p.gameEvent || p.gameDate) && (
                      <p
                        title={[p.gameEvent, p.gameDate]
                          .filter(Boolean)
                          .join(' · ')}
                        className="truncate text-[10px] font-medium text-stone-600"
                      >
                        {p.gameEvent ? `🏆 ${p.gameEvent}` : ''}
                        {p.gameEvent && p.gameDate ? ' · ' : ''}
                        {p.gameDate ? `📅 ${p.gameDate}` : ''}
                      </p>
                    )}
                  </div>
                )}
                <p
                  title={caption}
                  className="mt-1 truncate text-[10px] text-stone-400"
                >
                  {caption}
                </p>

                {/* Assigned Class & Lecture Membership Badges */}
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  {assignedCls.map((cls) => (
                    <span
                      key={cls.id}
                      className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-bold text-blue-900"
                    >
                      🏫 {cls.name}
                    </span>
                  ))}
                  {assignedLecs.map((lec) => (
                    <span
                      key={lec.id}
                      className="max-w-full truncate rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-700"
                      title={lec.title}
                    >
                      📘 {lec.title}
                    </span>
                  ))}
                  {assignedLecs.length === 0 && (
                    <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-400">
                      {t.curriculum.pool.unassignedBadge}
                    </span>
                  )}
                </div>

                {/* Compact Add-to-Lecture + Delete footer */}
                <div className="mt-2 flex items-center gap-1 border-t border-stone-100 pt-2">
                  <select
                    aria-label={t.curriculum.pool.addToLecturePlaceholder}
                    value={selectedLectureByPuzzle[p.id] ?? ''}
                    onChange={(e) =>
                      setSelectedLectureByPuzzle((prev) => ({
                        ...prev,
                        [p.id]: e.target.value,
                      }))
                    }
                    className="min-w-0 flex-1 rounded border border-stone-300 bg-white px-1.5 py-1 text-[11px]"
                  >
                    <option value="">
                      {t.curriculum.pool.addToLecturePlaceholder}
                    </option>
                    {lectures.map((lec) => (
                      <option key={lec.id} value={lec.id}>
                        {assignedLecIdSet.has(lec.id) ? '✓ ' : ''}[
                        {t.common.puzzleLevels[lec.level]}] {lec.title}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || !selectedLectureByPuzzle[p.id]}
                    onClick={() => void handleAddToLecture(p)}
                    className="cursor-pointer rounded bg-stone-900 px-2 py-1 text-[11px] font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
                  >
                    {t.curriculum.pool.addToLectureBtn}
                  </button>
                  {!isStudy && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggleDailyPuzzle(p)}
                      title={
                        homeHubConfig.dailyPuzzleIds.includes(p.id)
                          ? t.curriculum.pool.dailyRemoveTitle
                          : t.curriculum.pool.dailyAddTitle
                      }
                      className={`cursor-pointer rounded border px-1.5 py-1 text-[11px] font-semibold disabled:opacity-40 ${
                        homeHubConfig.dailyPuzzleIds.includes(p.id)
                          ? 'border-amber-400 bg-amber-400 text-white'
                          : 'border-stone-200 bg-white text-stone-500 hover:bg-amber-50 hover:text-amber-700'
                      }`}
                    >
                      🌟
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      openPreview(p);
                    }}
                    title={t.curriculum.pool.editTagsBtn}
                    className="cursor-pointer rounded border border-amber-300 bg-amber-50 px-1.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                  >
                    🏷️
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeleteFromPool(p)}
                    title={t.common.delete}
                    className="cursor-pointer rounded border border-red-200 px-1.5 py-1 text-[11px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-40"
                  >
                    ✕
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {totalPoolPages > 1 && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2 rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-xs">
            <button
              type="button"
              disabled={safePoolPage <= 1}
              onClick={() => setPoolPage((p) => Math.max(1, p - 1))}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1 font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
            >
              ← {locale === 'zh' ? '上一页' : 'Prev'}
            </button>
            <span className="font-semibold text-stone-700">
              {locale === 'zh'
                ? `第 ${safePoolPage} / ${totalPoolPages} 页（共 ${visiblePool.length} 题）`
                : `Page ${safePoolPage} / ${totalPoolPages} (${visiblePool.length})`}
            </span>
            <button
              type="button"
              disabled={safePoolPage >= totalPoolPages}
              onClick={() => setPoolPage((p) => Math.min(totalPoolPages, p + 1))}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1 font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
            >
              {locale === 'zh' ? '下一页' : 'Next'} →
            </button>
          </div>
        )}
        </>
      )}

      {/* Enlarged Full-Board Modal (click any pool board to inspect full board) */}
      {previewPuzzle && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/50 p-4"
          onClick={closePreview}
        >
          <div
            className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                <span
                  className={`inline-block h-3 w-3 rounded-full border ${
                    previewPuzzle.toPlay === 'B'
                      ? 'border-stone-900 bg-stone-900'
                      : 'border-stone-400 bg-white'
                  }`}
                />
                {previewPuzzle.sourceCategory && (
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                      previewPuzzle.sourceCategory === 'teacher'
                        ? 'bg-teal-100 text-teal-900'
                        : previewPuzzle.sourceCategory === 'pro'
                          ? 'bg-purple-100 text-purple-900'
                          : 'bg-sky-100 text-sky-900'
                    }`}
                  >
                    {
                      t.author.tagging.sourceCategories[
                        previewPuzzle.sourceCategory
                      ]
                    }
                  </span>
                )}
                {getPuzzleLevels(previewPuzzle).map((lvl) => (
                  <span
                    key={lvl}
                    className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-900"
                  >
                    {t.common.puzzleLevels[lvl]}
                  </span>
                ))}
                {previewPuzzle.stage && (
                  <span className="rounded bg-stone-900 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    {t.author.tagging.stages[previewPuzzle.stage]}
                  </span>
                )}
                {(previewPuzzle.aiHighlight ?? []).map((h) => (
                  <span
                    key={h}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      h === '妙手'
                        ? 'bg-emerald-100 text-emerald-800'
                        : h === '恶手'
                          ? 'bg-rose-100 text-rose-800'
                          : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {t.author.tagging.highlights[h]}
                  </span>
                ))}
                {(previewPuzzle.topic ?? []).map((tag) => (
                  <span
                    key={tag}
                    className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-900"
                  >
                    {topicLabel(tag)}
                  </span>
                ))}
                {(previewPuzzle.playerTags ?? []).map((player) => (
                  <span
                    key={player}
                    className="rounded-full bg-purple-100 px-2 py-0.5 text-[10px] font-bold text-purple-900"
                  >
                    👤 {player}
                  </span>
                ))}
                {previewPuzzle.gameEvent && (
                  <span className="text-[11px] font-semibold text-stone-700">
                    🏆 {previewPuzzle.gameEvent}
                  </span>
                )}
                {previewPuzzle.gameDate && (
                  <span className="font-mono text-[11px] text-stone-500">
                    📅 {previewPuzzle.gameDate}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5 text-xs">
                <button
                  type="button"
                  disabled={!previewPos?.previousId || savingTags}
                  onClick={() => stepPreview(previewPos?.previousId)}
                  className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                >
                  {t.curriculum.pool.previousPuzzle}
                </button>
                <span className="font-mono text-stone-600">
                  {previewPos && previewPos.index >= 0
                    ? fmt(t.curriculum.pool.puzzlePosition, {
                        index: previewPos.index + 1,
                        count: visiblePool.length,
                      })
                    : t.curriculum.pool.puzzleOutsideFilter}
                </span>
                <button
                  type="button"
                  disabled={!previewPos?.nextId || savingTags}
                  onClick={() => stepPreview(previewPos?.nextId)}
                  className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                >
                  {t.curriculum.pool.nextPuzzle}
                </button>
                <button
                  type="button"
                  onClick={closePreview}
                  className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {t.common.close}
                </button>
              </div>
            </div>

            {error && (
              <p className="mb-2 rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-900">{error}</p>
            )}
            <PoolAnswerEditor
              key={`${previewPuzzle.id}|${positionKey(previewPuzzle)}`}
              puzzle={previewPuzzle}
              onSave={uid ? handleSavePreviewAnswers : undefined}
              onReload={handleReloadPreview}
              saving={savingTags}
              onUnsavedChange={setUnsavedLine}
            >
                    {/* Inline Teacher Tagging Panel (Pool Accumulation & Organization) */}
                    <div className="space-y-2.5 rounded-xl border border-stone-200 bg-stone-50/70 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="font-bold text-stone-900">
                          {t.curriculum.pool.editTagsBtn} · {t.author.tagging.panelHeading}
                        </h4>
                        <button
                          type="button"
                          disabled={savingTags}
                          onClick={() => void handleSavePreviewTags()}
                          className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          {t.curriculum.pool.saveTagsBtn}
                        </button>
                      </div>

                      {/* Pool Section (Real-Game / Original / Classical) */}
                      {!isStudy && (
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="mr-1 text-[11px] font-semibold text-stone-500">
                            {locale === 'zh' ? '题库分区:' : 'Section:'}
                          </span>
                          {(
                            [
                              ['real_game', locale === 'zh' ? '⚔️ 实战精选' : '⚔️ Real-Game'],
                              ['original', locale === 'zh' ? '✨ 学院原创' : '✨ Original'],
                              ['classical', locale === 'zh' ? '📚 经典死活名谱' : '📚 Classical'],
                            ] as const
                          ).map(([secId, secLabel]) => (
                            <button
                              key={secId}
                              type="button"
                              onClick={() => setTagPoolSection(secId)}
                              className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                tagPoolSection === secId
                                  ? 'bg-stone-900 text-white'
                                  : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                              }`}
                            >
                              {secLabel}
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Source Category */}
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="mr-1 text-[11px] font-semibold text-stone-500">
                          {t.author.tagging.sourceCategoryLabel}:
                        </span>
                        {PUZZLE_SOURCE_CATEGORIES.map((src) => (
                          <button
                            key={src}
                            type="button"
                            onClick={() =>
                              setTagSource((prev) => (prev === src ? '' : src))
                            }
                            className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                              tagSource === src
                                ? 'bg-stone-900 text-white'
                                : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                            }`}
                          >
                            {t.author.tagging.sourceCategories[src]}
                          </button>
                        ))}
                      </div>

                      {/* Levels (multi-select) */}
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="mr-1 text-[11px] font-semibold text-stone-500">
                          {t.author.tagging.levelLabel}:
                        </span>
                        {PUZZLE_LEVELS.map((lvl) => {
                          const on = tagLevels.includes(lvl);
                          return (
                            <button
                              key={lvl}
                              type="button"
                              onClick={() =>
                                setTagLevels((prev) =>
                                  prev.includes(lvl)
                                    ? prev.filter((x) => x !== lvl)
                                    : [...prev, lvl]
                                )
                              }
                              className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                on
                                  ? 'bg-indigo-600 text-white'
                                  : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                              }`}
                            >
                              {t.common.puzzleLevels[lvl]}
                            </button>
                          );
                        })}
                      </div>

                      {/* Stage + Highlight */}
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="mr-1 text-[11px] font-semibold text-stone-500">
                          {t.author.tagging.stageLabel}:
                        </span>
                        {PUZZLE_STAGES.map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() =>
                              setTagStage((prev) => (prev === st ? '' : st))
                            }
                            className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                              tagStage === st
                                ? 'bg-stone-900 text-white'
                                : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                            }`}
                          >
                            {t.author.tagging.stages[st]}
                          </button>
                        ))}
                        <span className="mx-1 text-stone-300">|</span>
                        {AI_HIGHLIGHTS.map((h) => {
                          const on = tagHighlights.includes(h);
                          return (
                            <button
                              key={h}
                              type="button"
                              onClick={() =>
                                setTagHighlights((prev) =>
                                  prev.includes(h)
                                    ? prev.filter((x) => x !== h)
                                    : [...prev, h]
                                )
                              }
                              className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                on
                                  ? h === '妙手'
                                    ? 'bg-emerald-600 text-white'
                                    : h === '恶手'
                                      ? 'bg-rose-600 text-white'
                                      : 'bg-amber-600 text-white'
                                  : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                              }`}
                            >
                              {t.author.tagging.highlights[h]}
                            </button>
                          );
                        })}
                      </div>

                      {/* Topics (multi-select + custom) */}
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="mr-1 text-[11px] font-semibold text-stone-500">
                            {t.author.tagging.topicLabel}:
                          </span>
                          {PUZZLE_TOPICS.map((tp) => {
                            const on = tagTopics.includes(tp);
                            return (
                              <button
                                key={tp}
                                type="button"
                                onClick={() =>
                                  setTagTopics((prev) =>
                                    prev.includes(tp)
                                      ? prev.filter((x) => x !== tp)
                                      : [...prev, tp]
                                  )
                                }
                                className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                  on
                                    ? 'bg-amber-500 text-white'
                                    : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                                }`}
                              >
                                {t.author.tagging.topics[tp]}
                              </button>
                            );
                          })}
                          {tagTopics
                            .filter((tp) => !isDefaultTopic(tp))
                            .map((custom) => (
                              <button
                                key={custom}
                                type="button"
                                onClick={() =>
                                  setTagTopics((prev) =>
                                    prev.filter((x) => x !== custom)
                                  )
                                }
                                className="cursor-pointer rounded-full bg-amber-600 px-2 py-0.5 text-[11px] font-semibold text-white"
                              >
                                {custom} ×
                              </button>
                            ))}
                        </div>
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            value={tagCustomTopic}
                            onChange={(e) => setTagCustomTopic(e.target.value)}
                            placeholder={t.author.tagging.customTopicPlaceholder}
                            className="min-w-0 flex-1 rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const clean = tagCustomTopic.trim();
                              if (!clean) return;
                              setTagTopics((prev) =>
                                prev.includes(clean) ? prev : [...prev, clean]
                              );
                              setTagCustomTopic('');
                            }}
                            className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                          >
                            {t.author.tagging.addCustomBtn}
                          </button>
                        </div>
                      </div>

                      {/* Players / Event / Date / Objective / Explanation */}
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        <input
                          type="text"
                          value={tagPlayersText}
                          onChange={(e) => setTagPlayersText(e.target.value)}
                          placeholder={t.author.tagging.playerTagsPlaceholder}
                          className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
                        />
                        <input
                          type="text"
                          value={tagObjective}
                          onChange={(e) => setTagObjective(e.target.value)}
                          placeholder={
                            t.author.tagging.studio.objectiveCustomPlaceholder
                          }
                          className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
                        />
                        <input
                          type="text"
                          value={tagEvent}
                          onChange={(e) => setTagEvent(e.target.value)}
                          placeholder={t.author.tagging.gameEventPlaceholder}
                          className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
                        />
                        <input
                          type="text"
                          value={tagDate}
                          onChange={(e) => setTagDate(e.target.value)}
                          placeholder={t.author.tagging.gameDatePlaceholder}
                          className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
                        />
                      </div>
                      <textarea
                        rows={2}
                        value={tagExplanation}
                        onChange={(e) => setTagExplanation(e.target.value)}
                        placeholder={
                          t.author.tagging.studio.explanationPlaceholder
                        }
                        className="w-full rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
                      />
                    </div>
            </PoolAnswerEditor>

            <p className="mt-2 truncate text-[11px] text-stone-400">
              {previewPuzzle.sourceGame
                ? `${previewPuzzle.sourceGame}${previewPuzzle.moveNumber !== undefined ? ` · #${previewPuzzle.moveNumber}` : ''}`
                : previewPuzzle.title}
            </p>
          </div>
        </div>
      )}

      {/* Dedicated Stage-2 Variation Review Modal (never overwrites /author drafts or existing tags) */}
      {reviewingVariations && (
        <VariationReviewModal
          initialPuzzles={reviewingVariations}
          onClose={() => setReviewingVariations(null)}
          onSyncAll={handleSyncReviewedVariations}
        />
      )}
    </section>
  );
}

/* ============================================================================
 * TAB: INTERACTIVE 5×5 CURRICULUM MATRIX (Directly Connected to Ordered Lectures)
 * ========================================================================== */
const PILLAR_DEFAULT_STAGE: Record<CurriculumPillar, PuzzleStage> = {
  opening: '布局',
  middle: '中盘',
  endgame: '收官',
  tsumego: '中盘',
  semeai: '中盘',
};

function MatrixView({
  isStaff,
  isAdmin,
  uid,
  lectures,
  classes,
  onRefreshLectures,
  onOpenLecture,
}: {
  isStaff: boolean;
  isAdmin: boolean;
  uid: string;
  lectures: LectureDoc[];
  classes: ClassDoc[];
  onRefreshLectures: () => void;
  onOpenLecture: (lectureId: string) => void;
}) {
  const { locale, t } = useI18n();
  const navigate = useNavigate();
  const m = t.curriculum.matrixPanel;
  const [baseData, setBaseData] = useState<CurriculumData | null>(null);
  const [overlay, setOverlay] = useState<CurriculumOverlay | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [levelFilter, setLevelFilter] = useState<CurriculumLevel | 'all'>('all');
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);

  // Unit drawer interactive state
  const [newTitle, setNewTitle] = useState('');
  const [newNotes, setNewNotes] = useState('');
  const [newIgsUrl, setNewIgsUrl] = useState('');
  const [newIsTemplate, setNewIsTemplate] = useState(isAdmin);
  const [attachLectureId, setAttachLectureId] = useState('');
  const [launchClassId, setLaunchClassId] = useState('');
  const [matrixPoolPuzzles, setMatrixPoolPuzzles] = useState<PoolPuzzleDoc[]>(
    []
  );
  const [selectedPoolIdsForNewLesson, setSelectedPoolIdsForNewLesson] =
    useState<Set<string>>(() => new Set());
  const [unitBusy, setUnitBusy] = useState(false);
  const [unitNotice, setUnitNotice] = useState<string | null>(null);
  const [unitError, setUnitError] = useState<string | null>(null);

  // Spark-safe single on-demand fetch of pool puzzles so 5x5 matrix shows matched puzzle counts & enables 1-click lesson assembly
  useEffect(() => {
    if (!isStaff) return;
    let cancelled = false;
    queryProblemPool({ kind: 'puzzle', maxResults: 400 })
      .then((items) => {
        if (!cancelled) setMatrixPoolPuzzles(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isStaff]);

  useEffect(() => {
    if (!launchClassId && classes.length > 0) {
      setLaunchClassId(classes[0].id);
    }
  }, [classes, launchClassId]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch('/curriculum/curriculum.json', { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(
            `Failed to load /curriculum/curriculum.json (HTTP ${res.status})`
          );
        }
        return (await res.json()) as CurriculumData;
      })
      .then((json) => {
        setBaseData(json);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load curriculum matrix.'
        );
        setLoading(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (locale === 'zh') {
      setOverlay(null);
      return;
    }
    const controller = new AbortController();
    fetch(`/curriculum/curriculum.${locale}.json`, { signal: controller.signal })
      .then(async (res) =>
        res.ok ? ((await res.json()) as CurriculumOverlay) : null
      )
      .then((json) => setOverlay(json))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setOverlay(null);
      });
    return () => controller.abort();
  }, [locale]);

  const data = useMemo<CurriculumData | null>(() => {
    if (!baseData) return null;
    if (!overlay) return baseData;
    return {
      ...baseData,
      rows: baseData.rows.map((r) => ({
        ...r,
        label: overlay.rows?.[r.levelTag] ?? r.label,
      })),
      columns: baseData.columns.map((c) => ({
        ...c,
        label: overlay.columns?.[c.pillar] ?? c.label,
      })),
      units: baseData.units.map((u) => {
        const translated = overlay.units?.[u.id];
        if (!translated) return u;
        return {
          ...u,
          title: translated.title ?? u.title,
          summary: translated.summary ?? u.summary,
          objectives: translated.objectives ?? u.objectives,
        };
      }),
    };
  }, [baseData, overlay]);

  const unitMap = useMemo(() => {
    const map = new Map<string, CurriculumUnit>();
    if (!data) return map;
    for (const unit of data.units) map.set(`${unit.row}-${unit.col}`, unit);
    return map;
  }, [data]);

  const colByNumber = useMemo(() => {
    const map = new Map<number, { pillar: CurriculumPillar; label: string }>();
    if (!data) return map;
    for (const c of data.columns) map.set(c.col, c);
    return map;
  }, [data]);

  const lecturesByUnitId = useMemo(() => {
    const map = new Map<string, LectureDoc[]>();
    for (const lec of lectures) {
      if (!lec.unitId) continue;
      const arr = map.get(lec.unitId) ?? [];
      arr.push(lec);
      map.set(lec.unitId, arr);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    }
    return map;
  }, [lectures]);

  const coverageStats = useMemo(() => {
    if (!data) return { unitsWithLessons: 0, totalLessons: 0 };
    let unitsWithLessons = 0;
    let totalLessons = 0;
    for (const u of data.units) {
      const list = lecturesByUnitId.get(u.id) ?? [];
      if (list.length > 0) {
        unitsWithLessons += 1;
        totalLessons += list.length;
      }
    }
    return { unitsWithLessons, totalLessons };
  }, [data, lecturesByUnitId]);

  const selectedUnit = useMemo(
    () =>
      selectedUnitId && data
        ? data.units.find((u) => u.id === selectedUnitId) ?? null
        : null,
    [selectedUnitId, data]
  );

  const selectedUnitLectures = useMemo(
    () => (selectedUnit ? lecturesByUnitId.get(selectedUnit.id) ?? [] : []),
    [selectedUnit, lecturesByUnitId]
  );

  const attachableLectures = useMemo(() => {
    if (!selectedUnit) return [];
    return lectures.filter(
      (l) =>
        l.level === selectedUnit.levelTag &&
        l.unitId !== selectedUnit.id &&
        (!l.isTemplate || isAdmin)
    );
  }, [lectures, selectedUnit, isAdmin]);

  const sortedRows = useMemo(
    () =>
      data
        ? [...data.rows]
            .sort((a, b) => a.row - b.row)
            .filter(
              (r) => levelFilter === 'all' || r.levelTag === levelFilter
            )
        : [],
    [data, levelFilter]
  );

  const sortedCols = useMemo(
    () => (data ? [...data.columns].sort((a, b) => a.col - b.col) : []),
    [data]
  );

  const openUnitDrawer = (unitId: string) => {
    setSelectedUnitId(unitId);
    setNewTitle('');
    setNewNotes('');
    setNewIgsUrl('');
    setNewIsTemplate(isAdmin);
    setAttachLectureId('');
    setSelectedPoolIdsForNewLesson(new Set());
    setUnitNotice(null);
    setUnitError(null);
  };

  const poolCountByUnitId = useMemo(() => {
    const map = new Map<string, number>();
    if (!isStaff || matrixPoolPuzzles.length === 0) return map;
    for (const u of CURRICULUM_UNITS_CATALOG) {
      let c = 0;
      for (const p of matrixPoolPuzzles) {
        if (puzzleMatchesCurriculumUnit(p, u.id)) c += 1;
      }
      if (c > 0) map.set(u.id, c);
    }
    return map;
  }, [isStaff, matrixPoolPuzzles]);

  const selectedUnitMatchingPool = useMemo(() => {
    if (!selectedUnit || !isStaff) return [];
    return matrixPoolPuzzles.filter((p) =>
      puzzleMatchesCurriculumUnit(p, selectedUnit.id)
    );
  }, [selectedUnit, isStaff, matrixPoolPuzzles]);

  const usedPuzzleIdsInSelectedUnit = useMemo(() => {
    const set = new Set<string>();
    for (const lec of selectedUnitLectures) {
      for (const pid of lec.puzzleIds) set.add(pid);
    }
    return set;
  }, [selectedUnitLectures]);

  const handleCreateUnitLecture = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedUnit || !newTitle.trim() || !uid) return;
    setUnitBusy(true);
    setUnitError(null);
    setUnitNotice(null);
    try {
      const colInfo = colByNumber.get(selectedUnit.col);
      const nextOrder = selectedUnitLectures.length + 1;
      const pickedIds = Array.from(selectedPoolIdsForNewLesson);
      await createLecture(
        {
          title: newTitle.trim(),
          level: selectedUnit.levelTag,
          stage: colInfo ? PILLAR_DEFAULT_STAGE[colInfo.pillar] : undefined,
          moduleName: selectedUnit.title,
          unitId: selectedUnit.id,
          puzzleIds: pickedIds,
          order: nextOrder,
          teacherNotes: newNotes.trim(),
          igsHomeworkUrl: newIgsUrl.trim(),
          published: true,
          isTemplate: isAdmin ? newIsTemplate : false,
        },
        uid
      );
      setNewTitle('');
      setNewNotes('');
      setNewIgsUrl('');
      setSelectedPoolIdsForNewLesson(new Set());
      setUnitNotice(fmt(m.createdLessonNotice, { num: nextOrder }));
      onRefreshLectures();
    } catch (err) {
      setUnitError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnitBusy(false);
    }
  };

  const handleAttachExistingLecture = async () => {
    if (!selectedUnit || !attachLectureId) return;
    setUnitBusy(true);
    setUnitError(null);
    setUnitNotice(null);
    try {
      const nextOrder = selectedUnitLectures.length + 1;
      await updateLecture(attachLectureId, {
        unitId: selectedUnit.id,
        moduleName: selectedUnit.title,
        order: nextOrder,
      });
      setAttachLectureId('');
      setUnitNotice(fmt(m.attachedLessonNotice, { num: nextOrder }));
      onRefreshLectures();
    } catch (err) {
      setUnitError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnitBusy(false);
    }
  };

  const handleMoveUnitLecture = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= selectedUnitLectures.length) return;
    const reordered = [...selectedUnitLectures];
    const [item] = reordered.splice(index, 1);
    reordered.splice(targetIdx, 0, item);
    if (!isAdmin && reordered.some((l) => l.isTemplate)) {
      setUnitError(m.templateReorderAdminOnly);
      return;
    }
    setUnitBusy(true);
    setUnitError(null);
    try {
      await reorderLectures(reordered.map((l) => l.id));
      onRefreshLectures();
    } catch (err) {
      setUnitError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnitBusy(false);
    }
  };

  const handleDetachUnitLecture = async (lec: LectureDoc) => {
    if (lec.isTemplate && !isAdmin) {
      setUnitError(m.templateReorderAdminOnly);
      return;
    }
    setUnitBusy(true);
    setUnitError(null);
    try {
      await updateLecture(lec.id, { unitId: null });
      onRefreshLectures();
    } catch (err) {
      setUnitError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnitBusy(false);
    }
  };

  const handleLaunchInClass = async (lec: LectureDoc) => {
    if (!launchClassId) return;
    setUnitBusy(true);
    setUnitError(null);
    try {
      const targetClass = classes.find((c) => c.id === launchClassId);
      let lectureIdToOpen = lec.id;
      if (lec.isTemplate) {
        // Reuse existing clone for this class or clone cleanly so master template stays untouched
        const existingClone = lectures.find(
          (l) =>
            !l.isTemplate &&
            l.templateId === lec.id &&
            (l.classId === launchClassId ||
              Boolean(targetClass?.assignedLectureIds.includes(l.id)))
        );
        if (existingClone) {
          lectureIdToOpen = existingClone.id;
        } else {
          lectureIdToOpen = await cloneLectureTemplate({
            template: lec,
            targetClassId: launchClassId,
            targetClassName: targetClass?.name ?? null,
            actorUid: uid,
            published: true,
          });
          await assignLectureToClass(launchClassId, lectureIdToOpen);
          onRefreshLectures();
        }
      } else if (
        targetClass &&
        !targetClass.assignedLectureIds.includes(lec.id)
      ) {
        await assignLectureToClass(launchClassId, lec.id);
      }
      navigate(
        `/academy/class/${launchClassId}?tab=live&lectureId=${encodeURIComponent(lectureIdToOpen)}`
      );
    } catch (err) {
      setUnitError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnitBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-[30vh] items-center justify-center rounded-xl border border-stone-200 bg-white text-sm text-stone-500">
        {t.curriculum.loading}
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-red-900">
        <h2 className="text-sm font-semibold">{t.curriculum.failedTitle}</h2>
        <p className="mt-1 font-mono text-xs">{error}</p>
      </div>
    );
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setLevelFilter('all')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
              levelFilter === 'all'
                ? 'bg-stone-900 text-white'
                : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
            }`}
          >
            {fmt(t.curriculum.allTiers, { count: data.units.length })}
          </button>
          {[...data.rows]
            .sort((a, b) => a.row - b.row)
            .map((rowMeta) => (
              <button
                key={rowMeta.row}
                type="button"
                onClick={() => setLevelFilter(rowMeta.levelTag)}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
                  levelFilter === rowMeta.levelTag
                    ? 'bg-stone-900 text-white'
                    : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                {rowMeta.label}
              </button>
            ))}
        </div>

        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
          {fmt(m.coverageSummary, {
            units: coverageStats.unitsWithLessons,
            totalUnits: data.units.length,
            lessons: coverageStats.totalLessons,
          })}
        </span>
      </div>

      <p className="text-xs text-stone-500">{m.introHint}</p>

      <div className="overflow-x-auto rounded-2xl border border-stone-200 bg-white shadow-xs">
        <div className="min-w-[860px]">
          <div className="grid grid-cols-[175px_repeat(5,minmax(0,1fr))] border-b border-stone-200 bg-stone-50">
            <div className="p-3.5 text-xs font-semibold uppercase tracking-wide text-stone-500">
              {t.curriculum.tierPillarHeader}
            </div>
            {sortedCols.map((colMeta) => (
              <div
                key={colMeta.col}
                className="border-l border-stone-200 p-3.5"
              >
                <p className="text-sm font-bold text-stone-900">
                  {colMeta.label}
                </p>
                <p className="text-[11px] uppercase tracking-wider text-stone-500">
                  {colMeta.pillar}
                </p>
              </div>
            ))}
          </div>

          <div className="divide-y divide-stone-200">
            {sortedRows.map((rowMeta) => (
              <div
                key={rowMeta.row}
                className="grid grid-cols-[175px_repeat(5,minmax(0,1fr))]"
              >
                <div className="flex flex-col justify-center bg-stone-50/60 p-3.5">
                  <span
                    className={`inline-block w-fit rounded-md border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
                      LEVEL_BADGE_STYLES[rowMeta.levelTag]
                    }`}
                  >
                    {rowMeta.levelTag}
                  </span>
                  <p className="mt-1.5 text-xs font-semibold text-stone-800">
                    {rowMeta.label}
                  </p>
                </div>

                {sortedCols.map((colMeta) => {
                  const unit = unitMap.get(`${rowMeta.row}-${colMeta.col}`);
                  if (!unit) {
                    return (
                      <div
                        key={colMeta.col}
                        className="border-l border-stone-200 p-3 text-xs text-stone-400"
                      >
                        —
                      </div>
                    );
                  }
                  const unitLecs = lecturesByUnitId.get(unit.id) ?? [];
                  return (
                    <button
                      key={unit.id}
                      type="button"
                      onClick={() => openUnitDrawer(unit.id)}
                      className={`flex h-full cursor-pointer flex-col justify-between border-l border-stone-200 p-3 text-left transition ${
                        unitLecs.length > 0
                          ? 'bg-emerald-50/25 hover:bg-emerald-50/60'
                          : 'bg-white hover:bg-stone-50'
                      }`}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-1.5">
                          <h2 className="text-xs font-bold leading-snug text-stone-900">
                            {unit.title}
                          </h2>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                              unitLecs.length > 0
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-stone-100 text-stone-500'
                            }`}
                          >
                            {unitLecs.length > 0
                              ? fmt(m.cellLessonsCount, {
                                  count: unitLecs.length,
                                })
                              : m.cellEmpty}
                          </span>
                        </div>

                        {unitLecs.length > 0 ? (
                          <ul className="mt-2 space-y-1">
                            {unitLecs.slice(0, 3).map((lec, idx) => (
                              <li
                                key={lec.id}
                                className="flex items-center gap-1 truncate text-[11px] text-stone-700"
                              >
                                <span className="shrink-0 rounded bg-amber-100 px-1 text-[10px] font-bold text-amber-900">
                                  {fmt(m.lessonNumShort, { num: idx + 1 })}
                                </span>
                                <span className="truncate font-medium">
                                  {lec.title}
                                </span>
                              </li>
                            ))}
                            {unitLecs.length > 3 && (
                              <li className="text-[10px] font-semibold text-stone-500">
                                {fmt(m.moreLessons, {
                                  count: unitLecs.length - 3,
                                })}
                              </li>
                            )}
                          </ul>
                        ) : (
                          <p className="mt-1 line-clamp-2 text-[11px] text-stone-500">
                            {unit.summary}
                          </p>
                        )}
                      </div>
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-amber-700">
                          {isStaff ? m.manageCellCta : t.curriculum.detailsCta}
                        </span>
                        {isStaff && (poolCountByUnitId.get(unit.id) ?? 0) > 0 && (
                          <span className="rounded-full bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                            📚{' '}
                            {fmt(m.matchedPoolBadge, {
                              count: poolCountByUnitId.get(unit.id) ?? 0,
                            })}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {selectedUnit && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-stone-900/40"
          onClick={() => setSelectedUnitId(null)}
        >
          <div
            className="flex h-full w-full max-w-xl flex-col overflow-y-auto bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-4">
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase ${
                      LEVEL_BADGE_STYLES[selectedUnit.levelTag]
                    }`}
                  >
                    {selectedUnit.levelTag}
                  </span>
                  {colByNumber.get(selectedUnit.col) && (
                    <span className="rounded-md bg-stone-100 px-2 py-0.5 text-[10px] font-semibold text-stone-700">
                      {colByNumber.get(selectedUnit.col)!.label}
                    </span>
                  )}
                </div>
                <h2 className="mt-1.5 text-lg font-bold text-stone-900">
                  {selectedUnit.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedUnitId(null)}
                className="cursor-pointer rounded-lg border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
              >
                {t.common.close}
              </button>
            </div>

            <p className="mt-3 text-xs text-stone-600">{selectedUnit.summary}</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {selectedUnit.objectives.map((obj, idx) => (
                <span
                  key={idx}
                  className="rounded-full bg-stone-100 px-2.5 py-0.5 text-[11px] text-stone-700"
                >
                  {idx + 1}. {obj}
                </span>
              ))}
            </div>

            {unitError && (
              <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {unitError}
              </div>
            )}
            {unitNotice && (
              <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800">
                ✓ {unitNotice}
              </div>
            )}

            {/* Ordered Lectures in this Syllabus Unit */}
            <div className="mt-5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-stone-900">
                  {fmt(m.orderedListHeading, {
                    count: selectedUnitLectures.length,
                  })}
                </h3>
                {isStaff && classes.length > 0 && selectedUnitLectures.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-stone-500">
                      {m.targetClassLabel}
                    </span>
                    <select
                      value={launchClassId}
                      onChange={(e) => setLaunchClassId(e.target.value)}
                      className="rounded-md border border-stone-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-800"
                    >
                      {classes.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {selectedUnitLectures.length === 0 ? (
                <p className="rounded-xl border border-dashed border-stone-300 bg-stone-50 p-4 text-xs text-stone-500">
                  {m.emptyUnitLessons}
                </p>
              ) : (
                <div className="space-y-2">
                  {selectedUnitLectures.map((lec, idx) => (
                    <div
                      key={lec.id}
                      className="rounded-xl border border-stone-200 bg-stone-50/70 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-bold text-white">
                              {fmt(m.lessonNumBadge, { num: idx + 1 })}
                            </span>
                            {lec.isTemplate && (
                              <span className="rounded-md bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                                {t.curriculum.lectures.templateBadge}
                              </span>
                            )}
                            <span className="text-[11px] text-stone-500">
                              {fmt(t.curriculum.lectures.puzzlesCount, {
                                count: lec.puzzleIds.length,
                              })}
                            </span>
                          </div>
                          <p className="mt-1 text-sm font-bold text-stone-900">
                            {lec.title}
                          </p>
                          {lec.teacherNotes && (
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-stone-600">
                              {lec.teacherNotes}
                            </p>
                          )}
                        </div>

                        {isStaff && (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={unitBusy || idx === 0}
                              onClick={() => void handleMoveUnitLecture(idx, -1)}
                              title={t.curriculum.lectures.moveUp}
                              className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-bold text-stone-700 hover:bg-stone-100 disabled:opacity-35"
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              disabled={
                                unitBusy ||
                                idx === selectedUnitLectures.length - 1
                              }
                              onClick={() => void handleMoveUnitLecture(idx, 1)}
                              title={t.curriculum.lectures.moveDown}
                              className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-bold text-stone-700 hover:bg-stone-100 disabled:opacity-35"
                            >
                              ↓
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedUnitId(null);
                            onOpenLecture(lec.id);
                          }}
                          className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-stone-800 hover:bg-stone-100"
                        >
                          ✏️ {m.openEditLectureBtn}
                        </button>
                        {isStaff && classes.length > 0 && (
                          <button
                            type="button"
                            disabled={unitBusy || !launchClassId}
                            onClick={() => void handleLaunchInClass(lec)}
                            className="cursor-pointer rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                          >
                            🚀 {m.launchToClassBtn}
                          </button>
                        )}
                        {isStaff && (!lec.isTemplate || isAdmin) && (
                          <button
                            type="button"
                            disabled={unitBusy}
                            onClick={() => void handleDetachUnitLecture(lec)}
                            className="ml-auto cursor-pointer text-[11px] font-semibold text-stone-400 hover:text-rose-600"
                          >
                            {m.detachFromUnitBtn}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Staff Quick-Create Next Ordered Lesson in This Unit */}
            {isStaff && (
              <div className="mt-6 space-y-4 border-t border-stone-200 pt-5">
                <form
                  onSubmit={(e) => void handleCreateUnitLecture(e)}
                  className="space-y-2.5 rounded-xl border border-amber-200 bg-amber-50/50 p-4"
                >
                  <h4 className="text-xs font-bold text-amber-950">
                    {fmt(m.addLessonHeading, {
                      num: selectedUnitLectures.length + 1,
                    })}
                  </h4>
                  <input
                    type="text"
                    required
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder={m.lessonTitlePlaceholder}
                    className="w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs text-stone-900"
                  />

                  {/* Rapid 1-Click Matched Pool Selector for This Curriculum Unit */}
                  {selectedUnitMatchingPool.length > 0 && (
                    <div className="space-y-1.5 rounded-lg border border-indigo-200 bg-white p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <p className="text-[11px] font-bold text-indigo-950">
                          ⚡{' '}
                          {fmt(m.unitMatchedPoolHeading, {
                            count: selectedUnitMatchingPool.length,
                            picked: selectedPoolIdsForNewLesson.size,
                          })}
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            const unused = selectedUnitMatchingPool
                              .filter((p) => !usedPuzzleIdsInSelectedUnit.has(p.id))
                              .slice(0, 6);
                            const list =
                              unused.length > 0
                                ? unused
                                : selectedUnitMatchingPool.slice(0, 6);
                            setSelectedPoolIdsForNewLesson(
                              new Set(list.map((p) => p.id))
                            );
                          }}
                          className="cursor-pointer rounded bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-800 hover:bg-indigo-100"
                        >
                          {m.autoPick6Btn}
                        </button>
                      </div>
                      <div className="max-h-40 space-y-1 overflow-y-auto pr-1">
                        {selectedUnitMatchingPool.map((p) => {
                          const checked = selectedPoolIdsForNewLesson.has(p.id);
                          const alreadyUsed = usedPuzzleIdsInSelectedUnit.has(
                            p.id
                          );
                          return (
                            <label
                              key={p.id}
                              className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2 py-1 text-[11px] ${
                                checked
                                  ? 'border-indigo-400 bg-indigo-50/70 font-semibold text-indigo-950'
                                  : 'border-stone-200 bg-stone-50/50 text-stone-700 hover:bg-stone-100'
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedPoolIdsForNewLesson((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(p.id)) next.delete(p.id);
                                      else next.add(p.id);
                                      return next;
                                    })
                                  }
                                  className="h-3.5 w-3.5 accent-indigo-600"
                                />
                                <span className="truncate">{p.title}</span>
                              </span>
                              <span className="shrink-0 text-[10px] text-stone-400">
                                {alreadyUsed ? m.usedInUnitBadge : p.stage ?? ''}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <textarea
                    rows={2}
                    value={newNotes}
                    onChange={(e) => setNewNotes(e.target.value)}
                    placeholder={t.curriculum.lectures.notesPlaceholder}
                    className="w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs text-stone-900"
                  />
                  <input
                    type="url"
                    value={newIgsUrl}
                    onChange={(e) => setNewIgsUrl(e.target.value)}
                    placeholder={t.curriculum.lectures.igsUrlLabel}
                    className="w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs text-stone-900"
                  />
                  {isAdmin && (
                    <label className="flex items-center gap-2 text-[11px] font-semibold text-indigo-900">
                      <input
                        type="checkbox"
                        checked={newIsTemplate}
                        onChange={(e) => setNewIsTemplate(e.target.checked)}
                      />
                      {t.curriculum.lectures.markAsTemplateLabel}
                    </label>
                  )}
                  <button
                    type="submit"
                    disabled={unitBusy || !newTitle.trim()}
                    className="w-full cursor-pointer rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-40"
                  >
                    +{' '}
                    {fmt(m.createLessonSubmitBtn, {
                      num: selectedUnitLectures.length + 1,
                    })}
                  </button>
                </form>

                {/* Quick Attach Existing Lecture */}
                {attachableLectures.length > 0 && (
                  <div className="rounded-xl border border-stone-200 bg-stone-50 p-3.5">
                    <p className="text-xs font-bold text-stone-800">
                      {m.attachExistingHeading}
                    </p>
                    <div className="mt-2 flex items-center gap-2">
                      <select
                        value={attachLectureId}
                        onChange={(e) => setAttachLectureId(e.target.value)}
                        className="min-w-0 flex-1 rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-800"
                      >
                        <option value="">{m.attachExistingPlaceholder}</option>
                        {attachableLectures.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.isTemplate ? '⭐ ' : ''}
                            {l.title} ({l.puzzleIds.length})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={unitBusy || !attachLectureId}
                        onClick={() => void handleAttachExistingLecture()}
                        className="shrink-0 cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
                      >
                        {m.attachBtn}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export default CurriculumPage;
