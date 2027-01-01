import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardPoint,
} from './AuthorGoBoard';
import { VariationTreeGraph } from './VariationTreeGraph';
import { WarmupRunner } from './WarmupRunner';
import { useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import {
  formatStudentObjective,
  formatStudentPuzzleTitle,
  sanitizeStudentText,
} from '../lib/localizePuzzleText';
import type { GameMove } from '../lib/goEngine';
import {
  playCorrectChime,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import { buildUnifiedMoveTree, resolveTreePath } from '../lib/variationTree';
import {
  fromAcademyPuzzle,
  isSolvable,
  judgeStudentMove,
  toStudentPuzzles,
  type WarmupMoveNode,
} from '../lib/warmupAdapter';
import {
  assignLectureToClass,
  unassignLectureFromClass,
} from '../services/classService';
import { updateLecture, type LectureDoc } from '../services/lectureService';
import { fetchPuzzlesByIds, type PoolPuzzleDoc } from '../services/poolService';
import {
  emptyProgress,
  getDueReviewPuzzleIds,
  recordWorkbookPuzzleOutcome,
  recordWorkbookRushSession,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { ClassDoc, UserProfile } from '../types/models';

type CleanWorkbookTab = 'review' | 'lectures' | 'rush';

function getPreferredReply(
  children: readonly WarmupMoveNode[],
  kind: 'right' | 'wrong'
): WarmupMoveNode | null {
  if (children.length === 0) return null;
  if (kind === 'right') {
    return children.find((c) => c.outcome === 'right') ?? children[0];
  }
  return children.find((c) => c.outcome === 'wrong') ?? children[0];
}

interface CleanClassWorkbookProps {
  classDoc: ClassDoc;
  profile: UserProfile;
  isTeacherView: boolean;
  allLectures: readonly LectureDoc[];
  /** Optional lesson pre-selected when jumping from Student Growth Curriculum. */
  initialLectureId?: string | null;
}

export function CleanClassWorkbook({
  classDoc,
  profile,
  isTeacherView,
  allLectures,
  initialLectureId = null,
}: CleanClassWorkbookProps) {
  const { locale, t } = useI18n();
  const cw = t.classPage.cleanWorkbook;

  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);
  const [assignedPuzzles, setAssignedPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [vaultExtraPuzzles, setVaultExtraPuzzles] = useState<PoolPuzzleDoc[]>(
    []
  );
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<CleanWorkbookTab>('lectures');
  const [lectureFilter, setLectureFilter] = useState<string>(
    initialLectureId ?? 'all'
  );
  const [addLectureId, setAddLectureId] = useState('');
  const [busy, setBusy] = useState(false);

  // Solver state
  const [puzzleIndex, setPuzzleIndex] = useState(0);
  const [playedMoves, setPlayedMoves] = useState<GameMove[]>([]);
  const [branchCursor, setBranchCursor] = useState<WarmupMoveNode[]>([]);
  const [playState, setPlayState] = useState<
    'playing' | 'waiting' | 'solved' | 'wrong'
  >('playing');
  const [hadMistake, setHadMistake] = useState(false);
  const [showSolutionTree, setShowSolutionTree] = useState(false);
  const [solutionPath, setSolutionPath] = useState<number[]>([]);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const replyTimerRef = useRef<number | null>(null);
  // Persists across Retry clicks within this session so fail -> reset -> solve or viewing solution
  // cannot farm clean first-try credit (Claude P0-3).
  const taintedPuzzleIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      if (replyTimerRef.current !== null) {
        window.clearTimeout(replyTimerRef.current);
      }
    };
  }, []);

  // Subscribe to student's growth/SRS progress
  useEffect(() => {
    return subscribeToStudentProgress(
      profile.uid,
      setProgress,
      () => {}
    );
  }, [profile.uid]);

  const assignedLectures = useMemo(() => {
    const set = new Set(classDoc.assignedLectureIds);
    return allLectures.filter((l) => set.has(l.id));
  }, [allLectures, classDoc.assignedLectureIds]);

  const unassignedLectures = useMemo(() => {
    const set = new Set(classDoc.assignedLectureIds);
    return allLectures.filter((l) => !set.has(l.id));
  }, [allLectures, classDoc.assignedLectureIds]);

  // Fetch puzzles for all assigned lectures
  useEffect(() => {
    const allIds = Array.from(
      new Set(assignedLectures.flatMap((l) => l.puzzleIds))
    );
    if (allIds.length === 0) {
      setAssignedPuzzles([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetchPuzzlesByIds(allIds)
      .then((docs) => {
        if (!cancelled) setAssignedPuzzles(docs);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [assignedLectures]);

  // Fetch any Vault puzzles not already in assignedPuzzles
  useEffect(() => {
    const assignedIds = new Set(assignedPuzzles.map((p) => p.id));
    const missing = progress.vaultPuzzleIds.filter(
      (id) => !assignedIds.has(id)
    );
    if (missing.length === 0) {
      setVaultExtraPuzzles([]);
      return;
    }
    let cancelled = false;
    fetchPuzzlesByIds(missing).then((docs) => {
      if (!cancelled) setVaultExtraPuzzles(docs);
    });
    return () => {
      cancelled = true;
    };
  }, [assignedPuzzles, progress.vaultPuzzleIds]);

  const puzzleById = useMemo(() => {
    const map = new Map<string, PoolPuzzleDoc>();
    for (const p of assignedPuzzles) map.set(p.id, p);
    for (const p of vaultExtraPuzzles) map.set(p.id, p);
    return map;
  }, [assignedPuzzles, vaultExtraPuzzles]);

  // Spaced-Repetition "Due Today" puzzle queue
  const dueReviewPuzzles = useMemo(() => {
    const candidateIds = Array.from(
      new Set([
        ...progress.vaultPuzzleIds,
        ...assignedPuzzles.map((p) => p.id),
      ])
    );
    const dueIds = getDueReviewPuzzleIds(progress, candidateIds);
    return dueIds
      .map((id) => puzzleById.get(id))
      .filter((p): p is PoolPuzzleDoc => p !== undefined);
  }, [progress, assignedPuzzles, puzzleById]);

  const vaultMistakePuzzles = useMemo(
    () =>
      progress.vaultPuzzleIds
        .map((id) => puzzleById.get(id))
        .filter((p): p is PoolPuzzleDoc => p !== undefined),
    [progress.vaultPuzzleIds, puzzleById]
  );

  const lectureFilteredPuzzles = useMemo(() => {
    if (lectureFilter === 'mistakes') return vaultMistakePuzzles;
    if (lectureFilter === 'all') return assignedPuzzles;
    const lec = assignedLectures.find((l) => l.id === lectureFilter);
    if (!lec) return assignedPuzzles;
    return lec.puzzleIds
      .map((id) => puzzleById.get(id))
      .filter((p): p is PoolPuzzleDoc => p !== undefined);
  }, [lectureFilter, vaultMistakePuzzles, assignedLectures, assignedPuzzles, puzzleById]);

  const activeList = tab === 'review' ? dueReviewPuzzles : lectureFilteredPuzzles;
  // Pin the just-solved mistake puzzle so Firestore shrinking vaultPuzzleIds never yanks the board away before the child reads "Super!" (Claude 3b)
  const [pinnedSolvedPuzzle, setPinnedSolvedPuzzle] =
    useState<PoolPuzzleDoc | null>(null);
  const currentPoolPuzzle =
    pinnedSolvedPuzzle ?? activeList[puzzleIndex] ?? null;

  const currentWarmupPuzzle = useMemo(
    () => (currentPoolPuzzle ? fromAcademyPuzzle(currentPoolPuzzle) : null),
    [currentPoolPuzzle]
  );

  const canSolve = currentWarmupPuzzle !== null && isSolvable(currentWarmupPuzzle);

  const variationRoots = useMemo(
    () => (currentPoolPuzzle ? buildUnifiedMoveTree(currentPoolPuzzle) : []),
    [currentPoolPuzzle]
  );

  const resetPuzzlePlay = useCallback((puzzle: PoolPuzzleDoc | null) => {
    if (replyTimerRef.current !== null) {
      window.clearTimeout(replyTimerRef.current);
      replyTimerRef.current = null;
    }
    setPlayedMoves([]);
    setBranchCursor(puzzle ? fromAcademyPuzzle(puzzle).moves : []);
    setPlayState('playing');
    setHadMistake(Boolean(puzzle && taintedPuzzleIdsRef.current.has(puzzle.id)));
    setShowSolutionTree(false);
    setSolutionPath([]);
    setFeedback(null);
  }, []);

  useEffect(() => {
    setPinnedSolvedPuzzle(null);
    setPuzzleIndex(0);
  }, [tab, lectureFilter]);

  const activePuzzleId = currentPoolPuzzle?.id ?? null;
  const lastResetIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (pinnedSolvedPuzzle) return;
    if (puzzleIndex >= activeList.length && activeList.length > 0) {
      setPuzzleIndex(0);
      return;
    }
    if (lastResetIdRef.current !== activePuzzleId) {
      lastResetIdRef.current = activePuzzleId;
      resetPuzzlePlay(currentPoolPuzzle);
    }
  }, [
    pinnedSolvedPuzzle,
    activePuzzleId,
    currentPoolPuzzle,
    activeList.length,
    puzzleIndex,
    resetPuzzlePlay,
  ]);

  // Compute rendered board: either Solution Tree inspection OR live solving play
  const boardRender = useMemo(() => {
    if (!currentPoolPuzzle) {
      return { stones: [], lastMove: null as BoardPoint | null, toPlay: 'B' as const };
    }
    if (showSolutionTree && solutionPath.length > 0) {
      const resolved = resolveTreePath(variationRoots, solutionPath);
      const snap = replayVariationToStep(
        currentPoolPuzzle.boardSize,
        currentPoolPuzzle.stones,
        currentPoolPuzzle.toPlay,
        resolved.moves,
        resolved.moves.length
      );
      return {
        stones: snap.stones,
        lastMove: snap.lastMove,
        toPlay: snap.toPlay,
      };
    }
    const snap = replayVariationToStep(
      currentPoolPuzzle.boardSize,
      currentPoolPuzzle.stones,
      currentPoolPuzzle.toPlay,
      playedMoves,
      playedMoves.length
    );
    return {
      stones: snap.stones,
      lastMove: snap.lastMove,
      toPlay: snap.toPlay,
    };
  }, [
    currentPoolPuzzle,
    showSolutionTree,
    solutionPath,
    variationRoots,
    playedMoves,
  ]);

  const cropBounds = useMemo(() => {
    if (!currentPoolPuzzle || !zoomLocal || currentPoolPuzzle.boardSize <= 9) {
      return null;
    }
    const pts: BoardPoint[] = currentPoolPuzzle.stones.map((s) => ({
      x: s.x,
      y: s.y,
    }));
    for (const r of currentPoolPuzzle.rightMoves ?? []) {
      if ('x' in r && 'y' in r) pts.push({ x: r.x, y: r.y });
    }
    return pts.length > 0
      ? computeCropBounds(currentPoolPuzzle.boardSize, pts, 3)
      : null;
  }, [currentPoolPuzzle, zoomLocal]);

  const handleBoardClick = async (x: number, y: number) => {
    if (!currentPoolPuzzle || !currentWarmupPuzzle) return;
    if (showSolutionTree || playState !== 'playing') return;
    if (boardRender.stones.some((s) => s.x === x && s.y === y)) return;

    const verdict = judgeStudentMove(currentWarmupPuzzle.unlistedPolicy, branchCursor, x, y);
    if (verdict.kind === 'unconfirmed') {
      const { statusUncovered, statusNotReady } = t.classPage.warmup.runner;
      setFeedback(canSolve ? statusUncovered : statusNotReady);
      return;
    }

    playStoneClick();
    const move: GameMove = { type: 'play', color: boardRender.toPlay, x, y };
    const nextMoves = [...playedMoves, move];

    const matched = verdict.node;
    if (!matched || verdict.kind === 'wrong') {
      taintedPuzzleIdsRef.current.add(currentPoolPuzzle.id);
      setPlayedMoves(nextMoves);
      setHadMistake(true);
      const refutationReply = matched
        ? getPreferredReply(matched.children, 'wrong')
        : null;
      if (!isTeacherView) {
        void recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentPoolPuzzle.id,
          solvedClean: false,
          fromVault: progress.vaultPuzzleIds.includes(currentPoolPuzzle.id),
        }).catch(() => {});
      }
      // Show WHY a wrong move fails by auto-playing the opponent's refutation reply (Claude P0-2)!
      if (refutationReply) {
        setPlayState('waiting');
        replyTimerRef.current = window.setTimeout(() => {
          const refMove: GameMove = refutationReply.pass
            ? { type: 'pass', color: refutationReply.color }
            : {
                type: 'play',
                color: refutationReply.color,
                x: refutationReply.x ?? 0,
                y: refutationReply.y ?? 0,
              };
          setPlayedMoves([...nextMoves, refMove]);
          playWrongTone();
          setPlayState('wrong');
          const rawComment = refutationReply.comment || matched?.comment || '';
          setFeedback(
            rawComment
              ? sanitizeStudentText(rawComment, locale)
              : locale === 'de'
                ? 'Schau, wie der Gegner jetzt antwortet! Probiere es noch einmal.'
                : locale === 'zh'
                  ? '看对手的反击！再试一手吧。'
                  : 'See how the opponent refutes that! Try again.'
          );
        }, 280);
        return;
      }
      setPlayState('wrong');
      playWrongTone();
      setFeedback(
        matched?.comment ? sanitizeStudentText(matched.comment, locale) : cw.wrongTryAgain
      );
      return;
    }

    // Correct move! Check if opponent has a reply
    const reply = getPreferredReply(matched.children, 'right');
    setPlayedMoves(nextMoves);
    if (!reply) {
      setPlayState('solved');
      playCorrectChime();
      const wasInVault = progress.vaultPuzzleIds.includes(currentPoolPuzzle.id);
      const isClean = !hadMistake && !taintedPuzzleIdsRef.current.has(currentPoolPuzzle.id);
      if (lectureFilter === 'mistakes' && wasInVault && isClean) {
        setPinnedSolvedPuzzle(currentPoolPuzzle);
      }
      const sameVisitHint =
        wasInVault && !isClean
          ? locale === 'de'
            ? 'Richtig! Morgen zählt es.'
            : locale === 'zh'
              ? '答对了！先记住这一手，明天一次做对就算攻克。'
              : 'Correct! Remember it for tomorrow to clear it.'
          : null;
      setFeedback(
        sameVisitHint ??
          (matched.comment ? sanitizeStudentText(matched.comment, locale) : cw.solvedCleanMsg)
      );
      if (!isTeacherView) {
        void recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentPoolPuzzle.id,
          solvedClean: isClean,
          fromVault: wasInVault,
        }).catch(() => {});
      }
      return;
    }

    setPlayState('waiting');
    replyTimerRef.current = window.setTimeout(() => {
      const replyMove: GameMove = reply.pass
        ? { type: 'pass', color: reply.color }
        : {
            type: 'play',
            color: reply.color,
            x: reply.x ?? 0,
            y: reply.y ?? 0,
          };
      const afterReply = [...nextMoves, replyMove];
      setPlayedMoves(afterReply);
      playStoneClick();
      if (reply.children.length === 0) {
        setPlayState('solved');
        playCorrectChime();
        const wasInVault = progress.vaultPuzzleIds.includes(currentPoolPuzzle.id);
        const isClean = !hadMistake && !taintedPuzzleIdsRef.current.has(currentPoolPuzzle.id);
        if (lectureFilter === 'mistakes' && wasInVault && isClean) {
          setPinnedSolvedPuzzle(currentPoolPuzzle);
        }
        const sameVisitHint =
          wasInVault && !isClean
            ? locale === 'de'
              ? 'Richtig! Morgen zählt es.'
              : locale === 'zh'
                ? '答对了！先记住这一手，明天一次做对就算攻克。'
                : 'Correct! Remember it for tomorrow to clear it.'
            : null;
        setFeedback(
          sameVisitHint ??
            (reply.comment ? sanitizeStudentText(reply.comment, locale) : cw.solvedCleanMsg)
        );
        if (!isTeacherView) {
          void recordWorkbookPuzzleOutcome({
            uid: profile.uid,
            puzzleId: currentPoolPuzzle.id,
            solvedClean: isClean,
            fromVault: wasInVault,
          }).catch(() => {});
        }
      } else {
        setBranchCursor(reply.children);
        setPlayState('playing');
      }
    }, 320);
  };

  useEffect(() => {
    if (initialLectureId) {
      setTab('lectures');
      setLectureFilter(initialLectureId);
    }
  }, [initialLectureId]);

  // Default to the latest released lesson so students IMMEDIATELY see teacher notes & today's boards
  const hasAutoPickedLatestRef = useRef(Boolean(initialLectureId));
  useEffect(() => {
    if (hasAutoPickedLatestRef.current || assignedLectures.length === 0) return;
    hasAutoPickedLatestRef.current = true;
    const latest = assignedLectures[assignedLectures.length - 1];
    if (latest) setLectureFilter(latest.id);
  }, [assignedLectures]);

  const handleAssignLecture = async () => {
    if (!addLectureId) return;
    setBusy(true);
    try {
      const target = allLectures.find((l) => l.id === addLectureId);
      if (target && !target.published) {
        await updateLecture(addLectureId, { published: true });
      }
      await assignLectureToClass(classDoc.id, addLectureId);
      setAddLectureId('');
    } finally {
      setBusy(false);
    }
  };

  const igsLinks = useMemo(
    () =>
      assignedLectures.filter(
        (l) => l.igsHomeworkUrl.trim() || l.igsHomeworkNote.trim()
      ),
    [assignedLectures]
  );

  const rushPuzzles = useMemo(
    () => toStudentPuzzles(assignedPuzzles),
    [assignedPuzzles]
  );

  const selectedLessonDoc = useMemo(
    () =>
      lectureFilter !== 'all'
        ? assignedLectures.find((l) => l.id === lectureFilter) ?? null
        : assignedLectures.length === 1
          ? assignedLectures[0]
          : null,
    [assignedLectures, lectureFilter]
  );

  const activeSolutionNode = useMemo(
    () =>
      solutionPath.length > 0
        ? resolveTreePath(variationRoots, solutionPath).node
        : null,
    [variationRoots, solutionPath]
  );

  // Suppress unused helper warnings while standalone SRS/Rush drills remain cleanly tucked away
  void dueReviewPuzzles;
  void rushPuzzles;
  void setTab;
  void tab;
  void WarmupRunner;
  void recordWorkbookRushSession;

  return (
    <div className="space-y-4">
      {/* Primary After-Class Homework Card: Guojuan Internet Go School */}
      <div className="rounded-2xl border-2 border-indigo-200/90 bg-gradient-to-r from-indigo-50/80 via-white to-amber-50/40 p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="max-w-2xl">
            <h2 className="text-sm font-extrabold text-indigo-950">
              🌐{' '}
              {locale === 'zh'
                ? '课后作业：班级对弈 + IGS 刷题'
                : locale === 'de'
                  ? 'Hausaufgaben: Partien und Internet Go School'
                  : 'Homework: Games & Internet Go School'}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-stone-600">
              {classDoc.igsHomeworkNote.trim() || cw.igsDefaultSubtitle}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {igsLinks.map((lec) =>
              lec.igsHomeworkUrl.trim() ? (
                <a
                  key={lec.id}
                  href={lec.igsHomeworkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-indigo-700"
                >
                  {lec.title} ↗
                </a>
              ) : null
            )}
            <a
              href="https://internetgoschool.com"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-xl border border-indigo-300 bg-white px-3.5 py-2 text-xs font-bold text-indigo-900 hover:bg-indigo-50"
            >
              {cw.igsOpenSiteBtn}
            </a>
          </div>
        </div>
      </div>

      {/* Teacher Compact Lesson Release Bar */}
      {isTeacherView && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-bold text-stone-700">
              📘 {cw.teacherAssignedCount}: {assignedLectures.length}
            </span>
            {assignedLectures.map((lec) => (
              <span
                key={lec.id}
                className="inline-flex items-center gap-1 rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-xs font-medium text-stone-800"
              >
                {lec.title}
                <button
                  type="button"
                  onClick={() =>
                    void unassignLectureFromClass(classDoc.id, lec.id)
                  }
                  className="ml-0.5 cursor-pointer text-stone-400 hover:text-rose-600"
                  title={t.common.cancel}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          {unassignedLectures.length > 0 && (
            <div className="flex items-center gap-1.5">
              <select
                value={addLectureId}
                onChange={(e) => setAddLectureId(e.target.value)}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs"
              >
                <option value="">{cw.addLecturePlaceholder}</option>
                {unassignedLectures.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.title} ({l.puzzleIds.length})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!addLectureId || busy}
                onClick={() => void handleAssignLecture()}
                className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
              >
                + {cw.addLectureBtn}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Clean Lesson Summary Selector Bar (Practice / Rush Drills Hidden) */}
      <div className="space-y-2.5 rounded-2xl border border-stone-200 bg-white px-4 py-3.5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-extrabold text-stone-900">
            📚 {cw.lessonSummaryHeading} ({assignedPuzzles.length})
          </h3>
        </div>
        {(assignedLectures.length > 0 || vaultMistakePuzzles.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {vaultMistakePuzzles.length > 0 && (
              <button
                type="button"
                onClick={() => setLectureFilter('mistakes')}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold transition ${
                  lectureFilter === 'mistakes'
                    ? 'bg-rose-600 text-white'
                    : 'bg-rose-50 text-rose-800 hover:bg-rose-100'
                }`}
              >
                🔁{' '}
                {locale === 'zh'
                  ? `课堂错题复习 (${vaultMistakePuzzles.length})`
                  : locale === 'de'
                    ? `Fehler wiederholen (${vaultMistakePuzzles.length})`
                    : `Class Mistakes (${vaultMistakePuzzles.length})`}
              </button>
            )}
            {assignedLectures.length > 1 && (
              <button
                type="button"
                onClick={() => setLectureFilter('all')}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold transition ${
                  lectureFilter === 'all'
                    ? 'bg-stone-900 text-white'
                    : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
                }`}
              >
                {cw.allAssignedLectures} ({assignedPuzzles.length})
              </button>
            )}
            {assignedLectures.map((l) => (
              <button
                key={l.id}
                type="button"
                onClick={() => setLectureFilter(l.id)}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-bold transition ${
                  lectureFilter === l.id
                    ? 'bg-stone-900 text-white'
                    : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
                }`}
              >
                {l.title} ({l.puzzleIds.length})
              </button>
            ))}
          </div>
        )}
        {selectedLessonDoc?.teacherNotes.trim() && (
          <div className="rounded-xl border border-amber-200/80 bg-amber-50/60 px-3.5 py-2.5 text-xs text-stone-700">
            <p className="font-bold text-amber-950">
              📝{' '}
              {locale === 'zh'
                ? '课堂要点'
                : locale === 'de'
                  ? 'Merksätze der Stunde'
                  : 'Lesson Key Takeaways'}{' '}
              · {selectedLessonDoc.title}
            </p>
            <p className="mt-1 whitespace-pre-line leading-relaxed">
              {selectedLessonDoc.teacherNotes}
            </p>
          </div>
        )}
      </div>

      {/* Main Lesson Summary Board Content */}
      {loading ? (
        <div className="rounded-2xl border border-stone-200 bg-white py-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : !currentPoolPuzzle ? (
        lectureFilter === 'mistakes' ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 px-6 py-12 text-center shadow-xs">
            <p className="text-3xl">🎉</p>
            <p className="mt-2 text-base font-extrabold text-emerald-950">
              {locale === 'de'
                ? 'Alle Fehler geschafft!'
                : locale === 'zh'
                  ? '全部课堂错题都攻克啦！'
                  : 'All class mistakes cleared!'}
            </p>
            <p className="mt-1 text-xs text-emerald-800">
              {locale === 'de'
                ? 'Stark gemacht! Du kannst jetzt entspannt weiterüben.'
                : locale === 'zh'
                  ? '太棒了！你也可以切换到课堂要点继续复习。'
                  : 'Great work! Feel free to review your lesson notes anytime.'}
            </p>
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center shadow-xs">
            <p className="text-2xl">📘</p>
            <p className="mt-2 text-base font-bold text-stone-900">
              {cw.emptyWorkbook}
            </p>
            <p className="mt-1 text-xs text-stone-500">
              {cw.emptyWorkbookHint}
            </p>
          </div>
        )
      ) : (
        /* Ultra-Clean Focused Puzzle Board + Clean Solution/Variation Toggle */
        <div className="mx-auto max-w-3xl space-y-4 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs sm:p-5">
          {/* Header Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-bold text-stone-700">
                  {Math.min(puzzleIndex + 1, Math.max(1, activeList.length))} /{' '}
                  {Math.max(1, activeList.length)}
                </span>
                {isTeacherView && currentPoolPuzzle.sourceCategory && (
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                      currentPoolPuzzle.sourceCategory === 'teacher'
                        ? 'bg-teal-100 text-teal-900'
                        : currentPoolPuzzle.sourceCategory === 'pro'
                          ? 'bg-purple-100 text-purple-900'
                          : 'bg-sky-100 text-sky-900'
                    }`}
                  >
                    {
                      t.author.tagging.sourceCategories[
                        currentPoolPuzzle.sourceCategory
                      ]
                    }
                  </span>
                )}
                <span className="text-xs font-semibold text-stone-600">
                  {currentPoolPuzzle.toPlay === 'B'
                    ? `● ${cw.blackToPlay}`
                    : `○ ${cw.whiteToPlay}`}
                </span>
                {progress.vaultPuzzleIds.includes(currentPoolPuzzle.id) && (
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                    {cw.reviewRetryTag}
                  </span>
                )}
              </div>
              {isTeacherView && (
                <h3 className="mt-1 truncate text-sm font-bold text-stone-800">
                  {formatStudentPuzzleTitle(currentPoolPuzzle.title, locale)}
                </h3>
              )}
              {currentPoolPuzzle.objective && (
                <p className="mt-1 text-xs text-stone-500">
                  {formatStudentObjective(currentPoolPuzzle.objective, locale)}
                </p>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {currentPoolPuzzle.boardSize > 9 && (
                <button
                  type="button"
                  onClick={() => setZoomLocal((z) => !z)}
                  className="cursor-pointer rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs font-semibold text-stone-600 hover:bg-stone-50"
                >
                  {zoomLocal ? cw.fullBoardBtn : cw.localZoomBtn}
                </button>
              )}
            </div>
          </div>

          {/* Feedback Banner */}
          {feedback && (
            <div
              className={`rounded-xl border px-3.5 py-2 text-xs font-semibold ${
                playState === 'solved'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {playState === 'solved' ? '✓ ' : '✗ '}
              {feedback}
            </div>
          )}

          {/* Clean Large Board */}
          <div className="mx-auto max-w-[540px]">
            <AuthorGoBoard
              boardSize={currentPoolPuzzle.boardSize}
              stones={boardRender.stones}
              lastMove={boardRender.lastMove}
              cropBounds={cropBounds}
              interactive={!showSolutionTree && playState === 'playing'}
              activeTool="play"
              playColor={boardRender.toPlay}
              onPointAction={(x, y) => void handleBoardClick(x, y)}
              ariaLabel={currentPoolPuzzle.title}
            />
          </div>

          {/* Clean Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => resetPuzzlePlay(currentPoolPuzzle)}
                className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
              >
                ↺ {cw.retryBtn}
              </button>
              {variationRoots.length > 0 && (canSolve || isTeacherView) && (
                <button
                  type="button"
                  onClick={() => {
                    if (!showSolutionTree && currentPoolPuzzle) {
                      taintedPuzzleIdsRef.current.add(currentPoolPuzzle.id);
                      setHadMistake(true);
                    }
                    setShowSolutionTree((v) => !v);
                    setSolutionPath([]);
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                    showSolutionTree
                      ? 'bg-stone-900 text-white'
                      : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  {showSolutionTree
                    ? cw.hideSolutionBtn
                    : `💡 ${cw.showSolutionBtn}`}
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              {!pinnedSolvedPuzzle && puzzleIndex > 0 && (
                <button
                  type="button"
                  onClick={() => setPuzzleIndex((i) => Math.max(0, i - 1))}
                  className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-bold text-stone-700 hover:bg-stone-50"
                >
                  ←
                </button>
              )}
              {(pinnedSolvedPuzzle || puzzleIndex < activeList.length - 1) && (
                <button
                  type="button"
                  onClick={() => {
                    if (pinnedSolvedPuzzle) {
                      setPinnedSolvedPuzzle(null);
                      lastResetIdRef.current = null;
                      setPuzzleIndex((i) =>
                        activeList.length > 0
                          ? Math.min(i, activeList.length - 1)
                          : 0
                      );
                    } else {
                      setPuzzleIndex((i) => i + 1);
                    }
                  }}
                  className={`cursor-pointer rounded-lg px-4 py-1.5 text-xs font-bold text-white transition ${
                    playState === 'solved'
                      ? 'bg-emerald-600 shadow-sm ring-2 ring-emerald-300 hover:bg-emerald-700'
                      : 'bg-stone-900 hover:bg-stone-800'
                  }`}
                >
                  {cw.nextPuzzleBtn} →
                </button>
              )}
            </div>
          </div>

          {/* Clean Solution & Variation Tree Panel (ONLY shown when toggled on) */}
          {showSolutionTree && variationRoots.length > 0 && (
            <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50/70 p-3">
              {currentPoolPuzzle.explanation && (
                <p className="text-xs text-stone-700">
                  {sanitizeStudentText(currentPoolPuzzle.explanation, locale)}
                </p>
              )}
              {activeSolutionNode?.comment && (
                <p className="rounded-lg bg-white px-3 py-1.5 text-xs text-stone-700">
                  {sanitizeStudentText(activeSolutionNode.comment, locale)}
                </p>
              )}
              <VariationTreeGraph
                roots={variationRoots}
                boardSize={currentPoolPuzzle.boardSize}
                activePath={solutionPath}
                onSelectPath={setSolutionPath}
                compact
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
