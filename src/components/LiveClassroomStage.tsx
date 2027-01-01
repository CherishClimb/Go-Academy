import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../config/firebase';
import {
  AuthorGoBoard,
  computeCropBounds,
  toGtpCoord,
  type BoardBranchMarker,
  type BoardMoveNumber,
  type BoardPoint,
  type BoardStone,
} from './AuthorGoBoard';
import { InClassMatchStage } from './InClassMatchStage';
import { VariationTreeGraph } from './VariationTreeGraph';
import { WarmupLeaderboard } from './WarmupLeaderboard';
import { WarmupRunner } from './WarmupRunner';
import { fmt, useI18n } from '../context/LanguageContext';
import { formatStudentObjective } from '../lib/localizePuzzleText';
import {
  defaultBoardSizeForTier,
  pairStudentsByRank,
} from '../lib/rankPairing';
import { replayVariationToStep } from '../lib/authorPlayback';
import { describePoolSaveError } from '../lib/poolPayload';
import {
  defaultKomiFor,
  replayPositionWithCaptures,
  type GoRuleset,
} from '../lib/goScoring';
import { exportGameToSgf, parseSgf } from '../lib/sgf';
import { playStoneClick } from '../lib/stoneSound';
import {
  buildUnifiedMoveTree,
  nodeToGameMove,
  resolveTreePath,
} from '../lib/variationTree';
import {
  aggregateTopMissed,
  isPlayable,
  toStudentPuzzles,
  rankWarmupResults,
  type WarmupDurationSec,
  type WarmupMode,
  type WarmupMoveDepth,
  type WarmupPuzzle,
  type WarmupResultEntry,
} from '../lib/warmupAdapter';
import {
  announceClassroomStar,
  appendTrialMove,
  clearClassroomMarkers,
  computeBoardWithTrialMoves,
  computeVisibleMoveNumbers,
  eraseClassroomStone,
  grantStudentTrial,
  invertClassroomBoardColors,
  publishClassroomBoard,
  resetTrialMoves,
  revokeStudentTrial,
  setClassroomMode,
  setClassroomMoveNumberMode,
  subscribeToLiveClassroom,
  toggleClassroomMarker,
  toggleHandRaise,
  undoTrialMove,
  updateClassroomCropBounds,
  type LiveClassroomDoc,
  type MoveNumberMode,
} from '../services/classroomService';
import { subscribeToHomeHubConfig } from '../services/homeHubService';
import {
  assignLectureToClass,
  removePreparedGameFromClass,
} from '../services/classService';
import {
  cancelOpenGame,
  createInClassGame,
  markGameReviewed,
  subscribeToClassGames,
} from '../services/gameService';
import {
  classifyMomentKind,
  decodeOwnershipMap,
  getExportableGameSgf,
  getMergedGameAnalysis,
  listMergedGameAnalyses,
  listSavedStudentGames,
  mergeGameKeyMoments,
  parseKeyMomentsBundle,
  saveGameAnalysis,
  type GameAnalysisDoc,
  type GameKeyMoment,
} from '../services/gameAnalysisService';
import {
  checkPositionWhatIf,
  isCpuWhatIfConfigured,
  type LivePositionCheckResult,
} from '../services/positionCheckService';
import {
  fetchOriginalGameByKey,
  listOriginalGames,
  toOriginalAnalysisId,
  type OriginalGameCategory,
  type OriginalGameDoc,
} from '../services/originalGameService';
import {
  addPuzzleToLecture,
  cloneLectureTemplate,
  createLecture,
  updateLecture,
  type LectureDoc,
} from '../services/lectureService';
import { publishLessonSummary } from '../services/lessonSummaryService';
import {
  aggregatePicksByPoint,
  closeLivePoll,
  publishLivePoll,
  setLivePollReveal,
  submitLivePick,
  subscribeToLivePicks,
  subscribeToLivePoll,
  type LivePickDoc,
  type LivePollDoc,
} from '../services/livePollService';
import {
  fetchPuzzlesByIds,
  savePuzzleToPool,
  type PoolPuzzleDoc,
} from '../services/poolService';
import {
  awardClassRecapSession,
  awardClassroomStar,
} from '../services/progressService';
import {
  markWarmupAwardsSaved,
  startClassWarmup,
  stopClassWarmup,
  submitWarmupResult,
  subscribeToActiveWarmup,
  subscribeToWarmupResults,
  type ActiveWarmupDoc,
  type WarmupResultDoc,
} from '../services/warmupService';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum';
import type {
  ClassDoc,
  ClassPreparedGameRef,
  UserProfile,
} from '../types/models';
import type { GameDoc, TimeControlConfig } from '../types/phase3';
import type { BoardSize, GameMove } from '../lib/goEngine';

interface IncomingSgfPayload {
  id: string;
  title: string;
  sgf: string;
  sourceCategory?: OriginalGameCategory;
  sourceFileName?: string | null;
}

interface LiveClassroomStageProps {
  classDoc: ClassDoc;
  profile: UserProfile;
  isTeacherView: boolean;
  lectures: readonly LectureDoc[];
  enrolledStudents: readonly UserProfile[];
  /** Optional SGF game pushed directly from the Class Games tab or Original SGF Library for live review. */
  incomingSgf?: IncomingSgfPayload | null;
  onClearIncomingSgf?: () => void;
  /** Optional lecture ID deep-linked from 5x5 Matrix / Lectures to load immediately on the live board. */
  incomingLectureId?: string | null;
  onClearIncomingLectureId?: () => void;
  onLecturesChanged?: () => void;
}

interface LoadedSgfState {
  gameId?: string | null;
  sourceCategory?: OriginalGameCategory;
  sourceFileName?: string | null;
  title: string;
  boardSize: number;
  handicap: number;
  moves: GameMove[];
  moveIndex: number;
}

interface MomentBranchOption {
  /** Empty string '' for the original played move (highlighted red/green dot with no letter); 'A','B','C'... for variations. */
  label: string;
  isPlayedMove?: boolean;
  x: number;
  y: number;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
}

interface ActiveReplayBranch {
  moment: GameKeyMoment;
  label: string;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
  step: number;
}

/**
 * Extracts clickable A/B/C... root variations from a key moment's puzzle.
 * - The original played move at `playedPoint` is highlighted red (mistake) or green (brilliant) WITHOUT a letter.
 * - Alternative best moves ('right') get green A, B...
 * - Alternative bad variations ('wrong', NOT the original played move) get red C, D...
 */
function extractMomentBranches(
  puzzle: AuthorDraftPuzzle,
  playedPoint: BoardPoint | null,
  momentKind: 'mistake' | 'brilliant'
): MomentBranchOption[] {
  const roots = buildUnifiedMoveTree(puzzle);
  const rank = (o?: 'right' | 'wrong' | 'unknown') =>
    o === 'right' ? 0 : o === 'wrong' ? 1 : 2;
  const sorted = [...roots].sort((a, b) => rank(a.outcome) - rank(b.outcome));

  const seen = new Set<string>();
  const letterBranches: MomentBranchOption[] = [];
  let playedBranch: MomentBranchOption | null = null;

  for (const root of sorted) {
    if (root.pass || root.x === undefined || root.y === undefined) continue;
    const key = `${root.x},${root.y}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const rootOutcome: 'right' | 'wrong' | 'unknown' = root.outcome ?? 'unknown';
    const seq: GameMove[] = [nodeToGameMove(root)];
    let cursor = root;
    let guard = 0;
    while (cursor.children.length > 0 && guard < 80) {
      guard += 1;
      const next =
        cursor.children.find((c) => c.outcome === rootOutcome) ??
        cursor.children[0];
      if (!next) break;
      seq.push(nodeToGameMove(next));
      cursor = next;
    }

    const isOriginalPlayed =
      playedPoint !== null &&
      root.x === playedPoint.x &&
      root.y === playedPoint.y;

    if (isOriginalPlayed) {
      playedBranch = {
        label: '',
        isPlayedMove: true,
        x: root.x,
        y: root.y,
        outcome: momentKind === 'brilliant' ? 'right' : 'wrong',
        moves: seq,
      };
      continue;
    }

    if (letterBranches.length >= 12) continue;
    const label = String.fromCharCode(65 + letterBranches.length);
    letterBranches.push({
      label,
      x: root.x,
      y: root.y,
      outcome: rootOutcome,
      moves: seq,
    });
  }

  // Always mark the original played stone red (mistake) or green (brilliant) even if no variation starts on it
  if (!playedBranch && playedPoint) {
    playedBranch = {
      label: '',
      isPlayedMove: true,
      x: playedPoint.x,
      y: playedPoint.y,
      outcome: momentKind === 'brilliant' ? 'right' : 'wrong',
      moves: [],
    };
  }

  return playedBranch ? [...letterBranches, playedBranch] : letterBranches;
}

function extractMainLineMoves(sgfText: string): {
  boardSize: number;
  handicap: number;
  moves: GameMove[];
  blackName: string;
  whiteName: string;
  result: string;
} {
  const parsed = parseSgf(sgfText);
  const { tree, metadata } = parsed;
  const moves: GameMove[] = [];
  let cursor = tree.nodes[tree.rootNodeId];
  let guard = 0;
  while (cursor && cursor.children.length > 0 && guard < 1600) {
    guard += 1;
    const nextId = cursor.children[0];
    const nextNode = tree.nodes[nextId];
    if (!nextNode) break;
    if (nextNode.move) moves.push(nextNode.move);
    cursor = nextNode;
  }
  return {
    boardSize: metadata.boardSize,
    handicap: metadata.handicap,
    moves,
    blackName: metadata.blackName,
    whiteName: metadata.whiteName,
    result: metadata.result,
  };
}

function sgfBoardAtMove(
  sgf: LoadedSgfState,
  index: number
): {
  stones: BoardStone[];
  moveNumbers: BoardMoveNumber[];
  toPlay: StoneColor;
  lastMove: BoardPoint | null;
} {
  const clamped = Math.max(0, Math.min(index, sgf.moves.length));
  const slice = sgf.moves.slice(0, clamped);
  const replayed = replayPositionWithCaptures(
    sgf.boardSize as 9 | 13 | 19,
    slice,
    sgf.handicap
  );
  const latestNumByCoord = new Map<string, number>();
  slice.forEach((mv, idx) => {
    if (mv.type === 'play') {
      latestNumByCoord.set(`${mv.x},${mv.y}`, idx + 1);
    }
  });
  const stones: BoardStone[] = [];
  const moveNumbers: BoardMoveNumber[] = [];
  for (let y = 0; y < sgf.boardSize; y += 1) {
    for (let x = 0; x < sgf.boardSize; x += 1) {
      const c = replayed.board[y]?.[x];
      if (c === 'B' || c === 'W') {
        stones.push({ x, y, color: c });
        const num = latestNumByCoord.get(`${x},${y}`);
        if (num !== undefined) {
          moveNumbers.push({ x, y, num });
        }
      }
    }
  }
  const latest = slice[slice.length - 1];
  const lastMove =
    latest && latest.type === 'play' ? { x: latest.x, y: latest.y } : null;
  return { stones, moveNumbers, toPlay: replayed.toPlay, lastMove };
}

export function LiveClassroomStage({
  classDoc,
  profile,
  isTeacherView,
  lectures,
  enrolledStudents,
  incomingSgf,
  onClearIncomingSgf,
  incomingLectureId,
  onClearIncomingLectureId,
  onLecturesChanged,
}: LiveClassroomStageProps) {
  const { locale, t } = useI18n();
  const ls = t.classPage.liveStage;

  // Real-time Firestore state
  const [classroom, setClassroom] = useState<LiveClassroomDoc | null>(null);
  const [livePoll, setLivePoll] = useState<LivePollDoc | null>(null);
  const [livePicks, setLivePicks] = useState<LivePickDoc[]>([]);
  const [activeWarmup, setActiveWarmup] = useState<ActiveWarmupDoc | null>(null);
  const [warmupResults, setWarmupResults] = useState<WarmupResultDoc[]>([]);
  const [warmupPuzzles, setWarmupPuzzles] = useState<WarmupPuzzle[]>([]);
  const [loadingWarmupPuzzles, setLoadingWarmupPuzzles] = useState(false);

  // Teacher local lecture & variation tree state (NEVER visible to students)
  const [selectedLectureId, setSelectedLectureId] = useState<string>('');
  const [lecturePuzzles, setLecturePuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [loadingLecture, setLoadingLecture] = useState(false);
  const [puzzleIdx, setPuzzleIdx] = useState(0);
  const [showVariationTree, setShowVariationTree] = useState(false);
  const [activeTreePath, setActiveTreePath] = useState<number[]>([]);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [teacherStoneMode, setTeacherStoneMode] = useState<
    | 'auto'
    | 'B'
    | 'W'
    | 'erase'
    | 'triangle'
    | 'square'
    | 'circle'
    | 'cross'
    | 'letter'
    | 'number'
  >('auto');
  const [loadedSgf, setLoadedSgf] = useState<LoadedSgfState | null>(null);
  const [sgfKeyMoments, setSgfKeyMoments] = useState<GameKeyMoment[]>([]);
  const [activeReplayBranch, setActiveReplayBranch] =
    useState<ActiveReplayBranch | null>(null);
  const [pushedPuzzle, setPushedPuzzle] = useState<PoolPuzzleDoc | null>(null);
  const boardSectionRef = useRef<HTMLDivElement | null>(null);
  const momentsJsonInputRef = useRef<HTMLInputElement | null>(null);

  // Lazy Original SGF Library Quick-Picker Modal (teacher only, fetched on demand!)
  const [showLibraryPicker, setShowLibraryPicker] = useState(false);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryCategory, setLibraryCategory] =
    useState<OriginalGameCategory>('pro');
  const [librarySearch, setLibrarySearch] = useState('');
  const [libraryOrigGames, setLibraryOrigGames] = useState<OriginalGameDoc[]>(
    []
  );
  const [libraryStudentGames, setLibraryStudentGames] = useState<GameDoc[]>([]);
  const [libraryAnalyses, setLibraryAnalyses] = useState<
    Map<string, GameAnalysisDoc>
  >(() => new Map());

  // Teacher console controls
  const [consoleTab, setConsoleTab] = useState<
    'poll' | 'trial' | 'recap' | 'play'
  >('poll');
  // Anonymous poll counts by default so kids aren't publicly marked red in front of classmates (Claude P1-8)
  const [showPickNames, setShowPickNames] = useState(false);
  const [selectedTrialStudentUid, setSelectedTrialStudentUid] = useState('');
  const [recapDuration, setRecapDuration] = useState<WarmupDurationSec>(180);
  const [recapMode, setRecapMode] = useState<WarmupMode>('set');
  const [recapDepth, setRecapDepth] = useState<WarmupMoveDepth>(0);
  const [starAwardedMap, setStarAwardedMap] = useState<Record<string, boolean>>(
    {}
  );

  // In-class live matches state (only subscribed when classroom.mode === 'play' or teacher opens 'play' console tab!)
  const [classGames, setClassGames] = useState<GameDoc[]>([]);
  const [playBlackUid, setPlayBlackUid] = useState('');
  const [playWhiteUid, setPlayWhiteUid] = useState('');
  const [playBoardSize, setPlayBoardSize] = useState<BoardSize>(() =>
    classDoc.captureGoTarget ? 9 : defaultBoardSizeForTier(classDoc.tier)
  );
  const [playRuleset, setPlayRuleset] = useState<GoRuleset>('chinese');
  const [playCaptureTarget, setPlayCaptureTarget] = useState<number | null>(
    () => classDoc.captureGoTarget ?? null
  );
  const [playHandicap, setPlayHandicap] = useState<number>(0);
  const [playClock, setPlayClock] = useState<'none' | 'fast' | 'standard'>(
    'fast'
  );

  useEffect(() => {
    if (classDoc.captureGoTarget) {
      setPlayBoardSize(9);
      setPlayCaptureTarget(classDoc.captureGoTarget);
    }
  }, [classDoc.captureGoTarget]);

  // Student local controls (override is null by default so color strictly derives from accepted trialMoves)
  const [studentColorOverride, setStudentColorOverride] =
    useState<StoneColor | null>(null);
  const trialPlacingRef = useRef(false);
  const [showStarPopup, setShowStarPopup] = useState(false);
  const lastSeenStarIdRef = useRef<string | null>(null);

  // Admin-controlled academy setting: Handicap games (default OFF per Decision #5)
  const [handicapEnabled, setHandicapEnabled] = useState(false);
  const [showOpenBoardMenu, setShowOpenBoardMenu] = useState(false);
  const [showTeacherTools, setShowTeacherTools] = useState(false);
  const lectureReqIdRef = useRef(0);

  // Teacher-only instant CPU 形势判断 (private to teacher screen, 0 Firestore writes!)
  const [classroomJudge, setClassroomJudge] = useState<{
    sig: string;
    result: LivePositionCheckResult;
  } | null>(null);
  const [classroomJudgeLoading, setClassroomJudgeLoading] = useState(false);
  const classroomJudgeAbortRef = useRef<AbortController | null>(null);

  // Shared UI status
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sgfFileRef = useRef<HTMLInputElement | null>(null);

  // Auto-dismiss green notice banner after 4s so it never permanently pushes the board down (Claude Section 4)
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    return subscribeToHomeHubConfig((cfg) => {
      setHandicapEnabled(cfg.handicapEnabled);
      if (!cfg.handicapEnabled) setPlayHandicap(0);
    });
  }, []);

  // Subscribe to classroom/live, livePolls/active, and warmups/active
  useEffect(() => {
    const unsub1 = subscribeToLiveClassroom(
      classDoc.id,
      setClassroom,
      (err) => setError(err.message)
    );
    const unsub2 = subscribeToLivePoll(
      classDoc.id,
      setLivePoll,
      (err) => setError(err.message)
    );
    const unsub3 = subscribeToActiveWarmup(
      classDoc.id,
      setActiveWarmup,
      (err) => setError(err.message)
    );
    return () => {
      unsub1();
      unsub2();
      unsub3();
    };
  }, [classDoc.id]);

  // Subscribe to class games ONLY while in-class play mode or Play console tab is open (zero wasted reads!)
  const needInClassGames =
    classroom?.mode === 'play' || (isTeacherView && consoleTab === 'play');
  useEffect(() => {
    if (!needInClassGames) {
      setClassGames([]);
      return;
    }
    return subscribeToClassGames(
      classDoc.id,
      (list) => setClassGames(list),
      (err) => setError(err.message)
    );
  }, [classDoc.id, needInClassGames]);

  // Subscribe to picks for active poll
  useEffect(() => {
    if (!livePoll?.pollId) {
      setLivePicks([]);
      return;
    }
    setStarAwardedMap({});
    return subscribeToLivePicks(
      classDoc.id,
      livePoll.pollId,
      setLivePicks,
      (err) => setError(err.message)
    );
  }, [classDoc.id, livePoll?.pollId]);

  // Subscribe to warmup results
  useEffect(() => {
    if (!activeWarmup?.sessionId) {
      setWarmupResults([]);
      return;
    }
    return subscribeToWarmupResults(
      classDoc.id,
      activeWarmup.sessionId,
      setWarmupResults,
      (err) => setError(err.message)
    );
  }, [classDoc.id, activeWarmup?.sessionId]);

  // Load puzzles for active warmup whenever needed (students auto-play, teacher mistake review)
  useEffect(() => {
    if (!activeWarmup) {
      setWarmupPuzzles([]);
      return;
    }
    if (activeWarmup.inlinePuzzles.length > 0) {
      setWarmupPuzzles(activeWarmup.inlinePuzzles);
      return;
    }
    if (activeWarmup.puzzleIds.length === 0) {
      setWarmupPuzzles([]);
      return;
    }
    let cancelled = false;
    setLoadingWarmupPuzzles(true);
    fetchPuzzlesByIds(activeWarmup.puzzleIds)
      .then((docs) => {
        if (!cancelled) {
          setWarmupPuzzles(toStudentPuzzles(docs));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingWarmupPuzzles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWarmup]);

  // Order lectures: assigned to this class first, then other lectures
  const orderedLectures = useMemo(() => {
    const assignedSet = new Set(classDoc.assignedLectureIds);
    const assigned = lectures.filter((l) => assignedSet.has(l.id));
    const others = lectures.filter((l) => !assignedSet.has(l.id));
    return { assigned, others, all: [...assigned, ...others] };
  }, [lectures, classDoc.assignedLectureIds]);

  // Default teacher lecture selection to classroom's current lectureId or first assigned lecture
  useEffect(() => {
    if (!isTeacherView || selectedLectureId) return;
    if (
      classroom?.lectureId &&
      orderedLectures.all.some((l) => l.id === classroom.lectureId)
    ) {
      setSelectedLectureId(classroom.lectureId);
      setPuzzleIdx(classroom.puzzleIndex ?? 0);
    } else if (orderedLectures.assigned[0]) {
      setSelectedLectureId(orderedLectures.assigned[0].id);
    }
  }, [isTeacherView, selectedLectureId, classroom?.lectureId, classroom?.puzzleIndex, orderedLectures]);

  const selectedLecture = useMemo(
    () => orderedLectures.all.find((l) => l.id === selectedLectureId) ?? null,
    [orderedLectures.all, selectedLectureId]
  );

  // Fetch puzzles when teacher picks a lecture
  useEffect(() => {
    if (!isTeacherView || !selectedLecture) {
      setLecturePuzzles([]);
      return;
    }
    let cancelled = false;
    setLoadingLecture(true);
    fetchPuzzlesByIds(selectedLecture.puzzleIds)
      .then((docs) => {
        if (!cancelled) {
          setLecturePuzzles(docs);
          setPuzzleIdx((prev) =>
            prev >= 0 && prev < docs.length ? prev : 0
          );
          setActiveTreePath([]);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingLecture(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isTeacherView, selectedLecture]);

  const currentMoveKeyMoment = useMemo(
    () =>
      loadedSgf
        ? sgfKeyMoments.find((m) => m.moveNumber === loadedSgf.moveIndex) ?? null
        : null,
    [loadedSgf, sgfKeyMoments]
  );

  const currentMomentBranches = useMemo<MomentBranchOption[]>(() => {
    const targetMoment = activeReplayBranch?.moment ?? currentMoveKeyMoment;
    if (!loadedSgf || !targetMoment) return [];
    const mv = loadedSgf.moves[targetMoment.moveNumber - 1];
    const playedPt: BoardPoint | null =
      mv && mv.type === 'play' ? { x: mv.x, y: mv.y } : null;
    return extractMomentBranches(targetMoment.puzzle, playedPt, targetMoment.kind);
  }, [loadedSgf, activeReplayBranch, currentMoveKeyMoment]);

  const teacherBoardBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (!isTeacherView || !loadedSgf || activeReplayBranch || !currentMoveKeyMoment) {
      return [];
    }
    if (classroom && classroom.trialMoves.length > 0) return [];
    return currentMomentBranches.map((b) => ({
      x: b.x,
      y: b.y,
      label: b.label,
      outcome: b.outcome,
    }));
  }, [
    isTeacherView,
    loadedSgf,
    activeReplayBranch,
    currentMoveKeyMoment,
    classroom,
    currentMomentBranches,
  ]);

  const currentPuzzle: PoolPuzzleDoc | null = loadedSgf
    ? null
    : (pushedPuzzle ?? lecturePuzzles[puzzleIdx] ?? null);

  const currentVariationRoots = useMemo(
    () => (currentPuzzle ? buildUnifiedMoveTree(currentPuzzle) : []),
    [currentPuzzle]
  );

  const computePuzzleCrop = useCallback((puzzle: PoolPuzzleDoc) => {
    if (puzzle.boardSize <= 9) return null;
    const pts: BoardPoint[] = puzzle.stones.map((s) => ({ x: s.x, y: s.y }));
    for (const r of puzzle.rightMoves ?? []) {
      if ('x' in r && 'y' in r) pts.push({ x: r.x, y: r.y });
    }
    if (pts.length === 0) return null;
    return computeCropBounds(puzzle.boardSize, pts, 3);
  }, []);

  // Broadcast a specific lecture puzzle to classroom/live
  const broadcastPuzzle = useCallback(
    async (
      puzzle: PoolPuzzleDoc,
      index: number,
      lectureId: string | null,
      overrideStones?: BoardStone[],
      overrideLastMove?: BoardPoint | null,
      overrideToPlay?: StoneColor,
      forceMode = false
    ) => {
      setError(null);
      try {
        const crop = zoomLocal ? computePuzzleCrop(puzzle) : null;
        await publishClassroomBoard({
          classId: classDoc.id,
          actorUid: profile.uid,
          mode: 'lecture',
          forceMode,
          lectureId,
          puzzleId: puzzle.id,
          puzzleIndex: index,
          title: puzzle.title,
          objective: puzzle.objective,
          sourceCategory: puzzle.sourceCategory ?? null,
          boardSize: puzzle.boardSize,
          toPlay: overrideToPlay ?? puzzle.toPlay,
          baseStones: overrideStones ?? puzzle.stones,
          baseLastMove: overrideLastMove ?? null,
          cropBounds: crop,
          preserveHandRaises: classroom?.handRaises ?? [],
          preserveLastStar: classroom?.lastStarAward ?? null,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      classDoc.id,
      profile.uid,
      zoomLocal,
      computePuzzleCrop,
      classroom?.handRaises,
      classroom?.lastStarAward,
    ]
  );

  // Broadcast SGF board at moveIndex
  const broadcastSgfState = useCallback(
    async (
      sgfState: LoadedSgfState,
      moveIndex: number,
      forceMode = false
    ) => {
      const snap = sgfBoardAtMove(sgfState, moveIndex);
      setError(null);
      try {
        await publishClassroomBoard({
          classId: classDoc.id,
          actorUid: profile.uid,
          mode: 'lecture',
          forceMode,
          lectureId: null,
          puzzleId: null,
          puzzleIndex: moveIndex,
          title: `${sgfState.title} (#${moveIndex}/${sgfState.moves.length})`,
          objective: '',
          sourceCategory: sgfState.sourceCategory ?? 'student',
          boardSize: sgfState.boardSize,
          toPlay: snap.toPlay,
          baseStones: snap.stones,
          baseMoveNumbers: snap.moveNumbers,
          baseLastMove: snap.lastMove,
          cropBounds: null,
          preserveMoveNumberMode: classroom?.moveNumberMode ?? 'none',
          preserveHandRaises: classroom?.handRaises ?? [],
          preserveLastStar: classroom?.lastStarAward ?? null,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      classDoc.id,
      profile.uid,
      classroom?.moveNumberMode,
      classroom?.handRaises,
      classroom?.lastStarAward,
    ]
  );

  // Load saved key moments (explicit gameAnalyses + auto-linked Author Problem Pool puzzles!)
  useEffect(() => {
    if (!isTeacherView || !loadedSgf?.gameId) return;
    let cancelled = false;
    getMergedGameAnalysis(loadedSgf.gameId, loadedSgf.sourceFileName)
      .then((moments) => {
        if (cancelled) return;
        setSgfKeyMoments(moments);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isTeacherView, loadedSgf?.gameId, loadedSgf?.sourceFileName]);

  // Handle incoming SGF pushed from Class Games tab or Original SGF Library (starts at Move 0 so teacher replays from the beginning!)
  const lastIncomingIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isTeacherView || !incomingSgf) return;
    if (lastIncomingIdRef.current === incomingSgf.id) return;
    lastIncomingIdRef.current = incomingSgf.id;
    try {
      const extracted = extractMainLineMoves(incomingSgf.sgf);
      const nextSgf: LoadedSgfState = {
        gameId: incomingSgf.id,
        sourceCategory: incomingSgf.sourceCategory ?? 'student',
        sourceFileName: incomingSgf.sourceFileName ?? null,
        title:
          incomingSgf.title ||
          `${extracted.blackName || 'Black'} vs ${extracted.whiteName || 'White'}`,
        boardSize: extracted.boardSize,
        handicap: extracted.handicap,
        moves: extracted.moves,
        moveIndex: 0,
      };
      setLoadedSgf(nextSgf);
      setSgfKeyMoments([]);
      setActiveReplayBranch(null);
      setPushedPuzzle(null);
      setActiveTreePath([]);
      void broadcastSgfState(nextSgf, 0);
      onClearIncomingSgf?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [isTeacherView, incomingSgf, broadcastSgfState, onClearIncomingSgf]);

  // Teacher selects a lecture from dropdown and pushes puzzle #1 immediately (generation-guarded against slow out-of-order fetches — Codex Hot Spot #5)
  const handleSelectLecture = async (lectureId: string) => {
    const reqId = ++lectureReqIdRef.current;
    setLoadedSgf(null);
    setSgfKeyMoments([]);
    setActiveReplayBranch(null);
    setPushedPuzzle(null);
    setSelectedLectureId(lectureId);
    setPuzzleIdx(0);
    setActiveTreePath([]);
    const lec = orderedLectures.all.find((l) => l.id === lectureId);
    if (!lec || lec.puzzleIds.length === 0) return;
    setLoadingLecture(true);
    try {
      const docs = await fetchPuzzlesByIds(lec.puzzleIds);
      if (reqId !== lectureReqIdRef.current) return;
      setLecturePuzzles(docs);
      if (docs[0]) {
        await broadcastPuzzle(docs[0], 0, lec.id);
      }
    } catch (err) {
      if (reqId === lectureReqIdRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (reqId === lectureReqIdRef.current) {
        setLoadingLecture(false);
      }
    }
  };

  // Auto-load lecture when deep-linked from 5x5 Matrix / Lectures (`?lectureId=...`)
  const lastIncomingLectureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isTeacherView || !incomingLectureId) return;
    if (lastIncomingLectureRef.current === incomingLectureId) return;
    const match = orderedLectures.all.find((l) => l.id === incomingLectureId);
    if (!match) return;
    lastIncomingLectureRef.current = incomingLectureId;
    void handleSelectLecture(incomingLectureId);
    onClearIncomingLectureId?.();
  }, [isTeacherView, incomingLectureId, orderedLectures.all, onClearIncomingLectureId]);

  // Open Original SGF Library Quick-Picker inside Live Classroom (Spark-safe lazy fetch on click)
  const handleOpenLibraryPicker = async () => {
    setShowLibraryPicker(true);
    setLibraryLoading(true);
    setError(null);
    try {
      const [origList, stuList, mergedRes] = await Promise.all([
        listOriginalGames(),
        listSavedStudentGames([classDoc.id]),
        listMergedGameAnalyses(),
      ]);
      setLibraryOrigGames(origList);
      setLibraryStudentGames(stuList);
      setLibraryAnalyses(mergedRes.analyses);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLibraryLoading(false);
    }
  };

  const handlePickFromLibrary = async (item: {
    analysisId: string;
    title: string;
    sgf: string;
    category: OriginalGameCategory;
    sourceFileName?: string | null;
  }) => {
    try {
      const extracted = extractMainLineMoves(item.sgf);
      const nextSgf: LoadedSgfState = {
        gameId: item.analysisId,
        sourceCategory: item.category,
        sourceFileName: item.sourceFileName ?? null,
        title: item.title,
        boardSize: extracted.boardSize,
        handicap: extracted.handicap,
        moves: extracted.moves,
        moveIndex: 0,
      };
      const existingMoments = libraryAnalyses.get(item.analysisId)?.moments ?? [];
      setLoadedSgf(nextSgf);
      setSgfKeyMoments(existingMoments);
      setActiveReplayBranch(null);
      setPushedPuzzle(null);
      setActiveTreePath([]);
      setShowLibraryPicker(false);
      await broadcastSgfState(nextSgf, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Lazy on-demand loader for a single Lecture Featured Game or Class Prep Game
  // (1 single getDoc + 1 getMergedGameAnalysis ONLY when teacher clicks it during live class!)
  const handleLoadQuickGameRef = async (item: {
    refId: string;
    source: 'original_doc' | 'class_game';
    category: OriginalGameCategory;
    title: string;
    fileName?: string;
  }) => {
    setBusy(true);
    setError(null);
    try {
      let sgf = '';
      let analysisId = '';
      let sourceFileName: string | null = item.fileName ?? null;
      let resolvedTitle = item.title;

      if (item.source === 'original_doc') {
        const orig = await fetchOriginalGameByKey(item.refId);
        if (!orig) {
          setError('Original SGF not found in library.');
          return;
        }
        sgf = orig.sgf;
        analysisId = toOriginalAnalysisId(orig.gameKey);
        sourceFileName = orig.fileName;
      } else {
        if (!db) return;
        const snap = await getDoc(doc(db, 'games', item.refId));
        if (!snap.exists()) {
          setError('Student game record not found.');
          return;
        }
        const g = { ...snap.data(), id: snap.id } as GameDoc;
        sgf = getExportableGameSgf(g);
        analysisId = g.id;
        resolvedTitle = `${g.blackName} vs ${g.whiteName ?? 'White'}${
          g.result && g.result !== 'Pending' ? ` (${g.result})` : ''
        }`;
      }

      const extracted = extractMainLineMoves(sgf);
      const nextSgf: LoadedSgfState = {
        gameId: analysisId,
        sourceCategory: item.category,
        sourceFileName,
        title: resolvedTitle,
        boardSize: extracted.boardSize,
        handicap: extracted.handicap,
        moves: extracted.moves,
        moveIndex: 0,
      };
      const existingMoments = await getMergedGameAnalysis(
        analysisId,
        sourceFileName
      );
      setLoadedSgf(nextSgf);
      setSgfKeyMoments(existingMoments);
      setActiveReplayBranch(null);
      setPushedPuzzle(null);
      setActiveTreePath([]);
      await broadcastSgfState(nextSgf, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveClassPrepItem = async (pg: ClassPreparedGameRef) => {
    try {
      await removePreparedGameFromClass(
        classDoc.id,
        classDoc.preparedGames,
        pg.refId,
        pg.source
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectPuzzleIdx = async (nextIdx: number) => {
    const target = lecturePuzzles[nextIdx];
    if (!target) return;
    setLoadedSgf(null);
    setPushedPuzzle(null);
    setPuzzleIdx(nextIdx);
    setActiveTreePath([]);
    await broadcastPuzzle(target, nextIdx, selectedLectureId || null);
  };

  // Teacher selects a node in the teacher-only VariationTreeGraph below the board
  const handleSelectVariationPath = async (path: number[]) => {
    setActiveTreePath(path);
    if (!currentPuzzle) return;
    if (path.length === 0) {
      await broadcastPuzzle(currentPuzzle, puzzleIdx, selectedLectureId || null);
      return;
    }
    const resolved = resolveTreePath(currentVariationRoots, path);
    const snap = replayVariationToStep(
      currentPuzzle.boardSize,
      currentPuzzle.stones,
      currentPuzzle.toPlay,
      resolved.moves,
      resolved.moves.length
    );
    await broadcastPuzzle(
      currentPuzzle,
      puzzleIdx,
      selectedLectureId || null,
      snap.stones,
      snap.lastMove,
      snap.toPlay
    );
  };

  // Teacher uploads a local .sgf file directly into classroom
  const handleSgfUpload = async (file: File) => {
    try {
      const text = await file.text();
      const extracted = extractMainLineMoves(text);
      const label =
        extracted.blackName || extracted.whiteName
          ? `${extracted.blackName || 'Black'} vs ${extracted.whiteName || 'White'}${extracted.result ? ` (${extracted.result})` : ''}`
          : file.name.replace(/\.sgf$/i, '');
      const nextSgf: LoadedSgfState = {
        gameId: null,
        sourceCategory: 'teacher',
        title: label,
        boardSize: extracted.boardSize,
        handicap: extracted.handicap,
        moves: extracted.moves,
        moveIndex: 0,
      };
      setLoadedSgf(nextSgf);
      setSgfKeyMoments([]);
      setActiveReplayBranch(null);
      setActiveTreePath([]);
      await broadcastSgfState(nextSgf, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSgfStep = async (nextIndex: number) => {
    if (!loadedSgf) return;
    const clamped = Math.max(0, Math.min(nextIndex, loadedSgf.moves.length));
    const nextState = { ...loadedSgf, moveIndex: clamped };
    setLoadedSgf(nextState);
    setActiveReplayBranch(null);
    setActiveTreePath([]);
    await broadcastSgfState(nextState, clamped);
  };

  // Broadcast a specific step (0..branch.moves.length) of a clicked A/B/C variation right onto the live full board!
  const broadcastReplayBranchStep = useCallback(
    async (branch: ActiveReplayBranch, step: number) => {
      if (!loadedSgf) return;
      const clamped = Math.max(0, Math.min(step, branch.moves.length));
      const snap = replayVariationToStep(
        branch.moment.puzzle.boardSize,
        branch.moment.puzzle.stones,
        branch.moment.puzzle.toPlay,
        branch.moves,
        clamped
      );
      const branchNumByCoord = new Map<string, number>();
      branch.moves.slice(0, clamped).forEach((mv, idx) => {
        if (mv.type === 'play') {
          branchNumByCoord.set(`${mv.x},${mv.y}`, idx + 1);
        }
      });
      const baseMoveNumbers: BoardMoveNumber[] = [];
      for (const st of snap.stones) {
        const num = branchNumByCoord.get(`${st.x},${st.y}`);
        if (num !== undefined) {
          baseMoveNumbers.push({ x: st.x, y: st.y, num });
        }
      }
      setError(null);
      try {
        await publishClassroomBoard({
          classId: classDoc.id,
          actorUid: profile.uid,
          mode: 'lecture',
          lectureId: null,
          puzzleId: null,
          puzzleIndex: clamped,
          title: `${loadedSgf.title} · ${fmt(ls.replay.variationTitleBadge, {
            label: branch.label,
            step: clamped,
            total: branch.moves.length,
          })}`,
          objective: '',
          sourceCategory: loadedSgf.sourceCategory ?? 'student',
          boardSize: branch.moment.puzzle.boardSize,
          toPlay: snap.toPlay,
          baseStones: snap.stones,
          baseMoveNumbers,
          baseLastMove: snap.lastMove,
          cropBounds: null,
          preserveMoveNumberMode: classroom?.moveNumberMode ?? 'none',
          preserveHandRaises: classroom?.handRaises ?? [],
          preserveLastStar: classroom?.lastStarAward ?? null,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      loadedSgf,
      classDoc.id,
      profile.uid,
      ls.replay.variationTitleBadge,
      classroom?.moveNumberMode,
      classroom?.handRaises,
      classroom?.lastStarAward,
    ]
  );

  // Teacher clicks A/B/C directly on the board (or pill) -> immediately starts variation at step 1!
  const handleEnterReplayBranch = async (
    moment: GameKeyMoment,
    branchOpt: MomentBranchOption
  ) => {
    if (!loadedSgf) return;
    const nextBranch: ActiveReplayBranch = {
      moment,
      label: branchOpt.label,
      outcome: branchOpt.outcome,
      moves: branchOpt.moves,
      step: Math.min(1, branchOpt.moves.length),
    };
    setActiveReplayBranch(nextBranch);
    setActiveTreePath([]);
    await broadcastReplayBranchStep(nextBranch, nextBranch.step);
  };

  const handleReplayBranchStep = async (nextStep: number) => {
    if (!activeReplayBranch) return;
    const clamped = Math.max(
      0,
      Math.min(nextStep, activeReplayBranch.moves.length)
    );
    const updated = { ...activeReplayBranch, step: clamped };
    setActiveReplayBranch(updated);
    await broadcastReplayBranchStep(updated, clamped);
  };

  const handleReturnToMainLine = async () => {
    if (!loadedSgf) return;
    setActiveReplayBranch(null);
    setActiveTreePath([]);
    await broadcastSgfState(loadedSgf, loadedSgf.moveIndex);
  };

  const handleImportReplayMomentsJson = async (file: File) => {
    if (!loadedSgf) return;
    setBusy(true);
    setError(null);
    try {
      const text = await file.text();
      const puzzles = parseKeyMomentsBundle(text).filter(
        (p) => typeof p.moveNumber === 'number' && p.moveNumber >= 1
      );
      if (puzzles.length === 0) {
        throw new Error('No key moves with moveNumber found in JSON file.');
      }
      const incoming: GameKeyMoment[] = puzzles.map((p) => ({
        moveNumber: p.moveNumber!,
        kind: classifyMomentKind(p),
        puzzle: {
          ...p,
          sourceCategory: loadedSgf.sourceCategory ?? 'student',
        },
        savedPoolId: null,
      }));
      const merged = mergeGameKeyMoments(sgfKeyMoments, incoming);
      setSgfKeyMoments(merged);
      if (loadedSgf.gameId) {
        await saveGameAnalysis({
          gameId: loadedSgf.gameId,
          classId: classDoc.id,
          moments: merged,
          actorUid: profile.uid,
        });
      }
      setNotice(
        fmt(ls.replay.importedMomentsNotice, { count: incoming.length })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Save one or more taught key moments into Problem Pool + Class Practice Workbook (1-click!)
  const handleSaveKeyMomentsAsPractice = async (
    targets: readonly GameKeyMoment[]
  ) => {
    if (!loadedSgf || targets.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      // 1) Pick target lecture: never mutate a Master Syllabus template directly!
      //    If teaching from a Master Template, automatically use or clone a class copy for this class.
      let targetLectureId = selectedLectureId;
      if (targetLectureId) {
        const existingLec = lectures.find((l) => l.id === targetLectureId);
        if (existingLec?.isTemplate) {
          const existingClone = lectures.find(
            (l) =>
              !l.isTemplate &&
              l.templateId === existingLec.id &&
              (l.classId === classDoc.id ||
                classDoc.assignedLectureIds.includes(l.id))
          );
          if (existingClone) {
            targetLectureId = existingClone.id;
            if (!existingClone.published) {
              await updateLecture(targetLectureId, { published: true });
            }
          } else {
            targetLectureId = await cloneLectureTemplate({
              template: existingLec,
              targetClassId: classDoc.id,
              targetClassName: classDoc.name,
              actorUid: profile.uid,
              published: true,
            });
          }
        } else if (existingLec && !existingLec.published) {
          await updateLecture(targetLectureId, { published: true });
        }
      } else {
        const today = new Date().toISOString().slice(0, 10);
        const autoTitle = fmt(ls.replay.autoLectureTitle, { date: today });
        const existingAuto = lectures.find(
          (l) =>
            !l.isTemplate &&
            l.title === autoTitle &&
            classDoc.assignedLectureIds.includes(l.id)
        );
        if (existingAuto) {
          targetLectureId = existingAuto.id;
          if (!existingAuto.published) {
            await updateLecture(targetLectureId, { published: true });
          }
        } else {
          targetLectureId = await createLecture(
            {
              title: autoTitle,
              level: classDoc.tier,
              moduleName: classDoc.name,
              classId: classDoc.id,
              published: true,
              order: 100,
            },
            profile.uid
          );
        }
      }

      if (!classDoc.assignedLectureIds.includes(targetLectureId)) {
        await assignLectureToClass(classDoc.id, targetLectureId);
      }

      const gameSlug = (loadedSgf.gameId || 'sgf').slice(0, 12);
      const savedIdsByMove = new Map<number, string>();
      const savedPoolDocs: PoolPuzzleDoc[] = [];

      for (const m of targets) {
        const kindLabel =
          m.kind === 'brilliant'
            ? ls.replay.brilliantLabel
            : ls.replay.mistakeLabel;
        const cleanPuzzle: AuthorDraftPuzzle = {
          ...m.puzzle,
          id: m.savedPoolId || `stu_${gameSlug}_m${m.moveNumber}`,
          title: fmt(ls.replay.bannerTitle, {
            num: m.moveNumber,
            kind: kindLabel,
          }),
          objective:
            m.puzzle.objective?.trim() ||
            t.author.tagging.studio.objectivePresets.bestNext,
          sourceCategory: loadedSgf.sourceCategory ?? 'student',
          level: classDoc.tier,
          levels: [classDoc.tier],
          status: 'ready',
          aiHighlight: [m.kind === 'brilliant' ? '妙手' : '恶手'],
        };
        const poolId = await savePuzzleToPool(cleanPuzzle, profile.uid);
        await addPuzzleToLecture(targetLectureId, poolId);
        savedIdsByMove.set(m.moveNumber, poolId);
        savedPoolDocs.push({
          ...cleanPuzzle,
          id: poolId,
          commercialUse: true,
          createdBy: profile.uid,
          updatedBy: profile.uid,
          createdAt: null,
          updatedAt: null,
        });
      }

      // Immediately make these saved puzzles available in the Class Recap tab!
      if (!selectedLectureId || targetLectureId !== selectedLectureId) {
        setSelectedLectureId(targetLectureId);
      }
      setLecturePuzzles((prev) => {
        const byId = new Map<string, PoolPuzzleDoc>();
        for (const p of prev) byId.set(p.id, p);
        for (const p of savedPoolDocs) byId.set(p.id, p);
        return Array.from(byId.values());
      });

      const updatedMoments = sgfKeyMoments.map((m) =>
        savedIdsByMove.has(m.moveNumber)
          ? { ...m, savedPoolId: savedIdsByMove.get(m.moveNumber)! }
          : m
      );
      setSgfKeyMoments(updatedMoments);
      if (loadedSgf.gameId) {
        await saveGameAnalysis({
          gameId: loadedSgf.gameId,
          classId: classDoc.id,
          moments: updatedMoments,
          actorUid: profile.uid,
        });
      }

      onLecturesChanged?.();
      if (targets.length === 1) {
        const only = targets[0];
        const kindLabel =
          only.kind === 'brilliant'
            ? ls.replay.brilliantLabel
            : ls.replay.mistakeLabel;
        setNotice(
          fmt(ls.replay.savedPuzzleNotice, {
            num: only.moveNumber,
            kind: kindLabel,
          })
        );
      } else {
        setNotice(fmt(ls.replay.savedAllNotice, { count: targets.length }));
      }
    } catch (err) {
      setError(describePoolSaveError(err, locale));
    } finally {
      setBusy(false);
    }
  };

  // Idempotently archive current lesson / reviewed SGF into permanent Learning Footprint (`lessonSummaries`)
  const isLectureAssigned = Boolean(
    selectedLectureId && classDoc.assignedLectureIds.includes(selectedLectureId)
  );
  const handleAssignLectureToWorkbook = async () => {
    setBusy(true);
    setError(null);
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (selectedLectureId && selectedLecture) {
        if (!selectedLecture.published) {
          await updateLecture(selectedLectureId, { published: true });
        }
        if (!isLectureAssigned) {
          await assignLectureToClass(classDoc.id, selectedLectureId);
        }
      }
      const summaryTitle =
        selectedLecture?.title ||
        loadedSgf?.title ||
        classroom?.title ||
        (locale === 'zh'
          ? `课堂总结 ${today}`
          : locale === 'de'
            ? `Unterricht ${today}`
            : `Lesson ${today}`);
      const reviewedGames = loadedSgf
        ? [
            {
              gameId:
                loadedSgf.gameId ??
                `sgf-${loadedSgf.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'board'}`,
              title: loadedSgf.title,
              boardSize: loadedSgf.boardSize,
              blackName: 'Black',
              whiteName: 'White',
              sgf: exportGameToSgf({
                boardSize: (loadedSgf.boardSize === 9 || loadedSgf.boardSize === 13 || loadedSgf.boardSize === 19
                  ? loadedSgf.boardSize
                  : 19) as BoardSize,
                handicap: loadedSgf.handicap,
                komi: loadedSgf.handicap >= 2 ? 0.5 : 6.5,
                moves: loadedSgf.moves,
                blackName: 'Black',
                whiteName: 'White',
                result: null,
              }),
            },
          ]
        : [];
      await publishLessonSummary({
        classId: classDoc.id,
        actorUid: profile.uid,
        sessionDate: today,
        title: summaryTitle,
        teacherNotes: selectedLecture?.teacherNotes ?? classroom?.objective ?? '',
        sourceLectureId: selectedLecture?.id ?? null,
        moduleName: selectedLecture?.moduleName,
        igsHomeworkUrl: selectedLecture?.igsHomeworkUrl,
        igsHomeworkNote: selectedLecture?.igsHomeworkNote,
        puzzles: lecturePuzzles,
        reviewedGames,
      });
      setNotice(ls.addedToWorkbookNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Compute live rendered board (depends only on board fields so hand raises / stars don't redraw — Codex Hot Spot #1)
  const boardSizeVal = classroom?.boardSize;
  const baseStonesVal = classroom?.baseStones;
  const trialMovesVal = classroom?.trialMoves;
  const baseLastMoveVal = classroom?.baseLastMove;
  const computedLiveBoard = useMemo(() => {
    if (!boardSizeVal || !baseStonesVal || !trialMovesVal) {
      return {
        stones: [] as BoardStone[],
        lastMove: null as BoardPoint | null,
      };
    }
    const res = computeBoardWithTrialMoves(
      boardSizeVal,
      baseStonesVal,
      trialMovesVal
    );
    return {
      stones: res.stones,
      lastMove: res.lastMove ?? baseLastMoveVal ?? null,
    };
  }, [boardSizeVal, baseStonesVal, trialMovesVal, baseLastMoveVal]);

  const baseMoveNumbersVal = classroom?.baseMoveNumbers;
  const moveNumberModeVal = classroom?.moveNumberMode;
  const visibleMoveNumbers = useMemo<BoardMoveNumber[]>(() => {
    if (!baseMoveNumbersVal || !trialMovesVal || !moveNumberModeVal) return [];
    return computeVisibleMoveNumbers(
      computedLiveBoard.stones,
      baseMoveNumbersVal,
      trialMovesVal,
      moveNumberModeVal
    );
  }, [baseMoveNumbersVal, trialMovesVal, moveNumberModeVal, computedLiveBoard.stones]);

  // Next auto-alternating color derived directly from accepted trialMoves (fixes undo & rapid-tap desync — Claude & Codex)
  const toPlayVal = classroom?.toPlay;
  const nextAutoColor: StoneColor = useMemo(() => {
    if (!toPlayVal || !trialMovesVal) return 'B';
    if (trialMovesVal.length === 0) return toPlayVal;
    const last = trialMovesVal[trialMovesVal.length - 1];
    return last.color === 'B' ? 'W' : 'B';
  }, [toPlayVal, trialMovesVal]);

  const effectiveStudentTrialColor: StoneColor =
    studentColorOverride ?? nextAutoColor;

  const effectiveTeacherPlayColor: StoneColor =
    teacherStoneMode === 'B' || teacherStoneMode === 'W'
      ? teacherStoneMode
      : nextAutoColor;

  const isTeacherMarkerTool =
    teacherStoneMode === 'triangle' ||
    teacherStoneMode === 'square' ||
    teacherStoneMode === 'circle' ||
    teacherStoneMode === 'cross' ||
    teacherStoneMode === 'letter' ||
    teacherStoneMode === 'number';

  const classroomJudgeSig = useMemo(() => {
    const bSize = classroom?.boardSize ?? 19;
    const s = computedLiveBoard.stones
      .map((st) => `${st.x},${st.y},${st.color}`)
      .sort()
      .join(';');
    return `${bSize}:${effectiveTeacherPlayColor}:${s}`;
  }, [classroom?.boardSize, effectiveTeacherPlayColor, computedLiveBoard.stones]);

  const activeClassroomJudge =
    classroomJudge && classroomJudge.sig === classroomJudgeSig
      ? classroomJudge.result
      : null;

  const classroomJudgeOwnership = useMemo(() => {
    if (!activeClassroomJudge?.ownershipMap || !classroom) return null;
    return decodeOwnershipMap(
      activeClassroomJudge.ownershipMap,
      classroom.boardSize
    );
  }, [activeClassroomJudge?.ownershipMap, classroom]);

  const handleToggleClassroomJudge = () => {
    if (!isTeacherView || !classroom) return;
    if (activeClassroomJudge) {
      classroomJudgeAbortRef.current?.abort();
      setClassroomJudge(null);
      setClassroomJudgeLoading(false);
      return;
    }
    if (
      classroom.boardSize !== 9 &&
      classroom.boardSize !== 13 &&
      classroom.boardSize !== 19
    ) {
      return;
    }
    classroomJudgeAbortRef.current?.abort();
    const controller = new AbortController();
    classroomJudgeAbortRef.current = controller;
    setClassroomJudgeLoading(true);
    setError(null);
    const sig = classroomJudgeSig;
    void checkPositionWhatIf({
      boardSize: classroom.boardSize as BoardSize,
      stones: computedLiveBoard.stones,
      toPlay: effectiveTeacherPlayColor,
      ruleset: 'chinese',
      komi: 7.5,
      mode: 'cpu',
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setClassroomJudge({ sig, result: res });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setClassroomJudgeLoading(false);
      });
  };

  const handleOpenBlankBoard = async (boardSize: 9 | 13 | 19) => {
    setError(null);
    setNotice(null);
    setLoadedSgf(null);
    setSgfKeyMoments([]);
    setActiveReplayBranch(null);
    setPushedPuzzle(null);
    setActiveTreePath([]);
    setZoomLocal(false);
    try {
      if (livePoll?.active) await closeLivePoll(classDoc.id);
      if (activeWarmup?.active) await stopClassWarmup(classDoc.id);
      await publishClassroomBoard({
        classId: classDoc.id,
        actorUid: profile.uid,
        mode: 'lecture',
        forceMode: true,
        lectureId: null,
        puzzleId: null,
        puzzleIndex: 0,
        title: fmt(ls.blankBoardTitle, { size: boardSize }),
        objective: ls.blankBoardSubtitle,
        sourceCategory: null,
        boardSize,
        toPlay: 'B',
        baseStones: [],
        baseMoveNumbers: [],
        baseLastMove: null,
        cropBounds: null,
        preserveMoveNumberMode: classroom?.moveNumberMode ?? 'none',
        preserveHandRaises: classroom?.handRaises,
        preserveLastStar: classroom?.lastStarAward,
      });
      setTeacherStoneMode('auto');
      setNotice(fmt(ls.blankBoardOpenedNotice, { size: boardSize }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Poll state & student picks aggregation (only active while classroom is in 'poll' mode!)
  const isPollActive = Boolean(livePoll?.active && classroom?.mode === 'poll');
  const myPollPick = useMemo(
    () => livePicks.find((p) => p.studentUid === profile.uid) ?? null,
    [livePicks, profile.uid]
  );

  const visibleBoardPicks = useMemo(() => {
    if (!livePoll || classroom?.mode !== 'poll') return [];
    if (isTeacherView) {
      if (!isPollActive && livePicks.length === 0) return [];
      return aggregatePicksByPoint(livePicks);
    }
    // Student only sees own pick before reveal, or all picks once teacher reveals
    if (!isPollActive && !livePoll.revealToStudents) return [];
    if (livePoll.revealToStudents) {
      return aggregatePicksByPoint(livePicks);
    }
    return myPollPick ? aggregatePicksByPoint([myPollPick]) : [];
  }, [livePoll, classroom?.mode, isTeacherView, isPollActive, livePicks, myPollPick]);

  // Board click handler (unified for teacher and student!)
  const isMyTrialTurn = Boolean(
    !isTeacherView &&
      classroom &&
      classroom.trialAllowedUid === profile.uid
  );

  // Clear student manual color override whenever trial permission or board resets so auto-alternation stays exact
  useEffect(() => {
    setStudentColorOverride(null);
  }, [isMyTrialTurn, classroom?.puzzleId, classroom?.trialMoves.length]);

  const handleBoardPointAction = async (
    x: number,
    y: number,
    button: 'left' | 'right' = 'left'
  ) => {
    if (!classroom) return;
    setError(null);

    // Teacher right-click: remove marker at (x, y) if present, else undo last trial stone
    if (isTeacherView && !isPollActive && button === 'right') {
      const hasMarker = classroom.markers.some((m) => m.x === x && m.y === y);
      try {
        if (hasMarker) {
          await toggleClassroomMarker(classDoc.id, profile.uid, {
            x,
            y,
            kind: 'triangle',
          });
        } else if (classroom.trialMoves.length > 0) {
          await undoTrialMove(classDoc.id, profile.uid);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 1) Student placing B or W stone while teacher granted trial sandbox permission
    // Derives color from accepted trialMoves and guards rapid double-taps (Claude & Codex Section 3)
    if (isMyTrialTurn) {
      if (trialPlacingRef.current) return;
      if (computedLiveBoard.stones.some((s) => s.x === x && s.y === y)) return;
      const moveColor = effectiveStudentTrialColor;
      trialPlacingRef.current = true;
      try {
        playStoneClick();
        await appendTrialMove(classDoc.id, profile.uid, profile.displayName, {
          x,
          y,
          color: moveColor,
        });
        setStudentColorOverride(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        trialPlacingRef.current = false;
      }
      return;
    }

    // 2) Student clicking during an active 1-move poll
    if (!isTeacherView && isPollActive && livePoll) {
      if (computedLiveBoard.stones.some((s) => s.x === x && s.y === y)) return;
      try {
        playStoneClick();
        await submitLivePick({
          classId: classDoc.id,
          poll: livePoll,
          studentUid: profile.uid,
          displayName: profile.displayName,
          x,
          y,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 2b) Teacher drawing / toggling live synced markers (△, □, ○, ✕, A/B/C, 1/2/3)
    if (isTeacherView && !isPollActive && isTeacherMarkerTool) {
      try {
        if (teacherStoneMode === 'letter') {
          const used = new Set(
            classroom.markers
              .filter((m) => m.kind === 'label' && m.text)
              .map((m) => m.text!)
          );
          let nextChar = 'A';
          for (let i = 0; i < 26; i += 1) {
            const ch = String.fromCharCode(65 + i);
            if (!used.has(ch)) {
              nextChar = ch;
              break;
            }
          }
          await toggleClassroomMarker(classDoc.id, profile.uid, {
            x,
            y,
            kind: 'label',
            text: nextChar,
          });
        } else if (teacherStoneMode === 'number') {
          const used = new Set(
            classroom.markers
              .filter((m) => m.kind === 'label' && m.text)
              .map((m) => m.text!)
          );
          let nextNum = '1';
          for (let i = 1; i <= 99; i += 1) {
            if (!used.has(String(i))) {
              nextNum = String(i);
              break;
            }
          }
          await toggleClassroomMarker(classDoc.id, profile.uid, {
            x,
            y,
            kind: 'label',
            text: nextNum,
          });
        } else {
          await toggleClassroomMarker(classDoc.id, profile.uid, {
            x,
            y,
            kind: teacherStoneMode,
          });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 2c) Teacher erasing a stone
    if (isTeacherView && !isPollActive && teacherStoneMode === 'erase') {
      try {
        await eraseClassroomStone(classDoc.id, profile.uid, x, y);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 3) Teacher clicking a green/red A/B/C branch marker (or a played move with a stored refutation) on the board!
    if (
      isTeacherView &&
      !isPollActive &&
      loadedSgf &&
      !activeReplayBranch &&
      currentMoveKeyMoment &&
      classroom.trialMoves.length === 0
    ) {
      const hitBranch = currentMomentBranches.find(
        (b) => b.x === x && b.y === y && b.moves.length > 0
      );
      if (hitBranch) {
        playStoneClick();
        await handleEnterReplayBranch(currentMoveKeyMoment, {
          ...hitBranch,
          label:
            hitBranch.label ||
            (currentMoveKeyMoment.kind === 'brilliant'
              ? ls.replay.brilliantLabel
              : ls.replay.mistakeLabel),
        });
        return;
      }
    }

    // 4) Teacher placing stones live on the board (teaching demo, continuing a variation, or replying to student)
    if (isTeacherView && !isPollActive) {
      if (computedLiveBoard.stones.some((s) => s.x === x && s.y === y)) return;
      try {
        playStoneClick();
        await appendTrialMove(classDoc.id, profile.uid, profile.displayName, {
          x,
          y,
          color: effectiveTeacherPlayColor,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  // Teacher grants student trial permission (auto-closes any lingering poll first!)
  const handleGrantStudentTrial = async (
    studentUid: string,
    studentName: string
  ) => {
    setError(null);
    try {
      if (livePoll?.active) {
        await closeLivePoll(classDoc.id);
      }
      await grantStudentTrial(
        classDoc.id,
        profile.uid,
        studentUid,
        studentName
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeStudentTrial = async (resetBoard = true) => {
    setError(null);
    try {
      await revokeStudentTrial(classDoc.id, profile.uid, resetBoard);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUndoTrialMove = async () => {
    setError(null);
    try {
      await undoTrialMove(classDoc.id, profile.uid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetTrialMoves = async () => {
    setError(null);
    try {
      await resetTrialMoves(classDoc.id, profile.uid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Teacher launches 1-Move Poll from current classroom board
  const handleStartPoll = async () => {
    if (!classroom) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const rightPoints: BoardPoint[] = [];
      if (currentPuzzle && classroom.puzzleId === currentPuzzle.id) {
        for (const rm of currentPuzzle.rightMoves ?? []) {
          if ('x' in rm && 'y' in rm) rightPoints.push({ x: rm.x, y: rm.y });
        }
        if (rightPoints.length === 0) {
          for (const node of currentPuzzle.moves ?? []) {
            if (
              node.outcome === 'right' &&
              node.x !== undefined &&
              node.y !== undefined
            ) {
              rightPoints.push({ x: node.x, y: node.y });
            }
          }
        }
      }
      await publishLivePoll({
        classId: classDoc.id,
        actorUid: profile.uid,
        title: classroom.title || ls.pollDefaultTitle,
        boardSize: classroom.boardSize,
        toPlay: classroom.toPlay,
        objective: classroom.objective,
        stones: computedLiveBoard.stones,
        lastMove: computedLiveBoard.lastMove,
        rightPoints,
        cropBounds: classroom.cropBounds,
      });
      await setClassroomMode(classDoc.id, profile.uid, 'poll');
      setConsoleTab('poll');
      setNotice(ls.pollStartedNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClosePoll = async () => {
    setBusy(true);
    setError(null);
    try {
      await closeLivePoll(classDoc.id);
      if (classroom) {
        await setClassroomMode(classDoc.id, profile.uid, 'lecture');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Teacher awards a live Classroom Star (+1 star, +5 pts, live toast to student)
  const handleAwardStar = async (studentUid: string, studentName: string) => {
    setError(null);
    try {
      await awardClassroomStar({
        studentUid,
        classId: classDoc.id,
        title: classroom?.title || ls.starReasonDefault,
        actorUid: profile.uid,
      });
      if (classroom) {
        await announceClassroomStar(
          classDoc.id,
          profile.uid,
          studentUid,
          studentName,
          classroom.title || ls.starReasonDefault
        );
      }
      setStarAwardedMap((prev) => ({ ...prev, [studentUid]: true }));
      setNotice(fmt(ls.starAwardedNotice, { name: studentName }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Teacher starts Class Recap (students enter automatically with ZERO clicks!)
  const handleStartRecap = async () => {
    if (lecturePuzzles.length === 0) {
      setError(ls.recapNeedLecture);
      return;
    }
    const solvable = lecturePuzzles.filter(isPlayable);
    if (solvable.length === 0) {
      setError(t.classPage.warmup.runner.nothingSolvable);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await startClassWarmup({
        classId: classDoc.id,
        actorUid: profile.uid,
        sessionKind: 'recap',
        title: selectedLecture?.title || ls.recapDefaultTitle,
        mode: recapMode,
        durationSec: recapDuration,
        maxPlayerMoves: recapDepth,
        sourceType: 'lecture',
        sourceLabel: selectedLecture?.title || '',
        puzzleIds: solvable.map((p) => p.id),
      });
      if (classroom) {
        await setClassroomMode(classDoc.id, profile.uid, 'recap');
      }
      setConsoleTab('recap');
      setNotice(ls.recapStartedNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStopRecap = async () => {
    const submitted = warmupResults.length;
    const totalStudents = enrolledStudents.length;
    if (activeWarmup?.active && totalStudents > 0 && submitted < totalStudents) {
      const ok = window.confirm(
        locale === 'de'
          ? `Erst ${submitted} von ${totalStudents} Schülern haben abgegeben. Rückblick wirklich vorzeitig beenden? (Nicht abgegebene Versuche werden geschlossen.)`
          : locale === 'zh'
            ? `目前仅 ${submitted}/${totalStudents} 位同学已提交。确认提前结束小测吗？（未提交同学的答题将被关闭）`
            : `Only ${submitted} of ${totalStudents} students have submitted. End the recap early? (Unsubmitted attempts will close.)`
      );
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      // Automatically persist recap awards/stars for submitted students so the teacher never has to remember a second button (Claude 3d)
      if (activeWarmup && warmupResults.length > 0 && !activeWarmup.awardsSaved) {
        try {
          const ranked = rankWarmupResults(
            warmupResults,
            activeWarmup.durationSec,
            activeWarmup.sessionKind
          );
          await awardClassRecapSession({
            classId: classDoc.id,
            sessionId: activeWarmup.sessionId,
            sessionKind: activeWarmup.sessionKind,
            title: activeWarmup.title,
            rankedEntries: ranked,
            actorUid: profile.uid,
          });
          await markWarmupAwardsSaved(classDoc.id);
        } catch {
          // Non-fatal: teacher can still click Save Awards manually if needed
        }
      }
      await stopClassWarmup(classDoc.id);
      if (classroom) {
        await setClassroomMode(classDoc.id, profile.uid, 'lecture');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRecapAwards = async () => {
    if (!activeWarmup || warmupResults.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const ranked = rankWarmupResults(
        warmupResults,
        activeWarmup.durationSec,
        activeWarmup.sessionKind
      );
      const { awardedCount } = await awardClassRecapSession({
        classId: classDoc.id,
        sessionId: activeWarmup.sessionId,
        sessionKind: activeWarmup.sessionKind,
        title: activeWarmup.title,
        rankedEntries: ranked,
        actorUid: profile.uid,
      });
      await markWarmupAwardsSaved(classDoc.id);
      setNotice(fmt(ls.recapAwardsSavedNotice, { count: awardedCount }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // High-frequency mistakes from the current/latest Class Recap
  const topMissedPuzzles = useMemo(() => {
    const counts = aggregateTopMissed(warmupResults);
    const byId = new Map<string, PoolPuzzleDoc>();
    for (const p of lecturePuzzles) byId.set(p.id, p);
    const warmupById = new Map<string, WarmupPuzzle>();
    for (const wp of warmupPuzzles) warmupById.set(wp.id, wp);
    return counts.map((item) => ({
      ...item,
      poolDoc: byId.get(item.puzzleId) ?? null,
      warmupDoc: warmupById.get(item.puzzleId) ?? null,
    }));
  }, [warmupResults, lecturePuzzles, warmupPuzzles]);

  // Push any missed puzzle directly onto the big live board for walkthrough
  // (automatically ends active recap/poll so all students return to teacher's live board!)
  const handlePushMissedToBoard = async (puzzleId: string) => {
    setBusy(true);
    setError(null);
    try {
      if (activeWarmup?.active) {
        await stopClassWarmup(classDoc.id);
      }
      if (livePoll?.active) {
        await closeLivePoll(classDoc.id);
      }

      const idxInLecture = lecturePuzzles.findIndex((p) => p.id === puzzleId);
      if (idxInLecture >= 0) {
        setLoadedSgf(null);
        setPushedPuzzle(null);
        setPuzzleIdx(idxInLecture);
        setActiveTreePath([]);
        await broadcastPuzzle(
          lecturePuzzles[idxInLecture],
          idxInLecture,
          selectedLectureId || null
        );
        setNotice(ls.pushedMistakeNotice);
        boardSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
        return;
      }

      const fetched = await fetchPuzzlesByIds([puzzleId]);
      if (fetched[0]) {
        setLoadedSgf(null);
        setPushedPuzzle(fetched[0]);
        setActiveTreePath([]);
        await broadcastPuzzle(fetched[0], 0, selectedLectureId || null);
        setNotice(ls.pushedMistakeNotice);
        boardSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
        return;
      }

      // Fallback for uploaded inline warmup puzzles not stored in problemPool
      const inlineMatch = warmupPuzzles.find((wp) => wp.id === puzzleId);
      if (inlineMatch) {
        setLoadedSgf(null);
        setPushedPuzzle(null);
        setActiveTreePath([]);
        const pts: BoardPoint[] = inlineMatch.stones.map((s) => ({
          x: s.x,
          y: s.y,
        }));
        const crop =
          zoomLocal && inlineMatch.boardSize > 9 && pts.length > 0
            ? computeCropBounds(inlineMatch.boardSize, pts, 3)
            : null;
        await publishClassroomBoard({
          classId: classDoc.id,
          actorUid: profile.uid,
          mode: 'lecture',
          lectureId: selectedLectureId || null,
          puzzleId: inlineMatch.id,
          puzzleIndex: 0,
          title: inlineMatch.title,
          objective: inlineMatch.objective,
          sourceCategory: inlineMatch.sourceCategory ?? null,
          boardSize: inlineMatch.boardSize,
          toPlay: inlineMatch.toPlay,
          baseStones: inlineMatch.stones,
          baseLastMove: null,
          cropBounds: crop,
          preserveHandRaises: classroom?.handRaises ?? [],
          preserveLastStar: classroom?.lastStarAward ?? null,
        });
        setNotice(ls.pushedMistakeNotice);
        boardSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Student submits Class Recap result
  const myWarmupResult = useMemo(
    () => warmupResults.find((r) => r.studentUid === profile.uid) ?? null,
    [warmupResults, profile.uid]
  );

  const handleStudentRecapComplete = async (result: WarmupResultEntry) => {
    if (!activeWarmup) return;
    setError(null);
    try {
      await submitWarmupResult({
        classId: classDoc.id,
        sessionId: activeWarmup.sessionId,
        result,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  // In-class Play helpers (teacher pairs & starts live classroom matches)
  const IN_CLASS_CLOCKS: Record<
    'none' | 'fast' | 'standard',
    TimeControlConfig | null
  > = {
    none: null,
    fast: { mainSec: 600, byoYomiSec: 30, byoYomiPeriods: 3 },
    standard: { mainSec: 1200, byoYomiSec: 30, byoYomiPeriods: 3 },
  };

  const playParticipants = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const s of enrolledStudents) map.set(s.uid, s);
    map.set(profile.uid, profile);
    return Array.from(map.values());
  }, [enrolledStudents, profile]);

  const ensurePlayModeActive = async () => {
    if (livePoll?.active) await closeLivePoll(classDoc.id);
    if (activeWarmup?.active) await stopClassWarmup(classDoc.id);
    if (classroom) {
      await setClassroomMode(classDoc.id, profile.uid, 'play');
    } else {
      await publishClassroomBoard({
        classId: classDoc.id,
        actorUid: profile.uid,
        mode: 'play',
        title: ls.inClassPlay.tabLabel,
        boardSize: playBoardSize,
        toPlay: 'B',
        baseStones: [],
      });
    }
  };

  const archivePreviousInClassGamesFor = async (uids: readonly string[]) => {
    const uidSet = new Set(uids);
    const stale = classGames.filter(
      (g) =>
        g.sessionType === 'in_class' &&
        g.status !== 'cancelled' &&
        !g.reviewedAt &&
        (uidSet.has(g.blackUid) || (g.whiteUid ? uidSet.has(g.whiteUid) : false))
    );
    await Promise.allSettled(
      stale.map((g) =>
        g.status === 'finished'
          ? markGameReviewed(g.id)
          : cancelOpenGame(g.id, profile.uid)
      )
    );
  };

  const handleStartSingleInClassGame = async () => {
    const black = playParticipants.find((p) => p.uid === playBlackUid);
    const white = playParticipants.find((p) => p.uid === playWhiteUid);
    if (!black || !white || black.uid === white.uid) {
      setError(t.games.selectTwoPlayersError);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await archivePreviousInClassGamesFor([black.uid, white.uid]);
      await createInClassGame({
        classId: classDoc.id,
        actorUid: profile.uid,
        blackUid: black.uid,
        blackName: black.displayName,
        whiteUid: white.uid,
        whiteName: white.displayName,
        boardSize: playCaptureTarget ? 9 : playBoardSize,
        ruleset: playRuleset,
        captureTarget: playCaptureTarget,
        handicap: playCaptureTarget ? 0 : handicapEnabled ? playHandicap : 0,
        komi: playCaptureTarget
          ? 0
          : defaultKomiFor(playRuleset, handicapEnabled ? playHandicap : 0),
        timeControl: IN_CLASS_CLOCKS[playClock],
      });
      await ensurePlayModeActive();
      setPlayBlackUid('');
      setPlayWhiteUid('');
      setNotice(
        fmt(ls.inClassPlay.startedSingleNotice, {
          black: black.displayName,
          white: white.displayName,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAutoPairInClassGames = async () => {
    if (enrolledStudents.length < 2) {
      setError(t.games.needTwoStudentsAutoPair);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await archivePreviousInClassGamesFor(enrolledStudents.map((s) => s.uid));
      const { pairs, byeStudent } = pairStudentsByRank(
        enrolledStudents,
        playBoardSize
      );
      let count = 0;
      for (const pair of pairs) {
        const pairHandicap = playCaptureTarget
          ? 0
          : handicapEnabled
            ? playHandicap > 0
              ? playHandicap
              : pair.suggestedHandicap
            : 0;
        await createInClassGame({
          classId: classDoc.id,
          actorUid: profile.uid,
          blackUid: pair.black.uid,
          blackName: pair.black.displayName,
          whiteUid: pair.white.uid,
          whiteName: pair.white.displayName,
          boardSize: playCaptureTarget ? 9 : playBoardSize,
          ruleset: playRuleset,
          captureTarget: playCaptureTarget,
          handicap: pairHandicap,
          komi: playCaptureTarget ? 0 : defaultKomiFor(playRuleset, pairHandicap),
          timeControl: IN_CLASS_CLOCKS[playClock],
        });
        count += 1;
      }
      await ensurePlayModeActive();
      const baseMsg = fmt(ls.inClassPlay.autoStartedNotice, { count });
      setNotice(
        byeStudent
          ? `${baseMsg} (${
              locale === 'de'
                ? `Spielfrei: ${byeStudent.displayName}`
                : locale === 'zh'
                  ? `本轮轮空：${byeStudent.displayName}`
                  : `Bye: ${byeStudent.displayName}`
            })`
          : baseMsg
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExitInClassPlay = async () => {
    if (!classroom) return;
    setBusy(true);
    setError(null);
    try {
      await setClassroomMode(classDoc.id, profile.uid, 'lecture');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReviewInClassGameOnBigBoard = async (game: GameDoc) => {
    if (classroom?.mode === 'play') {
      const ok = window.confirm(
        locale === 'de'
          ? 'Live-Partien beenden und diese Partie aufs große Brett holen?'
          : locale === 'zh'
            ? '是否结束当前课堂对局展示，将这盘棋投到大棋盘给全班讲解？'
            : 'Leave live games and open this game on the big board for the whole class?'
      );
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      const sgfText = game.sgf || exportGameToSgf(game);
      const extracted = extractMainLineMoves(sgfText);
      const nextSgf: LoadedSgfState = {
        gameId: game.id,
        title: `${game.blackName} vs ${game.whiteName ?? 'White'}${
          game.result && game.result !== 'Pending' ? ` (${game.result})` : ''
        }`,
        boardSize: extracted.boardSize,
        handicap: extracted.handicap,
        moves: extracted.moves,
        moveIndex: 0,
      };
      setLoadedSgf(nextSgf);
      setSgfKeyMoments([]);
      setActiveReplayBranch(null);
      setPushedPuzzle(null);
      setActiveTreePath([]);
      // Explicit deliberate exit from play mode (fixes Claude R2 & Codex M7)
      await broadcastSgfState(nextSgf, 0, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Student hand-raise state
  const isMyHandRaised = Boolean(
    classroom?.handRaises.some((h) => h.uid === profile.uid)
  );
  const handleToggleHandRaise = async () => {
    if (!classroom) return;
    setError(null);
    try {
      await toggleHandRaise(
        classDoc.id,
        profile.uid,
        profile.displayName,
        !isMyHandRaised
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Auto-disappearing corner star badge (+1) when teacher rewards this student
  useEffect(() => {
    if (isTeacherView) return;
    const award = classroom?.lastStarAward;
    if (!award || award.studentUid !== profile.uid) return;
    if (lastSeenStarIdRef.current === award.id) return;
    if (Date.now() - award.atMs > 15_000) return;

    lastSeenStarIdRef.current = award.id;
    setShowStarPopup(true);
    const tid = window.setTimeout(() => {
      setShowStarPopup(false);
    }, 3500);
    return () => window.clearTimeout(tid);
  }, [isTeacherView, classroom?.lastStarAward, profile.uid]);

  // =========================================================================
  // STUDENT VIEW — Ultra-clean, zero clutter, automatic Class Recap takeover!
  // =========================================================================
  if (!isTeacherView) {
    // Auto-enter In-Class Live Match when teacher starts In-Class Play!
    if (classroom?.mode === 'play') {
      return (
        <InClassMatchStage
          classId={classDoc.id}
          profile={profile}
          isTeacherView={false}
          games={classGames}
        />
      );
    }

    // Auto-enter Class Recap quiz with ZERO clicks when teacher launches it,
    // and automatically return to the teacher's live board as soon as teacher ends recap or pushes a board!
    if (activeWarmup?.active && (!classroom || classroom.mode === 'recap')) {
      return (
        <div className="space-y-4">
          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
              {error}
            </div>
          )}

          {myWarmupResult ? (
            <div className="space-y-4 rounded-2xl border border-emerald-200 bg-white p-5 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="inline-flex rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
                    ✓ {ls.recapSubmittedBadge}
                  </span>
                  <h2 className="mt-1 text-lg font-bold text-stone-900">
                    {activeWarmup.title}
                  </h2>
                </div>
                <div className="text-right">
                  <p className="text-2xl font-extrabold text-emerald-700">
                    {myWarmupResult.accuracyPct}%
                  </p>
                  <p className="text-xs text-stone-500">
                    {myWarmupResult.solvedCount} / {myWarmupResult.totalPuzzles}
                  </p>
                </div>
              </div>
              <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-xs font-bold text-amber-950">
                {myWarmupResult.accuracyPct >= 80
                  ? t.classPage.warmup.runner.praiseHigh
                  : myWarmupResult.accuracyPct >= 50
                    ? t.classPage.warmup.runner.praiseGood
                    : t.classPage.warmup.runner.praiseTry}
              </div>
              <WarmupLeaderboard
                results={warmupResults}
                durationSec={activeWarmup.durationSec}
                sessionKind={activeWarmup.sessionKind}
                currentUid={profile.uid}
                studentSafeMode
              />
            </div>
          ) : loadingWarmupPuzzles ? (
            <div className="rounded-2xl border border-stone-200 bg-white p-10 text-center text-sm text-stone-500">
              {t.common.loading}
            </div>
          ) : warmupPuzzles.length > 0 ? (
            <div className="rounded-2xl border border-amber-200 bg-white p-4 shadow-xs sm:p-6">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 pb-3">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-900">
                  ⏱ {ls.recapLiveBanner}
                </span>
                <span className="text-xs text-stone-500">
                  {activeWarmup.title}
                </span>
              </div>
              <WarmupRunner
                key={activeWarmup.sessionId}
                sessionId={activeWarmup.sessionId}
                title={activeWarmup.title}
                puzzles={warmupPuzzles}
                mode={activeWarmup.mode}
                durationSec={activeWarmup.durationSec}
                maxPlayerMoves={activeWarmup.maxPlayerMoves}
                autoStart
                studentUid={profile.uid}
                displayName={profile.displayName}
                onComplete={handleStudentRecapComplete}
              />
            </div>
          ) : null}
        </div>
      );
    }

    // Normal Live Classroom Student View (Clean big board ONLY, variation tree NEVER rendered!)
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
            {error}
          </div>
        )}

        {showStarPopup && (
          <div
            aria-live="polite"
            className="pointer-events-none fixed right-4 top-20 z-50 flex items-center gap-2 rounded-full border border-amber-300 bg-amber-50/95 px-3.5 py-2 shadow-md backdrop-blur-xs"
          >
            <span className="inline-flex items-center gap-0.5 text-sm font-extrabold text-amber-600">
              ⭐ +1
            </span>
            <span className="text-[11px] font-medium text-amber-900">
              {ls.studentStarToastTitle}
            </span>
          </div>
        )}

        {!classroom ? (
          <div className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-16 text-center shadow-xs">
            <p className="text-3xl">📺</p>
            <p className="mt-3 text-base font-bold text-stone-900">
              {ls.waitingForTeacherTitle}
            </p>
            <p className="mt-1 text-sm text-stone-500">
              {ls.waitingForTeacherDesc}
            </p>
          </div>
        ) : (
          <div className="rounded-2xl border border-stone-200 bg-white p-3 shadow-xs sm:p-4">
            {/* Minimal top status bar (Clean student header: turn + objective + active action badge only) */}
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-semibold text-stone-700">
                    {classroom.toPlay === 'B' ? '●' : '○'}{' '}
                    {classroom.toPlay === 'B'
                      ? ls.blackToPlay
                      : ls.whiteToPlay}
                  </span>
                  {classroom.objective && (
                    <span className="truncate text-xs text-stone-500">
                      {formatStudentObjective(classroom.objective, locale)}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isPollActive ? (
                  <span className="rounded-full bg-amber-100 px-2.5 py-1 text-xs font-bold text-amber-900">
                    🎯 {ls.studentPollBadge}
                  </span>
                ) : isMyTrialTurn ? (
                  <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-bold text-emerald-900">
                    ✨ {ls.studentTrialActiveBadge}
                  </span>
                ) : classroom.trialAllowedName ? (
                  <span className="rounded-full bg-sky-100 px-2.5 py-1 text-xs font-semibold text-sky-900">
                    👀{' '}
                    {fmt(ls.otherStudentTrialBadge, {
                      name: classroom.trialAllowedName,
                    })}
                  </span>
                ) : null}
              </div>
            </div>

            {/* Active trial controls when teacher grants sandbox permission */}
            {isMyTrialTurn && (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5">
                <span className="text-xs font-semibold text-emerald-900">
                  {ls.studentTrialPrompt}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setStudentColorOverride('B')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                      effectiveStudentTrialColor === 'B'
                        ? 'bg-stone-900 text-white shadow-xs'
                        : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
                    }`}
                  >
                    ● {ls.playBlack}
                  </button>
                  <button
                    type="button"
                    onClick={() => setStudentColorOverride('W')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                      effectiveStudentTrialColor === 'W'
                        ? 'bg-stone-900 text-white shadow-xs'
                        : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
                    }`}
                  >
                    ○ {ls.playWhite}
                  </button>
                  <button
                    type="button"
                    disabled={classroom.trialMoves.length === 0}
                    onClick={() => void handleUndoTrialMove()}
                    className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
                  >
                    ↩ {ls.undoMove}
                  </button>
                </div>
              </div>
            )}

            {/* Student 1-Move Poll Text Prompt & Personal Reveal Feedback (Claude P1-8) */}
            {classroom.mode === 'poll' && livePoll && (
              <div
                className={`mb-2 rounded-xl border px-3 py-2 text-xs font-semibold ${
                  livePoll.revealToStudents && myPollPick
                    ? myPollPick.isCorrect
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                      : 'border-amber-300 bg-amber-50 text-amber-950'
                    : 'border-amber-200 bg-amber-50/70 text-amber-950'
                }`}
              >
                {livePoll.revealToStudents ? (
                  myPollPick ? (
                    myPollPick.isCorrect ? (
                      <span>✓ {ls.correctLabel}</span>
                    ) : (
                      <span>💡 {ls.keepThinkingLabel}</span>
                    )
                  ) : (
                    <span>
                      {locale === 'zh'
                        ? '已揭晓本手答案'
                        : locale === 'de'
                          ? 'Lösung aufgedeckt'
                          : 'Answer revealed'}
                    </span>
                  )
                ) : myPollPick ? (
                  <span>
                    ✓{' '}
                    {fmt(ls.studentPickedAt, {
                      coord: toGtpCoord(
                        myPollPick.x,
                        myPollPick.y,
                        classroom.boardSize
                      ),
                    })}
                  </span>
                ) : (
                  <span>🎯 {ls.studentPollPrompt}</span>
                )}
              </div>
            )}

            {/* Clean Large Board (viewport-height fitted so full board + Raise Hand fit on iPad landscape — Claude P1-1) */}
            <div className="mx-auto w-full max-w-[min(100%,calc(100vh-225px))]">
              <AuthorGoBoard
                boardSize={classroom.boardSize}
                stones={computedLiveBoard.stones}
                lastMove={computedLiveBoard.lastMove}
                cropBounds={classroom.cropBounds}
                rightMoves={
                  classroom.mode === 'poll' && livePoll?.revealToStudents
                    ? livePoll.rightPoints
                    : []
                }
                studentPicks={visibleBoardPicks}
                annotations={classroom.markers}
                moveNumbers={visibleMoveNumbers}
                showPickNames={false}
                interactive={isPollActive || isMyTrialTurn}
                activeTool="play"
                playColor={
                  isMyTrialTurn ? effectiveStudentTrialColor : classroom.toPlay
                }
                onPointAction={(x, y) => void handleBoardPointAction(x, y)}
                ariaLabel={classroom.title || 'Live Go Board'}
              />
            </div>

            {/* Pinned Bottom Action Bar for Student */}
            {!isPollActive && !isMyTrialTurn && (
              <div className="mt-2.5 flex items-center justify-center">
                <button
                  type="button"
                  onClick={() => void handleToggleHandRaise()}
                  className={`inline-flex items-center gap-2 rounded-full px-5 py-2 text-sm font-semibold transition ${
                    isMyHandRaised
                      ? 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                      : 'bg-stone-900 text-white hover:bg-stone-800'
                  }`}
                >
                  ✋{' '}
                  {isMyHandRaised ? ls.cancelHandRaise : ls.requestTrialBtn}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // TEACHER VIEW — Big Synced Board + Collapsible Bottom Tree + Action Console
  // =========================================================================
  return (
    <div className="space-y-3">
      {/* Top Compact Lecture & Board Open Bar (hidden while live in-class games are running for calm focus) */}
      {classroom?.mode !== 'play' && (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-stone-200 bg-white px-3.5 py-2.5 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs font-semibold text-stone-600">
            {ls.lecturePickerLabel}
          </label>
          <select
            value={selectedLectureId}
            onChange={(e) => void handleSelectLecture(e.target.value)}
            className="max-w-[260px] rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
          >
            <option value="">{ls.selectLecturePlaceholder}</option>
            {orderedLectures.assigned.length > 0 && (
              <optgroup label={ls.assignedLecturesGroup}>
                {orderedLectures.assigned.map((lec) => (
                  <option key={lec.id} value={lec.id}>
                    ★ #{lec.order} · {lec.title} ({lec.puzzleIds.length})
                  </option>
                ))}
              </optgroup>
            )}
            {orderedLectures.others.length > 0 && (
              <optgroup label={ls.allLecturesGroup}>
                {orderedLectures.others.map((lec) => (
                  <option key={lec.id} value={lec.id}>
                    #{lec.order} · {lec.title} ({lec.puzzleIds.length})
                  </option>
                ))}
              </optgroup>
            )}
          </select>

          {!loadedSgf && lecturePuzzles.length > 0 && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={puzzleIdx <= 0}
                onClick={() => void handleSelectPuzzleIdx(puzzleIdx - 1)}
                className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
              >
                ◀
              </button>
              <span className="px-1.5 text-xs font-semibold text-stone-700">
                {puzzleIdx + 1} / {lecturePuzzles.length}
              </span>
              <button
                type="button"
                disabled={puzzleIdx >= lecturePuzzles.length - 1}
                onClick={() => void handleSelectPuzzleIdx(puzzleIdx + 1)}
                className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
              >
                ▶
              </button>
            </div>
          )}

          {(selectedLectureId || loadedSgf || classroom) && (
            <button
              type="button"
              data-testid="archive-lesson-summary-btn"
              disabled={busy}
              onClick={() => void handleAssignLectureToWorkbook()}
              className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-50"
            >
              📌 {ls.addToWorkbookBtn}
            </button>
          )}
        </div>

        <div className="relative flex items-center gap-2">
          <input
            ref={sgfFileRef}
            type="file"
            accept=".sgf"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleSgfUpload(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => setShowOpenBoardMenu((v) => !v)}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-50"
          >
            📂{' '}
            {locale === 'de'
              ? 'Öffnen'
              : locale === 'zh'
                ? '打开棋盘 / 棋谱'
                : 'Open'}
            {' ▾'}
          </button>
          {showOpenBoardMenu && (
            <div className="absolute right-0 top-full z-40 mt-1.5 w-60 space-y-2 rounded-xl border border-stone-200 bg-white p-2.5 shadow-lg">
              <div className="space-y-1">
                <p className="px-1 text-[10px] font-bold uppercase tracking-wide text-stone-400">
                  {ls.blankBoardShort}
                </p>
                <div className="grid grid-cols-3 gap-1">
                  {([19, 13, 9] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => {
                        setShowOpenBoardMenu(false);
                        void handleOpenBlankBoard(sz);
                      }}
                      className="cursor-pointer rounded-lg border border-stone-200 bg-stone-50 py-1.5 text-xs font-bold text-stone-800 hover:bg-amber-50 hover:text-amber-900"
                    >
                      {sz}×{sz}
                    </button>
                  ))}
                </div>
              </div>
              <div className="border-t border-stone-100 pt-1.5 space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    setShowOpenBoardMenu(false);
                    void handleOpenLibraryPicker();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-semibold text-amber-900 hover:bg-amber-50"
                >
                  📚 {ls.openSgfLibraryBtn}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowOpenBoardMenu(false);
                    sgfFileRef.current?.click();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-semibold text-stone-700 hover:bg-stone-50"
                >
                  📂 {ls.loadSgfBtn}
                </button>
              </div>
            </div>
          )}
          {currentPuzzle && (
            <button
              type="button"
              onClick={() => {
                const nextZoom = !zoomLocal;
                setZoomLocal(nextZoom);
                if (classroom) {
                  // Narrow view-only crop patch — never wipes trials, markers, or student control (Codex M7)
                  void updateClassroomCropBounds(
                    classDoc.id,
                    profile.uid,
                    nextZoom ? computePuzzleCrop(currentPuzzle) : null
                  ).catch((err) =>
                    setError(err instanceof Error ? err.message : String(err))
                  );
                }
              }}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
            >
              {zoomLocal ? ls.fullBoardBtn : ls.localZoomBtn}
            </button>
          )}
        </div>
      </div>
      )}

      {/* Compact Prepared Class Games & Lecture Featured Games Strip (0 SGF reads until clicked! Hidden during play mode) */}
      {classroom?.mode !== 'play' &&
        ((selectedLecture?.featuredGames.length ?? 0) > 0 ||
          classDoc.preparedGames.length > 0) && (
        <div className="space-y-2 rounded-2xl border border-stone-200 bg-stone-50/80 px-4 py-2.5 text-xs">
          {selectedLecture && selectedLecture.featuredGames.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-bold text-indigo-900">
                🏆 {t.sgfLibrary.lectureFeaturedStripLabel}
              </span>
              {selectedLecture.featuredGames.map((fg) => {
                const active =
                  loadedSgf?.gameId === toOriginalAnalysisId(fg.gameKey);
                return (
                  <button
                    key={fg.gameKey}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void handleLoadQuickGameRef({
                        refId: fg.gameKey,
                        source: 'original_doc',
                        category: fg.category,
                        title: fg.title,
                        fileName: fg.fileName,
                      })
                    }
                    className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                      active
                        ? 'bg-indigo-600 text-white shadow-2xs'
                        : 'border border-indigo-200 bg-white text-indigo-950 hover:bg-indigo-50'
                    }`}
                  >
                    {fg.category === 'pro' ? '🏆' : '👨‍🏫'} {fg.title}
                    {fg.eventName ? ` · ${fg.eventName}` : ''}
                  </button>
                );
              })}
            </div>
          )}

          {classDoc.preparedGames.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-bold text-teal-900">
                📋 {t.sgfLibrary.classPrepStripLabel}
              </span>
              {classDoc.preparedGames.map((pg) => {
                const expectedAnalysisId =
                  pg.source === 'original_doc'
                    ? toOriginalAnalysisId(pg.refId)
                    : pg.refId;
                const active = loadedSgf?.gameId === expectedAnalysisId;
                return (
                  <span
                    key={`${pg.source}:${pg.refId}`}
                    className={`inline-flex items-center overflow-hidden rounded-lg border text-xs font-semibold ${
                      active
                        ? 'border-teal-600 bg-teal-600 text-white shadow-2xs'
                        : 'border-teal-200 bg-white text-stone-800'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleLoadQuickGameRef(pg)}
                      className="cursor-pointer px-2.5 py-1 hover:opacity-85"
                    >
                      {pg.category === 'pro'
                        ? '🏆'
                        : pg.category === 'teacher'
                          ? '👨‍🏫'
                          : '👦'}{' '}
                      {pg.title}
                      {pg.eventName ? ` · ${pg.eventName}` : ''}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveClassPrepItem(pg)}
                      title={t.common.close}
                      className={`cursor-pointer border-l px-1.5 py-1 text-[10px] ${
                        active
                          ? 'border-teal-500 text-teal-100 hover:bg-teal-700'
                          : 'border-teal-100 text-stone-400 hover:bg-rose-50 hover:text-rose-600'
                      }`}
                    >
                      ✕
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-semibold text-emerald-700 hover:underline"
          >
            ✕
          </button>
        </div>
      )}

      {/* Main 2-Column Teaching Stage */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_350px] lg:items-start">
        {/* LEFT COLUMN: Live Multi-Board Monitor (in Play mode) OR Big Synced Teaching Board */}
        {classroom?.mode === 'play' ? (
          <div ref={boardSectionRef}>
            <InClassMatchStage
              classId={classDoc.id}
              profile={profile}
              isTeacherView
              games={classGames}
              onReviewOnBigBoard={(g) => void handleReviewInClassGameOnBigBoard(g)}
            />
          </div>
        ) : (
        <div
          ref={boardSectionRef}
          className="space-y-2.5 rounded-2xl border border-stone-200 bg-white p-3 shadow-xs"
        >
          {/* Compact Single-Line Board Header */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-2">
              <h2 className="truncate text-sm font-bold text-stone-900 sm:text-base">
                {classroom?.title ||
                  (loadingLecture ? t.common.loading : ls.noBoardLoadedTitle)}
              </h2>
              {classroom?.objective && (
                <p className="hidden truncate text-xs text-stone-500 xl:block">
                  · {classroom.objective}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {classroom && (
                <button
                  type="button"
                  onClick={() => setShowTeacherTools((v) => !v)}
                  className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-bold transition ${
                    showTeacherTools
                      ? 'bg-stone-900 text-white'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  ✏️{' '}
                  {locale === 'de'
                    ? 'Werkzeuge'
                    : locale === 'zh'
                      ? '摆棋工具'
                      : 'Tools'}
                  {showTeacherTools ? ' ▴' : ' ▾'}
                </button>
              )}
              {classroom && (
                <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-semibold text-stone-700">
                  {classroom.toPlay === 'B'
                    ? `● ${ls.blackToPlay}`
                    : `○ ${ls.whiteToPlay}`}
                </span>
              )}
              {classroom?.trialAllowedName && (
                <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                  ✋ {fmt(ls.studentTryingNow, { name: classroom.trialAllowedName })}
                </span>
              )}
              {isPollActive && (
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-900">
                  🎯 {ls.pollActiveBadge} ({livePicks.length})
                </span>
              )}
            </div>
          </div>

          {/* Main Stage Row: Viewport-Fitted Board (Left) + Teacher Stone/Marker/Move-Number Rail (Right) */}
          {!classroom ? (
            <div className="rounded-xl border border-dashed border-stone-300 bg-stone-50 px-6 py-16 text-center">
              <p className="text-sm font-semibold text-stone-700">
                {ls.teacherEmptyHint}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {([19, 13, 9] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => void handleOpenBlankBoard(sz)}
                    className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-950 hover:bg-amber-100"
                  >
                    ⬜ {fmt(ls.openBlankBoardBtn, { size: sz })}
                  </button>
                ))}
                {orderedLectures.all[0] && (
                  <button
                    type="button"
                    onClick={() => void handleSelectLecture(orderedLectures.all[0].id)}
                    className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800"
                  >
                    {ls.openFirstLectureBtn}: {orderedLectures.all[0].title}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3 md:flex-row md:items-start">
              {/* Board Container — sized by viewport height so full 19x19 + bottom slider + key moments always fit in 1 screen! */}
              <div className="min-w-0 flex-1">
                <div
                  className={`mx-auto w-full ${
                    loadedSgf
                      ? 'max-w-[min(100%,calc(100vh-280px))]'
                      : 'max-w-[min(100%,calc(100vh-235px))]'
                  }`}
                >
                  <AuthorGoBoard
                    boardSize={classroom.boardSize}
                    stones={computedLiveBoard.stones}
                    lastMove={computedLiveBoard.lastMove}
                    cropBounds={classroom.cropBounds}
                    ownershipMap={classroomJudgeOwnership}
                    rightMoves={
                      classroom.mode === 'poll' && livePoll?.revealToStudents
                        ? livePoll.rightPoints
                        : []
                    }
                    branchMarkers={teacherBoardBranchMarkers}
                    annotations={classroom.markers}
                    moveNumbers={visibleMoveNumbers}
                    studentPicks={visibleBoardPicks}
                    showPickNames={showPickNames}
                    interactive={!isPollActive}
                    activeTool={
                      teacherStoneMode === 'erase'
                        ? 'erase'
                        : isTeacherMarkerTool
                          ? 'box'
                          : 'play'
                    }
                    playColor={effectiveTeacherPlayColor}
                    onPointAction={(x, y, btn) =>
                      void handleBoardPointAction(x, y, btn)
                    }
                    ariaLabel={classroom.title || 'Teaching Board'}
                  />
                </div>
                {activeClassroomJudge && (
                  <div className="mx-auto mt-1.5 flex max-w-[min(100%,calc(100vh-190px))] flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/80 px-3 py-1.5 text-xs">
                    <div className="flex items-center gap-2 font-extrabold text-indigo-950">
                      <span>📊</span>
                      <span>
                        {Math.abs(activeClassroomJudge.blackScoreLead) < 0.5
                          ? t.games.estimateEven
                          : activeClassroomJudge.blackScoreLead > 0
                            ? `● ${fmt(t.games.estimateLeadBlack, {
                                pts: activeClassroomJudge.blackScoreLead.toFixed(1),
                              })}`
                            : `○ ${fmt(t.games.estimateLeadWhite, {
                                pts: Math.abs(
                                  activeClassroomJudge.blackScoreLead
                                ).toFixed(1),
                              })}`}
                      </span>
                      <span className="font-mono text-[11px] font-semibold text-indigo-800">
                        ● {activeClassroomJudge.blackWinrate.toFixed(1)}% · ○{' '}
                        {(100 - activeClassroomJudge.blackWinrate).toFixed(1)}%
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleToggleClassroomJudge}
                      className="cursor-pointer rounded border border-indigo-200 bg-white px-2 py-0.5 text-[11px] font-bold text-indigo-900 hover:bg-indigo-100"
                    >
                      ✕ {t.games.hideEstimateBtn}
                    </button>
                  </div>
                )}
              </div>

              {/* Right-Side Compact MultiGo Teacher Tools Rail — collapsed by default so board has maximum space (Claude Section 4) */}
              {showTeacherTools && (
              <div className="w-full shrink-0 space-y-2 rounded-xl border border-stone-200 bg-stone-50/80 p-2 md:w-[178px]">
                {/* Section 1: MultiGo Stone Placement (●○ / ● / ○ / ⇄ / 🧽) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <p className="text-[11px] font-bold text-stone-500">
                      {ls.teacherStoneToolLabel}
                    </p>
                    <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-bold text-stone-700 border border-stone-200">
                      {effectiveTeacherPlayColor === 'B'
                        ? `● ${ls.playBlack}`
                        : `○ ${ls.playWhite}`}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    <button
                      type="button"
                      title={ls.stoneModeAuto}
                      onClick={() => setTeacherStoneMode('auto')}
                      className={`cursor-pointer rounded-md py-1.5 text-xs font-bold transition ${
                        teacherStoneMode === 'auto'
                          ? 'bg-stone-900 text-white shadow-2xs'
                          : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      ●○
                    </button>
                    <button
                      type="button"
                      title={ls.playBlack}
                      onClick={() => setTeacherStoneMode('B')}
                      className={`cursor-pointer rounded-md py-1.5 text-xs font-bold transition ${
                        teacherStoneMode === 'B'
                          ? 'bg-stone-900 text-white shadow-2xs'
                          : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      ●
                    </button>
                    <button
                      type="button"
                      title={ls.playWhite}
                      onClick={() => setTeacherStoneMode('W')}
                      className={`cursor-pointer rounded-md py-1.5 text-xs font-bold transition ${
                        teacherStoneMode === 'W'
                          ? 'bg-amber-600 text-white shadow-2xs'
                          : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      ○
                    </button>
                    <button
                      type="button"
                      title={
                        locale === 'de'
                          ? 'Schwarz und Weiß tauschen'
                          : locale === 'zh'
                            ? '黑白互换：整盘黑白棋子与先手一键翻转'
                            : 'Swap Black and White stones'
                      }
                      onClick={() => {
                        void invertClassroomBoardColors(
                          classDoc.id,
                          profile.uid
                        );
                        setTeacherStoneMode((prev) =>
                          prev === 'B' ? 'W' : prev === 'W' ? 'B' : prev
                        );
                      }}
                      className="cursor-pointer rounded-md border border-amber-300 bg-amber-50 py-1.5 text-xs font-bold text-amber-950 transition hover:bg-amber-100"
                    >
                      ⇄
                    </button>
                    <button
                      type="button"
                      title={ls.eraseStoneBtn}
                      onClick={() => setTeacherStoneMode('erase')}
                      className={`cursor-pointer rounded-md py-1.5 text-xs font-bold transition ${
                        teacherStoneMode === 'erase'
                          ? 'bg-stone-900 text-white shadow-2xs'
                          : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      🧽
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      disabled={classroom.trialMoves.length === 0}
                      onClick={() => void handleUndoTrialMove()}
                      className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                    >
                      ↩ {ls.undoMove}
                    </button>
                    <button
                      type="button"
                      disabled={
                        classroom.trialMoves.length === 0 &&
                        classroom.markers.length === 0 &&
                        !classroom.trialAllowedUid
                      }
                      onClick={() =>
                        void (classroom.trialAllowedUid
                          ? handleRevokeStudentTrial(true)
                          : handleResetTrialMoves())
                      }
                      className="cursor-pointer rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-bold text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                    >
                      ↺ {ls.resetBoardBtn}
                    </button>
                  </div>
                </div>

                {/* Section 2: Synced MultiGo Teaching Markers (compact 3x2 icon grid) */}
                <div className="space-y-1.5 border-t border-stone-200 pt-2">
                  <p className="text-[11px] font-bold text-stone-500">
                    {ls.markerToolsLabel}
                  </p>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { id: 'triangle' as const, sym: '△', tip: ls.markerTriangle },
                        { id: 'square' as const, sym: '□', tip: ls.markerSquare },
                        { id: 'circle' as const, sym: '○', tip: ls.markerCircle },
                        { id: 'cross' as const, sym: '✕', tip: ls.markerCross },
                        { id: 'letter' as const, sym: 'A', tip: ls.markerLetter },
                        { id: 'number' as const, sym: '1', tip: ls.markerNumber },
                      ] as const
                    ).map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        title={tool.tip}
                        onClick={() =>
                          setTeacherStoneMode((prev) =>
                            prev === tool.id ? 'auto' : tool.id
                          )
                        }
                        className={`cursor-pointer rounded-md py-1 text-xs font-bold transition ${
                          teacherStoneMode === tool.id
                            ? 'bg-indigo-600 text-white shadow-2xs'
                            : 'border border-indigo-200 bg-white text-indigo-950 hover:bg-indigo-50'
                        }`}
                      >
                        {tool.sym}
                      </button>
                    ))}
                  </div>
                  {classroom.markers.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        void clearClassroomMarkers(classDoc.id, profile.uid)
                      }
                      className="w-full cursor-pointer rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-bold text-rose-800 hover:bg-rose-100"
                    >
                      🧹 {ls.clearMarkersBtn} ({classroom.markers.length})
                    </button>
                  )}
                </div>

                {/* Section 3: Live Synced Move Numbers (#) */}
                <div className="space-y-1.5 border-t border-stone-200 pt-2">
                  <p className="text-[11px] font-bold text-stone-500">
                    # {ls.moveNumbersLabel}
                  </p>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { id: 'none' as MoveNumberMode, label: ls.moveNumbersOff },
                        { id: 'last10' as MoveNumberMode, label: ls.moveNumbersLast10 },
                        { id: 'all' as MoveNumberMode, label: ls.moveNumbersAll },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() =>
                          void setClassroomMoveNumberMode(
                            classDoc.id,
                            profile.uid,
                            opt.id
                          )
                        }
                        className={`cursor-pointer rounded-md px-1 py-1 text-[11px] font-bold transition ${
                          classroom.moveNumberMode === opt.id
                            ? 'bg-emerald-600 text-white shadow-2xs'
                            : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Section 4: Teacher-Only Instant CPU 形势判断 (private overlay, 0 Firestore writes) */}
                {isCpuWhatIfConfigured() &&
                  (classroom.boardSize === 9 ||
                    classroom.boardSize === 13 ||
                    classroom.boardSize === 19) && (
                    <div className="border-t border-stone-200 pt-2">
                      <button
                        type="button"
                        disabled={classroomJudgeLoading}
                        onClick={handleToggleClassroomJudge}
                        className={`w-full cursor-pointer rounded-md px-2 py-1.5 text-[11px] font-bold transition disabled:opacity-50 ${
                          activeClassroomJudge
                            ? 'bg-indigo-600 text-white shadow-2xs'
                            : 'border border-indigo-300 bg-indigo-50 text-indigo-950 hover:bg-indigo-100'
                        }`}
                      >
                        {classroomJudgeLoading
                          ? `⏳ ${t.games.estimateLoading}`
                          : activeClassroomJudge
                            ? `📊 ${t.games.hideEstimateBtn}`
                            : t.games.estimateBtn}
                      </button>
                    </div>
                  )}

                {/* Teacher-only toggle for compact variation tree below board (hidden during SGF replay!) */}
                {!loadedSgf && currentPuzzle && currentVariationRoots.length > 0 && (
                  <div className="border-t border-stone-200 pt-2">
                    <button
                      type="button"
                      onClick={() => setShowVariationTree((v) => !v)}
                      className="w-full cursor-pointer rounded-md border border-stone-300 bg-white px-2 py-1.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                    >
                      {showVariationTree
                        ? `🙈 ${ls.hideVariationsBtn}`
                        : `👁️ ${ls.showVariationsBtn}`}
                    </button>
                  </div>
                )}
              </div>
              )}
            </div>
          )}

          {/* Unified SGF Progress Slider + Key Moments Strip — ALWAYS DIRECTLY BELOW THE BOARD on the same screen! */}
          {loadedSgf && (
            <div className="space-y-1.5 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2">
              {activeReplayBranch ? (
                <div className="space-y-1.5">
                  {/* Unified Progress Bar for Active Variation A/B/C + Compact Return Button */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold text-white ${
                        activeReplayBranch.outcome === 'right'
                          ? 'bg-emerald-600'
                          : activeReplayBranch.outcome === 'wrong'
                            ? 'bg-rose-600'
                            : 'bg-stone-700'
                      }`}
                    >
                      {fmt(ls.replay.variationChipLabel, {
                        label: activeReplayBranch.label,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleReplayBranchStep(0)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      |◀
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleReplayBranchStep(activeReplayBranch.step - 1)
                      }
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ◀
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={activeReplayBranch.moves.length}
                      value={activeReplayBranch.step}
                      onChange={(e) =>
                        void handleReplayBranchStep(Number(e.target.value))
                      }
                      className="min-w-[120px] flex-1 accent-emerald-600"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        void handleReplayBranchStep(activeReplayBranch.step + 1)
                      }
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ▶
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleReplayBranchStep(
                          activeReplayBranch.moves.length
                        )
                      }
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ▶|
                    </button>
                    <span className="font-mono text-xs font-semibold text-stone-600">
                      {activeReplayBranch.step}/{activeReplayBranch.moves.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleReturnToMainLine()}
                      className="ml-auto cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-bold text-white hover:bg-stone-800"
                    >
                      ↩ {ls.replay.returnToMainShort}
                    </button>
                  </div>

                  {/* Quick A/B/C switcher + save-to-recap button */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200/80 pt-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {currentMomentBranches
                        .filter((b) => Boolean(b.label))
                        .map((b) => (
                          <button
                            key={b.label}
                            type="button"
                            onClick={() =>
                              void handleEnterReplayBranch(
                                activeReplayBranch.moment,
                                b
                              )
                            }
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-bold transition ${
                              activeReplayBranch.label === b.label
                                ? b.outcome === 'right'
                                  ? 'bg-emerald-600 text-white shadow-xs'
                                  : b.outcome === 'wrong'
                                    ? 'bg-rose-600 text-white shadow-xs'
                                    : 'bg-stone-800 text-white'
                                : b.outcome === 'right'
                                  ? 'border border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                                  : b.outcome === 'wrong'
                                    ? 'border border-rose-300 bg-rose-50 text-rose-900 hover:bg-rose-100'
                                    : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                            }`}
                          >
                            {b.label}
                          </button>
                        ))}
                      <span className="text-[11px] text-stone-500">
                        {ls.replay.freeContinueHint}
                      </span>
                    </div>

                    {!activeReplayBranch.moment.savedPoolId && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void handleSaveKeyMomentsAsPractice([
                            activeReplayBranch.moment,
                          ])
                        }
                        className="cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
                      >
                        {ls.replay.saveAsPuzzleBtn}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {/* Main Game Stepper Bar */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleSgfStep(0)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      |◀
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSgfStep(loadedSgf.moveIndex - 5)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      -5
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSgfStep(loadedSgf.moveIndex - 1)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ◀
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={loadedSgf.moves.length}
                      value={loadedSgf.moveIndex}
                      onChange={(e) => void handleSgfStep(Number(e.target.value))}
                      className="min-w-[120px] flex-1 accent-stone-900"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSgfStep(loadedSgf.moveIndex + 1)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ▶
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSgfStep(loadedSgf.moveIndex + 5)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      +5
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSgfStep(loadedSgf.moves.length)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-semibold hover:bg-stone-100"
                    >
                      ▶|
                    </button>
                    <span className="font-mono text-xs font-semibold text-stone-600">
                      #{loadedSgf.moveIndex}/{loadedSgf.moves.length}
                    </span>
                    <input
                      ref={momentsJsonInputRef}
                      type="file"
                      accept=".json,application/json"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) void handleImportReplayMomentsJson(f);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => momentsJsonInputRef.current?.click()}
                      className="ml-auto cursor-pointer rounded-md border border-stone-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                    >
                      {ls.replay.importMomentsBtn}
                    </button>
                  </div>

                  {/* Key Moments Chips Strip */}
                  {sgfKeyMoments.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-stone-200/80 pt-1.5">
                      <span className="text-[11px] font-bold text-stone-500">
                        {fmt(ls.replay.keyMomentsCount, {
                          count: sgfKeyMoments.length,
                        })}
                        :
                      </span>
                      {sgfKeyMoments.map((m) => {
                        const isHere = loadedSgf.moveIndex === m.moveNumber;
                        const kindLabel =
                          m.kind === 'brilliant'
                            ? ls.replay.brilliantLabel
                            : ls.replay.mistakeLabel;
                        return (
                          <button
                            key={m.moveNumber}
                            type="button"
                            onClick={() => void handleSgfStep(m.moveNumber)}
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-bold transition ${
                              isHere
                                ? 'bg-stone-900 text-white shadow-xs'
                                : m.kind === 'brilliant'
                                  ? 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                                  : 'border border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100'
                            }`}
                          >
                            #{m.moveNumber} · {kindLabel}
                            {m.savedPoolId ? ' ✓' : ''}
                          </button>
                        );
                      })}
                      {currentMoveKeyMoment && currentMomentBranches.length > 0 && (
                        <span className="text-[11px] font-semibold text-emerald-700">
                          {ls.replay.clickBoardMarkerHint}
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void handleSaveKeyMomentsAsPractice(sgfKeyMoments)
                        }
                        className="ml-auto cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
                      >
                        {fmt(ls.replay.saveAllTaughtBtn, {
                          count: sgfKeyMoments.length,
                        })}
                      </button>
                    </div>
                  ) : (
                    <p className="border-t border-stone-200/70 pt-1 text-[11px] text-stone-500">
                      {ls.replay.noMomentsHint}
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          {/* Compact Collapsible Variation Tree BELOW the Board (TEACHER ONLY, never shown in SGF replay) */}
          {!loadedSgf &&
            showVariationTree &&
            currentPuzzle &&
            currentVariationRoots.length > 0 && (
              <div className="max-h-[210px] overflow-auto rounded-xl border border-stone-200 bg-stone-50/70 p-2">
                <div className="mb-1 flex items-center justify-between px-1">
                  <span className="text-[11px] font-semibold text-stone-500">
                    🔒 {ls.teacherOnlyVariationsHint}
                  </span>
                  {activeTreePath.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleSelectVariationPath([])}
                      className="text-[11px] font-semibold text-amber-700 hover:underline"
                    >
                      ↺ {ls.backToStartPos}
                    </button>
                  )}
                </div>
                <VariationTreeGraph
                  roots={currentVariationRoots}
                  boardSize={currentPuzzle.boardSize}
                  activePath={activeTreePath}
                  onSelectPath={(path) => void handleSelectVariationPath(path)}
                  compact
                />
              </div>
            )}
        </div>
        )}

        {/* RIGHT COLUMN: Streamlined Teacher Classroom Action Console */}
        <div className="rounded-2xl border border-stone-200 bg-white shadow-xs">
          {/* 4 Clean Action Mode Tabs */}
          <div className="grid grid-cols-4 border-b border-stone-200 text-[11px] font-bold">
            <button
              type="button"
              onClick={() => setConsoleTab('poll')}
              className={`relative px-1.5 py-3 text-center transition ${
                consoleTab === 'poll'
                  ? 'border-b-2 border-stone-900 text-stone-900'
                  : 'text-stone-500 hover:text-stone-800'
              }`}
            >
              🎯 {ls.tabPoll}
              {isPollActive && (
                <span className="ml-0.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-500" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setConsoleTab('trial')}
              className={`relative px-1.5 py-3 text-center transition ${
                consoleTab === 'trial'
                  ? 'border-b-2 border-stone-900 text-stone-900'
                  : 'text-stone-500 hover:text-stone-800'
              }`}
            >
              ✋ {ls.tabTrial}
              {(classroom?.handRaises.length ?? 0) > 0 && (
                <span className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] text-white">
                  {classroom?.handRaises.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setConsoleTab('recap')}
              className={`relative px-1.5 py-3 text-center transition ${
                consoleTab === 'recap'
                  ? 'border-b-2 border-stone-900 text-stone-900'
                  : 'text-stone-500 hover:text-stone-800'
              }`}
            >
              ⏱ {ls.tabRecap}
              {activeWarmup?.active && (
                <span className="ml-0.5 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setConsoleTab('play')}
              className={`relative px-1.5 py-3 text-center transition ${
                consoleTab === 'play'
                  ? 'border-b-2 border-stone-900 text-stone-900'
                  : 'text-stone-500 hover:text-stone-800'
              }`}
            >
              ⚔️ {ls.inClassPlay.tabLabel}
              {classroom?.mode === 'play' && (
                <span className="ml-0.5 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
              )}
            </button>
          </div>

          <div className="p-4">
            {/* CONSOLE TAB 1: One-Move Poll + Live ⭐ Star Reward */}
            {consoleTab === 'poll' && (
              <div className="space-y-3">
                <p className="text-xs text-stone-500">{ls.pollDesc}</p>
                <div className="flex flex-wrap gap-2">
                  {!isPollActive ? (
                    <button
                      type="button"
                      disabled={busy || !classroom}
                      onClick={() => void handleStartPoll()}
                      className="w-full rounded-xl bg-stone-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                    >
                      🎯 {ls.startPollBtn}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          void setLivePollReveal(
                            classDoc.id,
                            !livePoll?.revealToStudents
                          )
                        }
                        className="flex-1 rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-50"
                      >
                        {livePoll?.revealToStudents
                          ? ls.hideAnswerBtn
                          : ls.revealAnswerBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleClosePoll()}
                        className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                      >
                        {ls.stopPollBtn}
                      </button>
                    </>
                  )}
                </div>

                {livePoll && (
                  <div className="space-y-2 border-t border-stone-100 pt-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-stone-700">
                        {ls.studentPicksTitle} ({livePicks.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowPickNames((v) => !v)}
                        className="text-[11px] font-semibold text-stone-500 hover:text-stone-800"
                      >
                        {showPickNames ? ls.hideNamesBtn : ls.showNamesBtn}
                      </button>
                    </div>
                    {livePicks.length === 0 ? (
                      <p className="rounded-lg border border-dashed border-stone-200 py-4 text-center text-xs text-stone-400">
                        {ls.waitingForPicks}
                      </p>
                    ) : (
                      <ul className="max-h-72 space-y-1.5 overflow-y-auto">
                        {livePicks.map((pick) => {
                          const awarded = Boolean(
                            starAwardedMap[pick.studentUid]
                          );
                          return (
                            <li
                              key={pick.studentUid}
                              className="flex items-center justify-between gap-2 rounded-lg border border-stone-200 bg-stone-50/70 px-2.5 py-2 text-xs"
                            >
                              <div className="min-w-0">
                                <span className="font-semibold text-stone-900">
                                  {pick.displayName}
                                </span>
                                <span className="ml-1.5 font-mono text-[11px] text-stone-500">
                                  {pick.gtp ||
                                    toGtpCoord(
                                      pick.x,
                                      pick.y,
                                      livePoll.boardSize
                                    )}
                                </span>
                                {pick.isCorrect === true && (
                                  <span className="ml-1.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                                    ✓
                                  </span>
                                )}
                                {pick.isCorrect === false && (
                                  <span className="ml-1.5 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-700">
                                    ✗
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleAwardStar(
                                    pick.studentUid,
                                    pick.displayName
                                  )
                                }
                                className={`shrink-0 rounded-md px-2 py-1 text-[11px] font-bold transition ${
                                  awarded
                                    ? 'border border-amber-300 bg-amber-100 text-amber-900'
                                    : 'bg-amber-500 text-white hover:bg-amber-600'
                                }`}
                              >
                                ⭐ {awarded ? ls.starGivenBtn : ls.giveStarBtn}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* CONSOLE TAB 2: Hand Raises & Student B/W Trial Control */}
            {consoleTab === 'trial' && (
              <div className="space-y-3">
                <p className="text-xs text-stone-500">{ls.trialDesc}</p>

                {classroom?.trialAllowedUid ? (
                  <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                    <p className="text-xs font-bold text-emerald-950">
                      ✨{' '}
                      {fmt(ls.studentTryingNow, {
                        name: classroom.trialAllowedName || '',
                      })}
                    </p>
                    <p className="text-[11px] text-emerald-800">
                      {fmt(ls.trialMovesCount, {
                        count: classroom.trialMoves.length,
                      })}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleRevokeStudentTrial(false)}
                        className="flex-1 cursor-pointer rounded-lg border border-emerald-400 bg-white px-2.5 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-50"
                      >
                        ✓{' '}
                        {locale === 'zh'
                          ? '结束并保留变化'
                          : locale === 'de'
                            ? 'Stellung behalten'
                            : 'End & Keep Board'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRevokeStudentTrial(true)}
                        className="flex-1 cursor-pointer rounded-lg bg-stone-900 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
                      >
                        ↺ {ls.endTrialAndResetBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleAwardStar(
                            classroom.trialAllowedUid!,
                            classroom.trialAllowedName || 'Student'
                          )
                        }
                        className="rounded-lg bg-amber-500 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-amber-600"
                      >
                        ⭐
                      </button>
                    </div>
                  </div>
                ) : null}

                {/* Raised Hands Queue */}
                <div className="space-y-1.5">
                  <p className="text-xs font-semibold text-stone-700">
                    ✋ {ls.raisedHandsTitle} ({classroom?.handRaises.length ?? 0})
                  </p>
                  {!classroom || classroom.handRaises.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-stone-200 py-3 text-center text-xs text-stone-400">
                      {ls.noRaisedHands}
                    </p>
                  ) : (
                    <ul className="space-y-1.5">
                      {classroom.handRaises.map((hand) => (
                        <li
                          key={hand.uid}
                          className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs"
                        >
                          <span className="font-semibold text-stone-900">
                            {hand.displayName}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void handleGrantStudentTrial(
                                hand.uid,
                                hand.displayName
                              )
                            }
                            className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700"
                          >
                            {ls.allowTrialBtn}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Pick any enrolled student directly */}
                {classroom && enrolledStudents.length > 0 && (
                  <div className="space-y-1.5 border-t border-stone-100 pt-3">
                    <label className="block text-xs font-semibold text-stone-700">
                      {ls.pickStudentTrialLabel}
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={selectedTrialStudentUid}
                        onChange={(e) =>
                          setSelectedTrialStudentUid(e.target.value)
                        }
                        className="min-w-0 flex-1 rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-800"
                      >
                        <option value="">{ls.selectStudentPlaceholder}</option>
                        {enrolledStudents.map((s) => (
                          <option key={s.uid} value={s.uid}>
                            {s.displayName}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!selectedTrialStudentUid}
                        onClick={() => {
                          const target = enrolledStudents.find(
                            (s) => s.uid === selectedTrialStudentUid
                          );
                          if (target) {
                            void handleGrantStudentTrial(
                              target.uid,
                              target.displayName
                            );
                          }
                        }}
                        className="rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
                      >
                        {ls.allowTrialBtn}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* CONSOLE TAB 3: Class Recap Launcher + High-Frequency Mistakes */}
            {consoleTab === 'recap' && (
              <div className="space-y-3">
                <p className="text-xs text-stone-500">{ls.recapDesc}</p>

                {!activeWarmup?.active ? (
                  <div className="space-y-2.5 rounded-xl border border-stone-200 bg-stone-50 p-3">
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-semibold text-stone-600">
                          {ls.recapDurationLabel}
                        </label>
                        <select
                          value={recapDuration}
                          onChange={(e) =>
                            setRecapDuration(
                              Number(e.target.value) as WarmupDurationSec
                            )
                          }
                          className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                        >
                          <option value={60}>1 min</option>
                          <option value={180}>3 min</option>
                          <option value={300}>5 min</option>
                          <option value={600}>10 min</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-stone-600">
                          {ls.recapModeLabel}
                        </label>
                        <select
                          value={recapMode}
                          onChange={(e) =>
                            setRecapMode(e.target.value as WarmupMode)
                          }
                          className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                        >
                          <option value="set">{ls.recapModeSet}</option>
                          <option value="rush">{ls.recapModeRush}</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-stone-600">
                        {ls.recapDepthLabel}
                      </label>
                      <select
                        value={recapDepth}
                        onChange={(e) =>
                          setRecapDepth(
                            Number(e.target.value) as WarmupMoveDepth
                          )
                        }
                        className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs"
                      >
                        <option value={0}>{ls.depthFull}</option>
                        <option value={1}>{ls.depthOneMove}</option>
                        <option value={2}>{ls.depthTwoMoves}</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      disabled={busy || lecturePuzzles.length === 0}
                      onClick={() => void handleStartRecap()}
                      className="w-full rounded-xl bg-amber-500 px-4 py-2.5 text-xs font-bold text-white hover:bg-amber-600 disabled:opacity-40"
                    >
                      ⏱ {ls.launchRecapBtn} ({lecturePuzzles.length})
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-emerald-900">
                        🟢 {ls.recapRunningLabel}
                      </span>
                      <span className="text-xs font-semibold text-emerald-800">
                        {warmupResults.length} / {enrolledStudents.length}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleStopRecap()}
                      className="w-full rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-50"
                    >
                      ⏹ {ls.stopRecapBtn}
                    </button>
                  </div>
                )}

                {/* Results & Award Save */}
                {activeWarmup && warmupResults.length > 0 && (
                  <div className="space-y-2.5 border-t border-stone-100 pt-3">
                    {!activeWarmup.awardsSaved ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleSaveRecapAwards()}
                        className="w-full rounded-lg bg-stone-900 px-3 py-2 text-xs font-bold text-white hover:bg-stone-800"
                      >
                        🏆 {ls.saveRecapAwardsBtn}
                      </button>
                    ) : (
                      <p className="rounded-lg bg-emerald-50 px-3 py-1.5 text-center text-xs font-semibold text-emerald-800">
                        ✓ {ls.awardsAlreadySaved}
                      </p>
                    )}

                    {/* High-Frequency Mistakes Walkthrough List */}
                    {topMissedPuzzles.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-xs font-bold text-rose-800">
                          🔥 {ls.topMistakesTitle}
                        </p>
                        <ul className="space-y-1.5">
                          {topMissedPuzzles.slice(0, 6).map((item) => (
                            <li
                              key={item.puzzleId}
                              className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/50 px-2.5 py-2 text-xs"
                            >
                              <div className="min-w-0">
                                <p className="truncate font-semibold text-stone-900">
                                  {item.poolDoc?.title ||
                                    item.warmupDoc?.title ||
                                    item.puzzleId}
                                </p>
                                <p className="text-[11px] text-rose-700">
                                  {fmt(ls.missedByCount, {
                                    count: item.missCount,
                                  })}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  void handlePushMissedToBoard(item.puzzleId)
                                }
                                className="shrink-0 rounded-md bg-stone-900 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-stone-800"
                              >
                                📺 {ls.pushToBoardBtn}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Compact Live Leaderboard */}
                    <div className="max-h-56 overflow-y-auto pt-1">
                      <WarmupLeaderboard
                        results={warmupResults}
                        durationSec={activeWarmup.durationSec}
                        sessionKind={activeWarmup.sessionKind}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* CONSOLE TAB 4: In-Class Live Play Pairing & Multi-Board Watch */}
            {consoleTab === 'play' && (
              <div className="space-y-3">
                <p className="text-xs text-stone-500">
                  {ls.inClassPlay.consoleDesc}
                </p>

                {classroom?.mode === 'play' ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleExitInClassPlay()}
                    className="w-full cursor-pointer rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700 hover:bg-rose-100"
                  >
                    ⏹ {ls.inClassPlay.endPlayReturnBtn}
                  </button>
                ) : (
                  classGames.some(
                    (g) =>
                      g.sessionType === 'in_class' &&
                      (g.status === 'active' || g.status === 'scoring')
                  ) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void ensurePlayModeActive()}
                      className="w-full cursor-pointer rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700"
                    >
                      👁️ {ls.inClassPlay.resumeMonitorBtn}
                    </button>
                  )
                )}

                <div className="space-y-2.5 rounded-xl border border-stone-200 bg-stone-50 p-3 text-xs">
                  <div className="grid grid-cols-3 gap-1">
                    {([9, 13, 19] as const).map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => {
                          setPlayBoardSize(sz);
                          if (sz !== 9) setPlayCaptureTarget(null);
                          if (sz === 9 && playHandicap > 5) setPlayHandicap(0);
                        }}
                        className={`cursor-pointer rounded-lg py-1 font-bold ${
                          playBoardSize === sz
                            ? 'bg-stone-900 text-white'
                            : 'border border-stone-300 bg-white text-stone-700'
                        }`}
                      >
                        {sz}×{sz}
                      </button>
                    ))}
                  </div>

                  {/* 9x9 Beginner Capture Go (吃子棋 / Fang-Go) Toggle & Configurable X Stones */}
                  {playBoardSize === 9 && (
                    <div className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50/70 p-2">
                      <div className="grid grid-cols-2 gap-1">
                        <button
                          type="button"
                          onClick={() => setPlayCaptureTarget(null)}
                          className={`cursor-pointer rounded-md py-1 text-[11px] font-bold ${
                            !playCaptureTarget
                              ? 'bg-stone-900 text-white'
                              : 'border border-stone-200 bg-white text-stone-700'
                          }`}
                        >
                          {locale === 'de'
                            ? 'Standard-Go'
                            : locale === 'zh'
                              ? '标准围棋'
                              : 'Standard Go'}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setPlayCaptureTarget((prev) => prev ?? 3)
                          }
                          className={`cursor-pointer rounded-md py-1 text-[11px] font-bold ${
                            playCaptureTarget
                              ? 'bg-amber-600 text-white'
                              : 'border border-amber-200 bg-white text-amber-900'
                          }`}
                        >
                          🎯{' '}
                          {locale === 'de'
                            ? 'Fang-Go (9×9)'
                            : locale === 'zh'
                              ? '9×9 吃子棋'
                              : 'Capture Go'}
                        </button>
                      </div>
                      {playCaptureTarget !== null && (
                        <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                          <span className="text-[11px] font-semibold text-amber-950">
                            {locale === 'de'
                              ? 'Ziel (Steine):'
                              : locale === 'zh'
                                ? '先吃够几子赢：'
                                : 'First to capture:'}
                          </span>
                          <div className="flex items-center gap-1">
                            {[1, 3, 5, 10].map((n) => (
                              <button
                                key={n}
                                type="button"
                                onClick={() => setPlayCaptureTarget(n)}
                                className={`cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-bold ${
                                  playCaptureTarget === n
                                    ? 'bg-amber-600 text-white'
                                    : 'border border-amber-200 bg-white text-amber-900'
                                }`}
                              >
                                {n}
                              </button>
                            ))}
                            <input
                              type="number"
                              min={1}
                              max={20}
                              value={playCaptureTarget}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                if (Number.isFinite(v)) {
                                  setPlayCaptureTarget(
                                    Math.max(1, Math.min(20, Math.floor(v)))
                                  );
                                }
                              }}
                              className="w-11 rounded border border-amber-300 bg-white px-1 py-0.5 text-center text-[11px] font-bold text-stone-900"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={playRuleset}
                      onChange={(e) =>
                        setPlayRuleset(e.target.value as GoRuleset)
                      }
                      className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-[11px]"
                    >
                      <option value="chinese">{t.games.rulesetBadgeChinese}</option>
                      <option value="japanese">{t.games.rulesetBadgeEuropean}</option>
                    </select>
                    <select
                      value={playClock}
                      onChange={(e) =>
                        setPlayClock(
                          e.target.value as 'none' | 'fast' | 'standard'
                        )
                      }
                      className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-[11px]"
                    >
                      <option value="none">{t.games.clocks.none}</option>
                      <option value="fast">{t.games.clocks.fast}</option>
                      <option value="standard">{t.games.clocks.standard}</option>
                    </select>
                  </div>

                  {handicapEnabled && (
                    <select
                      value={playHandicap}
                      onChange={(e) => setPlayHandicap(Number(e.target.value))}
                      className="w-full rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-[11px]"
                    >
                      {[0, 2, 3, 4, 5, 6, 7, 8, 9]
                        .filter((h) => h <= (playBoardSize === 9 ? 4 : playBoardSize === 13 ? 6 : 9))
                        .map((h) => (
                          <option key={h} value={h}>
                            {h === 0
                              ? t.games.handicapEven
                              : fmt(t.games.handicapN, { n: h })}
                          </option>
                        ))}
                    </select>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={playBlackUid}
                      onChange={(e) => setPlayBlackUid(e.target.value)}
                      className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-[11px]"
                    >
                      <option value="">● {t.games.blackPlayer}</option>
                      {playParticipants.map((p) => (
                        <option key={p.uid} value={p.uid}>
                          {p.displayName}
                        </option>
                      ))}
                    </select>
                    <select
                      value={playWhiteUid}
                      onChange={(e) => setPlayWhiteUid(e.target.value)}
                      className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-[11px]"
                    >
                      <option value="">○ {t.games.whitePlayer}</option>
                      {playParticipants.map((p) => (
                        <option key={p.uid} value={p.uid}>
                          {p.displayName}
                        </option>
                      ))}
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={busy || !playBlackUid || !playWhiteUid}
                    onClick={() => void handleStartSingleInClassGame()}
                    className="w-full cursor-pointer rounded-lg bg-stone-900 px-3 py-2 text-xs font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                  >
                    ⚔️ {ls.inClassPlay.startSingleBtn}
                  </button>

                  {enrolledStudents.length >= 2 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAutoPairInClassGames()}
                      className="w-full cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-900 hover:bg-emerald-100 disabled:opacity-40"
                    >
                      ✨ {ls.inClassPlay.autoPairClassBtn}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Original SGF Library Quick-Picker Modal (Student / Pro / Teacher annotated games) */}
      {showLibraryPicker && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/45 p-4"
          onClick={() => setShowLibraryPicker(false)}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-stone-200 px-5 py-3.5">
              <div>
                <h3 className="text-base font-bold text-stone-900">
                  📚 {ls.libraryPickerTitle}
                </h3>
                <p className="text-[11px] text-stone-500">
                  {ls.libraryPickerSubtitle}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowLibraryPicker(false)}
                className="cursor-pointer rounded-lg border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
              >
                {t.common.close}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 bg-stone-50 px-5 py-2.5">
              <div className="flex items-center gap-1.5">
                {(
                  [
                    { id: 'student' as const, icon: '👦', label: t.sgfLibrary.tabStudent },
                    { id: 'pro' as const, icon: '🏆', label: t.sgfLibrary.tabPro },
                    { id: 'teacher' as const, icon: '👨‍🏫', label: t.sgfLibrary.tabTeacher },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setLibraryCategory(tab.id)}
                    className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                      libraryCategory === tab.id
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {tab.icon} {tab.label}
                  </button>
                ))}
              </div>
              <input
                type="search"
                value={librarySearch}
                onChange={(e) => setLibrarySearch(e.target.value)}
                placeholder={t.sgfLibrary.searchPlaceholder}
                className="w-44 rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs text-stone-800"
              />
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {libraryLoading ? (
                <p className="py-10 text-center text-xs text-stone-500">
                  {t.common.loading}
                </p>
              ) : (() => {
                const q = librarySearch.trim().toLowerCase();
                const items: {
                  key: string;
                  analysisId: string;
                  title: string;
                  meta: string;
                  sgf: string;
                  category: OriginalGameCategory;
                  sourceFileName?: string | null;
                }[] = [];

                if (libraryCategory === 'student') {
                  for (const g of libraryStudentGames) {
                    const title = `${g.blackName} vs ${g.whiteName ?? 'White'}${
                      g.result && g.result !== 'Pending' ? ` (${g.result})` : ''
                    }`;
                    items.push({
                      key: `stu_${g.id}`,
                      analysisId: g.id,
                      title,
                      meta: `${g.boardSize}×${g.boardSize} · ${g.moves.length} ${t.sgfLibrary.movesUnit}`,
                      sgf: getExportableGameSgf(g),
                      category: 'student',
                      sourceFileName: null,
                    });
                  }
                }
                for (const orig of libraryOrigGames) {
                  if (orig.category !== libraryCategory) continue;
                  const players =
                    orig.blackName || orig.whiteName
                      ? `${orig.blackName || 'Black'} vs ${orig.whiteName || 'White'}`
                      : orig.fileName.replace(/\.sgf$/i, '');
                  const title = `${players}${orig.result ? ` (${orig.result})` : ''}`;
                  items.push({
                    key: `orig_${orig.gameKey}`,
                    analysisId: toOriginalAnalysisId(orig.gameKey),
                    title,
                    meta: `${orig.boardSize ?? 19}×${orig.boardSize ?? 19}${
                      orig.event ? ` · ${orig.event}` : ''
                    }${orig.date ? ` · ${orig.date}` : ''}`,
                    sgf: orig.sgf,
                    category: orig.category,
                    sourceFileName: orig.fileName,
                  });
                }

                const filtered = q
                  ? items.filter((it) =>
                      `${it.title} ${it.meta}`.toLowerCase().includes(q)
                    )
                  : items;

                if (filtered.length === 0) {
                  return (
                    <p className="py-10 text-center text-xs text-stone-500">
                      {t.sgfLibrary.emptyTitle}
                    </p>
                  );
                }

                return (
                  <div className="divide-y divide-stone-100 rounded-xl border border-stone-200">
                    {filtered.map((it) => {
                      const momentsCount =
                        libraryAnalyses.get(it.analysisId)?.moments.length ?? 0;
                      return (
                        <button
                          key={it.key}
                          type="button"
                          onClick={() => void handlePickFromLibrary(it)}
                          className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-amber-50/70"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-bold text-stone-900">
                              {it.title}
                            </p>
                            <p className="mt-0.5 text-[11px] text-stone-500">
                              {it.meta}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {momentsCount > 0 && (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-900">
                                ✨{' '}
                                {fmt(t.sgfLibrary.momentsReadyBadge, {
                                  count: momentsCount,
                                })}
                              </span>
                            )}
                            <span className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-bold text-white">
                              {ls.libraryPickBtn}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
