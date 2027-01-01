import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AuthorGoBoard,
  type BoardBranchMarker,
  type BoardMoveNumber,
  type BoardPoint,
  type BoardStone,
} from '../components/AuthorGoBoard';
import {
  DojoPuzzleChallenger,
  type DojoChallengeItem,
} from '../components/DojoPuzzleChallenger';
import { LivePositionCheckBar } from '../components/LivePositionCheckBar';
import { MultiGoToolbar } from '../components/MultiGoToolbar';
import { ProgressionStatsCard } from '../components/ProgressionStatsCard';
import { WinrateChart } from '../components/WinrateChart';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { getTodayDateKey } from '../data/dailyGoContent';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { BoardSize, GameMove } from '../lib/goEngine';
import { replayPositionWithCaptures } from '../lib/goScoring';
import { parseSgf } from '../lib/sgf';
import { playStoneClick } from '../lib/stoneSound';
import { buildUnifiedMoveTree, nodeToGameMove } from '../lib/variationTree';
import {
  computeBoardWithTrialMoves,
  type ClassroomTrialMove,
  type MoveNumberMode,
} from '../services/classroomService';
import {
  decodeOwnershipMap,
  listMergedGameAnalyses,
  parseGtpPoint,
  parsePvToGameMoves,
  type GameAnalysisDoc,
  type GameKeyMoment,
} from '../services/gameAnalysisService';
import type { LivePositionCheckResult } from '../services/positionCheckService';
import { listLectures, type LectureDoc } from '../services/lectureService';
import {
  listOriginalGames,
  toOriginalAnalysisId,
  type OriginalGameDoc,
} from '../services/originalGameService';
import {
  fetchPuzzlesByIds,
  savePuzzleToPool,
  type PoolPuzzleDoc,
} from '../services/poolService';
import {
  addPuzzlesToStudyVault,
  emptyProgress,
  recordWorkbookPuzzleOutcome,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { MistakeCategory, StoneColor } from '../types/curriculum';

const MISTAKE_TYPE_BADGE: Record<MistakeCategory, string> = {
  local_fight: '⚔️局部',
  direction: '🧭方向',
  life_death: '💀死活',
  endgame: '🧮官子',
};

type DojoTab = 'study' | 'challenge' | 'vault';

interface DojoConfig {
  /** Lecture ID or '__all_library__' */
  sourceLectureId: string;
  myGamesPerDay: number;
  proGamesPerDay: number;
}

interface DojoCycleState {
  /** Game keys already studied in the current round (so every day picks fresh ones!) */
  studiedKeys: string[];
  /** Today's drawn selection keyed by dateKey */
  dailyDateKey: string;
  dailyMyKeys: string[];
  dailyProKeys: string[];
  /** Keys marked completed specifically today (unlocks Challenge Mode!) */
  todayCompletedKeys: string[];
}

interface StudyBranchOption {
  label: string;
  isPlayedMove?: boolean;
  x: number;
  y: number;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
}

interface ActiveStudyBranch {
  moment: GameKeyMoment;
  label: string;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
  step: number;
}

const CONFIG_STORAGE_KEY = 'fwga_dojo_v2_config';

function loadDojoConfig(): DojoConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<DojoConfig>;
      return {
        sourceLectureId:
          typeof p.sourceLectureId === 'string' ? p.sourceLectureId : '',
        myGamesPerDay:
          typeof p.myGamesPerDay === 'number' &&
          p.myGamesPerDay >= 0 &&
          p.myGamesPerDay <= 5
            ? p.myGamesPerDay
            : 2,
        proGamesPerDay:
          typeof p.proGamesPerDay === 'number' &&
          p.proGamesPerDay >= 0 &&
          p.proGamesPerDay <= 5
            ? p.proGamesPerDay
            : 2,
      };
    }
  } catch {
    // ignore
  }
  return { sourceLectureId: '', myGamesPerDay: 2, proGamesPerDay: 2 };
}

function saveDojoConfig(cfg: DojoConfig): void {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

function cycleStorageKey(sourceId: string): string {
  return `fwga_dojo_v2_cycle_${sourceId || 'all'}`;
}

function loadCycleState(sourceId: string, todayKey: string): DojoCycleState {
  try {
    const raw = localStorage.getItem(cycleStorageKey(sourceId));
    if (raw) {
      const p = JSON.parse(raw) as Partial<DojoCycleState>;
      const sameDay = p.dailyDateKey === todayKey;
      return {
        studiedKeys: Array.isArray(p.studiedKeys)
          ? p.studiedKeys.filter((v): v is string => typeof v === 'string')
          : [],
        dailyDateKey: sameDay ? todayKey : '',
        dailyMyKeys:
          sameDay && Array.isArray(p.dailyMyKeys)
            ? p.dailyMyKeys.filter((v): v is string => typeof v === 'string')
            : [],
        dailyProKeys:
          sameDay && Array.isArray(p.dailyProKeys)
            ? p.dailyProKeys.filter((v): v is string => typeof v === 'string')
            : [],
        todayCompletedKeys:
          sameDay && Array.isArray(p.todayCompletedKeys)
            ? p.todayCompletedKeys.filter(
                (v): v is string => typeof v === 'string'
              )
            : [],
      };
    }
  } catch {
    // ignore
  }
  return {
    studiedKeys: [],
    dailyDateKey: '',
    dailyMyKeys: [],
    dailyProKeys: [],
    todayCompletedKeys: [],
  };
}

function saveCycleState(sourceId: string, state: DojoCycleState): void {
  try {
    localStorage.setItem(cycleStorageKey(sourceId), JSON.stringify(state));
  } catch {
    // ignore
  }
}

function pickRandomDistinct<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

function extractMainLineMoves(sgfText: string): {
  boardSize: number;
  handicap: number;
  komi: number;
  ruleset: 'chinese' | 'japanese';
  moves: GameMove[];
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
  const ruMatch = sgfText.match(/RU\[([^\]]+)\]/i);
  const ruRaw = (ruMatch?.[1] ?? '').toLowerCase();
  const ruleset: 'chinese' | 'japanese' =
    ruRaw.includes('jap') || ruRaw.includes('kor')
      ? 'japanese'
      : ruRaw.includes('chin')
        ? 'chinese'
        : metadata.komi === 6.5
          ? 'japanese'
          : 'chinese';
  let komi = Number.isFinite(metadata.komi)
    ? metadata.komi
    : metadata.handicap >= 2
      ? 0.5
      : ruleset === 'japanese'
        ? 6.5
        : 7.5;
  // Normalize Fox Weiqi KM[375] / KM[650] / KM[750]
  if (Math.abs(komi) > 50) {
    komi = Math.abs(komi - 375) < 1 ? 7.5 : komi / 100;
  }
  return {
    boardSize: metadata.boardSize,
    handicap: metadata.handicap,
    komi,
    ruleset,
    moves,
  };
}

function extractStudyBranches(
  moment: GameKeyMoment,
  playedPoint: BoardPoint | null
): StudyBranchOption[] {
  const roots = buildUnifiedMoveTree(moment.puzzle);
  const rank = (o?: string) => (o === 'right' ? 0 : o === 'wrong' ? 1 : 2);
  const sorted = [...roots].sort((a, b) => rank(a.outcome) - rank(b.outcome));
  const seen = new Set<string>();
  const letterBranches: StudyBranchOption[] = [];
  let playedBranch: StudyBranchOption | null = null;

  for (const root of sorted) {
    if (root.pass || root.x === undefined || root.y === undefined) continue;
    const k = `${root.x},${root.y}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const outcome = root.outcome ?? 'unknown';
    const seq: GameMove[] = [nodeToGameMove(root)];
    let cur = root;
    let guard = 0;
    while (cur.children.length > 0 && guard < 80) {
      guard += 1;
      const next =
        cur.children.find((c) => c.outcome === outcome) ?? cur.children[0];
      if (!next) break;
      seq.push(nodeToGameMove(next));
      cur = next;
    }
    const isPlayed =
      playedPoint !== null &&
      root.x === playedPoint.x &&
      root.y === playedPoint.y;
    if (isPlayed) {
      playedBranch = {
        label: '',
        isPlayedMove: true,
        x: root.x,
        y: root.y,
        outcome: moment.kind === 'brilliant' ? 'right' : 'wrong',
        moves: seq,
      };
      continue;
    }
    if (letterBranches.length >= 12) continue;
    letterBranches.push({
      label: String.fromCharCode(65 + letterBranches.length),
      x: root.x,
      y: root.y,
      outcome,
      moves: seq,
    });
  }

  if (!playedBranch && playedPoint) {
    playedBranch = {
      label: '',
      isPlayedMove: true,
      x: playedPoint.x,
      y: playedPoint.y,
      outcome: moment.kind === 'brilliant' ? 'right' : 'wrong',
      moves: [],
    };
  }
  return playedBranch ? [...letterBranches, playedBranch] : letterBranches;
}

export function TeacherDojoPage() {
  const { profile } = useAuth();
  const { t } = useI18n();
  const d = t.dojo;
  const ls = t.classPage.liveStage;

  const todayKey = useMemo(() => getTodayDateKey(), []);

  const [activeTab, setActiveTab] = useState<DojoTab>('study');
  const [config, setConfig] = useState<DojoConfig>(loadDojoConfig);
  const [cycle, setCycle] = useState<DojoCycleState>(() =>
    loadCycleState(config.sourceLectureId, todayKey)
  );
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);

  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [origGamesByKey, setOrigGamesByKey] = useState<
    Map<string, OriginalGameDoc>
  >(() => new Map());
  const [analyses, setAnalyses] = useState<Map<string, GameAnalysisDoc>>(
    () => new Map()
  );
  const [lectureExtraPuzzles, setLectureExtraPuzzles] = useState<
    PoolPuzzleDoc[]
  >([]);
  const [vaultPuzzles, setVaultPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Study Board state (Tab 1)
  const [activeStudyKey, setActiveStudyKey] = useState<string>('');
  const [studyMoveIdx, setStudyMoveIdx] = useState<number>(0);
  const [activeBranch, setActiveBranch] = useState<ActiveStudyBranch | null>(
    null
  );
  const [customBranch, setCustomBranch] = useState<{
    label: string;
    gtp?: string;
    boardSize: number;
    baseStones: BoardStone[];
    baseToPlay: StoneColor;
    moves: GameMove[];
    step: number;
  } | null>(null);
  const [showHeatmap, setShowHeatmap] = useState(false);
  const [showMoveHint, setShowMoveHint] = useState(true);
  const [liveCheckResult, setLiveCheckResult] =
    useState<LivePositionCheckResult | null>(null);
  const [liveCheckAnchor, setLiveCheckAnchor] = useState<{
    boardSize: number;
    stones: BoardStone[];
    toPlay: StoneColor;
  } | null>(null);
  const [trialMoves, setTrialMoves] = useState<ClassroomTrialMove[]>([]);
  const [stoneMode, setStoneMode] = useState<'auto' | 'B' | 'W'>('auto');
  const [colorsInverted, setColorsInverted] = useState(false);
  const [moveNumberMode, setMoveNumberMode] = useState<MoveNumberMode>('none');

  // Challenge scope (Tab 2)
  const [challengeScope, setChallengeScope] = useState<
    'today_studied' | 'today_all' | 'lecture_puzzles' | string
  >('today_studied');

  // Subscribe to teacher's Study Vault progress (1 Spark-safe summary doc!)
  useEffect(() => {
    if (!profile) return;
    return subscribeToStudentProgress(profile.uid, setProgress, () => {});
  }, [profile]);

  // Load lectures, original games, and merged analyses once on mount
  useEffect(() => {
    if (!profile) return;
    let cancelled = false;
    setLoading(true);
    Promise.all([
      listLectures(),
      listOriginalGames(),
      listMergedGameAnalyses(),
    ])
      .then(([lecList, origList, mergedRes]) => {
        if (cancelled) return;
        setLectures(lecList);
        const origMap = new Map<string, OriginalGameDoc>();
        for (const o of origList) origMap.set(o.gameKey, o);
        setOrigGamesByKey(origMap);
        setAnalyses(mergedRes.analyses);

        // Auto-select the first lecture that has featuredGames if user hasn't picked one yet
        setConfig((prev) => {
          if (prev.sourceLectureId) return prev;
          const withGames = lecList.find((l) => l.featuredGames.length > 0);
          const nextId = withGames ? withGames.id : '__all_library__';
          const nextCfg = { ...prev, sourceLectureId: nextId };
          saveDojoConfig(nextCfg);
          return nextCfg;
        });
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [profile]);

  // Reload per-source cycle state whenever selected lecture changes
  useEffect(() => {
    if (!config.sourceLectureId) return;
    setCycle(loadCycleState(config.sourceLectureId, todayKey));
  }, [config.sourceLectureId, todayKey]);

  const selectedLecture = useMemo(
    () =>
      config.sourceLectureId && config.sourceLectureId !== '__all_library__'
        ? lectures.find((l) => l.id === config.sourceLectureId) ?? null
        : null,
    [lectures, config.sourceLectureId]
  );

  // Load any direct puzzles attached to the selected Lecture (optional extra pool)
  useEffect(() => {
    if (!selectedLecture || selectedLecture.puzzleIds.length === 0) {
      setLectureExtraPuzzles([]);
      return;
    }
    let cancelled = false;
    fetchPuzzlesByIds(selectedLecture.puzzleIds)
      .then((docs) => {
        if (!cancelled) setLectureExtraPuzzles(docs);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedLecture]);

  // Load Vault (Missed) puzzles whenever vaultPuzzleIds updates
  const vaultIdsKey = progress.vaultPuzzleIds.join(',');
  useEffect(() => {
    if (progress.vaultPuzzleIds.length === 0) {
      setVaultPuzzles([]);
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
  }, [vaultIdsKey, progress.vaultPuzzleIds]);

  // Build available candidate games (My Games = teacher, Pro Games = pro) from selected Lecture OR All Library
  const { allMyPool, allProPool } = useMemo(() => {
    const myList: OriginalGameDoc[] = [];
    const proList: OriginalGameDoc[] = [];

    if (selectedLecture) {
      for (const fg of selectedLecture.featuredGames) {
        const docItem = origGamesByKey.get(fg.gameKey);
        if (!docItem) continue;
        if (fg.category === 'teacher') myList.push(docItem);
        else if (fg.category === 'pro') proList.push(docItem);
      }
    } else {
      for (const docItem of origGamesByKey.values()) {
        if (docItem.category === 'teacher') myList.push(docItem);
        else if (docItem.category === 'pro') proList.push(docItem);
      }
    }
    return { allMyPool: myList, allProPool: proList };
  }, [selectedLecture, origGamesByKey]);

  const studiedSet = useMemo(
    () => new Set(cycle.studiedKeys),
    [cycle.studiedKeys]
  );

  const remainingMyPool = useMemo(
    () => allMyPool.filter((g) => !studiedSet.has(g.gameKey)),
    [allMyPool, studiedSet]
  );
  const remainingProPool = useMemo(
    () => allProPool.filter((g) => !studiedSet.has(g.gameKey)),
    [allProPool, studiedSet]
  );

  const updateCycle = useCallback(
    (updater: (prev: DojoCycleState) => DojoCycleState) => {
      setCycle((prev) => {
        const next = updater(prev);
        if (config.sourceLectureId) {
          saveCycleState(config.sourceLectureId, next);
        }
        return next;
      });
    },
    [config.sourceLectureId]
  );

  const updateConfig = (patch: Partial<DojoConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      saveDojoConfig(next);
      return next;
    });
  };

  // Draw today's fresh random games (strictly excluding already-studied keys!)
  const drawTodayGames = useCallback(
    (overrideStudied?: string[], overrideCfg?: DojoConfig) => {
      const cfg = overrideCfg ?? config;
      const doneSet = new Set(overrideStudied ?? cycle.studiedKeys);
      const availMy = allMyPool.filter((g) => !doneSet.has(g.gameKey));
      const availPro = allProPool.filter((g) => !doneSet.has(g.gameKey));
      const pickedMy = pickRandomDistinct(availMy, cfg.myGamesPerDay).map(
        (g) => g.gameKey
      );
      const pickedPro = pickRandomDistinct(availPro, cfg.proGamesPerDay).map(
        (g) => g.gameKey
      );
      updateCycle((prev) => ({
        ...prev,
        studiedKeys: overrideStudied ?? prev.studiedKeys,
        dailyDateKey: todayKey,
        dailyMyKeys: pickedMy,
        dailyProKeys: pickedPro,
        todayCompletedKeys: overrideStudied ? [] : prev.todayCompletedKeys,
      }));
      const firstKey = pickedMy[0] ?? pickedPro[0] ?? '';
      if (firstKey) setActiveStudyKey(firstKey);
    },
    [allMyPool, allProPool, config, cycle.studiedKeys, todayKey, updateCycle]
  );

  // Auto-draw once on first visit of the day once games are loaded
  useEffect(() => {
    if (loading || !config.sourceLectureId) return;
    if (allMyPool.length === 0 && allProPool.length === 0) return;
    if (
      cycle.dailyDateKey === todayKey &&
      (cycle.dailyMyKeys.length > 0 || cycle.dailyProKeys.length > 0)
    ) {
      return;
    }
    if (remainingMyPool.length > 0 || remainingProPool.length > 0) {
      drawTodayGames();
    }
  }, [
    loading,
    config.sourceLectureId,
    allMyPool.length,
    allProPool.length,
    cycle.dailyDateKey,
    cycle.dailyMyKeys.length,
    cycle.dailyProKeys.length,
    remainingMyPool.length,
    remainingProPool.length,
    todayKey,
    drawTodayGames,
  ]);

  const todayGames = useMemo(() => {
    const out: OriginalGameDoc[] = [];
    const seen = new Set<string>();
    for (const k of [...cycle.dailyMyKeys, ...cycle.dailyProKeys]) {
      if (seen.has(k)) continue;
      const g = origGamesByKey.get(k);
      if (g) {
        seen.add(k);
        out.push(g);
      }
    }
    return out;
  }, [cycle.dailyMyKeys, cycle.dailyProKeys, origGamesByKey]);

  // Keep activeStudyKey synced to first game of today if empty
  useEffect(() => {
    if (todayGames.length === 0) return;
    if (!activeStudyKey || !todayGames.some((g) => g.gameKey === activeStudyKey)) {
      setActiveStudyKey(todayGames[0].gameKey);
    }
  }, [todayGames, activeStudyKey]);

  const activeStudyGame = useMemo(
    () =>
      todayGames.find((g) => g.gameKey === activeStudyKey) ??
      todayGames[0] ??
      null,
    [todayGames, activeStudyKey]
  );

  const activeStudyParsed = useMemo(() => {
    if (!activeStudyGame?.sgf) {
      return {
        boardSize: 19,
        handicap: 0,
        komi: 7.5,
        ruleset: 'chinese' as const,
        moves: [] as GameMove[],
      };
    }
    try {
      return extractMainLineMoves(activeStudyGame.sgf);
    } catch {
      return {
        boardSize: 19,
        handicap: 0,
        komi: 7.5,
        ruleset: 'chinese' as const,
        moves: [] as GameMove[],
      };
    }
  }, [activeStudyGame]);

  const allLibraryTeacherGames = useMemo(
    () =>
      Array.from(origGamesByKey.values()).filter(
        (g) => g.category === 'teacher'
      ),
    [origGamesByKey]
  );

  const activeStudyAnalysis = useMemo<GameAnalysisDoc | null>(() => {
    if (!activeStudyGame) return null;
    return analyses.get(toOriginalAnalysisId(activeStudyGame.gameKey)) ?? null;
  }, [activeStudyGame, analyses]);

  const activeStudyMoments = useMemo<GameKeyMoment[]>(
    () => activeStudyAnalysis?.moments ?? [],
    [activeStudyAnalysis]
  );

  // Reset board cursor when switching today's study game
  useEffect(() => {
    setActiveBranch(null);
    setCustomBranch(null);
    setLiveCheckResult(null);
    setLiveCheckAnchor(null);
    setTrialMoves([]);
    setStudyMoveIdx(0);
  }, [activeStudyGame?.gameKey]);

  const currentStudyMoment = useMemo(
    () => activeStudyMoments.find((m) => m.moveNumber === studyMoveIdx) ?? null,
    [activeStudyMoments, studyMoveIdx]
  );

  const playedPointAtStudyMove = useMemo<BoardPoint | null>(() => {
    if (studyMoveIdx < 1) return null;
    const mv = activeStudyParsed.moves[studyMoveIdx - 1];
    return mv && mv.type === 'play' ? { x: mv.x, y: mv.y } : null;
  }, [activeStudyParsed.moves, studyMoveIdx]);

  const studyBranches = useMemo<StudyBranchOption[]>(() => {
    const target = activeBranch?.moment ?? currentStudyMoment;
    if (!target) return [];
    const mv = activeStudyParsed.moves[target.moveNumber - 1];
    const playedPt =
      mv && mv.type === 'play'
        ? { x: mv.x, y: mv.y }
        : playedPointAtStudyMove;
    return extractStudyBranches(target, playedPt);
  }, [
    activeBranch,
    currentStudyMoment,
    activeStudyParsed.moves,
    playedPointAtStudyMove,
  ]);

  const studyBaseBoard = useMemo(() => {
    if (customBranch) {
      const snap = replayVariationToStep(
        customBranch.boardSize,
        customBranch.baseStones,
        customBranch.baseToPlay,
        customBranch.moves,
        customBranch.step
      );
      return {
        boardSize: customBranch.boardSize,
        stones: snap.stones,
        lastMove: snap.lastMove,
        toPlay: snap.toPlay,
      };
    }
    if (activeBranch) {
      const m = activeBranch.moment;
      const snap = replayVariationToStep(
        m.puzzle.boardSize,
        m.puzzle.stones,
        m.puzzle.toPlay,
        activeBranch.moves,
        activeBranch.step
      );
      return {
        boardSize: m.puzzle.boardSize,
        stones: snap.stones,
        lastMove: snap.lastMove,
        toPlay: snap.toPlay,
      };
    }
    const pos = replayPositionWithCaptures(
      activeStudyParsed.boardSize as BoardSize,
      activeStudyParsed.moves.slice(0, studyMoveIdx),
      activeStudyParsed.handicap
    );
    const stones: BoardStone[] = [];
    for (let y = 0; y < activeStudyParsed.boardSize; y += 1) {
      for (let x = 0; x < activeStudyParsed.boardSize; x += 1) {
        const c = pos.board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }
    const lastMv =
      studyMoveIdx > 0 ? activeStudyParsed.moves[studyMoveIdx - 1] : null;
    const lastMove =
      lastMv && lastMv.type === 'play' ? { x: lastMv.x, y: lastMv.y } : null;
    const toPlay: StoneColor =
      lastMv?.color === 'B'
        ? 'W'
        : lastMv?.color === 'W'
          ? 'B'
          : activeStudyParsed.handicap >= 2
            ? 'W'
            : 'B';
    return {
      boardSize: activeStudyParsed.boardSize,
      stones,
      lastMove,
      toPlay,
    };
  }, [customBranch, activeBranch, activeStudyParsed, studyMoveIdx]);

  const studyRenderedBoard = useMemo(() => {
    if (trialMoves.length === 0) {
      return {
        stones: studyBaseBoard.stones,
        lastMove: studyBaseBoard.lastMove,
      };
    }
    return computeBoardWithTrialMoves(
      studyBaseBoard.boardSize,
      studyBaseBoard.stones,
      trialMoves
    );
  }, [studyBaseBoard, trialMoves]);

  const studyBoardMoveNumbers = useMemo<BoardMoveNumber[]>(() => {
    if (moveNumberMode === 'none') return [];
    const seq: readonly GameMove[] = customBranch
      ? customBranch.moves.slice(0, customBranch.step)
      : activeBranch
        ? activeBranch.moves.slice(0, activeBranch.step)
        : activeStudyParsed.moves.slice(0, studyMoveIdx);
    const total = seq.length;
    if (total === 0 && trialMoves.length === 0) return [];
    const minNum = moveNumberMode === 'last10' ? Math.max(1, total - 9) : 1;
    const numMap = new Map<string, number>();
    seq.forEach((mv, idx) => {
      if (mv.type === 'play') numMap.set(`${mv.x},${mv.y}`, idx + 1);
    });
    trialMoves.forEach((tm, idx) => {
      numMap.set(`${tm.x},${tm.y}`, total + idx + 1);
    });
    const out: BoardMoveNumber[] = [];
    for (const st of studyRenderedBoard.stones) {
      const n = numMap.get(`${st.x},${st.y}`);
      if (n !== undefined && n >= minNum) out.push({ x: st.x, y: st.y, num: n });
    }
    return out;
  }, [moveNumberMode, customBranch, activeBranch, activeStudyParsed.moves, studyMoveIdx, trialMoves, studyRenderedBoard.stones]);

  const effectiveStudyColor = useMemo<StoneColor>(() => {
    if (stoneMode === 'B' || stoneMode === 'W') return stoneMode;
    if (trialMoves.length > 0) {
      return trialMoves[trialMoves.length - 1].color === 'B' ? 'W' : 'B';
    }
    return studyBaseBoard.toPlay;
  }, [stoneMode, trialMoves, studyBaseBoard.toPlay]);

  // Pass-1 next-move Top-1 hint + 8-move PV for ANY move on pro/teacher games (0 extra GPU compute!)
  const nextMovePass1Pv = useMemo(() => {
    if (activeBranch || customBranch || trialMoves.length > 0) return null;
    const pvStr = activeStudyAnalysis?.moveBestPvs?.[studyMoveIdx];
    if (!pvStr) return null;
    const moves = parsePvToGameMoves(
      pvStr,
      studyBaseBoard.toPlay,
      studyBaseBoard.boardSize
    );
    if (moves.length === 0) return null;
    const firstGtp = pvStr.split(',')[0]?.trim() || '';
    const pt = parseGtpPoint(firstGtp, studyBaseBoard.boardSize);
    return { gtp: firstGtp, point: pt, moves };
  }, [
    activeBranch,
    customBranch,
    trialMoves.length,
    activeStudyAnalysis?.moveBestPvs,
    studyMoveIdx,
    studyBaseBoard.toPlay,
    studyBaseBoard.boardSize,
  ]);

  // Score loss of the move just played (#studyMoveIdx) from Pass-1 blackScoreLeads
  const lastMoveScoreLoss = useMemo<number | null>(() => {
    if (studyMoveIdx < 1 || !activeStudyAnalysis?.blackScoreLeads) return null;
    const leads = activeStudyAnalysis.blackScoreLeads;
    if (studyMoveIdx >= leads.length) return null;
    const mv = activeStudyParsed.moves[studyMoveIdx - 1];
    if (!mv || mv.type === 'pass') return null;
    const prev = leads[studyMoveIdx - 1];
    const curr = leads[studyMoveIdx];
    const loss = mv.color === 'B' ? prev - curr : curr - prev;
    return loss > 0.05 ? Math.round(loss * 10) / 10 : 0;
  }, [studyMoveIdx, activeStudyAnalysis?.blackScoreLeads, activeStudyParsed.moves]);

  // Ownership heatmap: live What-If result takes priority, else current key moment's Pass-2 heatmap
  const studyOwnershipGrid = useMemo(() => {
    if (!showHeatmap) return null;
    const encoded =
      liveCheckResult?.ownershipMap ??
      currentStudyMoment?.puzzle.ownershipMap ??
      null;
    return decodeOwnershipMap(encoded, studyBaseBoard.boardSize);
  }, [
    showHeatmap,
    liveCheckResult?.ownershipMap,
    currentStudyMoment?.puzzle.ownershipMap,
    studyBaseBoard.boardSize,
  ]);

  const hasHeatmapData = Boolean(
    liveCheckResult?.ownershipMap || currentStudyMoment?.puzzle.ownershipMap
  );

  // Full move history up to current board (mainline + free-play trial moves) for Live What-If Check
  const studyCheckHistoryMoves = useMemo<GameMove[] | undefined>(() => {
    if (activeBranch || customBranch) return undefined;
    const base = activeStudyParsed.moves.slice(0, studyMoveIdx);
    const extra: GameMove[] = trialMoves.map((tm) => ({
      type: 'play',
      color: tm.color,
      x: tm.x,
      y: tm.y,
    }));
    return [...base, ...extra];
  }, [activeBranch, customBranch, activeStudyParsed.moves, studyMoveIdx, trialMoves]);

  const studyBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (activeBranch || customBranch) return [];
    if (liveCheckResult && liveCheckResult.bestMoves.length > 0) {
      return liveCheckResult.bestMoves.slice(0, 3).map((mv, idx) => ({
        x: mv.x,
        y: mv.y,
        label: String.fromCharCode(65 + idx),
        outcome: 'right' as const,
      }));
    }
    if (!currentStudyMoment) return [];
    return studyBranches.map((b) => ({
      x: b.x,
      y: b.y,
      label: b.isPlayedMove ? '' : b.label,
      outcome: b.outcome,
    }));
  }, [activeBranch, customBranch, liveCheckResult, currentStudyMoment, studyBranches]);

  const stepStudyMain = (nextIdx: number) => {
    const clamped = Math.max(
      0,
      Math.min(activeStudyParsed.moves.length, nextIdx)
    );
    setActiveBranch(null);
    setCustomBranch(null);
    setLiveCheckResult(null);
    setLiveCheckAnchor(null);
    setTrialMoves([]);
    setStudyMoveIdx(clamped);
  };

  // Keyboard ← / → stepping across mainline, key-moment branch, and AI live branch
  useEffect(() => {
    if (activeTab !== 'study' || !activeStudyGame) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      if (customBranch) {
        setCustomBranch((b) =>
          b
            ? { ...b, step: Math.max(0, Math.min(b.moves.length, b.step + delta)) }
            : null
        );
      } else if (activeBranch) {
        setActiveBranch((b) =>
          b
            ? { ...b, step: Math.max(0, Math.min(b.moves.length, b.step + delta)) }
            : null
        );
      } else {
        setActiveBranch(null);
        setCustomBranch(null);
        setLiveCheckResult(null);
        setLiveCheckAnchor(null);
        setTrialMoves([]);
        setStudyMoveIdx((prev) =>
          Math.max(0, Math.min(activeStudyParsed.moves.length, prev + delta))
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, activeStudyGame, customBranch, activeBranch, activeStudyParsed.moves.length]);

  const enterLiveCheckBranch = (
    mv: { gtp: string; pv: string[] },
    label: string
  ) => {
    const anchor = liveCheckAnchor ?? {
      boardSize: studyBaseBoard.boardSize,
      stones: studyRenderedBoard.stones,
      toPlay: effectiveStudyColor,
    };
    const pvMoves = parsePvToGameMoves(mv.pv, anchor.toPlay, anchor.boardSize);
    if (pvMoves.length === 0) return;
    setActiveBranch(null);
    setTrialMoves([]);
    setCustomBranch({
      label: `即时验证 ${label}`,
      gtp: mv.gtp,
      boardSize: anchor.boardSize,
      baseStones: anchor.stones,
      baseToPlay: anchor.toPlay,
      moves: pvMoves,
      step: Math.min(1, pvMoves.length),
    });
    playStoneClick();
  };

  const enterPass1HintBranch = () => {
    if (!nextMovePass1Pv) return;
    setActiveBranch(null);
    setTrialMoves([]);
    setCustomBranch({
      label: `一选 ${nextMovePass1Pv.gtp}`,
      gtp: nextMovePass1Pv.gtp,
      boardSize: studyBaseBoard.boardSize,
      baseStones: studyBaseBoard.stones,
      baseToPlay: studyBaseBoard.toPlay,
      moves: nextMovePass1Pv.moves,
      step: Math.min(1, nextMovePass1Pv.moves.length),
    });
    playStoneClick();
  };

  const handleStudyBoardAction = (
    x: number,
    y: number,
    button: 'left' | 'right'
  ) => {
    if (button === 'right') {
      setTrialMoves((prev) => prev.slice(0, -1));
      setLiveCheckResult(null);
      setLiveCheckAnchor(null);
      return;
    }
    if (!activeBranch && !customBranch && liveCheckResult && liveCheckResult.bestMoves.length > 0) {
      const liveIdx = liveCheckResult.bestMoves
        .slice(0, 3)
        .findIndex((mv) => mv.x === x && mv.y === y);
      if (liveIdx >= 0) {
        const mv = liveCheckResult.bestMoves[liveIdx];
        const letter = String.fromCharCode(65 + liveIdx);
        enterLiveCheckBranch(mv, `${letter} (${mv.gtp})`);
        return;
      }
    }
    if (!activeBranch && !customBranch && currentStudyMoment) {
      const hit = studyBranches.find(
        (b) => b.x === x && b.y === y && Boolean(b.label)
      );
      if (hit) {
        setTrialMoves([]);
        setLiveCheckResult(null);
        setLiveCheckAnchor(null);
        setActiveBranch({
          moment: currentStudyMoment,
          label: hit.label,
          outcome: hit.outcome,
          moves: hit.moves,
          step: Math.min(1, hit.moves.length),
        });
        playStoneClick();
        return;
      }
    }
    if (
      showMoveHint &&
      !currentStudyMoment &&
      nextMovePass1Pv?.point &&
      nextMovePass1Pv.point.x === x &&
      nextMovePass1Pv.point.y === y
    ) {
      enterPass1HintBranch();
      return;
    }
    if (studyRenderedBoard.stones.some((s) => s.x === x && s.y === y)) return;
    setLiveCheckResult(null);
    setLiveCheckAnchor(null);
    const placedCanonicalColor: StoneColor =
      colorsInverted && (stoneMode === 'B' || stoneMode === 'W')
        ? effectiveStudyColor === 'B'
          ? 'W'
          : 'B'
        : effectiveStudyColor;
    setTrialMoves((prev) => [
      ...prev,
      {
        x,
        y,
        color: placedCanonicalColor,
        byUid: profile?.uid ?? '',
        byName: 'Self',
      },
    ]);
    playStoneClick();
  };

  const handleMarkGameStudied = (gameKey: string) => {
    updateCycle((prev) => ({
      ...prev,
      studiedKeys: prev.studiedKeys.includes(gameKey)
        ? prev.studiedKeys
        : [...prev.studiedKeys, gameKey],
      todayCompletedKeys: prev.todayCompletedKeys.includes(gameKey)
        ? prev.todayCompletedKeys
        : [...prev.todayCompletedKeys, gameKey],
    }));
    setNotice(d.markedStudiedNotice);
  };

  const handleRestartNewRound = () => {
    setNotice(d.newRoundStartedNotice);
    drawTodayGames([]);
  };

  // Exhausted check: did we run out of unstudied My Games or Pro Games?
  const myPoolExhausted =
    config.myGamesPerDay > 0 &&
    allMyPool.length > 0 &&
    remainingMyPool.length === 0;
  const proPoolExhausted =
    config.proGamesPerDay > 0 &&
    allProPool.length > 0 &&
    remainingProPool.length === 0;
  const anyPoolExhausted = myPoolExhausted || proPoolExhausted;

  // Build Challenge Items for Tab 2 based on selected scope
  const challengeItems = useMemo<DojoChallengeItem[]>(() => {
    const buildFromGames = (
      gamesList: readonly OriginalGameDoc[]
    ): DojoChallengeItem[] => {
      const out: DojoChallengeItem[] = [];
      for (const g of gamesList) {
        const analysis = analyses.get(toOriginalAnalysisId(g.gameKey));
        const label = `● ${g.blackName || g.fileName}${g.whiteName ? ` vs ○ ${g.whiteName}` : ''}`;
        for (const m of analysis?.moments ?? []) {
          out.push({
            id: m.savedPoolId || m.puzzle.id,
            puzzle: {
              ...m.puzzle,
              sourceGame: g.fileName,
              sourceCategory: g.category,
            },
            sourceLabel: label,
          });
        }
      }
      return out;
    };

    if (challengeScope === 'lecture_puzzles') {
      return lectureExtraPuzzles.map((p) => ({
        id: p.id,
        puzzle: p,
        sourceLabel: selectedLecture?.title,
      }));
    }
    if (challengeScope === 'today_studied') {
      const studiedToday = todayGames.filter((g) =>
        cycle.todayCompletedKeys.includes(g.gameKey)
      );
      return buildFromGames(studiedToday);
    }
    if (challengeScope === 'today_all') {
      return buildFromGames(todayGames);
    }
    // Specific single gameKey
    const one = origGamesByKey.get(challengeScope);
    return one ? buildFromGames([one]) : [];
  }, [
    challengeScope,
    todayGames,
    cycle.todayCompletedKeys,
    analyses,
    lectureExtraPuzzles,
    selectedLecture?.title,
    origGamesByKey,
  ]);

  const vaultChallengeItems = useMemo<DojoChallengeItem[]>(
    () =>
      vaultPuzzles.map((p) => ({
        id: p.id,
        puzzle: p,
        sourceLabel: p.sourceGame,
      })),
    [vaultPuzzles]
  );

  // Automatically persist any missed puzzle into problemPool + teacher's Study Vault!
  const handleRecordMiss = useCallback(
    async (item: DojoChallengeItem) => {
      if (!profile) return;
      try {
        const poolId = await savePuzzleToPool(
          {
            ...item.puzzle,
            id: item.id,
            status: 'ready',
          },
          profile.uid,
          // A miss says nothing about the answers: a problem already in the pool stays as it is.
          { keepExisting: true }
        );
        await addPuzzlesToStudyVault(profile.uid, [poolId]);
        setNotice(d.missedAddedToVaultNotice);
      } catch {
        // non-blocking
      }
    },
    [profile, d.missedAddedToVaultNotice]
  );

  const handleMarkVaultMastered = useCallback(
    async (item: DojoChallengeItem) => {
      if (!profile) return;
      try {
        await recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: item.id,
          solvedClean: true,
          fromVault: true,
        });
        setNotice(d.vaultGraduatedNotice);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [profile, d.vaultGraduatedNotice]
  );

  if (!profile) return null;

  const myTodayCount = cycle.dailyMyKeys.filter((k) =>
    origGamesByKey.has(k)
  ).length;
  const proTodayCount = cycle.dailyProKeys.filter((k) =>
    origGamesByKey.has(k)
  ).length;
  const studiedTodayCount = todayGames.filter((g) =>
    cycle.todayCompletedKeys.includes(g.gameKey)
  ).length;

  return (
    <main className="mx-auto max-w-7xl space-y-4 px-4 py-5 sm:px-6">
      {/* Header + Lecture & Daily Quota Bar */}
      <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
              🔥 {d.badge}
            </span>
            <h1 className="mt-1.5 text-xl font-extrabold tracking-tight text-stone-900">
              {d.title}
            </h1>
            <p className="mt-0.5 text-xs text-stone-600">{d.subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/sgf-library"
              className="rounded-xl border border-stone-300 bg-white px-3 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-50"
            >
              📚 {d.goSgfLibraryBtn}
            </Link>
            <Link
              to="/curriculum?tab=lectures"
              className="rounded-xl border border-stone-300 bg-white px-3 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-50"
            >
              📘 {d.goLecturesBtn}
            </Link>
          </div>
        </div>

        {/* Source Lecture Picker & Daily Draw Quotas */}
        <div className="mt-3 flex flex-wrap items-center gap-2.5 border-t border-stone-100 pt-3 text-xs">
          <label className="flex items-center gap-1.5 font-bold text-stone-700">
            <span>📘 {d.sourceLectureLabel}:</span>
            <select
              value={config.sourceLectureId}
              onChange={(e) => updateConfig({ sourceLectureId: e.target.value })}
              className="max-w-[260px] rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-900"
            >
              <option value="__all_library__">{d.allLibraryOption}</option>
              {lectures.map((lec) => {
                const myC = lec.featuredGames.filter(
                  (g) => g.category === 'teacher'
                ).length;
                const proC = lec.featuredGames.filter(
                  (g) => g.category === 'pro'
                ).length;
                return (
                  <option key={lec.id} value={lec.id}>
                    {lec.title} (👨‍🏫 {myC} · 🏆 {proC})
                  </option>
                );
              })}
            </select>
          </label>

          <label className="flex items-center gap-1.5 font-semibold text-stone-700">
            <span>👨‍🏫 {d.myQuotaLabel}:</span>
            <select
              value={config.myGamesPerDay}
              onChange={(e) => {
                const next = {
                  ...config,
                  myGamesPerDay: Number(e.target.value),
                };
                updateConfig({ myGamesPerDay: next.myGamesPerDay });
                drawTodayGames(undefined, next);
              }}
              className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-bold"
            >
              {[0, 1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-1.5 font-semibold text-stone-700">
            <span>🏆 {d.proQuotaLabel}:</span>
            <select
              value={config.proGamesPerDay}
              onChange={(e) => {
                const next = {
                  ...config,
                  proGamesPerDay: Number(e.target.value),
                };
                updateConfig({ proGamesPerDay: next.proGamesPerDay });
                drawTodayGames(undefined, next);
              }}
              className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-bold"
            >
              {[0, 1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={() => drawTodayGames()}
            className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
          >
            🎲 {d.drawTodayBtn}
          </button>

          <span className="ml-auto text-[11px] font-semibold text-stone-500">
            {fmt(d.poolProgressSummary, {
              myLeft: remainingMyPool.length,
              myTotal: allMyPool.length,
              proLeft: remainingProPool.length,
              proTotal: allProPool.length,
            })}
          </span>
        </div>
      </section>

      {/* Pool Exhausted Prompt: Add New Games OR Restart Another Round! */}
      {!loading && anyPoolExhausted && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-amber-300 bg-amber-50 px-4 py-3 text-xs">
          <div>
            <p className="font-extrabold text-amber-950">
              🎉 {d.poolExhaustedTitle}
            </p>
            <p className="mt-0.5 text-amber-900/80">{d.poolExhaustedDesc}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/sgf-library"
              className="rounded-xl bg-stone-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-stone-800"
            >
              ➕ {d.addNewGamesBtn}
            </Link>
            <button
              type="button"
              onClick={handleRestartNewRound}
              className="cursor-pointer rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-700"
            >
              🔄 {d.restartRoundBtn}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
          ⚠ {error}
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs font-semibold text-emerald-900">
          <span>✓ {notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="cursor-pointer text-emerald-700"
          >
            ✕
          </button>
        </div>
      )}

      {/* 5D -> 6D Opponent-Aware Progression & Stage Accuracy Card (ALL Teacher Games across library!) */}
      {!loading && (
        <ProgressionStatsCard
          teacherGames={allLibraryTeacherGames}
          analyses={analyses}
        />
      )}

      {/* 3-Stage Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-stone-200 bg-white p-2 shadow-xs">
        <button
          type="button"
          onClick={() => setActiveTab('study')}
          className={`cursor-pointer rounded-xl px-4 py-2 text-xs font-bold transition ${
            activeTab === 'study'
              ? 'bg-stone-900 text-white shadow-xs'
              : 'text-stone-700 hover:bg-stone-100'
          }`}
        >
          📖 {fmt(d.tabStudy, { done: studiedTodayCount, total: todayGames.length })}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('challenge')}
          className={`cursor-pointer rounded-xl px-4 py-2 text-xs font-bold transition ${
            activeTab === 'challenge'
              ? 'bg-emerald-600 text-white shadow-xs'
              : 'text-stone-700 hover:bg-stone-100'
          }`}
        >
          ⚔️ {d.tabChallenge} ({challengeItems.length})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('vault')}
          className={`cursor-pointer rounded-xl px-4 py-2 text-xs font-bold transition ${
            activeTab === 'vault'
              ? 'bg-rose-600 text-white shadow-xs'
              : 'text-stone-700 hover:bg-stone-100'
          }`}
        >
          📕 {d.tabVault} ({vaultPuzzles.length})
        </button>
      </div>

      {loading ? (
        <div className="rounded-2xl border border-stone-200 bg-white p-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : activeTab === 'study' ? (
        /* ===============================================================
         * STAGE 1: STUDY TODAY'S RANDOMLY DRAWN GAMES FIRST!
         * =============================================================== */
        todayGames.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
            <p className="text-3xl">📚</p>
            <p className="mt-2 text-sm font-bold text-stone-800">
              {d.emptyTodayTitle}
            </p>
            <p className="mt-1 text-xs text-stone-500">{d.emptyTodayDesc}</p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Link
                to="/sgf-library"
                className="rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                📚 {d.goSgfLibraryBtn}
              </Link>
              {cycle.studiedKeys.length > 0 && (
                <button
                  type="button"
                  onClick={handleRestartNewRound}
                  className="cursor-pointer rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-700"
                >
                  🔄 {d.restartRoundBtn}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Today's Drawn Game Cards */}
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {todayGames.map((g) => {
                const isSelected = activeStudyGame?.gameKey === g.gameKey;
                const isDone = cycle.todayCompletedKeys.includes(g.gameKey);
                const mCount =
                  analyses.get(toOriginalAnalysisId(g.gameKey))?.moments
                    .length ?? 0;
                return (
                  <button
                    key={g.gameKey}
                    type="button"
                    onClick={() => setActiveStudyKey(g.gameKey)}
                    className={`cursor-pointer rounded-xl border p-3 text-left transition ${
                      isSelected
                        ? 'border-stone-900 bg-stone-900 text-white shadow-xs'
                        : isDone
                          ? 'border-emerald-300 bg-emerald-50/60 text-stone-900 hover:bg-emerald-50'
                          : 'border-stone-200 bg-white text-stone-900 hover:border-stone-300 hover:bg-stone-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5 text-[10px] font-bold">
                      <span>
                        {g.category === 'teacher'
                          ? `👨‍🏫 ${d.myGameBadge}`
                          : `🏆 ${d.proGameBadge}`}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 ${
                          isDone
                            ? isSelected
                              ? 'bg-emerald-500 text-white'
                              : 'bg-emerald-100 text-emerald-900'
                            : isSelected
                              ? 'bg-white/20 text-white'
                              : 'bg-stone-100 text-stone-600'
                        }`}
                      >
                        {isDone ? `✅ ${d.studiedBadge}` : d.toStudyBadge}
                      </span>
                    </div>
                    <p className="mt-1.5 truncate text-xs font-extrabold">
                      ● {g.blackName || g.fileName}
                      {g.whiteName ? ` vs ○ ${g.whiteName}` : ''}
                    </p>
                    <div className="mt-1 flex items-center justify-between text-[10px] opacity-80">
                      <span className="truncate">
                        {g.event ? `🏆 ${g.event}` : g.result || '—'}
                      </span>
                      <span className="shrink-0 font-bold">✨ {mCount}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Study Stage for Active Game */}
            {activeStudyGame && (
              <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
                {/* LEFT: Clean Full-Visible Study Board */}
                <div className="flex flex-col gap-2 rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
                  {/* Full-Visible Square Study Board */}
                  <div className="mx-auto w-full max-w-[min(100%,calc(100vh-260px))]">
                    <AuthorGoBoard
                      boardSize={studyBaseBoard.boardSize}
                      stones={
                        colorsInverted
                          ? studyRenderedBoard.stones.map((s) => ({
                              ...s,
                              color: s.color === 'B' ? 'W' : 'B',
                            }))
                          : studyRenderedBoard.stones
                      }
                      lastMove={studyRenderedBoard.lastMove}
                      moveNumbers={studyBoardMoveNumbers}
                      branchMarkers={studyBranchMarkers}
                      ownershipMap={
                        colorsInverted && studyOwnershipGrid
                          ? studyOwnershipGrid.map((row) => row.map((v) => -v))
                          : studyOwnershipGrid
                      }
                      bestHintPoint={
                        showMoveHint &&
                        !currentStudyMoment &&
                        !(liveCheckResult && liveCheckResult.bestMoves.length > 0)
                          ? nextMovePass1Pv?.point ?? null
                          : null
                      }
                      interactive
                      activeTool="play"
                      playColor={
                        colorsInverted && stoneMode === 'auto'
                          ? effectiveStudyColor === 'B'
                            ? 'W'
                            : 'B'
                          : effectiveStudyColor
                      }
                      onPointAction={handleStudyBoardAction}
                      ariaLabel={activeStudyGame.fileName}
                    />
                  </div>

                  {/* Stepper / Branch Progress Bar — directly BELOW the board for effortless playback! */}
                  <div
                    className={`rounded-lg border px-2.5 py-1.5 ${
                      customBranch
                        ? 'border-sky-300 bg-sky-50/70'
                        : activeBranch
                          ? 'border-emerald-300 bg-emerald-50/70'
                          : 'border-stone-200 bg-stone-50'
                    }`}
                  >
                    {customBranch ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-full bg-sky-600 px-2 py-0.5 text-[11px] font-extrabold text-white">
                          ★ {customBranch.label}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setCustomBranch((b) => (b ? { ...b, step: 0 } : null))
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-bold"
                        >
                          |◀
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCustomBranch((b) =>
                              b ? { ...b, step: Math.max(0, b.step - 1) } : null
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold"
                        >
                          ◀
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={customBranch.moves.length}
                          value={customBranch.step}
                          onChange={(e) =>
                            setCustomBranch((b) =>
                              b ? { ...b, step: Number(e.target.value) } : null
                            )
                          }
                          className="min-w-[80px] flex-1 accent-sky-600"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setCustomBranch((b) =>
                              b
                                ? {
                                    ...b,
                                    step: Math.min(b.moves.length, b.step + 1),
                                  }
                                : null
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold"
                        >
                          ▶
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCustomBranch((b) =>
                              b ? { ...b, step: b.moves.length } : null
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-bold"
                        >
                          ▶|
                        </button>
                        <span className="font-mono text-xs font-semibold text-stone-700">
                          {customBranch.step}/{customBranch.moves.length}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setCustomBranch(null);
                            setTrialMoves([]);
                          }}
                          className="ml-auto cursor-pointer rounded-md bg-stone-900 px-2.5 py-0.5 text-xs font-bold text-white"
                        >
                          ↩ {ls.replay.returnToMainShort}
                        </button>
                      </div>
                    ) : activeBranch ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-extrabold text-white ${
                            activeBranch.outcome === 'right'
                              ? 'bg-emerald-600'
                              : 'bg-rose-600'
                          }`}
                        >
                          {fmt(ls.replay.variationChipLabel, {
                            label: activeBranch.label,
                          })}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setActiveBranch((b) =>
                              b ? { ...b, step: Math.max(0, b.step - 1) } : null
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold"
                        >
                          ◀
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={activeBranch.moves.length}
                          value={activeBranch.step}
                          onChange={(e) =>
                            setActiveBranch((b) =>
                              b ? { ...b, step: Number(e.target.value) } : null
                            )
                          }
                          className="min-w-[80px] flex-1 accent-emerald-600"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setActiveBranch((b) =>
                              b
                                ? {
                                    ...b,
                                    step: Math.min(
                                      b.moves.length,
                                      b.step + 1
                                    ),
                                  }
                                : null
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold"
                        >
                          ▶
                        </button>
                        <span className="font-mono text-xs font-semibold text-stone-600">
                          {activeBranch.step}/{activeBranch.moves.length}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveBranch(null);
                            setTrialMoves([]);
                          }}
                          className="ml-auto cursor-pointer rounded-md bg-stone-900 px-2.5 py-0.5 text-xs font-bold text-white"
                        >
                          ↩ {ls.replay.returnToMainShort}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => stepStudyMain(0)}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-semibold"
                        >
                          |◀
                        </button>
                        <button
                          type="button"
                          onClick={() => stepStudyMain(studyMoveIdx - 5)}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-semibold"
                        >
                          -5
                        </button>
                        <button
                          type="button"
                          onClick={() => stepStudyMain(studyMoveIdx - 1)}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-semibold"
                        >
                          ◀
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={activeStudyParsed.moves.length}
                          value={studyMoveIdx}
                          onChange={(e) => stepStudyMain(Number(e.target.value))}
                          className="min-w-[80px] flex-1 accent-stone-900"
                        />
                        <button
                          type="button"
                          onClick={() => stepStudyMain(studyMoveIdx + 1)}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-semibold"
                        >
                          ▶
                        </button>
                        <button
                          type="button"
                          onClick={() => stepStudyMain(studyMoveIdx + 5)}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-semibold"
                        >
                          +5
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            stepStudyMain(activeStudyParsed.moves.length)
                          }
                          className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-xs font-semibold"
                        >
                          ▶|
                        </button>
                        <span className="font-mono text-xs font-semibold text-stone-600">
                          #{studyMoveIdx}/{activeStudyParsed.moves.length}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Per-Move Pass-1 Best Move + 8-Move Branch Strip (any move on pro/teacher games!) */}
                  {!activeBranch && !customBranch && (nextMovePass1Pv || lastMoveScoreLoss !== null) ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200/80 bg-sky-50/40 px-2.5 py-1.5 text-[11px]">
                      <div className="flex flex-wrap items-center gap-2">
                        {lastMoveScoreLoss !== null && studyMoveIdx > 0 && (
                          <span
                            className={`font-bold ${
                              lastMoveScoreLoss >= 2.0
                                ? 'text-rose-700'
                                : 'text-stone-700'
                            }`}
                          >
                            刚落 #{studyMoveIdx}：
                            {lastMoveScoreLoss > 0
                              ? `亏 ${lastMoveScoreLoss.toFixed(1)}目`
                              : '无亏目 ✓'}
                          </span>
                        )}
                        {nextMovePass1Pv && (
                          <span className="font-semibold text-sky-900">
                            ★ #{studyMoveIdx + 1} 一选 (40v)：
                            <strong className="font-mono">
                              {nextMovePass1Pv.gtp}
                            </strong>
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {nextMovePass1Pv && (
                          <>
                            <button
                              type="button"
                              onClick={() => setShowMoveHint((v) => !v)}
                              className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                                showMoveHint
                                  ? 'bg-sky-600 text-white'
                                  : 'border border-sky-300 bg-white text-sky-800'
                              }`}
                            >
                              {showMoveHint ? '★ 盘面提示开' : '★ 盘面提示关'}
                            </button>
                            <button
                              type="button"
                              onClick={enterPass1HintBranch}
                              className="cursor-pointer rounded-md bg-emerald-600 px-2.5 py-0.5 text-[11px] font-bold text-white hover:bg-emerald-700"
                            >
                              ▶ 摆此手推荐分支 ({nextMovePass1Pv.moves.length}步)
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  ) : !activeBranch &&
                    !customBranch &&
                    activeStudyAnalysis &&
                    (!activeStudyAnalysis.moveBestPvs ||
                      activeStudyAnalysis.moveBestPvs.length === 0) ? (
                    <div className="rounded-lg border border-amber-200/70 bg-amber-50/50 px-2.5 py-1 text-[11px] text-amber-900">
                      ℹ️ 本盘为旧版复盘数据，暂不含全盘逐手一选与 8 步分支；在「原谱库」点一次 <strong>重跑覆盖</strong> 即可开启，或直接用下方 <strong>⚡ 快速问 AI（免费 CPU）</strong> 实时查看当前局面。
                    </div>
                  ) : null}

                  {/* MultiGo Free-play Stone Controls + B↔W Toggle + Move Numbers + Heatmap */}
                  <div className="pt-1">
                    <MultiGoToolbar
                      compact
                      activeTool={stoneMode}
                      onSelectTool={(tool) => {
                        if (tool === 'auto' || tool === 'B' || tool === 'W') {
                          setStoneMode(tool);
                        }
                      }}
                      blackWhiteInverted={colorsInverted}
                      onToggleBlackWhite={() => setColorsInverted((v) => !v)}
                      canUndo={trialMoves.length > 0}
                      onUndo={() => {
                        setTrialMoves((prev) => prev.slice(0, -1));
                        setLiveCheckResult(null);
                        setLiveCheckAnchor(null);
                      }}
                      canReset={trialMoves.length > 0}
                      onReset={() => {
                        setTrialMoves([]);
                        setLiveCheckResult(null);
                        setLiveCheckAnchor(null);
                      }}
                      resetTitle={ls.resetBoardBtn}
                      moveNumberMode={moveNumberMode}
                      onChangeMoveNumberMode={setMoveNumberMode}
                      extraRight={
                        hasHeatmapData ? (
                          <button
                            type="button"
                            onClick={() => setShowHeatmap((v) => !v)}
                            className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-bold transition ${
                              showHeatmap
                                ? 'bg-indigo-600 text-white shadow-2xs'
                                : 'border border-indigo-200 bg-indigo-50 text-indigo-900 hover:bg-indigo-100'
                            }`}
                          >
                            🗺️ {showHeatmap ? '关闭厚薄归属图' : '厚薄归属图'}
                          </button>
                        ) : undefined
                      }
                    />
                  </div>

                  {/* Interactive Live What-If Position Check (0 Firestore writes!) */}
                  <LivePositionCheckBar
                    boardSize={studyBaseBoard.boardSize as BoardSize}
                    stones={studyRenderedBoard.stones}
                    toPlay={effectiveStudyColor}
                    ruleset={activeStudyParsed.ruleset}
                    komi={activeStudyParsed.komi}
                    handicap={activeStudyParsed.handicap}
                    moves={studyCheckHistoryMoves}
                    result={liveCheckResult}
                    activeBranchGtp={customBranch?.gtp ?? null}
                    onResult={(res) => {
                      setLiveCheckResult(res);
                      if (res) {
                        setLiveCheckAnchor({
                          boardSize: studyBaseBoard.boardSize,
                          stones: studyRenderedBoard.stones,
                          toPlay: effectiveStudyColor,
                        });
                        if (res.ownershipMap) setShowHeatmap(true);
                      } else {
                        setLiveCheckAnchor(null);
                      }
                    }}
                    onPlayBranch={(mv, label) => enterLiveCheckBranch(mv, label)}
                  />

                  {/* Interactive Full-Game Winrate & Score Curve (Click any move to jump!) */}
                  {activeStudyAnalysis?.blackWinrates &&
                    activeStudyAnalysis.blackWinrates.length >= 2 && (
                      <WinrateChart
                        blackWinrates={activeStudyAnalysis.blackWinrates}
                        blackScoreLeads={activeStudyAnalysis.blackScoreLeads}
                        currentMove={studyMoveIdx}
                        moments={activeStudyMoments}
                        onSelectMove={stepStudyMain}
                      />
                    )}

                  {/* Single-Game Black vs White Capped Accuracy Summary */}
                  {activeStudyAnalysis?.gameStats && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-stone-200 bg-stone-50 px-3 py-1.5 text-[11px] text-stone-700">
                      <span>
                        ● 黑方均损{' '}
                        <strong className="font-mono text-stone-900">
                          {activeStudyAnalysis.gameStats.black.avgCappedLoss.toFixed(2)}
                        </strong>
                        目/手 · 一选 {activeStudyAnalysis.gameStats.black.top1Pct}% · 大勺{' '}
                        {activeStudyAnalysis.gameStats.black.blunders}
                      </span>
                      <span>
                        ○ 白方均损{' '}
                        <strong className="font-mono text-stone-900">
                          {activeStudyAnalysis.gameStats.white.avgCappedLoss.toFixed(2)}
                        </strong>
                        目/手 · 一选 {activeStudyAnalysis.gameStats.white.top1Pct}% · 大勺{' '}
                        {activeStudyAnalysis.gameStats.white.blunders}
                      </span>
                    </div>
                  )}
                </div>

                {/* RIGHT: Key Moments List + Mark Studied -> Launch Challenge! */}
                <aside className="flex flex-col gap-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
                  <div>
                    <h2 className="text-sm font-extrabold text-stone-900">
                      ● {activeStudyGame.blackName || activeStudyGame.fileName}
                      {activeStudyGame.whiteName
                        ? ` vs ○ ${activeStudyGame.whiteName}`
                        : ''}
                    </h2>
                    {activeStudyGame.event && (
                      <p className="mt-0.5 text-xs font-semibold text-indigo-800">
                        🏆 {activeStudyGame.event}
                      </p>
                    )}
                    <p className="mt-1 text-[11px] text-stone-500">
                      {d.studyPanelHint}
                    </p>
                  </div>

                  {/* Key Moments Jump List */}
                  <div className="space-y-1.5">
                    <p className="text-xs font-bold text-stone-700">
                      ✨{' '}
                      {fmt(d.keyMomentsHeading, {
                        count: activeStudyMoments.length,
                      })}
                    </p>
                    {activeStudyMoments.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-stone-200 bg-stone-50 p-3 text-xs text-stone-500">
                        {d.noMomentsOnGameHint}{' '}
                        <Link
                          to="/sgf-library"
                          className="font-bold text-emerald-700 underline"
                        >
                          {d.goAnalyzeBtn} →
                        </Link>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {activeStudyMoments.map((m) => (
                          <button
                            key={m.moveNumber}
                            type="button"
                            onClick={() => stepStudyMain(m.moveNumber)}
                            className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                              studyMoveIdx === m.moveNumber
                                ? 'bg-stone-900 text-white'
                                : m.kind === 'brilliant'
                                  ? 'border border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                                  : 'border border-rose-200 bg-rose-50 text-rose-900 hover:bg-rose-100'
                            }`}
                          >
                            #{m.moveNumber} ·{' '}
                            {m.kind === 'brilliant'
                              ? ls.replay.brilliantLabel
                              : ls.replay.mistakeLabel}
                            {m.kind === 'mistake' && m.puzzle.mistakeType
                              ? ` ${MISTAKE_TYPE_BADGE[m.puzzle.mistakeType]}`
                              : ''}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Winrate & Score Comparison for Current Key Moment (works even for older analyzed games!) */}
                  {currentStudyMoment && (() => {
                    const bestLead =
                      currentStudyMoment.puzzle.rightMoves?.[0]?.scoreLead;
                    return (
                      <div className="space-y-1.5 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 text-xs">
                        <p className="font-extrabold text-indigo-950">
                          📊 #{currentStudyMoment.moveNumber} 胜率与目数对比（
                          {currentStudyMoment.puzzle.toPlay === 'B'
                            ? '● 黑方视角'
                            : '○ 白方视角'}
                          ）
                        </p>
                        {(currentStudyMoment.puzzle.rightMoves ?? [])
                          .slice(0, 3)
                          .map((rm, idx) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between gap-2 rounded-lg bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-950"
                            >
                              <span>
                                ✓ 最佳 {String.fromCharCode(65 + idx)}{' '}
                                {rm.gtp ? `(${rm.gtp})` : ''}
                              </span>
                              <span className="font-mono">
                                {rm.winrate !== undefined
                                  ? `${rm.winrate.toFixed(1)}%`
                                  : ''}
                                {rm.scoreLead !== undefined
                                  ? ` · 局面 ${rm.scoreLead > 0 ? '+' : ''}${rm.scoreLead.toFixed(1)}目`
                                  : ''}
                              </span>
                            </div>
                          ))}
                        {(currentStudyMoment.puzzle.wrongMoves ?? [])
                          .slice(0, 2)
                          .map((wm, idx) => {
                            const absLead =
                              wm.scoreLead !== undefined
                                ? wm.scoreLead
                                : bestLead !== undefined &&
                                    wm.scoreDrop !== undefined
                                  ? bestLead - wm.scoreDrop
                                  : undefined;
                            const lossPts =
                              wm.scoreDrop !== undefined && wm.scoreDrop > 0
                                ? wm.scoreDrop
                                : bestLead !== undefined &&
                                    absLead !== undefined &&
                                    bestLead - absLead > 0.05
                                  ? bestLead - absLead
                                  : undefined;
                            return (
                              <div
                                key={idx}
                                className="flex items-center justify-between gap-2 rounded-lg bg-rose-50 px-2.5 py-1 text-[11px] font-bold text-rose-900"
                              >
                                <span className="truncate">
                                  ✕ {wm.note || '错解'}{' '}
                                  {wm.gtp ? `(${wm.gtp})` : ''}
                                </span>
                                <span className="shrink-0 font-mono">
                                  {wm.winrate !== undefined
                                    ? `${wm.winrate.toFixed(1)}%`
                                    : ''}
                                  {absLead !== undefined
                                    ? ` · 局面 ${absLead > 0 ? '+' : ''}${absLead.toFixed(1)}目`
                                    : ''}
                                  {lossPts !== undefined
                                    ? ` (亏${lossPts.toFixed(1)}目)`
                                    : ''}
                                </span>
                              </div>
                            );
                          })}
                      </div>
                    );
                  })()}

                  {/* Finish Studying -> Enter Challenge Mode */}
                  <div className="mt-auto space-y-2 border-t border-stone-100 pt-3">
                    <button
                      type="button"
                      onClick={() =>
                        handleMarkGameStudied(activeStudyGame.gameKey)
                      }
                      className={`w-full cursor-pointer rounded-xl px-4 py-2.5 text-xs font-extrabold shadow-xs transition ${
                        cycle.todayCompletedKeys.includes(
                          activeStudyGame.gameKey
                        )
                          ? 'border border-emerald-300 bg-emerald-50 text-emerald-900'
                          : 'bg-emerald-600 text-white hover:bg-emerald-700'
                      }`}
                    >
                      {cycle.todayCompletedKeys.includes(
                        activeStudyGame.gameKey
                      )
                        ? `✅ ${d.alreadyStudiedBtn}`
                        : `✅ ${d.markStudiedBtn}`}
                    </button>

                    {activeStudyMoments.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          handleMarkGameStudied(activeStudyGame.gameKey);
                          setChallengeScope(activeStudyGame.gameKey);
                          setActiveTab('challenge');
                        }}
                        className="w-full cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
                      >
                        ⚔️{' '}
                        {fmt(d.challengeThisGameBtn, {
                          count: activeStudyMoments.length,
                        })}
                      </button>
                    )}

                    {studiedTodayCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setChallengeScope('today_studied');
                          setActiveTab('challenge');
                        }}
                        className="w-full cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-xs font-bold text-amber-950 hover:bg-amber-100"
                      >
                        🔥{' '}
                        {fmt(d.challengeAllStudiedBtn, {
                          games: studiedTodayCount,
                        })}
                      </button>
                    )}

                    <p className="text-center text-[11px] text-stone-400">
                      {fmt(d.todaySummaryLine, {
                        my: myTodayCount,
                        pro: proTodayCount,
                      })}
                    </p>
                  </div>
                </aside>
              </div>
            )}
          </div>
        )
      ) : activeTab === 'challenge' ? (
        /* ===============================================================
         * STAGE 2: CHALLENGE MODE (1-step OR 5/10/Full Variation Tree!)
         * =============================================================== */
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-stone-200 bg-white px-4 py-2.5 text-xs shadow-xs">
            <span className="font-bold text-stone-600">
              🎯 {d.challengeScopeLabel}:
            </span>
            <button
              type="button"
              onClick={() => setChallengeScope('today_studied')}
              className={`cursor-pointer rounded-full px-3 py-1 font-bold ${
                challengeScope === 'today_studied'
                  ? 'bg-emerald-600 text-white'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              {d.scopeTodayStudied} ({studiedTodayCount})
            </button>
            <button
              type="button"
              onClick={() => setChallengeScope('today_all')}
              className={`cursor-pointer rounded-full px-3 py-1 font-bold ${
                challengeScope === 'today_all'
                  ? 'bg-stone-900 text-white'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              {d.scopeTodayAll} ({todayGames.length})
            </button>
            {lectureExtraPuzzles.length > 0 && (
              <button
                type="button"
                onClick={() => setChallengeScope('lecture_puzzles')}
                className={`cursor-pointer rounded-full px-3 py-1 font-bold ${
                  challengeScope === 'lecture_puzzles'
                    ? 'bg-indigo-600 text-white'
                    : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                }`}
              >
                📘 {d.scopeLecturePuzzles} ({lectureExtraPuzzles.length})
              </button>
            )}
          </div>

          <DojoPuzzleChallenger
            key={`challenge-${challengeScope}`}
            items={challengeItems}
            emptyMessage={
              challengeScope === 'today_studied'
                ? d.studyFirstEmptyChallengeMsg
                : d.noChallengeItemsMsg
            }
            onRecordMiss={(it) => void handleRecordMiss(it)}
          />
        </div>
      ) : (
        /* ===============================================================
         * STAGE 3: MISSED PUZZLES VAULT REVIEW
         * =============================================================== */
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-rose-200 bg-rose-50/50 px-4 py-3 text-xs">
            <div>
              <h2 className="font-extrabold text-rose-950">
                📕 {d.vaultHeading} ({vaultPuzzles.length})
              </h2>
              <p className="mt-0.5 text-rose-900/80">{d.vaultDesc}</p>
            </div>
            <span className="rounded-full bg-white px-3 py-1 font-bold text-stone-700 shadow-2xs">
              {fmt(d.vaultCountsShort, {
                vault: progress.vaultPuzzleIds.length,
                mastered: progress.masteredPuzzleIds.length,
              })}
            </span>
          </div>

          <DojoPuzzleChallenger
            key={`vault-${vaultIdsKey}`}
            items={vaultChallengeItems}
            emptyMessage={d.vaultEmptyTitle}
            onRecordMiss={(it) => void handleRecordMiss(it)}
            onMarkMastered={(it) => void handleMarkVaultMastered(it)}
            isVaultMode
          />
        </div>
      )}
    </main>
  );
}

export default TeacherDojoPage;
