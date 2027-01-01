import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  toGtpCoord,
  type BoardAnnotation,
  type BoardBranchMarker,
  type BoardMoveNumber,
  type BoardPoint,
  type BoardStone,
  type BoardTool,
} from '../components/AuthorGoBoard';
import {
  MultiGoToolbar,
  type MultiGoToolId,
} from '../components/MultiGoToolbar';
import { VariationTreeGraph } from '../components/VariationTreeGraph';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  buildVariationsFromAnswers,
  normalizeBlackScoreLead,
  replayVariationToStep,
  type PlayableVariation,
} from '../lib/authorPlayback';
import { importCandidatePack } from '../lib/candidateImport';
import { getNodePosition, type BoardNode, type GameMove } from '../lib/goEngine';
import {
  getAnnotationLabel,
  NEGATIVE_ANNOTATIONS,
  outcomeForAnnotation,
  POSITIVE_ANNOTATIONS,
} from '../lib/moveAnnotations';
import { exportDraftPack, parsePuzzlePack } from '../lib/packExport';
import {
  getPuzzleLevels,
  PUZZLE_LEVELS,
  PUZZLE_SOURCE_CATEGORIES,
  PUZZLE_STAGES,
  PUZZLE_TOPICS,
  puzzleHasLevel,
} from '../lib/puzzleTags';
import { parseSgf, type ParsedSgf } from '../lib/sgf';
import { playStoneClick } from '../lib/stoneSound';
import {
  buildUnifiedMoveTree,
  deleteVariationBranch,
  exportPuzzleToSgf,
  findPathForSequence,
  flattenVariationBranches,
  importSgfToPuzzleDraft,
  invertTreeColors,
  mergeSequenceIntoTree,
  moveToGtp,
  resolveTreePath,
  setTreeNodeAnnotation,
  setTreeNodeComment,
  type VariationBranch,
} from '../lib/variationTree';
import type { MoveNumberMode } from '../services/classroomService';
import {
  fetchOriginalGame,
  parseOriginalGamesBundle,
  saveOriginalGamesBatch,
  toOriginalGameKey,
  type OriginalGameEntry,
} from '../services/originalGameService';
import { savePuzzleToPool } from '../services/poolService';
import { describePoolSaveError } from '../lib/poolPayload';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum';
import type {
  AiHighlight,
  DefaultPuzzleTopic,
  FocusBox,
  MoveAnnotationTag,
  PuzzleAnswer,
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
  PuzzleTopic,
  VariationMoveNode,
  VariationOutcome,
} from '../types/puzzle';

const STORAGE_KEY = 'fwga_author_drafts_v1';
const CUSTOM_TOPICS_KEY = 'fwga_author_custom_topics_v1';
const AI_QUEUE_KEY = 'fwga_author_ai_queue_v1';
const JOSEKI_QUEUE_KEY = 'fwga_author_joseki_queue_v1';
const BOARD_PRESETS = [9, 13, 19] as const;
const PRIMARY_AI_HIGHLIGHTS: readonly AiHighlight[] = ['妙手', '恶手'];

type LevelFilter = 'all' | 'unset' | PuzzleLevel;
type SourceFilter = 'all' | 'unset' | PuzzleSourceCategory;
type StageFilter = 'all' | 'unset' | PuzzleStage;
type HighlightFilter = 'all' | AiHighlight;
type StatusFilter = 'all' | 'draft' | 'ready';
type DockTab = 'review' | 'edit';
type LeftBoardMode = 'play' | 'setup';
type SetupTool = Exclude<BoardTool, 'play' | 'box'>;

interface LoadedOriginalSgf {
  key: string;
  fileName: string;
  parsed: ParsedSgf;
  /** Index 0 is root (before move 1); index k is move k on the mainline. */
  mainLine: BoardNode[];
}

function loadSavedDrafts(): AuthorDraftPuzzle[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as AuthorDraftPuzzle[]).map((item) => {
      const normalizedLevels = getPuzzleLevels(item);
      if (normalizedLevels.length === 0) return item;
      return { ...item, level: normalizedLevels[0], levels: normalizedLevels };
    });
  } catch {
    return [];
  }
}

function loadSavedCustomTopics(
  initialDrafts: readonly AuthorDraftPuzzle[]
): string[] {
  const defaults = new Set<string>(PUZZLE_TOPICS);
  const collected = new Set<string>();
  try {
    const raw = window.localStorage.getItem(CUSTOM_TOPICS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            typeof item === 'string' &&
            item.trim() &&
            !defaults.has(item.trim())
          ) {
            collected.add(item.trim());
          }
        }
      }
    }
  } catch {
    // Ignore storage errors
  }

  for (const draft of initialDrafts) {
    for (const tag of draft.topic ?? []) {
      if (typeof tag === 'string' && tag.trim() && !defaults.has(tag.trim())) {
        collected.add(tag.trim());
      }
    }
  }
  return Array.from(collected);
}

function loadSavedIdQueue(storageKey: string): string[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string')
      : [];
  } catch {
    return [];
  }
}

function nextDraftId(drafts: readonly AuthorDraftPuzzle[]): string {
  const used = new Set(drafts.map((d) => d.id));
  for (let n = drafts.length + 1; n < 10000; n += 1) {
    const candidate = `orig-${String(n).padStart(3, '0')}`;
    if (!used.has(candidate)) return candidate;
  }
  return `orig-${Date.now()}`;
}

function isDefaultTopic(tag: string): tag is DefaultPuzzleTopic {
  return (PUZZLE_TOPICS as readonly string[]).includes(tag);
}

function extractMainLine(parsed: ParsedSgf): BoardNode[] {
  const line: BoardNode[] = [];
  let current: BoardNode | undefined = parsed.tree.nodes[parsed.tree.rootNodeId];
  while (current) {
    line.push(current);
    const nextId: string | undefined = current.children[0];
    current = nextId ? parsed.tree.nodes[nextId] : undefined;
  }
  return line;
}

function normalizeGameName(raw: string): string {
  const base = raw.replace(/^.*[/\\]/, '').trim().toLowerCase();
  return base.endsWith('.sgf') ? base.slice(0, -4) : base;
}

const IGNORED_SGF_PLAYERS = new Set(['', 'black', 'white', 'unknown', '?', 'b', 'w']);

function extractSgfHeaderMeta(parsed: ParsedSgf): {
  playerTags: string[];
  gameEvent: string;
  gameDate: string;
} {
  const players: string[] = [];
  for (const rawName of [parsed.metadata.blackName, parsed.metadata.whiteName]) {
    const clean = rawName.trim();
    if (
      clean &&
      !IGNORED_SGF_PLAYERS.has(clean.toLowerCase()) &&
      !players.includes(clean)
    ) {
      players.push(clean);
    }
  }
  const rootProps = parsed.tree.nodes[parsed.tree.rootNodeId]?.sgfProperties;
  const gameEvent = (rootProps?.EV?.[0] ?? rootProps?.GN?.[0] ?? '').trim();
  const gameDate = (rootProps?.DT?.[0] ?? '').trim();
  return { playerTags: players, gameEvent, gameDate };
}

function pointsFromAnswers(answers?: readonly PuzzleAnswer[]): BoardPoint[] {
  if (!answers) return [];
  const pts: BoardPoint[] = [];
  for (const ans of answers) {
    if (!('type' in ans)) pts.push({ x: ans.x, y: ans.y });
  }
  return pts;
}

export function AuthorPage({
  embedded = false,
  incomingDraft = null,
  onIncomingDraftConsumed,
}: {
  embedded?: boolean;
  incomingDraft?: AuthorDraftPuzzle | null;
  onIncomingDraftConsumed?: () => void;
} = {}) {
  const { profile, isConfigured } = useAuth();
  const { t, locale } = useI18n();
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const sgfInputRef = useRef<HTMLInputElement | null>(null);
  const puzzleSgfInputRef = useRef<HTMLInputElement | null>(null);
  const [syncingPool, setSyncingPool] = useState(false);

  const [drafts, setDrafts] = useState<AuthorDraftPuzzle[]>(() =>
    loadSavedDrafts()
  );
  const [aiQueueIds, setAiQueueIds] = useState<string[]>(() =>
    loadSavedIdQueue(AI_QUEUE_KEY)
  );
  const [josekiQueueIds, setJosekiQueueIds] = useState<string[]>(() =>
    loadSavedIdQueue(JOSEKI_QUEUE_KEY)
  );
  const [dirtyReadyIds, setDirtyReadyIds] = useState<string[]>([]);
  const [customTopics, setCustomTopics] = useState<string[]>(() =>
    loadSavedCustomTopics(loadSavedDrafts())
  );

  const [editingIndex, setEditingIndex] = useState<number | null>(() => {
    const initial = loadSavedDrafts();
    return initial.length > 0 ? 0 : null;
  });

  const initialFirst = drafts[0] ?? null;

  // Active editor fields
  const [id, setId] = useState(() =>
    initialFirst ? initialFirst.id : nextDraftId(drafts)
  );
  const [title, setTitle] = useState(() => initialFirst?.title ?? '');
  const [boardSize, setBoardSize] = useState<number>(
    () => initialFirst?.boardSize ?? 9
  );
  const [toPlay, setToPlay] = useState<StoneColor>(
    () => initialFirst?.toPlay ?? 'B'
  );
  const [objective, setObjective] = useState(
    () => initialFirst?.objective ?? t.author.defaultObjective
  );
  const [stones, setStones] = useState<BoardStone[]>(
    () => initialFirst?.stones.map((s) => ({ ...s })) ?? []
  );
  const [rightMoves, setRightMoves] = useState<PuzzleAnswer[]>(
    () => initialFirst?.rightMoves?.map((m) => ({ ...m })) ?? []
  );
  const [wrongMoves, setWrongMoves] = useState<PuzzleAnswer[]>(
    () => initialFirst?.wrongMoves?.map((m) => ({ ...m })) ?? []
  );
  const [variationMoves, setVariationMoves] = useState<VariationMoveNode[]>(
    () => initialFirst?.moves ?? []
  );
  const [focusBox, setFocusBox] = useState<FocusBox | null>(
    () => initialFirst?.focusBox ?? null
  );
  const [pickingFocusBox, setPickingFocusBox] = useState(false);
  const [focusAnchor, setFocusAnchor] = useState<BoardPoint | null>(null);
  const [variationNote, setVariationNote] = useState('');
  const [activeBranchId, setActiveBranchId] = useState<string | null>(null);
  const [treeFeedback, setTreeFeedback] = useState<string | null>(null);
  const [puzzleStatus, setPuzzleStatus] = useState<'draft' | 'ready'>(
    () => initialFirst?.status ?? 'draft'
  );
  const [explanation, setExplanation] = useState(
    () => initialFirst?.explanation ?? ''
  );

  // Tagging state (Source Category, Player/Event/Date, Level, Stage, AI Highlight, Topic)
  const [sourceCategory, setSourceCategory] = useState<
    PuzzleSourceCategory | undefined
  >(() => initialFirst?.sourceCategory);
  const [playerTags, setPlayerTags] = useState<string[]>(
    () => (initialFirst?.playerTags ? [...initialFirst.playerTags] : [])
  );
  const [playerTagInput, setPlayerTagInput] = useState('');
  const [gameEvent, setGameEvent] = useState(() => initialFirst?.gameEvent ?? '');
  const [gameDate, setGameDate] = useState(() => initialFirst?.gameDate ?? '');
  const [showGameMetaFields, setShowGameMetaFields] = useState(
    () =>
      Boolean(
        initialFirst?.sourceCategory === 'pro' ||
          (initialFirst?.playerTags && initialFirst.playerTags.length > 0) ||
          initialFirst?.gameEvent ||
          initialFirst?.gameDate
      )
  );
  const [levels, setLevels] = useState<PuzzleLevel[]>(() =>
    initialFirst ? getPuzzleLevels(initialFirst) : []
  );
  const [stage, setStage] = useState<PuzzleStage | undefined>(
    () => initialFirst?.stage
  );
  const [aiHighlight, setAiHighlight] = useState<AiHighlight[]>(
    () => (initialFirst?.aiHighlight ? [...initialFirst.aiHighlight] : [])
  );
  const [topic, setTopic] = useState<PuzzleTopic[]>(
    () => (initialFirst?.topic ? [...initialFirst.topic] : [])
  );
  const [customTopicInput, setCustomTopicInput] = useState('');

  // Studio UI controls
  const [dockTab, setDockTab] = useState<DockTab>(() =>
    initialFirst ? 'review' : 'edit'
  );
  const [leftBoardMode, setLeftBoardMode] = useState<LeftBoardMode>(() =>
    initialFirst ? 'play' : 'setup'
  );
  const [setupTool, setSetupTool] = useState<SetupTool>('B');
  const [authorMarkerTool, setAuthorMarkerTool] = useState<
    'triangle' | 'square' | 'circle' | 'cross' | 'letter' | 'number' | null
  >(null);
  const [authorMarkers, setAuthorMarkers] = useState<BoardAnnotation[]>([]);
  const [authorMoveNumberMode, setAuthorMoveNumberMode] =
    useState<MoveNumberMode>('all');
  const [dualBoard, setDualBoard] = useState(false);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [refZoomSync, setRefZoomSync] = useState(true);

  // Left Board interactive variation playback state (move-by-move, zero static 1-2-3-4 clutter)
  const [playSequence, setPlaySequence] = useState<GameMove[]>([]);
  const [playStep, setPlayStep] = useState<number>(0);
  const [activeVariationId, setActiveVariationId] = useState<string | null>(
    null
  );
  const [playError, setPlayError] = useState<string | null>(null);

  // Right Board original SGF playback state
  const [loadedSgfs, setLoadedSgfs] = useState<LoadedOriginalSgf[]>([]);
  const [manualSgfKey, setManualSgfKey] = useState<string>('');
  const [refStep, setRefStep] = useState<number>(0);
  // Fallback 0/1 step toggle when no SGF is loaded yet (0 = pre-move, 1 = played wrong move)
  const [fallbackRefStep, setFallbackRefStep] = useState<number>(1);

  // Queue filters
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [stageFilter, setStageFilter] = useState<StageFilter>('all');
  const [highlightFilter, setHighlightFilter] =
    useState<HighlightFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [untaggedOnly, setUntaggedOnly] = useState(false);

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
    } catch {
      // Ignore storage quota errors
    }
  }, [drafts]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        CUSTOM_TOPICS_KEY,
        JSON.stringify(customTopics)
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [customTopics]);

  useEffect(() => {
    try {
      window.localStorage.setItem(AI_QUEUE_KEY, JSON.stringify(aiQueueIds));
    } catch {
      // Ignore storage quota errors
    }
  }, [aiQueueIds]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        JOSEKI_QUEUE_KEY,
        JSON.stringify(josekiQueueIds)
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [josekiQueueIds]);

  const activeDraft =
    editingIndex !== null ? drafts[editingIndex] ?? null : null;

  const rightPoints = useMemo(
    () => pointsFromAnswers(rightMoves),
    [rightMoves]
  );
  const wrongPoints = useMemo(
    () => pointsFromAnswers(wrongMoves),
    [wrongMoves]
  );

  // Build playable variations directly from Codex's MoveAnalysisMeta (pv, winrate, scoreLead, note)
  const availableVariations = useMemo<PlayableVariation[]>(
    () =>
      buildVariationsFromAnswers({
        boardSize,
        toPlay,
        rightMoves,
        wrongMoves,
        aiPrefix: t.author.tagging.studio.variationAiPrefix,
        wrongPrefix: t.author.tagging.studio.variationWrongPrefix,
      }),
    [
      boardSize,
      toPlay,
      rightMoves,
      wrongMoves,
      t.author.tagging.studio.variationAiPrefix,
      t.author.tagging.studio.variationWrongPrefix,
    ]
  );

  const activeVariation = useMemo(
    () =>
      activeVariationId
        ? availableVariations.find((v) => v.id === activeVariationId) ?? null
        : null,
    [activeVariationId, availableVariations]
  );

  const unifiedTreeRoots = useMemo<VariationMoveNode[]>(
    () =>
      variationMoves.length > 0
        ? variationMoves
        : buildUnifiedMoveTree({
            boardSize,
            toPlay,
            moves: variationMoves,
            rightMoves,
            wrongMoves,
          }),
    [variationMoves, boardSize, toPlay, rightMoves, wrongMoves]
  );

  const variationBranches = useMemo<VariationBranch[]>(
    () => flattenVariationBranches(unifiedTreeRoots, boardSize),
    [unifiedTreeRoots, boardSize]
  );

  const activeTreePath = useMemo<number[]>(() => {
    if (playStep === 0) return [];
    return (
      findPathForSequence(unifiedTreeRoots, playSequence.slice(0, playStep)) ??
      []
    );
  }, [unifiedTreeRoots, playSequence, playStep]);

  const isPlayedSequenceInTree = useMemo(() => {
    if (playStep === 0) return true;
    return (
      findPathForSequence(unifiedTreeRoots, playSequence.slice(0, playStep)) !==
      null
    );
  }, [unifiedTreeRoots, playSequence, playStep]);

  const activeMultiGoTool: MultiGoToolId =
    authorMarkerTool ?? (leftBoardMode === 'play' ? 'auto' : setupTool);

  const activeBranch = useMemo(
    () =>
      activeBranchId
        ? variationBranches.find((b) => b.id === activeBranchId) ?? null
        : null,
    [activeBranchId, variationBranches]
  );

  // Active Black/White winrate & score lead for the current position or selected variation
  const displayedWinrate = useMemo(() => {
    if (activeBranch && playStep > 0 && activeBranch.blackWinrate !== undefined) {
      return {
        blackWinrate: activeBranch.blackWinrate,
        blackScoreLead: activeBranch.blackScoreLead,
        scoreDrop: undefined,
        label: activeBranch.gtpMoves.slice(0, 2).join(' → '),
      };
    }
    if (activeVariation && playStep > 0 && activeVariation.blackWinrate !== undefined) {
      return {
        blackWinrate: activeVariation.blackWinrate,
        blackScoreLead: activeVariation.blackScoreLead,
        scoreDrop: activeVariation.scoreDrop,
        label: activeVariation.label,
      };
    }
    const primaryAi = availableVariations.find(
      (v) => v.kind === 'ai' && v.blackWinrate !== undefined
    );
    const fallbackBlackScore = normalizeBlackScoreLead(
      activeDraft?.scoreLead,
      toPlay
    );
    if (primaryAi && primaryAi.blackWinrate !== undefined) {
      return {
        blackWinrate: primaryAi.blackWinrate,
        blackScoreLead: primaryAi.blackScoreLead ?? fallbackBlackScore,
        scoreDrop: undefined,
        label: t.author.tagging.studio.variationInitial,
      };
    }
    if (fallbackBlackScore !== undefined) {
      return {
        blackWinrate: undefined,
        blackScoreLead: fallbackBlackScore,
        scoreDrop: undefined,
        label: t.author.tagging.studio.variationInitial,
      };
    }
    return null;
  }, [
    activeBranch,
    activeVariation,
    playStep,
    availableVariations,
    activeDraft?.scoreLead,
    toPlay,
    t.author.tagging.studio.variationInitial,
  ]);

  // Compute Left Board playback state (move-by-move with real captures & single last-move marker)
  const playSnapshot = useMemo(
    () =>
      replayVariationToStep(
        boardSize,
        stones,
        toPlay,
        playSequence,
        playStep
      ),
    [boardSize, stones, toPlay, playSequence, playStep]
  );

  const authorBoardMoveNumbers = useMemo<BoardMoveNumber[]>(() => {
    if (authorMoveNumberMode === 'none' || playStep === 0) {
      return [];
    }
    const minNum =
      authorMoveNumberMode === 'last10' ? Math.max(1, playStep - 9) : 1;
    const latestNumByCoord = new Map<string, number>();
    playSequence.slice(0, playStep).forEach((mv, idx) => {
      if (mv.type === 'play') {
        latestNumByCoord.set(`${mv.x},${mv.y}`, idx + 1);
      }
    });
    const out: BoardMoveNumber[] = [];
    for (const st of playSnapshot.stones) {
      const n = latestNumByCoord.get(`${st.x},${st.y}`);
      if (n !== undefined && n >= minNum) {
        out.push({ x: st.x, y: st.y, num: n });
      }
    }
    return out;
  }, [authorMoveNumberMode, playStep, playSequence, playSnapshot.stones]);

  // Direct child branch markers (A, B, C...) on the board for the active tree node
  const authorChildBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    const resolved = resolveTreePath(unifiedTreeRoots, activeTreePath);
    const markers: BoardBranchMarker[] = [];
    const seen = new Set<string>();
    resolved.children.forEach((child) => {
      if (child.pass || child.x === undefined || child.y === undefined) return;
      const key = `${child.x},${child.y}`;
      if (seen.has(key)) return;
      if (playSnapshot.stones.some((s) => s.x === child.x && s.y === child.y)) {
        return;
      }
      seen.add(key);
      markers.push({
        x: child.x,
        y: child.y,
        label: String.fromCharCode(65 + markers.length),
        outcome: child.outcome ?? 'unknown',
      });
    });
    return markers;
  }, [unifiedTreeRoots, activeTreePath, playSnapshot.stones]);

  // Match an uploaded original SGF to the current puzzle's sourceGame
  // (never fall back to an unrelated game's SGF when switching puzzles)
  const matchedSgf = useMemo<LoadedOriginalSgf | null>(() => {
    if (loadedSgfs.length === 0) return null;
    if (manualSgfKey) {
      const manual = loadedSgfs.find((s) => s.key === manualSgfKey);
      if (manual) return manual;
    }
    if (activeDraft?.sourceGame) {
      const targetNorm = normalizeGameName(activeDraft.sourceGame);
      const exact = loadedSgfs.find(
        (s) => normalizeGameName(s.fileName) === targetNorm
      );
      if (exact) return exact;
    }
    return null;
  }, [loadedSgfs, manualSgfKey, activeDraft?.sourceGame]);

  // Auto-load original game SGF from Firestore originalGames/{gameKey} when not in memory yet
  useEffect(() => {
    const sourceGame = activeDraft?.sourceGame;
    if (!sourceGame || !isConfigured || !profile) return;
    const targetNorm = normalizeGameName(sourceGame);
    if (loadedSgfs.some((s) => normalizeGameName(s.fileName) === targetNorm)) {
      return;
    }
    let cancelled = false;
    fetchOriginalGame(sourceGame)
      .then((docData) => {
        if (cancelled || !docData?.sgf) return;
        const parsed = parseSgf(docData.sgf);
        const entry: LoadedOriginalSgf = {
          key: `cloud-${docData.gameKey}`,
          fileName: docData.fileName,
          parsed,
          mainLine: extractMainLine(parsed),
        };
        setLoadedSgfs((prev) => {
          if (
            prev.some(
              (s) =>
                normalizeGameName(s.fileName) ===
                normalizeGameName(entry.fileName)
            )
          ) {
            return prev;
          }
          return [...prev, entry];
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeDraft?.sourceGame, isConfigured, profile, loadedSgfs]);

  // Auto-sync the Original Game Reference Board to activeDraft.moveNumber
  useEffect(() => {
    if (!matchedSgf) {
      setRefStep(0);
      return;
    }
    const maxMove = Math.max(0, matchedSgf.mainLine.length - 1);
    const target = activeDraft?.moveNumber ?? maxMove;
    setRefStep(Math.max(0, Math.min(maxMove, target)));
  }, [matchedSgf, activeDraft?.id, activeDraft?.moveNumber]);

  // Auto-crop viewport computed around puzzle stones + answer points + played variation stones
  const puzzleCropBounds = useMemo(() => {
    if (!zoomLocal || boardSize <= 9) return null;
    const allPts: BoardPoint[] = [
      ...stones.map((s) => ({ x: s.x, y: s.y })),
      ...rightPoints,
      ...wrongPoints,
    ];
    for (const m of playSequence) {
      if (m.type === 'play') allPts.push({ x: m.x, y: m.y });
    }
    return computeCropBounds(boardSize, allPts, 2);
  }, [zoomLocal, boardSize, stones, rightPoints, wrongPoints, playSequence]);

  // Compute Right Board (Original Game) cleanly — NO 1 2 3 4 kifu numbers, ONLY single last-move marker!
  const originalBoardView = useMemo(() => {
    if (matchedSgf) {
      const clampedStep = Math.max(
        0,
        Math.min(matchedSgf.mainLine.length - 1, refStep)
      );
      const activeNode = matchedSgf.mainLine[clampedStep];
      const pos = getNodePosition(matchedSgf.parsed.tree, activeNode.id, {
        allowResumeAfterPasses: true,
      });

      const refStones: BoardStone[] = [];
      for (let y = 0; y < pos.boardSize; y += 1) {
        for (let x = 0; x < pos.boardSize; x += 1) {
          const c = pos.board[y][x];
          if (c) refStones.push({ x, y, color: c });
        }
      }

      const lastMove: BoardPoint | null =
        activeNode.move && activeNode.move.type === 'play'
          ? { x: activeNode.move.x, y: activeNode.move.y }
          : null;

      const cropBounds =
        refZoomSync && puzzleCropBounds && pos.boardSize === boardSize
          ? puzzleCropBounds
          : refZoomSync && pos.boardSize > 9 && lastMove
            ? computeCropBounds(pos.boardSize, [lastMove], 4)
            : null;

      return {
        hasSgf: true,
        boardSize: pos.boardSize,
        stones: refStones,
        lastMove,
        cropBounds,
        maxStep: matchedSgf.mainLine.length - 1,
        currentStep: clampedStep,
      };
    }

    // Fallback 2-step playback when no SGF is loaded yet: step 0 = pre-move, step 1 = played wrong move
    const firstWrong = wrongPoints[0] ?? null;
    const fallbackMoves: GameMove[] = firstWrong
      ? [{ type: 'play', color: toPlay, x: firstWrong.x, y: firstWrong.y }]
      : [];
    const fallbackSnap = replayVariationToStep(
      boardSize,
      stones,
      toPlay,
      fallbackMoves,
      firstWrong ? fallbackRefStep : 0
    );

    return {
      hasSgf: false,
      boardSize,
      stones: fallbackSnap.stones,
      lastMove: fallbackSnap.lastMove,
      cropBounds: refZoomSync ? puzzleCropBounds : null,
      maxStep: fallbackMoves.length,
      currentStep: firstWrong ? fallbackRefStep : 0,
    };
  }, [
    matchedSgf,
    refStep,
    refZoomSync,
    puzzleCropBounds,
    boardSize,
    stones,
    wrongPoints,
    toPlay,
    fallbackRefStep,
  ]);

  const counts = useMemo(() => {
    let ready = 0;
    let untagged = 0;
    for (const d of drafts) {
      if (d.status === 'ready') ready += 1;
      if (!d.topic || d.topic.length === 0) untagged += 1;
    }
    return { ready, untagged, total: drafts.length };
  }, [drafts]);

  const hasEndgameLossFlag = useMemo(
    () =>
      aiHighlight.includes('官子亏目') ||
      drafts.some((d) => d.aiHighlight?.includes('官子亏目')),
    [aiHighlight, drafts]
  );

  const visibleHighlights: readonly AiHighlight[] = hasEndgameLossFlag
    ? ['妙手', '恶手', '官子亏目']
    : PRIMARY_AI_HIGHLIGHTS;

  const filteredEntries = useMemo(() => {
    return drafts
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        if (sourceFilter === 'unset' && item.sourceCategory !== undefined) {
          return false;
        }
        if (
          sourceFilter !== 'all' &&
          sourceFilter !== 'unset' &&
          item.sourceCategory !== sourceFilter
        ) {
          return false;
        }
        if (levelFilter === 'unset' && getPuzzleLevels(item).length > 0) return false;
        if (
          levelFilter !== 'all' &&
          levelFilter !== 'unset' &&
          !puzzleHasLevel(item, levelFilter)
        ) {
          return false;
        }
        if (stageFilter === 'unset' && item.stage !== undefined) return false;
        if (
          stageFilter !== 'all' &&
          stageFilter !== 'unset' &&
          item.stage !== stageFilter
        ) {
          return false;
        }
        if (
          highlightFilter !== 'all' &&
          !(item.aiHighlight ?? []).includes(highlightFilter)
        ) {
          return false;
        }
        if (statusFilter === 'ready' && item.status !== 'ready') return false;
        if (statusFilter === 'draft' && item.status === 'ready') return false;
        if (untaggedOnly && (item.topic?.length ?? 0) > 0) return false;
        return true;
      });
  }, [drafts, sourceFilter, levelFilter, stageFilter, highlightFilter, statusFilter, untaggedOnly]);

  const hasActiveFilters =
    sourceFilter !== 'all' ||
    levelFilter !== 'all' ||
    stageFilter !== 'all' ||
    highlightFilter !== 'all' ||
    statusFilter !== 'all' ||
    untaggedOnly;

  const sourceCategoryLabel = (src: PuzzleSourceCategory) =>
    t.author.tagging.sourceCategories[src];
  const levelLabel = (lvl: PuzzleLevel) => t.common.puzzleLevels[lvl];
  const stageLabel = (s: PuzzleStage) => t.author.tagging.stages[s];
  const highlightLabel = (h: AiHighlight) => t.author.tagging.highlights[h];
  const topicLabel = (tag: string) =>
    isDefaultTopic(tag) ? t.author.tagging.topics[tag] : tag;

  const syncFieldsToActiveDraft = useCallback(
    (
      patch: Partial<AuthorDraftPuzzle> & {
        clearSourceCategory?: boolean;
        clearPlayerTags?: boolean;
        clearGameEvent?: boolean;
        clearGameDate?: boolean;
        clearStage?: boolean;
        clearLevel?: boolean;
        clearMoves?: boolean;
        clearFocusBox?: boolean;
        clearAnalysis?: boolean;
      }
    ) => {
      if (editingIndex === null) return;
      const {
        clearSourceCategory,
        clearPlayerTags,
        clearGameEvent,
        clearGameDate,
        clearStage,
        clearLevel,
        clearMoves,
        clearFocusBox,
        clearAnalysis,
        ...rest
      } = patch;
      setDrafts((prev) =>
        prev.map((item, idx) => {
          if (idx !== editingIndex) return item;
          const next: AuthorDraftPuzzle = { ...item, ...rest };
          if (clearSourceCategory) delete next.sourceCategory;
          if (clearPlayerTags) delete next.playerTags;
          if (clearGameEvent) delete next.gameEvent;
          if (clearGameDate) delete next.gameDate;
          if (clearStage) delete next.stage;
          if (clearLevel) {
            delete next.level;
            delete next.levels;
          }
          // An empty list also clears the tree stored in the pool; a missing one would not.
          if (clearMoves) next.moves = [];
          if (clearFocusBox) delete next.focusBox;
          if (clearAnalysis) {
            next.rightMoves = [];
            next.wrongMoves = [];
            next.moves = [];
            delete next.focusBox;
            delete next.scoreLead;
            delete next.aiSummary;
            delete next.winrateDrop;
            delete next.topGap;
            delete next.scoreLoss;
            next.aiHighlight = [];
          }
          if (item.status === 'ready' && rest.status !== 'draft') {
            setDirtyReadyIds((dPrev) =>
              dPrev.includes(item.id) ? dPrev : [...dPrev, item.id]
            );
          }
          return next;
        })
      );
    },
    [editingIndex]
  );

  const loadDraftIntoEditor = useCallback(
    (index: number, list: readonly AuthorDraftPuzzle[] = drafts) => {
      const item = list[index];
      if (!item) return;
      setEditingIndex(index);
      setId(item.id);
      setTitle(item.title);
      setBoardSize(item.boardSize);
      setToPlay(item.toPlay);
      setObjective(item.objective);
      setStones(item.stones.map((s) => ({ ...s })));
      setRightMoves(item.rightMoves ? item.rightMoves.map((m) => ({ ...m })) : []);
      setWrongMoves(item.wrongMoves ? item.wrongMoves.map((m) => ({ ...m })) : []);
      setVariationMoves(item.moves ?? []);
      setFocusBox(item.focusBox ?? null);
      setPickingFocusBox(false);
      setFocusAnchor(null);
      setVariationNote('');
      setActiveBranchId(null);
      setTreeFeedback(null);
      setAuthorMarkers([]);
      setAuthorMarkerTool(null);
      setPuzzleStatus(item.status ?? 'draft');
      setExplanation(item.explanation ?? '');
      setSourceCategory(item.sourceCategory);
      setPlayerTags(item.playerTags ? [...item.playerTags] : []);
      setPlayerTagInput('');
      setGameEvent(item.gameEvent ?? '');
      setGameDate(item.gameDate ?? '');
      setShowGameMetaFields(
        Boolean(
          item.sourceCategory === 'pro' ||
            (item.playerTags && item.playerTags.length > 0) ||
            item.gameEvent ||
            item.gameDate
        )
      );
      setLevels(getPuzzleLevels(item));
      setStage(item.stage);
      setAiHighlight(item.aiHighlight ? [...item.aiHighlight] : []);
      setTopic(item.topic ? [...item.topic] : []);
      setManualSgfKey('');
      setPlayError(null);
      setFallbackRefStep(1);

      // Pre-load the primary AI PV sequence from MoveAnalysisMeta (at step 0 ready to step >)
      const vars = buildVariationsFromAnswers({
        boardSize: item.boardSize,
        toPlay: item.toPlay,
        rightMoves: item.rightMoves,
        wrongMoves: item.wrongMoves,
        aiPrefix: t.author.tagging.studio.variationAiPrefix,
        wrongPrefix: t.author.tagging.studio.variationWrongPrefix,
      });
      if (vars.length > 0) {
        setPlaySequence(vars[0].moves);
        setPlayStep(0);
        setActiveVariationId(vars[0].id);
      } else {
        setPlaySequence([]);
        setPlayStep(0);
        setActiveVariationId(null);
      }

      const missingCustom = (item.topic ?? []).filter(
        (tag) => !isDefaultTopic(tag) && !customTopics.includes(tag)
      );
      if (missingCustom.length > 0) {
        setCustomTopics((prev) => [...prev, ...missingCustom]);
      }
      setValidationError(null);
    },
    [
      drafts,
      customTopics,
      t.author.tagging.studio.variationAiPrefix,
      t.author.tagging.studio.variationWrongPrefix,
    ]
  );

  function startNewDraft(nextList: readonly AuthorDraftPuzzle[] = drafts) {
    setEditingIndex(null);
    setId(nextDraftId(nextList));
    setTitle('');
    setBoardSize(9);
    setToPlay('B');
    setObjective(t.author.defaultObjective);
    setStones([]);
    setRightMoves([]);
    setWrongMoves([]);
    setVariationMoves([]);
    setFocusBox(null);
    setPickingFocusBox(false);
    setFocusAnchor(null);
    setVariationNote('');
    setActiveBranchId(null);
    setAuthorMarkers([]);
    setAuthorMarkerTool(null);
    setPuzzleStatus('draft');
    setExplanation('');
    setSourceCategory(undefined);
    setPlayerTags([]);
    setPlayerTagInput('');
    setGameEvent('');
    setGameDate('');
    setShowGameMetaFields(false);
    setLevels([]);
    setStage(undefined);
    setAiHighlight([]);
    setTopic([]);
    setCustomTopicInput('');
    setPlaySequence([]);
    setPlayStep(0);
    setActiveVariationId(null);
    setPlayError(null);
    setManualSgfKey('');
    setFallbackRefStep(1);
    setLeftBoardMode('setup');
    setDockTab('edit');
    setValidationError(null);
  }

  function handleSelectVariation(variation: PlayableVariation) {
    setPlayError(null);
    setLeftBoardMode('play');
    setActiveBranchId(null);
    setActiveVariationId(variation.id);
    setPlaySequence(variation.moves);
    // Immediately play the first move so teacher sees it placed cleanly, then click > for move 2, 3...
    setPlayStep(variation.moves.length > 0 ? 1 : 0);
  }

  function handleSelectMultiGoTool(tool: MultiGoToolId) {
    setPickingFocusBox(false);
    setFocusAnchor(null);
    if (
      tool === 'triangle' ||
      tool === 'square' ||
      tool === 'circle' ||
      tool === 'cross' ||
      tool === 'letter' ||
      tool === 'number'
    ) {
      setAuthorMarkerTool(tool);
      return;
    }
    setAuthorMarkerTool(null);
    if (tool === 'auto') {
      setLeftBoardMode('play');
    } else {
      setLeftBoardMode('setup');
      setSetupTool(tool);
    }
  }

  function handleTogglePuzzleBlackWhite() {
    const nextToPlay: StoneColor = toPlay === 'B' ? 'W' : 'B';
    const nextStones = stones.map((s) => ({
      ...s,
      color: (s.color === 'B' ? 'W' : 'B') as StoneColor,
    }));
    const nextTree = invertTreeColors(unifiedTreeRoots);
    const nextPlaySeq: GameMove[] = playSequence.map((m) => ({
      ...m,
      color: (m.color === 'B' ? 'W' : 'B') as StoneColor,
    }));
    const flipAnswerMeta = (ans: PuzzleAnswer): PuzzleAnswer => ({
      ...ans,
      ...(ans.winrate !== undefined
        ? {
            winrate:
              ans.winrate <= 1
                ? Math.round((1 - ans.winrate) * 1000) / 1000
                : Math.round((100 - ans.winrate) * 10) / 10,
          }
        : {}),
      ...(ans.scoreLead !== undefined
        ? { scoreLead: Math.round(-ans.scoreLead * 10) / 10 }
        : {}),
    });
    const nextRight = rightMoves.map(flipAnswerMeta);
    const nextWrong = wrongMoves.map(flipAnswerMeta);

    setToPlay(nextToPlay);
    setStones(nextStones);
    setVariationMoves(nextTree);
    setPlaySequence(nextPlaySeq);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    setSetupTool((prev) => (prev === 'B' ? 'W' : prev === 'W' ? 'B' : prev));
    syncFieldsToActiveDraft({
      toPlay: nextToPlay,
      stones: nextStones,
      ...(nextRight.length > 0 ? { rightMoves: nextRight } : {}),
      ...(nextWrong.length > 0 ? { wrongMoves: nextWrong } : {}),
      ...(nextTree.length > 0 ? { moves: nextTree } : {}),
    });
    setStatusMessage('⇄ 已一键黑白互换（棋子、先手与变化树颜色已同步翻转）');
  }

  function handleSelectTreePath(path: number[]) {
    setPlayError(null);
    setAuthorMarkerTool(null);
    setLeftBoardMode('play');
    setActiveVariationId(null);
    if (path.length === 0) {
      setActiveBranchId(null);
      setPlayStep(0);
      return;
    }
    const resolved = resolveTreePath(unifiedTreeRoots, path);
    const fullMoves: GameMove[] = [...resolved.moves];
    let cur = resolved.node;
    let guard = 0;
    while (cur && cur.children.length > 0 && guard < 80) {
      guard += 1;
      const next = cur.children[0];
      fullMoves.push(
        next.pass || next.x === undefined || next.y === undefined
          ? { type: 'pass', color: next.color }
          : { type: 'play', color: next.color, x: next.x, y: next.y }
      );
      cur = next;
    }
    setPlaySequence(fullMoves);
    setPlayStep(resolved.moves.length);
    const gtpKey = resolved.moves.map((m) => moveToGtp(m, boardSize)).join('|');
    const matched = variationBranches.find(
      (b) => b.gtpMoves.join('|') === gtpKey
    );
    setActiveBranchId(matched?.id ?? null);
  }

  function handleAnnotateTreePath(
    path: number[],
    annotation: MoveAnnotationTag | undefined
  ) {
    const nextTree = setTreeNodeAnnotation(unifiedTreeRoots, path, annotation);
    const { nextRight, nextWrong } = buildSyncedAnswersFromTree(
      nextTree,
      rightMoves,
      wrongMoves
    );
    setVariationMoves(nextTree);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    syncFieldsToActiveDraft({
      moves: nextTree,
      rightMoves: nextRight,
      wrongMoves: nextWrong,
    });
    if (annotation) {
      const outcomeLabel =
        outcomeForAnnotation(annotation) === 'right'
          ? t.author.tagging.studio.treeOutcomeRight
          : t.author.tagging.studio.treeOutcomeWrong;
      setTreeFeedback(
        `${getAnnotationLabel(annotation, locale)} → ${outcomeLabel}`
      );
    } else {
      setTreeFeedback(null);
    }
  }

  function handleUpdateTreeComment(path: number[], comment: string) {
    const nextTree = setTreeNodeComment(unifiedTreeRoots, path, comment);
    setVariationMoves(nextTree);
    syncFieldsToActiveDraft({ moves: nextTree });
  }

  function handleDeleteTreePath(path: number[]) {
    const nextTree = deleteVariationBranch(unifiedTreeRoots, path);
    const { nextRight, nextWrong } =
      nextTree.length > 0
        ? buildSyncedAnswersFromTree(nextTree, rightMoves, wrongMoves)
        : { nextRight: [], nextWrong: [] };
    setVariationMoves(nextTree);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    setActiveBranchId(null);
    setPlayStep(0);
    syncFieldsToActiveDraft({
      ...(nextTree.length > 0 ? { moves: nextTree } : { clearMoves: true }),
      rightMoves: nextRight,
      wrongMoves: nextWrong,
    });
    setStatusMessage(t.author.tagging.studio.treeDeletedMsg);
  }

  function handleSavePlayedVariation(
    outcome: VariationOutcome,
    annotation?: MoveAnnotationTag
  ) {
    const seq = playSequence.slice(0, playStep);
    if (seq.length === 0) return;

    const resolvedOutcome = annotation ? outcomeForAnnotation(annotation) : outcome;
    const nextTree = mergeSequenceIntoTree(unifiedTreeRoots, seq, {
      outcome: resolvedOutcome,
      annotation,
      comment: variationNote,
      source: 'teacher',
    });

    const { nextRight, nextWrong } = buildSyncedAnswersFromTree(
      nextTree,
      rightMoves,
      wrongMoves
    );

    const nextBranches = flattenVariationBranches(nextTree, boardSize);
    const savedGtp = seq.map((m) => moveToGtp(m, boardSize)).join('|');
    const matchedSaved = nextBranches.find(
      (b) => b.gtpMoves.join('|') === savedGtp
    );

    setVariationMoves(nextTree);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    if (matchedSaved) {
      setActiveBranchId(matchedSaved.id);
    }
    setVariationNote('');
    syncFieldsToActiveDraft({
      moves: nextTree,
      rightMoves: nextRight,
      wrongMoves: nextWrong,
    });

    const outcomeLabel =
      resolvedOutcome === 'right'
        ? t.author.tagging.studio.treeOutcomeRight
        : resolvedOutcome === 'wrong'
          ? t.author.tagging.studio.treeOutcomeWrong
          : t.author.tagging.studio.treeOutcomeUnknown;
    const movesStr = seq.map((m) => moveToGtp(m, boardSize)).join(' → ');
    const savedMsg = fmt(t.author.tagging.studio.treeSavedMsg, {
      outcome: annotation
        ? `${getAnnotationLabel(annotation, locale)} (${outcomeLabel})`
        : outcomeLabel,
      moves: movesStr,
    });
    setTreeFeedback(savedMsg);
    setStatusMessage(savedMsg);
  }

  function handleExportCurrentPuzzleSgf() {
    try {
      const sgf = exportPuzzleToSgf({
        title: title.trim() || id.trim() || 'puzzle',
        objective: objective.trim(),
        boardSize,
        toPlay,
        stones,
        moves: unifiedTreeRoots,
        rightMoves,
        wrongMoves,
      });
      const blob = new Blob([sgf], { type: 'application/x-go-sgf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeName = (title.trim() || id.trim() || 'puzzle').replace(
        /[^\w\u4e00-\u9fff-]+/g,
        '_'
      );
      a.href = url;
      a.download = `${safeName}.sgf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMessage(`📤 已导出 MultiGo SGF：${safeName}.sgf`);
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error ? err.message : 'Failed to export SGF.'
      );
    }
  }

  async function handleImportPuzzleFromSgf(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    setValidationError(null);
    setStatusMessage(null);
    try {
      const nextList = [...drafts];
      let firstNewIdx = -1;
      for (const file of files) {
        const text = await file.text();
        const newId = nextDraftId(nextList);
        const imported = importSgfToPuzzleDraft(
          text,
          file.name,
          newId,
          t.author.defaultObjective
        );
        if (firstNewIdx === -1) firstNewIdx = nextList.length;
        nextList.push(imported);
      }
      setDrafts(nextList);
      setLeftBoardMode('play');
      setAuthorMarkerTool(null);
      if (firstNewIdx >= 0) {
        loadDraftIntoEditor(firstNewIdx, nextList);
      }
      setStatusMessage(
        `📥 已从 SGF 导入 ${files.length} 道可编辑习题（含棋子与变化树标注）`
      );
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error ? err.message : 'Failed to import SGF puzzle.'
      );
    }
  }

  function buildSyncedAnswersFromTree(
    treeRoots: readonly VariationMoveNode[],
    existingRight: readonly PuzzleAnswer[],
    existingWrong: readonly PuzzleAnswer[]
  ): { nextRight: PuzzleAnswer[]; nextWrong: PuzzleAnswer[] } {
    const keyOf = (ans: PuzzleAnswer) =>
      'type' in ans ? 'pass' : `${ans.x},${ans.y}`;
    const metaByKey = new Map<string, PuzzleAnswer>();
    for (const ans of [...existingRight, ...existingWrong]) {
      metaByKey.set(keyOf(ans), ans);
    }

    const rightMap = new Map<string, PuzzleAnswer>();
    const wrongMap = new Map<string, PuzzleAnswer>();

    for (const root of treeRoots) {
      const baseAns: PuzzleAnswer =
        root.pass || root.x === undefined || root.y === undefined
          ? { type: 'pass' }
          : { x: root.x, y: root.y };
      const k = keyOf(baseAns);
      const preserved = metaByKey.get(k) ?? baseAns;
      if (root.outcome === 'right') {
        rightMap.set(k, preserved);
      } else if (root.outcome === 'wrong') {
        wrongMap.set(k, preserved);
      }
    }

    // Never allow rightMoves and wrongMoves to overlap
    for (const k of rightMap.keys()) {
      wrongMap.delete(k);
    }

    return {
      nextRight: Array.from(rightMap.values()),
      nextWrong: Array.from(wrongMap.values()),
    };
  }

  function handleSyncAllTreeBranches() {
    if (unifiedTreeRoots.length === 0) return;
    const { nextRight, nextWrong } = buildSyncedAnswersFromTree(
      unifiedTreeRoots,
      rightMoves,
      wrongMoves
    );
    setVariationMoves(unifiedTreeRoots);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    syncFieldsToActiveDraft({
      moves: unifiedTreeRoots,
      rightMoves: nextRight,
      wrongMoves: nextWrong,
    });
    const msg = fmt(t.author.tagging.studio.treeSyncedAllMsg, {
      count: variationBranches.length,
    });
    setTreeFeedback(msg);
    setStatusMessage(msg);
  }

  function handleResetVariation() {
    setPlayError(null);
    setPlayStep(0);
  }

  const handleSelectSourceCategory = useCallback(
    (nextSource: PuzzleSourceCategory) => {
      const resolved = sourceCategory === nextSource ? undefined : nextSource;
      setSourceCategory(resolved);
      if (resolved === 'pro') {
        setShowGameMetaFields(true);
      }
      if (resolved === undefined) {
        syncFieldsToActiveDraft({ clearSourceCategory: true });
      } else {
        syncFieldsToActiveDraft({ sourceCategory: resolved });
      }
    },
    [sourceCategory, syncFieldsToActiveDraft]
  );

  const knownDraftPlayers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of drafts) {
      for (const p of d.playerTags ?? []) {
        counts.set(p, (counts.get(p) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name]) => name);
  }, [drafts]);

  function handleAddPlayerTags(rawInput = playerTagInput) {
    const parts = rawInput
      .split(/[,，、/]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const next = Array.from(new Set([...playerTags, ...parts]));
    setPlayerTags(next);
    setPlayerTagInput('');
    syncFieldsToActiveDraft({ playerTags: next });
  }

  function handleRemovePlayerTag(name: string) {
    const next = playerTags.filter((p) => p !== name);
    setPlayerTags(next);
    if (next.length > 0) {
      syncFieldsToActiveDraft({ playerTags: next });
    } else {
      syncFieldsToActiveDraft({ clearPlayerTags: true });
    }
  }

  function handleAutoFillGameMetaFromSgf() {
    if (!matchedSgf) return;
    const meta = extractSgfHeaderMeta(matchedSgf.parsed);
    const nextPlayers =
      meta.playerTags.length > 0
        ? Array.from(new Set([...playerTags, ...meta.playerTags]))
        : playerTags;
    const nextEvent = meta.gameEvent || gameEvent;
    const nextDate = meta.gameDate || gameDate;
    setPlayerTags(nextPlayers);
    setGameEvent(nextEvent);
    setGameDate(nextDate);
    setShowGameMetaFields(true);
    syncFieldsToActiveDraft({
      ...(nextPlayers.length > 0 ? { playerTags: nextPlayers } : {}),
      ...(nextEvent ? { gameEvent: nextEvent } : {}),
      ...(nextDate ? { gameDate: nextDate } : {}),
    });
  }

  const handleToggleLevel = useCallback(
    (targetLevel: PuzzleLevel) => {
      const next = levels.includes(targetLevel)
        ? levels.filter((l) => l !== targetLevel)
        : PUZZLE_LEVELS.filter((l) => l === targetLevel || levels.includes(l));
      setLevels(next);
      if (next.length === 0) {
        syncFieldsToActiveDraft({ clearLevel: true });
      } else {
        syncFieldsToActiveDraft({ level: next[0], levels: next });
      }
    },
    [levels, syncFieldsToActiveDraft]
  );

  const handleSelectStage = useCallback(
    (nextStage: PuzzleStage) => {
      const resolved = stage === nextStage ? undefined : nextStage;
      setStage(resolved);
      if (resolved === undefined) {
        syncFieldsToActiveDraft({ clearStage: true });
      } else {
        syncFieldsToActiveDraft({ stage: resolved });
      }
    },
    [stage, syncFieldsToActiveDraft]
  );

  function handleToggleHighlight(flag: AiHighlight) {
    const next = aiHighlight.includes(flag)
      ? aiHighlight.filter((h) => h !== flag)
      : [...aiHighlight, flag];
    setAiHighlight(next);
    syncFieldsToActiveDraft({ aiHighlight: next });
  }

  function handleToggleTopic(tag: PuzzleTopic) {
    const next = topic.includes(tag)
      ? topic.filter((item) => item !== tag)
      : [...topic, tag];
    setTopic(next);
    syncFieldsToActiveDraft({ topic: next });
  }

  function handleAddCustomTopic() {
    const clean = customTopicInput.trim();
    if (!clean) return;
    if (!isDefaultTopic(clean) && !customTopics.includes(clean)) {
      setCustomTopics((prev) => [...prev, clean]);
    }
    if (!topic.includes(clean)) {
      const next = [...topic, clean];
      setTopic(next);
      syncFieldsToActiveDraft({ topic: next });
    }
    setCustomTopicInput('');
  }

  function handleCustomTopicKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddCustomTopic();
    }
  }

  function handleRemoveCustomTopic(tag: string) {
    setCustomTopics((prev) => prev.filter((item) => item !== tag));
    if (topic.includes(tag)) {
      const next = topic.filter((item) => item !== tag);
      setTopic(next);
      syncFieldsToActiveDraft({ topic: next });
    }
  }

  function handleBoardSizeChange(nextSize: number) {
    const clamped = Math.max(2, Math.min(19, Math.floor(nextSize)));
    const nextStones = stones.filter((s) => s.x < clamped && s.y < clamped);
    const nextRight = rightMoves.filter(
      (m) => 'type' in m || (m.x < clamped && m.y < clamped)
    );
    const nextWrong = wrongMoves.filter(
      (m) => 'type' in m || (m.x < clamped && m.y < clamped)
    );
    setBoardSize(clamped);
    setStones(nextStones);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    setVariationMoves([]);
    setFocusBox(null);
    setPickingFocusBox(false);
    setFocusAnchor(null);
    setActiveBranchId(null);
    setPlaySequence([]);
    setPlayStep(0);
    setActiveVariationId(null);
    syncFieldsToActiveDraft({
      boardSize: clamped,
      stones: nextStones,
      rightMoves: nextRight.length ? nextRight : undefined,
      wrongMoves: nextWrong.length ? nextWrong : undefined,
      clearMoves: true,
      clearFocusBox: true,
    });
  }

  function handleFreezeCurrentBoardAsSetup() {
    if (playStep === 0) return;
    const nextStones = playSnapshot.stones.map((s) => ({ ...s }));
    const nextToPlay = playSnapshot.toPlay;
    setStones(nextStones);
    setToPlay(nextToPlay);
    setVariationMoves([]);
    setRightMoves([]);
    setWrongMoves([]);
    setPlaySequence([]);
    setPlayStep(0);
    setActiveVariationId(null);
    setActiveBranchId(null);
    setPlayError(null);
    syncFieldsToActiveDraft({
      stones: nextStones,
      toPlay: nextToPlay,
      rightMoves: [],
      wrongMoves: [],
      clearMoves: true,
    });
    setStatusMessage('📌 已将当前盘面锁定为初始题面（第0手），现在可直接摆正解/错解变化树！');
  }

  function playLiveMoveIntoTree(
    x: number,
    y: number,
    moveColor: StoneColor,
    forcedAnnotation?: MoveAnnotationTag
  ) {
    const prefix = playSequence.slice(0, playStep);

    // If an identical child move already exists at this position in the tree, step into it!
    const existingResolved = resolveTreePath(unifiedTreeRoots, activeTreePath);
    const matchingChildIdx = existingResolved.children.findIndex(
      (c) => !c.pass && c.x === x && c.y === y && c.color === moveColor
    );

    const nextMove: GameMove = {
      type: 'play',
      color: moveColor,
      x,
      y,
    };
    const candidateSeq = [...prefix, nextMove];
    const check = replayVariationToStep(
      boardSize,
      stones,
      toPlay,
      candidateSeq,
      candidateSeq.length
    );
    if (check.error) {
      setPlayError(check.error);
      return;
    }

    let nextTree: VariationMoveNode[];
    if (matchingChildIdx >= 0) {
      const targetPath = [...activeTreePath, matchingChildIdx];
      nextTree = forcedAnnotation
        ? setTreeNodeAnnotation(unifiedTreeRoots, targetPath, forcedAnnotation)
        : unifiedTreeRoots;
    } else {
      const merged = mergeSequenceIntoTree(unifiedTreeRoots, candidateSeq, {
        outcome: forcedAnnotation
          ? outcomeForAnnotation(forcedAnnotation)
          : 'unknown',
        annotation: forcedAnnotation,
        source: 'teacher',
      });
      const newPath = findPathForSequence(merged, candidateSeq);
      nextTree =
        forcedAnnotation && newPath
          ? setTreeNodeAnnotation(merged, newPath, forcedAnnotation)
          : merged;
    }

    const { nextRight, nextWrong } = buildSyncedAnswersFromTree(
      nextTree,
      rightMoves,
      wrongMoves
    );

    setPlayError(null);
    setVariationMoves(nextTree);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    setPlaySequence(candidateSeq);
    setPlayStep(candidateSeq.length);
    setActiveVariationId(null);
    setActiveBranchId(null);
    playStoneClick();

    syncFieldsToActiveDraft({
      moves: nextTree,
      rightMoves: nextRight,
      wrongMoves: nextWrong,
    });
  }

  function handleBoardPointAction(
    x: number,
    y: number,
    button: 'left' | 'right'
  ) {
    // Mode 0: Picking 2-corner AI Focus Box
    if (pickingFocusBox) {
      if (button === 'right') {
        setPickingFocusBox(false);
        setFocusAnchor(null);
        return;
      }
      if (!focusAnchor) {
        setFocusAnchor({ x, y });
        return;
      }
      const nextBox: FocusBox = {
        minX: Math.min(focusAnchor.x, x),
        maxX: Math.max(focusAnchor.x, x),
        minY: Math.min(focusAnchor.y, y),
        maxY: Math.max(focusAnchor.y, y),
      };
      setFocusBox(nextBox);
      setFocusAnchor(null);
      setPickingFocusBox(false);
      syncFieldsToActiveDraft({ focusBox: nextBox });
      return;
    }

    // Mode 0.5: MultiGo Board Markers (△ □ ○ ✕ A 1)
    if (authorMarkerTool) {
      if (button === 'right') {
        setAuthorMarkers((prev) => prev.filter((m) => !(m.x === x && m.y === y)));
        return;
      }
      setAuthorMarkers((prev) => {
        const idx = prev.findIndex((m) => m.x === x && m.y === y);
        if (idx >= 0) {
          return prev.filter((_, i) => i !== idx);
        }
        if (authorMarkerTool === 'letter') {
          const used = new Set(
            prev.filter((m) => m.kind === 'label').map((m) => m.text ?? '')
          );
          let text = 'A';
          for (let code = 65; code <= 90; code += 1) {
            const ch = String.fromCharCode(code);
            if (!used.has(ch)) {
              text = ch;
              break;
            }
          }
          return [...prev, { x, y, kind: 'label', text }];
        }
        if (authorMarkerTool === 'number') {
          const used = new Set(
            prev.filter((m) => m.kind === 'label').map((m) => m.text ?? '')
          );
          let n = 1;
          while (used.has(String(n))) n += 1;
          return [...prev, { x, y, kind: 'label', text: String(n) }];
        }
        return [...prev, { x, y, kind: authorMarkerTool }];
      });
      return;
    }

    // Mode 1: Direct Right (✓) or Wrong (✕) Move Marking — creates/annotates LIVE in Variation Tree!
    if (
      leftBoardMode === 'setup' &&
      (setupTool === 'right' || setupTool === 'wrong')
    ) {
      if (button === 'right') {
        setPlayStep((s) => Math.max(0, s - 1));
        setPlayError(null);
        return;
      }
      playLiveMoveIntoTree(
        x,
        y,
        playSnapshot.toPlay,
        setupTool === 'right' ? 'correct' : 'wrong'
      );
      return;
    }

    // Mode 2: Alternate Play (●○) — ALWAYS adds moves LIVE to the Right-Side Variation Tree!
    if (leftBoardMode === 'play') {
      if (button === 'right') {
        setPlayStep((s) => Math.max(0, s - 1));
        setPlayError(null);
        return;
      }
      playLiveMoveIntoTree(x, y, playSnapshot.toPlay);
      return;
    }

    // Mode 3: Forced Black (●), White (○), or Erase (🧽)
    // CRITICAL MultiGo behavior: NEVER hide or wipe played moves when switching from ●○ to ●/○!
    const tool: SetupTool = button === 'right' ? 'W' : setupTool;

    if (playStep > 0) {
      if (tool === 'B' || tool === 'W') {
        playLiveMoveIntoTree(x, y, tool);
        return;
      }
      if (tool === 'erase') {
        const lastMv = playSequence[playStep - 1];
        if (
          lastMv &&
          lastMv.type === 'play' &&
          lastMv.x === x &&
          lastMv.y === y
        ) {
          setPlayStep((s) => Math.max(0, s - 1));
          setPlayError(null);
          return;
        }
        // Otherwise remove underlying setup stone without wiping the played sequence
        const nextStones = stones.filter((s) => !(s.x === x && s.y === y));
        if (nextStones.length !== stones.length) {
          setStones(nextStones);
          syncFieldsToActiveDraft({ stones: nextStones });
        }
        return;
      }
    }

    // At root (playStep === 0): edit puzzle setup stones directly
    if (tool === 'right' || tool === 'wrong') return;
    const existing = stones.find((s) => s.x === x && s.y === y);
    let nextStones: BoardStone[];
    if (tool === 'erase') {
      nextStones = existing
        ? stones.filter((s) => !(s.x === x && s.y === y))
        : stones;
    } else if (existing) {
      nextStones =
        existing.color === tool
          ? stones.filter((s) => !(s.x === x && s.y === y))
          : stones.map((s) => (s.x === x && s.y === y ? { x, y, color: tool } : s));
    } else {
      nextStones = [...stones, { x, y, color: tool }];
    }

    const nextRight = rightMoves.filter(
      (m) => 'type' in m || !nextStones.some((s) => s.x === m.x && s.y === m.y)
    );
    const nextWrong = wrongMoves.filter(
      (m) => 'type' in m || !nextStones.some((s) => s.x === m.x && s.y === m.y)
    );

    setStones(nextStones);
    setRightMoves(nextRight);
    setWrongMoves(nextWrong);
    if (tool === 'B' || tool === 'W') {
      playStoneClick();
    }
    syncFieldsToActiveDraft({
      stones: nextStones,
      ...(nextRight.length > 0 || activeDraft?.rightMoves
        ? { rightMoves: nextRight }
        : {}),
      ...(nextWrong.length > 0 || activeDraft?.wrongMoves
        ? { wrongMoves: nextWrong }
        : {}),
    });
  }

  const handleApproveAndNext = useCallback(() => {
    if (editingIndex === null) return;
    const current = drafts[editingIndex];
    if (!current) return;

    // Auto-sync all kept (non-deleted) variation tree branches into rightMoves / wrongMoves
    let syncedRight = current.rightMoves;
    let syncedWrong = current.wrongMoves;
    if (current.moves && current.moves.length > 0) {
      const synced = buildSyncedAnswersFromTree(
        current.moves,
        current.rightMoves ?? [],
        current.wrongMoves ?? []
      );
      if (synced.nextRight.length > 0 || synced.nextWrong.length > 0) {
        syncedRight = synced.nextRight;
        syncedWrong = synced.nextWrong;
      }
    }

    const readyPuzzle: AuthorDraftPuzzle = {
      ...current,
      ...(syncedRight ? { rightMoves: syncedRight } : {}),
      ...(syncedWrong ? { wrongMoves: syncedWrong } : {}),
      status: 'ready',
    };
    // Answers that were only marked as points become the tree, so that an older tree of this
    // problem in the pool cannot go on hiding them.
    const pointsAsTree = readyPuzzle.moves?.length ? [] : buildUnifiedMoveTree(readyPuzzle);
    if (pointsAsTree.length > 0) readyPuzzle.moves = pointsAsTree;
    const updated = drafts.map((item, idx) =>
      idx === editingIndex ? readyPuzzle : item
    );
    setDrafts(updated);
    setPuzzleStatus('ready');
    setDirtyReadyIds((prev) => prev.filter((item) => item !== current.id));

    // Close the loop: immediately persist approved puzzle to Firestore Problem Pool
    if (isConfigured && profile) {
      setSyncingPool(true);
      void savePuzzleToPool(readyPuzzle, profile.uid)
        .then(() => {
          setStatusMessage(
            fmt(t.author.tagging.savedOnePoolMsg, { id: current.id })
          );
        })
        .catch((err: unknown) => {
          // Not in the pool after all: mark it again so that it can be retried.
          setDirtyReadyIds((prev) =>
            prev.includes(current.id) ? prev : [...prev, current.id]
          );
          setValidationError(describePoolSaveError(err, locale));
        })
        .finally(() => setSyncingPool(false));
    } else {
      setStatusMessage(
        fmt(t.author.tagging.studio.approvedMsg, { id: current.id })
      );
    }

    const currentPos = filteredEntries.findIndex((e) => e.idx === editingIndex);
    for (let offset = 1; offset <= filteredEntries.length; offset += 1) {
      const candidateEntry =
        filteredEntries[(currentPos + offset) % filteredEntries.length];
      if (
        candidateEntry &&
        candidateEntry.idx !== editingIndex &&
        updated[candidateEntry.idx]?.status !== 'ready'
      ) {
        loadDraftIntoEditor(candidateEntry.idx, updated);
        return;
      }
    }
    if (filteredEntries.length > 1 && currentPos >= 0) {
      const nextEntry =
        filteredEntries[(currentPos + 1) % filteredEntries.length];
      if (nextEntry && nextEntry.idx !== editingIndex) {
        loadDraftIntoEditor(nextEntry.idx, updated);
      }
    }
  }, [
    editingIndex,
    drafts,
    isConfigured,
    profile,
    filteredEntries,
    loadDraftIntoEditor,
    t.author.tagging.savedOnePoolMsg,
    t.author.tagging.studio.approvedMsg,
  ]);

  const aiQueueSet = useMemo(() => new Set(aiQueueIds), [aiQueueIds]);
  const queuedDrafts = useMemo(
    () => drafts.filter((d) => aiQueueSet.has(d.id)),
    [drafts, aiQueueSet]
  );

  const josekiQueueSet = useMemo(() => new Set(josekiQueueIds), [josekiQueueIds]);
  const queuedJosekiDrafts = useMemo(
    () => drafts.filter((d) => josekiQueueSet.has(d.id)),
    [drafts, josekiQueueSet]
  );

  function toggleQueueForAi(puzzleId: string) {
    setAiQueueIds((prev) =>
      prev.includes(puzzleId)
        ? prev.filter((item) => item !== puzzleId)
        : [...prev, puzzleId]
    );
  }

  function toggleQueueForJoseki(puzzleId: string) {
    setJosekiQueueIds((prev) =>
      prev.includes(puzzleId)
        ? prev.filter((item) => item !== puzzleId)
        : [...prev, puzzleId]
    );
  }

  function handleMarkDraft() {
    if (editingIndex === null) return;
    const current = drafts[editingIndex];
    if (!current) return;
    setPuzzleStatus('draft');
    syncFieldsToActiveDraft({ status: 'draft' });
    setStatusMessage(
      fmt(t.author.tagging.studio.markedDraftMsg, { id: current.id })
    );
  }

  function handleSaveDraft(e: FormEvent) {
    e.preventDefault();
    setValidationError(null);
    setStatusMessage(null);

    const existing = editingIndex !== null ? drafts[editingIndex] : undefined;
    const candidate: AuthorDraftPuzzle = {
      ...(existing ?? {}),
      id: id.trim(),
      title: title.trim(),
      boardSize,
      toPlay,
      objective: objective.trim(),
      stones: stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
      aiHighlight: [...aiHighlight],
      topic: [...topic],
      status: puzzleStatus,
      ...(explanation.trim() ? { explanation } : {}),
    };

    if (rightMoves.length > 0) candidate.rightMoves = rightMoves;
    else delete candidate.rightMoves;
    if (wrongMoves.length > 0) candidate.wrongMoves = wrongMoves;
    else delete candidate.wrongMoves;
    if (variationMoves.length > 0) candidate.moves = variationMoves;
    else if (candidate.moves) candidate.moves = [];
    if (focusBox) candidate.focusBox = focusBox;
    else delete candidate.focusBox;

    if (sourceCategory !== undefined) candidate.sourceCategory = sourceCategory;
    else delete candidate.sourceCategory;

    if (playerTags.length > 0) candidate.playerTags = [...playerTags];
    else delete candidate.playerTags;

    if (gameEvent.trim()) candidate.gameEvent = gameEvent.trim();
    else delete candidate.gameEvent;

    if (gameDate.trim()) candidate.gameDate = gameDate.trim();
    else delete candidate.gameDate;

    if (levels.length > 0) {
      candidate.level = levels[0];
      candidate.levels = [...levels];
    } else {
      delete candidate.level;
      delete candidate.levels;
    }

    if (stage !== undefined) candidate.stage = stage;
    else delete candidate.stage;

    const nextDrafts =
      editingIndex !== null
        ? drafts.map((item, idx) => (idx === editingIndex ? candidate : item))
        : [...drafts, candidate];

    try {
      exportDraftPack(nextDrafts);
      setDrafts(nextDrafts);
      setStatusMessage(
        editingIndex !== null
          ? fmt(t.author.updatedMsg, { id: candidate.id })
          : fmt(t.author.addedMsg, { id: candidate.id })
      );
      if (editingIndex === null) {
        loadDraftIntoEditor(nextDrafts.length - 1, nextDrafts);
      }
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error ? err.message : 'Draft validation failed.'
      );
    }
  }

  function handleDeleteDraft(index: number) {
    const target = drafts[index];
    if (!target) return;
    const nextDrafts = drafts.filter((_, idx) => idx !== index);
    setDrafts(nextDrafts);
    setAiQueueIds((prev) => prev.filter((item) => item !== target.id));
    setJosekiQueueIds((prev) => prev.filter((item) => item !== target.id));
    setDirtyReadyIds((prev) => prev.filter((item) => item !== target.id));
    if (nextDrafts.length === 0) {
      startNewDraft([]);
    } else if (editingIndex === index) {
      const nextIdx = Math.min(index, nextDrafts.length - 1);
      loadDraftIntoEditor(nextIdx, nextDrafts);
    } else if (editingIndex !== null && index < editingIndex) {
      setEditingIndex(editingIndex - 1);
    }
    setValidationError(null);
    setStatusMessage(fmt(t.author.deletedMsg, { id: target.id }));
  }

  function handleCopyPreMoveFromSgf() {
    if (!matchedSgf || refStep < 1) return;
    const preNode = matchedSgf.mainLine[refStep - 1];
    const moveNode = matchedSgf.mainLine[refStep];
    const pos = getNodePosition(matchedSgf.parsed.tree, preNode.id, {
      allowResumeAfterPasses: true,
    });

    const copiedStones: BoardStone[] = [];
    for (let y = 0; y < pos.boardSize; y += 1) {
      for (let x = 0; x < pos.boardSize; x += 1) {
        const c = pos.board[y][x];
        if (c) copiedStones.push({ x, y, color: c });
      }
    }
    const nextToPlay: StoneColor = moveNode?.move?.color ?? pos.toPlay;

    const nextTitle =
      !title.trim() || /·\s*第\s*\d+\s*手$/.test(title.trim())
        ? `${matchedSgf.fileName} · 第 ${refStep} 手`
        : title;

    setBoardSize(pos.boardSize);
    setToPlay(nextToPlay);
    setStones(copiedStones);
    setRightMoves([]);
    setWrongMoves([]);
    setAiHighlight([]);
    setTitle(nextTitle);
    setVariationMoves([]);
    setFocusBox(null);
    setPickingFocusBox(false);
    setFocusAnchor(null);
    setActiveBranchId(null);
    setPlaySequence([]);
    setPlayStep(0);
    setActiveVariationId(null);
    const sgfHeader = extractSgfHeaderMeta(matchedSgf.parsed);
    const nextPlayers =
      playerTags.length > 0 ? playerTags : sgfHeader.playerTags;
    const nextEvent = gameEvent.trim() ? gameEvent : sgfHeader.gameEvent;
    const nextDate = gameDate.trim() ? gameDate : sgfHeader.gameDate;
    setPlayerTags(nextPlayers);
    setGameEvent(nextEvent);
    setGameDate(nextDate);
    syncFieldsToActiveDraft({
      title: nextTitle,
      boardSize: pos.boardSize,
      toPlay: nextToPlay,
      stones: copiedStones,
      sourceGame: matchedSgf.fileName,
      moveNumber: refStep,
      ...(nextPlayers.length > 0 ? { playerTags: nextPlayers } : {}),
      ...(nextEvent ? { gameEvent: nextEvent } : {}),
      ...(nextDate ? { gameDate: nextDate } : {}),
      clearAnalysis: true,
    });
    setStatusMessage(
      fmt(t.author.tagging.studio.copiedFromSgfMsg, { num: refStep })
    );
  }

  function handleCreateNewFromSgf() {
    if (!matchedSgf || refStep < 1) return;
    const preNode = matchedSgf.mainLine[refStep - 1];
    const moveNode = matchedSgf.mainLine[refStep];
    const pos = getNodePosition(matchedSgf.parsed.tree, preNode.id, {
      allowResumeAfterPasses: true,
    });

    const copiedStones: BoardStone[] = [];
    for (let y = 0; y < pos.boardSize; y += 1) {
      for (let x = 0; x < pos.boardSize; x += 1) {
        const c = pos.board[y][x];
        if (c) copiedStones.push({ x, y, color: c });
      }
    }
    const nextToPlay: StoneColor = moveNode?.move?.color ?? pos.toPlay;
    const newId = nextDraftId(drafts);
    const sgfHeader = extractSgfHeaderMeta(matchedSgf.parsed);
    const newDraft: AuthorDraftPuzzle = {
      id: newId,
      title: `${matchedSgf.fileName} · 第 ${refStep} 手`,
      boardSize: pos.boardSize,
      toPlay: nextToPlay,
      objective: t.author.defaultObjective,
      stones: copiedStones,
      sourceGame: matchedSgf.fileName,
      moveNumber: refStep,
      ...(sgfHeader.playerTags.length > 0
        ? { playerTags: sgfHeader.playerTags }
        : {}),
      ...(sgfHeader.gameEvent ? { gameEvent: sgfHeader.gameEvent } : {}),
      ...(sgfHeader.gameDate ? { gameDate: sgfHeader.gameDate } : {}),
      aiHighlight: [],
      topic: [],
      status: 'draft',
    };

    const nextDrafts = [...drafts, newDraft];
    setDrafts(nextDrafts);
    setLevelFilter('all');
    setStageFilter('all');
    setHighlightFilter('all');
    setStatusFilter('all');
    setUntaggedOnly(false);
    loadDraftIntoEditor(nextDrafts.length - 1, nextDrafts);
    setStatusMessage(
      fmt(t.author.tagging.studio.createdFromSgfMsg, {
        id: newId,
        num: refStep,
      })
    );
  }

  async function handleImportJson(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setValidationError(null);
    setStatusMessage(null);
    try {
      const rawText = (await file.text()).replace(/^\uFEFF/, '');
      const rawParsed: unknown = JSON.parse(rawText);
      let importedPuzzles: AuthorDraftPuzzle[];

      try {
        importedPuzzles = parsePuzzlePack(rawText).puzzles;
      } catch {
        importedPuzzles = importCandidatePack(rawParsed).puzzles;
      }

      const newCustom = new Set(customTopics);
      for (const puzzle of importedPuzzles) {
        for (const tag of puzzle.topic ?? []) {
          if (!isDefaultTopic(tag)) newCustom.add(tag);
        }
      }
      setCustomTopics(Array.from(newCustom));

      // Merge into existing drafts instead of wiping previously imported puzzles!
      const merged = [...drafts];
      const indexById = new Map(merged.map((d, idx) => [d.id, idx]));
      let addedCount = 0;
      let updatedCount = 0;
      let firstNewIndex = -1;

      for (const puzzle of importedPuzzles) {
        const existingIdx = indexById.get(puzzle.id);
        if (existingIdx !== undefined) {
          merged[existingIdx] = puzzle;
          updatedCount += 1;
          if (firstNewIndex === -1) firstNewIndex = existingIdx;
        } else {
          if (firstNewIndex === -1) firstNewIndex = merged.length;
          indexById.set(puzzle.id, merged.length);
          merged.push(puzzle);
          addedCount += 1;
        }
      }

      setDrafts(merged);
      setSourceFilter('all');
      setLevelFilter('all');
      setStageFilter('all');
      setHighlightFilter('all');
      setStatusFilter('all');
      setUntaggedOnly(false);
      setDockTab('review');
      setLeftBoardMode('play');
      if (merged.length > 0) {
        loadDraftIntoEditor(firstNewIndex >= 0 ? firstNewIndex : 0, merged);
      } else {
        startNewDraft([]);
      }
      setStatusMessage(
        fmt(t.author.tagging.importedMsg, {
          added: addedCount,
          updated: updatedCount,
          file: file.name,
        })
      );
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error ? err.message : 'Failed to import JSON file.'
      );
    }
  }

  async function handleImportSgfFiles(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    setValidationError(null);
    setStatusMessage(null);
    try {
      const nextLoaded: LoadedOriginalSgf[] = [];
      const toSyncCloud: OriginalGameEntry[] = [];

      const batchCategory = activeDraft?.sourceCategory ?? 'pro';
      for (const file of files) {
        const text = (await file.text()).replace(/^\uFEFF/, '');
        if (file.name.toLowerCase().endsWith('.json')) {
          const entries = parseOriginalGamesBundle(text, batchCategory);
          for (const entry of entries) {
            const parsed = parseSgf(entry.sgf);
            nextLoaded.push({
              key: `bundle-${entry.gameKey}`,
              fileName: entry.fileName,
              parsed,
              mainLine: extractMainLine(parsed),
            });
            toSyncCloud.push(entry);
          }
        } else {
          const parsed = parseSgf(text);
          nextLoaded.push({
            key: `${file.name}-${file.lastModified}`,
            fileName: file.name,
            parsed,
            mainLine: extractMainLine(parsed),
          });
          toSyncCloud.push({
            gameKey: toOriginalGameKey(file.name, text),
            fileName: file.name,
            sgf: text,
            category: batchCategory,
            boardSize: parsed.metadata.boardSize,
            blackName: parsed.metadata.blackName,
            whiteName: parsed.metadata.whiteName,
            result: parsed.metadata.result,
          });
        }
      }

      setLoadedSgfs((prev) => {
        const byName = new Map(
          prev.map((item) => [normalizeGameName(item.fileName), item])
        );
        for (const item of nextLoaded) {
          byName.set(normalizeGameName(item.fileName), item);
        }
        return Array.from(byName.values());
      });
      if (nextLoaded.length === 1) {
        const uploaded = nextLoaded[0];
        const matchesCurrent =
          Boolean(activeDraft?.sourceGame) &&
          normalizeGameName(activeDraft!.sourceGame!) ===
            normalizeGameName(uploaded.fileName);
        setManualSgfKey(matchesCurrent ? '' : uploaded.key);
      } else {
        setManualSgfKey('');
      }
      setDualBoard(true);

      // Persist original games to Firestore originalGames/{gameKey} so Lectures auto-load them!
      if (isConfigured && profile && toSyncCloud.length > 0) {
        try {
          await saveOriginalGamesBatch(toSyncCloud, profile.uid);
          setStatusMessage(
            fmt(t.author.tagging.studio.importSgfSyncedMsg, {
              count: nextLoaded.length,
            })
          );
        } catch {
          setStatusMessage(
            fmt(t.author.tagging.studio.sgfLoadedMsg, {
              count: nextLoaded.length,
            })
          );
        }
      } else {
        setStatusMessage(
          fmt(t.author.tagging.studio.sgfLoadedMsg, {
            count: nextLoaded.length,
          })
        );
      }
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error
          ? err.message
          : 'Failed to parse original games file.'
      );
    }
  }

  function handleExportForAi() {
    setValidationError(null);
    setStatusMessage(null);
    if (queuedDrafts.length === 0) {
      setValidationError(t.author.tagging.studio.exportForAiEmpty);
      return;
    }

    try {
      const json = exportDraftPack(queuedDrafts);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const now = new Date();
      const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      link.href = url;
      link.download = `task2_variations_${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setStatusMessage(
        fmt(t.author.tagging.studio.exportForAiDoneMsg, {
          count: queuedDrafts.length,
        })
      );
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error ? err.message : 'Failed to export JSON.'
      );
    }
  }

  function handleExportForJoseki() {
    setValidationError(null);
    setStatusMessage(null);
    if (queuedJosekiDrafts.length === 0) {
      setValidationError(t.author.tagging.studio.exportForJosekiEmpty);
      return;
    }

    try {
      const json = exportDraftPack(queuedJosekiDrafts);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const now = new Date();
      const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      link.href = url;
      link.download = `task3_joseki_${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setStatusMessage(
        fmt(t.author.tagging.studio.exportForJosekiDoneMsg, {
          count: queuedJosekiDrafts.length,
        })
      );
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error ? err.message : 'Failed to export JSON.'
      );
    }
  }

  // Global studio keyboard shortcuts (paused while typing in inputs)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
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

      if (e.key === 'ArrowLeft' && filteredEntries.length > 1) {
        e.preventDefault();
        const pos = filteredEntries.findIndex(
          (entry) => entry.idx === editingIndex
        );
        const prevPos = pos <= 0 ? filteredEntries.length - 1 : pos - 1;
        loadDraftIntoEditor(filteredEntries[prevPos].idx);
      } else if (e.key === 'ArrowRight' && filteredEntries.length > 1) {
        e.preventDefault();
        const pos = filteredEntries.findIndex(
          (entry) => entry.idx === editingIndex
        );
        const nextPos = pos < 0 ? 0 : (pos + 1) % filteredEntries.length;
        loadDraftIntoEditor(filteredEntries[nextPos].idx);
      } else if (e.key === '1') {
        handleSelectStage('布局');
      } else if (e.key === '2') {
        handleSelectStage('中盘');
      } else if (e.key === '3') {
        handleSelectStage('收官');
      } else if (e.key === '[' && matchedSgf) {
        e.preventDefault();
        setRefStep((s) => Math.max(0, s - 1));
      } else if (e.key === ']' && matchedSgf) {
        e.preventDefault();
        setRefStep((s) => Math.min(matchedSgf.mainLine.length - 1, s + 1));
      } else if (e.key === ',' && playSequence.length > 0) {
        e.preventDefault();
        setPlayStep((s) => Math.max(0, s - 1));
      } else if (e.key === '.' && playSequence.length > 0) {
        e.preventDefault();
        setPlayStep((s) => Math.min(playSequence.length, s + 1));
      } else if (
        e.key === 'Enter' &&
        dockTab === 'review' &&
        editingIndex !== null
      ) {
        e.preventDefault();
        handleApproveAndNext();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    filteredEntries,
    editingIndex,
    loadDraftIntoEditor,
    handleSelectStage,
    matchedSgf,
    playSequence.length,
    dockTab,
    handleApproveAndNext,
  ]);

  const objectivePresets = [
    t.author.tagging.studio.objectivePresets.bestNext,
    t.author.tagging.studio.objectivePresets.bLive,
    t.author.tagging.studio.objectivePresets.wLive,
    t.author.tagging.studio.objectivePresets.bKill,
    t.author.tagging.studio.objectivePresets.wKill,
    t.author.tagging.studio.objectivePresets.tesuji,
    t.author.tagging.studio.objectivePresets.joseki,
  ];

  // Accept puzzles sent from Problem Bank Tab 3 ("标注答案" -> "送入出题模式精修")
  useEffect(() => {
    if (!incomingDraft) return;
    setDrafts((prev) => {
      const existingIdx = prev.findIndex((d) => d.id === incomingDraft.id);
      const nextList =
        existingIdx >= 0
          ? prev.map((d, idx) => (idx === existingIdx ? incomingDraft : d))
          : [incomingDraft, ...prev];
      const targetIdx = existingIdx >= 0 ? existingIdx : 0;
      window.setTimeout(() => loadDraftIntoEditor(targetIdx, nextList), 0);
      return nextList;
    });
    onIncomingDraftConsumed?.();
  }, [incomingDraft, loadDraftIntoEditor, onIncomingDraftConsumed]);

  // Always show the live position (NEVER hide played moves when switching tools!)
  const leftDisplayedStones = playSnapshot.stones;
  const leftShowAnswerHints = playStep === 0 && authorChildBranchMarkers.length === 0;
  const leftActiveToPlay = playSnapshot.toPlay;

  const WrapperTag = embedded ? 'div' : 'main';

  return (
    <WrapperTag
      className={
        embedded
          ? 'space-y-3'
          : 'mx-auto max-w-[1440px] space-y-3 px-3 py-4 sm:px-5'
      }
    >
      {/* Compact Studio Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-base font-bold text-stone-900">
            {t.author.title}
          </h1>
          <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-medium text-stone-700">
            {fmt(t.author.tagging.studio.progressSummary, counts)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={jsonInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => void handleImportJson(e)}
            className="hidden"
          />
          <input
            ref={sgfInputRef}
            type="file"
            accept=".sgf,.json,application/json"
            multiple
            onChange={(e) => void handleImportSgfFiles(e)}
            className="hidden"
          />
          <input
            ref={puzzleSgfInputRef}
            type="file"
            accept=".sgf"
            multiple
            onChange={(e) => void handleImportPuzzleFromSgf(e)}
            className="hidden"
          />

          <button
            type="button"
            onClick={() => puzzleSgfInputRef.current?.click()}
            title={
              locale === 'zh'
                ? '导入 MultiGo / Sabaki SGF 直接生成可编辑习题（含棋子、先手与变化树标注）'
                : locale === 'de'
                  ? 'MultiGo / Sabaki SGF importieren (Steine, Zugrecht & Variantenbaum)'
                  : 'Import MultiGo / Sabaki SGF directly as an editable puzzle'
            }
            className="cursor-pointer rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-900 hover:bg-indigo-100"
          >
            📥{' '}
            {locale === 'zh'
              ? 'SGF建题'
              : locale === 'de'
                ? 'SGF-Aufgabe'
                : 'SGF Puzzle'}
          </button>

          <button
            type="button"
            onClick={() => jsonInputRef.current?.click()}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-800 hover:bg-stone-100"
          >
            {t.author.tagging.importJson}
          </button>

          <button
            type="button"
            onClick={() => sgfInputRef.current?.click()}
            className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold ${
              loadedSgfs.length > 0
                ? 'border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                : 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
            }`}
          >
            {loadedSgfs.length > 0
              ? fmt(t.author.tagging.studio.importSgfCount, {
                  count: loadedSgfs.length,
                })
              : t.author.tagging.studio.importSgf}
          </button>

          <button
            type="button"
            onClick={() => setDualBoard((prev) => !prev)}
            className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold ${
              dualBoard
                ? 'border-stone-900 bg-stone-900 text-white'
                : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
            }`}
          >
            {dualBoard
              ? t.author.tagging.studio.dualBoardOn
              : t.author.tagging.studio.dualBoardOff}
          </button>

          <button
            type="button"
            disabled={queuedDrafts.length === 0}
            onClick={handleExportForAi}
            className="cursor-pointer rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-40"
          >
            {fmt(t.author.tagging.studio.exportForAiBtn, {
              count: queuedDrafts.length,
            })}
          </button>
          <button
            type="button"
            disabled={queuedJosekiDrafts.length === 0}
            onClick={handleExportForJoseki}
            className="cursor-pointer rounded-lg bg-indigo-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-800 disabled:opacity-40"
          >
            {fmt(t.author.tagging.studio.exportForJosekiBtn, {
              count: queuedJosekiDrafts.length,
            })}
          </button>

          <Link
            to="/curriculum"
            className="rounded-lg border border-stone-300 bg-stone-50 px-3 py-1.5 text-xs font-semibold text-stone-800 hover:bg-stone-100"
          >
            {t.author.tagging.openPoolLink}
          </Link>
        </div>
      </header>

      {validationError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-900">
          <strong>{t.author.validationErrorLabel}</strong>{' '}
          <span className="font-mono">{validationError}</span>
        </div>
      )}

      {statusMessage && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-900">
          {statusMessage}
        </div>
      )}

      {/* 3-Column One-Screen Studio */}
      <div className="grid gap-4 xl:grid-cols-[248px_minmax(0,1fr)_330px]">
        {/* COLUMN 1: Compact Filter + Candidate Queue */}
        <aside className="flex flex-col rounded-xl border border-stone-200 bg-white p-3 shadow-xs xl:max-h-[calc(100vh-148px)]">
          <div className="flex items-center justify-between gap-2 pb-2">
            <span className="text-xs font-bold text-stone-800">
              {fmt(t.author.queueHeading, { count: drafts.length })}
            </span>
            <button
              type="button"
              onClick={() => startNewDraft()}
              className="cursor-pointer rounded-md bg-stone-900 px-2 py-1 text-[11px] font-semibold text-white hover:bg-stone-800"
            >
              {t.author.tagging.studio.newPuzzleBtn}
            </button>
          </div>

          <div className="space-y-1.5 border-y border-stone-100 py-2">
            <select
              aria-label={t.author.tagging.sourceCategoryLabel}
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
              className="w-full rounded border border-stone-300 bg-white px-1.5 py-1 text-[11px]"
            >
              <option value="all">{t.author.tagging.filterAllSources}</option>
              {PUZZLE_SOURCE_CATEGORIES.map((src) => (
                <option key={src} value={src}>
                  {sourceCategoryLabel(src)}
                </option>
              ))}
              <option value="unset">{t.author.tagging.filterNoSource}</option>
            </select>

            <select
              aria-label={t.author.tagging.levelLabel}
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as LevelFilter)}
              className="w-full rounded border border-stone-300 bg-white px-1.5 py-1 text-[11px]"
            >
              <option value="all">{t.author.tagging.filterAllLevels}</option>
              {PUZZLE_LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {levelLabel(lvl)}
                </option>
              ))}
              <option value="unset">{t.author.tagging.filterNoLevel}</option>
            </select>

            <div className="grid grid-cols-2 gap-1.5">
              <select
                aria-label={t.author.tagging.stageLabel}
                value={stageFilter}
                onChange={(e) => setStageFilter(e.target.value as StageFilter)}
                className="rounded border border-stone-300 bg-white px-1.5 py-1 text-[11px]"
              >
                <option value="all">{t.author.tagging.filterAllStages}</option>
                {PUZZLE_STAGES.map((s) => (
                  <option key={s} value={s}>
                    {stageLabel(s)}
                  </option>
                ))}
                <option value="unset">{t.author.tagging.filterNoStage}</option>
              </select>

              <select
                aria-label={t.author.tagging.aiHighlightLabel}
                value={highlightFilter}
                onChange={(e) =>
                  setHighlightFilter(e.target.value as HighlightFilter)
                }
                className="rounded border border-stone-300 bg-white px-1.5 py-1 text-[11px]"
              >
                <option value="all">
                  {t.author.tagging.filterAllHighlights}
                </option>
                {visibleHighlights.map((h) => (
                  <option key={h} value={h}>
                    {highlightLabel(h)}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1">
              <select
                aria-label="Status filter"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
                className="rounded border border-stone-300 bg-white px-1.5 py-1 text-[11px]"
              >
                <option value="all">
                  {t.author.tagging.studio.filterAllStatus}
                </option>
                <option value="draft">
                  {t.author.tagging.studio.filterDraft}
                </option>
                <option value="ready">
                  {t.author.tagging.studio.filterReady}
                </option>
              </select>

              <button
                type="button"
                aria-pressed={untaggedOnly}
                onClick={() => setUntaggedOnly((prev) => !prev)}
                className={`flex-1 cursor-pointer truncate rounded px-2 py-1 text-[11px] font-semibold ${
                  untaggedOnly
                    ? 'bg-amber-600 text-white'
                    : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                {fmt(t.author.tagging.filterUntaggedOnly, {
                  count: counts.untagged,
                })}
              </button>
            </div>

            {hasActiveFilters && (
              <div className="flex items-center justify-between text-[11px] text-stone-500">
                <span>
                  {fmt(t.author.tagging.matchingCount, {
                    shown: filteredEntries.length,
                    total: drafts.length,
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSourceFilter('all');
                    setLevelFilter('all');
                    setStageFilter('all');
                    setHighlightFilter('all');
                    setStatusFilter('all');
                    setUntaggedOnly(false);
                  }}
                  className="cursor-pointer font-semibold text-stone-700 hover:underline"
                >
                  {t.author.tagging.filterReset}
                </button>
              </div>
            )}
          </div>

          <div className="mt-2 flex-1 overflow-y-auto">
            {drafts.length === 0 ? (
              <p className="py-10 text-center text-xs text-stone-400">
                {t.author.emptyQueueTitle}
              </p>
            ) : filteredEntries.length === 0 ? (
              <p className="py-10 text-center text-xs text-stone-400">
                {t.author.tagging.noFilterMatches}
              </p>
            ) : (
              <ul className="space-y-1">
                {filteredEntries.map(({ item, idx }) => {
                  const isCurrent = editingIndex === idx;
                  const isReady = item.status === 'ready';
                  const topics = item.topic ?? [];
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => loadDraftIntoEditor(idx)}
                        className={`w-full cursor-pointer rounded-lg border p-2 text-left transition ${
                          isCurrent
                            ? 'border-amber-500 bg-amber-50/90 shadow-xs'
                            : 'border-transparent hover:border-stone-200 hover:bg-stone-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                isReady ? 'bg-emerald-500' : 'bg-stone-300'
                              }`}
                            />
                            <span className="truncate text-xs font-semibold text-stone-900">
                              {item.title || item.id}
                            </span>
                          </span>
                          {item.moveNumber !== undefined && (
                            <span className="shrink-0 font-mono text-[10px] text-stone-400">
                              #{item.moveNumber}
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {aiQueueSet.has(item.id) && (
                            <span className="rounded bg-amber-500 px-1 py-0.5 text-[10px] font-bold text-white">
                              ⚡ {t.author.tagging.studio.aiQueuedBadge}
                            </span>
                          )}
                          {josekiQueueSet.has(item.id) && (
                            <span className="rounded bg-indigo-600 px-1 py-0.5 text-[10px] font-bold text-white">
                              📐 {t.author.tagging.studio.josekiQueuedBadge}
                            </span>
                          )}
                          {item.sourceCategory && (
                            <span
                              className={`rounded px-1 py-0.5 text-[10px] font-semibold ${
                                item.sourceCategory === 'teacher'
                                  ? 'bg-teal-100 text-teal-900'
                                  : item.sourceCategory === 'pro'
                                    ? 'bg-purple-100 text-purple-900'
                                    : 'bg-sky-100 text-sky-900'
                              }`}
                            >
                              {sourceCategoryLabel(item.sourceCategory)}
                            </span>
                          )}
                          {getPuzzleLevels(item).map((lvl) => (
                            <span
                              key={lvl}
                              className="rounded bg-indigo-100 px-1 py-0.5 text-[10px] font-semibold text-indigo-900"
                            >
                              {levelLabel(lvl)}
                            </span>
                          ))}
                          {item.stage && (
                            <span className="rounded bg-stone-800 px-1 py-0.5 text-[10px] font-medium text-white">
                              {stageLabel(item.stage)}
                            </span>
                          )}
                          {(item.aiHighlight ?? []).map((h) => (
                            <span
                              key={h}
                              className={`rounded px-1 py-0.5 text-[10px] font-semibold ${
                                h === '妙手'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : h === '恶手'
                                    ? 'bg-rose-100 text-rose-800'
                                    : 'bg-amber-100 text-amber-900'
                              }`}
                            >
                              {highlightLabel(h)}
                            </span>
                          ))}
                          {topics.length > 0 ? (
                            topics.slice(0, 2).map((tag) => (
                              <span
                                key={tag}
                                className="rounded bg-amber-100/80 px-1 py-0.5 text-[10px] font-medium text-amber-900"
                              >
                                {topicLabel(tag)}
                              </span>
                            ))
                          ) : (
                            <span className="text-[10px] text-stone-400">
                              {t.author.tagging.untaggedBadge}
                            </span>
                          )}
                          {topics.length > 2 && (
                            <span className="text-[10px] text-stone-500">
                              +{topics.length - 2}
                            </span>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {drafts.length > 0 && (
            <div className="mt-2 flex items-center justify-between border-t border-stone-100 pt-2 text-[11px]">
              <span className="text-stone-400">
                {editingIndex !== null
                  ? `${editingIndex + 1} / ${drafts.length}`
                  : 'New'}
              </span>
              <button
                type="button"
                onClick={() => {
                  setDrafts([]);
                  setAiQueueIds([]);
                  setJosekiQueueIds([]);
                  setDirtyReadyIds([]);
                  startNewDraft([]);
                  setStatusMessage(t.author.clearedAllMsg);
                }}
                className="cursor-pointer font-semibold text-red-600 hover:underline"
              >
                {t.author.clearAll}
              </button>
            </div>
          )}
        </aside>

        {/* COLUMN 2: MultiGo Board Stage + Clean Right-Side Variation Tree */}
        <section className="space-y-3">
          <div
            className={`grid items-start gap-3 ${
              dualBoard
                ? 'md:grid-cols-2'
                : 'lg:grid-cols-[minmax(0,1fr)_310px]'
            }`}
          >
            {/* BOARD A: Puzzle + MultiGo Toolbar + Interactive Playback */}
            <div className="flex flex-col rounded-xl border border-stone-200 bg-white p-3 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5 pb-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-block h-3 w-3 rounded-full border ${
                      leftActiveToPlay === 'B'
                        ? 'border-stone-900 bg-stone-900'
                        : 'border-stone-400 bg-white'
                    }`}
                  />
                  <h2 className="text-xs font-bold text-stone-900">
                    {t.author.tagging.studio.puzzleBoardTitle}
                  </h2>
                  <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                    {boardSize}×{boardSize} ·{' '}
                    {leftActiveToPlay === 'B'
                      ? t.author.blackToPlayShort
                      : t.author.whiteToPlayShort}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setPickingFocusBox((prev) => !prev);
                      setFocusAnchor(null);
                    }}
                    className={`cursor-pointer rounded border px-2 py-0.5 text-[11px] font-semibold ${
                      pickingFocusBox
                        ? 'border-indigo-600 bg-indigo-600 text-white'
                        : focusBox
                          ? 'border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100'
                          : 'border-stone-300 text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {t.author.tagging.studio.focusBoxBtn}
                  </button>

                  {boardSize > 9 && (
                    <button
                      type="button"
                      onClick={() => setZoomLocal((prev) => !prev)}
                      className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                    >
                      {zoomLocal
                        ? t.author.tagging.studio.zoomFull
                        : t.author.tagging.studio.zoomLocal}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleExportCurrentPuzzleSgf}
                    title="导出当前习题与完整变化树为 MultiGo SGF 文件"
                    className="cursor-pointer rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-900 hover:bg-emerald-100"
                  >
                    📤 SGF
                  </button>
                </div>
              </div>

              {/* Ultra-compact MultiGo Icon Toolbar (●○ / ● / ○ / ⇄ / 🧽 / ✓ / ✕ / △□○✕A1 / ↩↺#) */}
              <div className="mb-2">
                <MultiGoToolbar
                  compact
                  activeTool={activeMultiGoTool}
                  onSelectTool={handleSelectMultiGoTool}
                  onToggleBlackWhite={handleTogglePuzzleBlackWhite}
                  toggleBlackWhiteTitle="黑白互换：一键翻转整题黑白棋子、先手及变化树颜色 / Toggle Black ↔ White"
                  showErase
                  showAnswerTools
                  showMarkers
                  markerCount={authorMarkers.length}
                  onClearMarkers={() => setAuthorMarkers([])}
                  canUndo={playStep > 0}
                  onUndo={() => {
                    setPlayStep((s) => Math.max(0, s - 1));
                    setPlayError(null);
                  }}
                  canReset={
                    playStep > 0 || stones.length > 0 || variationMoves.length > 0
                  }
                  onReset={() => {
                    if (playStep > 0) {
                      setPlayStep(0);
                      setPlayError(null);
                    } else {
                      setStones([]);
                      setRightMoves([]);
                      setWrongMoves([]);
                      setVariationMoves([]);
                      setActiveBranchId(null);
                      setPlaySequence([]);
                      setPlayStep(0);
                      setAuthorMarkers([]);
                      syncFieldsToActiveDraft({
                        stones: [],
                        rightMoves: [],
                        wrongMoves: [],
                        clearMoves: true,
                      });
                    }
                  }}
                  resetTitle={
                    playStep > 0
                      ? '回到第 0 手初始题面 / Back to Start'
                      : t.author.clearBoard
                  }
                  moveNumberMode={authorMoveNumberMode}
                  onChangeMoveNumberMode={setAuthorMoveNumberMode}
                />
              </div>

              {(pickingFocusBox || focusBox) && (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1 text-[11px] text-indigo-900">
                  <span className="font-medium">
                    {pickingFocusBox
                      ? focusAnchor
                        ? t.author.tagging.studio.focusBoxPicking2
                        : t.author.tagging.studio.focusBoxPicking1
                      : fmt(t.author.tagging.studio.focusBoxActiveLabel, {
                          from: toGtpCoord(focusBox!.minX, focusBox!.minY, boardSize),
                          to: toGtpCoord(focusBox!.maxX, focusBox!.maxY, boardSize),
                        })}
                  </span>
                  {focusBox && !pickingFocusBox && (
                    <button
                      type="button"
                      onClick={() => {
                        setFocusBox(null);
                        syncFieldsToActiveDraft({ clearFocusBox: true });
                      }}
                      className="cursor-pointer font-semibold text-indigo-700 hover:text-red-700"
                    >
                      {t.author.tagging.studio.focusBoxClear}
                    </button>
                  )}
                </div>
              )}

              {/* Black / White Winrate Bar (updates live per selected AI variation / blunder) */}
              {displayedWinrate && displayedWinrate.blackWinrate !== undefined ? (
                <div className="mb-2 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-semibold">
                    <span className="flex items-center gap-1 text-stone-900">
                      <span className="inline-block h-2.5 w-2.5 rounded-full bg-stone-900" />
                      {fmt(t.author.tagging.studio.winrateBlack, {
                        pct: displayedWinrate.blackWinrate.toFixed(1),
                      })}
                    </span>
                    <span className="flex items-center gap-1.5 font-mono text-[10px] text-stone-600">
                      {displayedWinrate.blackScoreLead !== undefined && (
                        <span>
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
                      {displayedWinrate.scoreDrop !== undefined &&
                        displayedWinrate.scoreDrop > 0 && (
                          <span className="rounded bg-rose-100 px-1 py-0.5 text-rose-800">
                            {fmt(t.author.tagging.studio.scoreDropLabel, {
                              pts: displayedWinrate.scoreDrop.toFixed(1),
                            })}
                          </span>
                        )}
                    </span>
                    <span className="flex items-center gap-1 text-stone-700">
                      {fmt(t.author.tagging.studio.winrateWhite, {
                        pct: (100 - displayedWinrate.blackWinrate).toFixed(1),
                      })}
                      <span className="inline-block h-2.5 w-2.5 rounded-full border border-stone-400 bg-white" />
                    </span>
                  </div>
                  <div className="mt-1 flex h-2 w-full overflow-hidden rounded-full border border-stone-300 bg-white">
                    <div
                      className="h-full bg-stone-900 transition-all duration-200"
                      style={{
                        width: `${Math.max(0, Math.min(100, displayedWinrate.blackWinrate))}%`,
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div className="mb-2 flex items-center justify-between rounded-lg border border-dashed border-stone-200 bg-stone-50/60 px-2.5 py-1 text-[10px] text-stone-400">
                  <span>{t.author.tagging.studio.noWinrateData}</span>
                  {displayedWinrate?.blackScoreLead !== undefined && (
                    <span className="font-mono text-stone-600">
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
                </div>
              )}

              {/* Quick AI Variation Chips (when KataGo variations exist in Play mode) */}
              {leftBoardMode === 'play' && availableVariations.length > 0 && (
                <div className="mb-2 flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={handleResetVariation}
                    className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-semibold ${
                      playStep === 0
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {t.author.tagging.studio.variationInitial}
                  </button>

                  {availableVariations.map((v) => {
                    const isSelected =
                      activeVariationId === v.id && playStep > 0;
                    return (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => handleSelectVariation(v)}
                        className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-semibold ${
                          isSelected
                            ? v.kind === 'wrong'
                              ? 'bg-rose-600 text-white'
                              : 'bg-emerald-600 text-white'
                            : v.kind === 'wrong'
                              ? 'border border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100'
                              : 'border border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                        }`}
                      >
                        {v.label}
                        {v.moves.length > 1 ? ` (${v.moves.length})` : ''}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="mx-auto w-full max-w-[540px]">
                <AuthorGoBoard
                  boardSize={boardSize}
                  stones={leftDisplayedStones}
                  rightMoves={leftShowAnswerHints ? rightPoints : []}
                  wrongMoves={leftShowAnswerHints ? wrongPoints : []}
                  branchMarkers={authorChildBranchMarkers}
                  annotations={authorMarkers}
                  moveNumbers={authorBoardMoveNumbers}
                  lastMove={playSnapshot.lastMove}
                  cropBounds={puzzleCropBounds}
                  focusBox={focusBox}
                  focusAnchor={focusAnchor}
                  interactive
                  activeTool={
                    pickingFocusBox
                      ? 'box'
                      : authorMarkerTool
                        ? 'play'
                        : leftBoardMode === 'play'
                          ? 'play'
                          : setupTool
                  }
                  playColor={
                    leftBoardMode === 'setup' &&
                    (setupTool === 'B' || setupTool === 'W')
                      ? setupTool
                      : playSnapshot.toPlay
                  }
                  onPointAction={handleBoardPointAction}
                  ariaLabel={t.author.tagging.studio.puzzleBoardTitle}
                />
              </div>

              {playError && (
                <p className="mt-1.5 text-center text-[11px] font-medium text-amber-800">
                  {playError}
                </p>
              )}

              {/* Always-Visible Playback Bar + 1-Click Direct Mark Right/Wrong + Set as Puzzle Start */}
              <div className="mt-2 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={playStep === 0}
                      onClick={() => {
                        setPlayStep(0);
                        setPlayError(null);
                      }}
                      className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 font-mono text-[11px] hover:bg-stone-100 disabled:opacity-40"
                    >
                      |&lt;
                    </button>
                    <button
                      type="button"
                      disabled={playStep === 0}
                      onClick={() => {
                        setPlayStep((s) => Math.max(0, s - 1));
                        setPlayError(null);
                      }}
                      className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono text-[11px] font-bold hover:bg-stone-100 disabled:opacity-40"
                    >
                      &lt;
                    </button>
                    <button
                      type="button"
                      disabled={playStep >= playSequence.length}
                      onClick={() => {
                        setPlayStep((s) =>
                          Math.min(playSequence.length, s + 1)
                        );
                        setPlayError(null);
                      }}
                      className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono text-[11px] font-bold hover:bg-stone-100 disabled:opacity-40"
                    >
                      &gt;
                    </button>
                    <button
                      type="button"
                      disabled={playStep >= playSequence.length}
                      onClick={() => {
                        setPlayStep(playSequence.length);
                        setPlayError(null);
                      }}
                      className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 font-mono text-[11px] hover:bg-stone-100 disabled:opacity-40"
                    >
                      &gt;|
                    </button>
                    <span className="ml-1 font-mono text-[11px] text-stone-600">
                      {fmt(t.author.tagging.studio.variationStepCounter, {
                        current: playStep,
                        total: playSequence.length,
                      })}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {activeTreePath.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            handleAnnotateTreePath(activeTreePath, 'correct')
                          }
                          className="cursor-pointer rounded-md bg-emerald-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-emerald-700"
                        >
                          ✓ 标此手正解
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleAnnotateTreePath(activeTreePath, 'wrong')
                          }
                          className="cursor-pointer rounded-md bg-rose-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-rose-700"
                        >
                          ✕ 标此手错解
                        </button>
                      </>
                    )}
                    {playStep > 0 && (
                      <button
                        type="button"
                        onClick={handleFreezeCurrentBoardAsSetup}
                        title="把当前盘面所有棋子锁定为第 0 手初始题面，方便继续出正解/错解分支"
                        className="cursor-pointer rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-950 hover:bg-amber-100"
                      >
                        📌 设为题面
                      </button>
                    )}
                  </div>
                </div>
                {activeVariation &&
                  activeVariation.kind !== 'custom' &&
                  activeVariation.moves.length < 5 && (
                    <p className="text-[10px] text-amber-700">
                      {fmt(t.author.tagging.studio.shortPvHint, {
                        count: activeVariation.moves.length,
                      })}
                    </p>
                  )}
              </div>
            </div>

            {/* RIGHT-SIDE MULTI-GO VISUAL VARIATION TREE (when single-board mode) */}
            {!dualBoard && (
              <div className="flex flex-col gap-2.5">
                <VariationTreeGraph
                  compact
                  roots={unifiedTreeRoots}
                  boardSize={boardSize}
                  activePath={activeTreePath}
                  onSelectPath={handleSelectTreePath}
                  onAnnotatePath={handleAnnotateTreePath}
                  onUpdateComment={handleUpdateTreeComment}
                  onDeletePath={handleDeleteTreePath}
                />

                {/* 1-Click Save & Grouped Annotate strip whenever teacher plays a new sequence */}
                {playStep > 0 && !isPlayedSequenceInTree && (
                  <div className="space-y-1.5 rounded-xl border border-amber-200 bg-amber-50/70 p-2.5 shadow-xs">
                    <div className="flex items-center justify-between gap-1 text-[10px]">
                      <span className="font-bold text-amber-950">
                        💾 保存新变化并打标（自动判正误）
                      </span>
                      <span className="truncate font-mono font-semibold text-amber-800">
                        {playSequence
                          .slice(0, playStep)
                          .map((m) => moveToGtp(m, boardSize))
                          .join('→')}
                      </span>
                    </div>
                    <input
                      type="text"
                      value={variationNote}
                      onChange={(e) => setVariationNote(e.target.value)}
                      placeholder={t.author.tagging.studio.treeNotePlaceholder}
                      className="w-full rounded border border-amber-200 bg-white px-2 py-1 text-[11px] text-stone-800 outline-none focus:border-amber-500"
                    />
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-[9px] font-bold text-emerald-700">
                          {locale === 'zh'
                            ? '✓ 正解组:'
                            : locale === 'de'
                              ? '✓ Richtig:'
                              : '✓ Correct:'}
                        </span>
                        {POSITIVE_ANNOTATIONS.map((ann) => (
                          <button
                            key={ann.id}
                            type="button"
                            onClick={() =>
                              handleSavePlayedVariation('right', ann.id)
                            }
                            className="cursor-pointer rounded border border-emerald-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-emerald-900 hover:bg-emerald-100"
                          >
                            {ann.symbol} {getAnnotationLabel(ann.id, locale)}
                          </button>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-[9px] font-bold text-rose-700">
                          {locale === 'zh'
                            ? '✕ 错解组:'
                            : locale === 'de'
                              ? '✕ Falsch:'
                              : '✕ Wrong:'}
                        </span>
                        {NEGATIVE_ANNOTATIONS.map((ann) => (
                          <button
                            key={ann.id}
                            type="button"
                            onClick={() =>
                              handleSavePlayedVariation('wrong', ann.id)
                            }
                            className="cursor-pointer rounded border border-rose-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-rose-900 hover:bg-rose-100"
                          >
                            {ann.symbol} {getAnnotationLabel(ann.id, locale)}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {treeFeedback && (
                  <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800">
                    ✓ {treeFeedback}
                  </p>
                )}

                {unifiedTreeRoots.length > 0 && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5">
                    <span className="text-[10px] font-semibold text-stone-600">
                      共 {variationBranches.length} 条分支 · 正误已自动联动
                    </span>
                    <button
                      type="button"
                      onClick={handleSyncAllTreeBranches}
                      className="cursor-pointer rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-emerald-700"
                    >
                      {t.author.tagging.studio.treeSyncAllBtn}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* BOARD B: Original Game Move-by-Move Playback (NO static 1-2-3-4 kifu clutter) */}
            {dualBoard && (
              <div className="flex flex-col rounded-xl border border-stone-200 bg-white p-3 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-1.5 pb-2">
                  <h2 className="text-xs font-bold text-stone-900">
                    {t.author.tagging.studio.originalBoardTitle}
                  </h2>

                  <div className="flex items-center gap-1.5">
                    {originalBoardView.boardSize > 9 && (
                      <button
                        type="button"
                        onClick={() => setRefZoomSync((prev) => !prev)}
                        className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                      >
                        {refZoomSync
                          ? t.author.tagging.studio.zoomFull
                          : t.author.tagging.studio.zoomLocal}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => sgfInputRef.current?.click()}
                      className="cursor-pointer rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                    >
                      + SGF
                    </button>
                  </div>
                </div>

                {/* Matched SGF selector */}
                <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                  {loadedSgfs.length > 0 ? (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="shrink-0 text-stone-500">
                        {t.author.tagging.studio.sgfSelectLabel}
                      </span>
                      <select
                        aria-label={t.author.tagging.studio.sgfSelectLabel}
                        value={matchedSgf?.key ?? ''}
                        onChange={(e) => setManualSgfKey(e.target.value)}
                        className="min-w-0 flex-1 truncate rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px]"
                      >
                        {!matchedSgf && (
                          <option value="">
                            {fmt(t.author.tagging.studio.sgfNotMatched, {
                              name: activeDraft?.sourceGame ?? '',
                            })}
                          </option>
                        )}
                        {loadedSgfs.map((s) => (
                          <option key={s.key} value={s.key}>
                            {s.fileName}
                            {s.parsed.metadata.blackName ||
                            s.parsed.metadata.whiteName
                              ? ` (● ${s.parsed.metadata.blackName || 'B'} vs ○ ${s.parsed.metadata.whiteName || 'W'})`
                              : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <span className="text-amber-800">
                      {wrongPoints.length > 0
                        ? t.author.tagging.studio.sgfPreviewFallback
                        : t.author.tagging.studio.sgfEmptyHint}
                    </span>
                  )}
                </div>

                <div className="mx-auto w-full max-w-[520px]">
                  <AuthorGoBoard
                    boardSize={originalBoardView.boardSize}
                    stones={originalBoardView.stones}
                    lastMove={originalBoardView.lastMove}
                    cropBounds={originalBoardView.cropBounds}
                    ariaLabel={t.author.tagging.studio.originalBoardTitle}
                  />
                </div>

                {/* Original Game Move-by-Move Stepper + Scrubber */}
                {originalBoardView.hasSgf ? (
                  <div className="mt-2 space-y-1.5">
                    <input
                      type="range"
                      min={0}
                      max={originalBoardView.maxStep}
                      value={originalBoardView.currentStep}
                      onChange={(e) => setRefStep(Number(e.target.value))}
                      aria-label={t.author.tagging.studio.originalBoardTitle}
                      className="h-1.5 w-full cursor-pointer accent-stone-900"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setRefStep(0)}
                          className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 font-mono text-[11px] hover:bg-stone-100"
                        >
                          |&lt;
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefStep((s) => Math.max(0, s - 5))}
                          className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 font-mono text-[11px] hover:bg-stone-100"
                        >
                          -5
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefStep((s) => Math.max(0, s - 1))}
                          className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono text-[11px] font-bold hover:bg-stone-100"
                        >
                          &lt;
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setRefStep((s) =>
                              Math.min(originalBoardView.maxStep, s + 1)
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono text-[11px] font-bold hover:bg-stone-100"
                        >
                          &gt;
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setRefStep((s) =>
                              Math.min(originalBoardView.maxStep, s + 5)
                            )
                          }
                          className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 font-mono text-[11px] hover:bg-stone-100"
                        >
                          +5
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefStep(originalBoardView.maxStep)}
                          className="cursor-pointer rounded border border-stone-300 px-1.5 py-0.5 font-mono text-[11px] hover:bg-stone-100"
                        >
                          &gt;|
                        </button>
                      </div>

                      <div className="flex items-center gap-1.5 text-[11px]">
                        {activeDraft?.moveNumber !== undefined && (
                          <button
                            type="button"
                            onClick={() =>
                              setRefStep(
                                Math.min(
                                  originalBoardView.maxStep,
                                  activeDraft.moveNumber!
                                )
                              )
                            }
                            className="cursor-pointer rounded bg-amber-100 px-2 py-0.5 font-semibold text-amber-900 hover:bg-amber-200"
                          >
                            {fmt(t.author.tagging.studio.sgfJumpToMove, {
                              num: activeDraft.moveNumber,
                            })}
                          </button>
                        )}
                        <span className="font-mono text-stone-600">
                          {fmt(t.author.tagging.studio.sgfStepCounter, {
                            current: originalBoardView.currentStep,
                            total: originalBoardView.maxStep,
                          })}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500">
                      <span className="truncate">
                        ● {matchedSgf?.parsed.metadata.blackName || 'B'} vs ○{' '}
                        {matchedSgf?.parsed.metadata.whiteName || 'W'}
                        {matchedSgf?.parsed.metadata.result
                          ? ` · ${matchedSgf.parsed.metadata.result}`
                          : ''}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={refStep < 1}
                          onClick={handleCreateNewFromSgf}
                          className="cursor-pointer shrink-0 rounded bg-emerald-600 px-2 py-0.5 font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
                        >
                          {fmt(t.author.tagging.studio.sgfNewFromMove, {
                            num: refStep,
                          })}
                        </button>
                        <button
                          type="button"
                          disabled={refStep < 1}
                          onClick={handleCopyPreMoveFromSgf}
                          className="cursor-pointer shrink-0 font-semibold text-amber-700 hover:underline disabled:opacity-40"
                        >
                          {t.author.tagging.studio.sgfUsePosition}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    {wrongPoints.length > 0 ? (
                      <div className="flex items-center gap-1 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setFallbackRefStep(0)}
                          className={`cursor-pointer rounded px-2 py-0.5 font-semibold ${
                            fallbackRefStep === 0
                              ? 'bg-stone-900 text-white'
                              : 'border border-stone-300 bg-white text-stone-700'
                          }`}
                        >
                          {t.author.tagging.studio.previewBeforeMove}
                        </button>
                        <button
                          type="button"
                          onClick={() => setFallbackRefStep(1)}
                          className={`cursor-pointer rounded px-2 py-0.5 font-semibold ${
                            fallbackRefStep === 1
                              ? 'bg-stone-900 text-white'
                              : 'border border-stone-300 bg-white text-stone-700'
                          }`}
                        >
                          {t.author.tagging.studio.previewAfterBlunder}
                        </button>
                      </div>
                    ) : (
                      <span />
                    )}
                    <button
                      type="button"
                      onClick={() => sgfInputRef.current?.click()}
                      className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                    >
                      {t.author.tagging.studio.importSgf}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* When Dual Board is ON, still show the clean visual VariationTreeGraph right below */}
          {dualBoard && (
            <div className="space-y-2">
              <VariationTreeGraph
                compact
                roots={unifiedTreeRoots}
                boardSize={boardSize}
                activePath={activeTreePath}
                onSelectPath={handleSelectTreePath}
                onAnnotatePath={handleAnnotateTreePath}
                onUpdateComment={handleUpdateTreeComment}
                onDeletePath={handleDeleteTreePath}
              />
              {playStep > 0 && !isPlayedSequenceInTree && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px]">
                  <span className="font-bold text-amber-950">💾 保存新变化:</span>
                  {POSITIVE_ANNOTATIONS.map((ann) => (
                    <button
                      key={ann.id}
                      type="button"
                      onClick={() => handleSavePlayedVariation('right', ann.id)}
                      className="cursor-pointer rounded border border-emerald-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-emerald-900 hover:bg-emerald-100"
                    >
                      {ann.symbol} {getAnnotationLabel(ann.id, locale)}
                    </button>
                  ))}
                  {NEGATIVE_ANNOTATIONS.map((ann) => (
                    <button
                      key={ann.id}
                      type="button"
                      onClick={() => handleSavePlayedVariation('wrong', ann.id)}
                      className="cursor-pointer rounded border border-rose-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-rose-900 hover:bg-rose-100"
                    >
                      {ann.symbol} {getAnnotationLabel(ann.id, locale)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Compact KataGo Candidate Metadata Strip */}
          {activeDraft?.sourceGame && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 bg-white px-4 py-2 text-xs text-stone-600 shadow-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-stone-900">
                  {t.author.tagging.sourceMetaLabel}:
                </span>
                <span className="font-mono text-stone-800">
                  {activeDraft.sourceGame}
                </span>
                {activeDraft.moveNumber !== undefined && (
                  <span className="rounded bg-stone-100 px-1.5 py-0.5 font-semibold text-stone-800">
                    {fmt(t.author.tagging.moveNumLabel, {
                      num: activeDraft.moveNumber,
                    })}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
                {activeDraft.winrateDrop !== undefined && (
                  <span>WR -{activeDraft.winrateDrop.toFixed(1)}%</span>
                )}
                {activeDraft.topGap !== undefined && (
                  <span>TopGap {activeDraft.topGap.toFixed(1)}%</span>
                )}
                {activeDraft.scoreLoss !== undefined && (
                  <span>Score -{activeDraft.scoreLoss.toFixed(1)}</span>
                )}
              </div>
            </div>
          )}
        </section>

        {/* COLUMN 3: Right Control Dock (Review & Tag / Edit Details) */}
        <section className="flex flex-col rounded-xl border border-stone-200 bg-white p-4 shadow-xs">
          <div className="grid grid-cols-2 rounded-lg bg-stone-100 p-1 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setDockTab('review')}
              className={`cursor-pointer rounded-md py-1.5 ${
                dockTab === 'review'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              {t.author.tagging.studio.tabReview}
            </button>
            <button
              type="button"
              onClick={() => setDockTab('edit')}
              className={`cursor-pointer rounded-md py-1.5 ${
                dockTab === 'edit'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              {t.author.tagging.studio.tabEdit}
            </button>
          </div>

          {dockTab === 'review' ? (
            <div className="mt-4 flex flex-1 flex-col space-y-4">
              <div className="flex items-start justify-between gap-2 border-b border-stone-100 pb-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-stone-900">
                    {title || id}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-stone-500">
                    {objective}
                  </p>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                    puzzleStatus === 'ready'
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-stone-100 text-stone-600'
                  }`}
                >
                  {puzzleStatus === 'ready'
                    ? t.author.tagging.studio.statusReadyBadge
                    : t.author.tagging.studio.statusDraftBadge}
                </span>
              </div>

              {/* 0. Game Source (Teacher / Pro / Student practical games) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-stone-800">
                    {t.author.tagging.sourceCategoryLabel}
                  </span>
                  {sourceCategory === undefined && (
                    <span className="text-[11px] text-stone-400">
                      {t.author.tagging.sourceCategoryUnset}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {PUZZLE_SOURCE_CATEGORIES.map((option) => {
                    const selected = sourceCategory === option;
                    const activeColor =
                      option === 'teacher'
                        ? 'bg-teal-700 text-white shadow-xs'
                        : option === 'pro'
                          ? 'bg-purple-700 text-white shadow-xs'
                          : 'bg-sky-700 text-white shadow-xs';
                    return (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleSelectSourceCategory(option)}
                        className={`cursor-pointer rounded-lg px-1.5 py-1.5 text-[11px] font-semibold transition ${
                          selected
                            ? activeColor
                            : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                        }`}
                      >
                        {sourceCategoryLabel(option)}
                      </button>
                    );
                  })}
                </div>

                {/* Pro Player Tags, Tournament/Event & Date (expanded for Pro Games or on toggle) */}
                {showGameMetaFields ||
                sourceCategory === 'pro' ||
                playerTags.length > 0 ||
                gameEvent.trim() ||
                gameDate.trim() ? (
                  <div className="mt-2 space-y-2 rounded-xl border border-purple-200/80 bg-purple-50/40 p-2.5">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[11px] font-bold text-purple-950">
                        👤 {t.author.tagging.playerTagsLabel}
                      </span>
                      {matchedSgf && (
                        <button
                          type="button"
                          onClick={handleAutoFillGameMetaFromSgf}
                          className="cursor-pointer rounded bg-purple-100 px-2 py-0.5 text-[10px] font-bold text-purple-900 hover:bg-purple-200"
                        >
                          {t.author.tagging.fillFromSgfBtn}
                        </button>
                      )}
                    </div>

                    {playerTags.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {playerTags.map((name) => (
                          <span
                            key={name}
                            className="inline-flex items-center gap-1 rounded-full bg-purple-700 px-2 py-0.5 text-[11px] font-semibold text-white"
                          >
                            <span>{name}</span>
                            <button
                              type="button"
                              onClick={() => handleRemovePlayerTag(name)}
                              className="cursor-pointer text-purple-200 hover:text-white"
                              aria-label={`Remove ${name}`}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={playerTagInput}
                        onChange={(e) => setPlayerTagInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddPlayerTags();
                          }
                        }}
                        placeholder={t.author.tagging.playerTagsPlaceholder}
                        className="min-w-0 flex-1 rounded-lg border border-purple-200 bg-white px-2 py-1 text-[11px] focus:border-purple-600 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={!playerTagInput.trim()}
                        onClick={() => handleAddPlayerTags()}
                        className="cursor-pointer rounded-lg bg-purple-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-purple-800 disabled:opacity-40"
                      >
                        {t.author.tagging.addCustomBtn}
                      </button>
                    </div>

                    {knownDraftPlayers.filter((n) => !playerTags.includes(n))
                      .length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {knownDraftPlayers
                          .filter((n) => !playerTags.includes(n))
                          .slice(0, 6)
                          .map((name) => (
                            <button
                              key={name}
                              type="button"
                              onClick={() => handleAddPlayerTags(name)}
                              className="cursor-pointer rounded-full border border-purple-200 bg-white px-2 py-0.5 text-[10px] font-medium text-purple-900 hover:bg-purple-100"
                            >
                              + {name}
                            </button>
                          ))}
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                      <div>
                        <label className="block text-[10px] font-semibold text-stone-600">
                          🏆 {t.author.tagging.gameEventLabel}
                        </label>
                        <input
                          type="text"
                          value={gameEvent}
                          onChange={(e) => {
                            const val = e.target.value;
                            setGameEvent(val);
                            if (val.trim()) {
                              syncFieldsToActiveDraft({ gameEvent: val });
                            } else {
                              syncFieldsToActiveDraft({ clearGameEvent: true });
                            }
                          }}
                          placeholder={t.author.tagging.gameEventPlaceholder}
                          className="mt-0.5 w-full rounded-lg border border-purple-200 bg-white px-2 py-1 text-[11px] focus:border-purple-600 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-semibold text-stone-600">
                          📅 {t.author.tagging.gameDateLabel}
                        </label>
                        <input
                          type="text"
                          value={gameDate}
                          onChange={(e) => {
                            const val = e.target.value;
                            setGameDate(val);
                            if (val.trim()) {
                              syncFieldsToActiveDraft({ gameDate: val });
                            } else {
                              syncFieldsToActiveDraft({ clearGameDate: true });
                            }
                          }}
                          placeholder={t.author.tagging.gameDatePlaceholder}
                          className="mt-0.5 w-full rounded-lg border border-purple-200 bg-white px-2 py-1 text-[11px] focus:border-purple-600 focus:outline-none"
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowGameMetaFields(true)}
                    className="mt-1 cursor-pointer text-[11px] font-medium text-purple-700 hover:underline"
                  >
                    {t.author.tagging.addGameInfoToggle}
                  </button>
                )}
              </div>

              {/* 1. Level Range (multi-select 6-tier Guojuan IGS taxonomy) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-stone-800">
                    1. {t.author.tagging.levelLabel}
                  </span>
                  <span className="text-[10px] text-stone-400">
                    {levels.length === 0
                      ? t.author.tagging.levelUnset
                      : `${levels.length} ✓`}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {PUZZLE_LEVELS.map((option) => {
                    const selected = levels.includes(option);
                    return (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleToggleLevel(option)}
                        className={`cursor-pointer rounded-lg px-2 py-1 text-[11px] font-semibold transition ${
                          selected
                            ? 'bg-indigo-700 text-white shadow-xs'
                            : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                        }`}
                      >
                        {levelLabel(option)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Stage */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-stone-800">
                    2. {t.author.tagging.stageLabel}
                  </span>
                  {stage === undefined && (
                    <span className="text-[11px] text-stone-400">
                      {t.author.tagging.stageUnset}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {PUZZLE_STAGES.map((option, i) => {
                    const selected = stage === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleSelectStage(option)}
                        className={`cursor-pointer rounded-lg py-1.5 text-xs font-semibold transition ${
                          selected
                            ? 'bg-stone-900 text-white shadow-xs'
                            : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                        }`}
                      >
                        {stageLabel(option)}{' '}
                        <span className="opacity-50">{i + 1}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 3. AI Highlight */}
              <div className="space-y-1.5">
                <span className="block text-xs font-bold text-stone-800">
                  3. {t.author.tagging.aiHighlightLabel}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {visibleHighlights.map((flag) => {
                    const active = aiHighlight.includes(flag);
                    const activeClass =
                      flag === '妙手'
                        ? 'border-emerald-600 bg-emerald-600 text-white'
                        : flag === '恶手'
                          ? 'border-rose-600 bg-rose-600 text-white'
                          : 'border-amber-600 bg-amber-600 text-white';
                    return (
                      <button
                        key={flag}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleToggleHighlight(flag)}
                        className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-semibold transition ${
                          active
                            ? activeClass
                            : 'border-stone-300 bg-white text-stone-600 hover:bg-stone-100'
                        }`}
                      >
                        {highlightLabel(flag)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 4. Topic */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-stone-800">
                    4. {t.author.tagging.topicLabel}
                  </span>
                  <span className="text-[10px] text-stone-400">
                    {t.author.tagging.topicHint}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {PUZZLE_TOPICS.map((tag) => {
                    const selected = topic.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        aria-pressed={selected}
                        title={tag}
                        onClick={() => handleToggleTopic(tag)}
                        className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                          selected
                            ? 'bg-amber-600 text-white shadow-xs'
                            : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                        }`}
                      >
                        {topicLabel(tag)}
                      </button>
                    );
                  })}

                  {customTopics.map((tag) => {
                    const selected = topic.includes(tag);
                    return (
                      <span
                        key={tag}
                        className={`inline-flex items-center overflow-hidden rounded-lg border text-xs font-semibold ${
                          selected
                            ? 'border-amber-600 bg-amber-600 text-white'
                            : 'border-amber-300 bg-amber-50 text-amber-900'
                        }`}
                      >
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() => handleToggleTopic(tag)}
                          className="cursor-pointer px-2 py-1"
                        >
                          {tag}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveCustomTopic(tag)}
                          title={t.author.tagging.removeCustomTitle}
                          aria-label={`${t.author.tagging.removeCustomTitle}: ${tag}`}
                          className={`cursor-pointer border-l px-1.5 py-1 text-[11px] ${
                            selected
                              ? 'border-amber-500 hover:bg-amber-700'
                              : 'border-amber-200 hover:bg-amber-100'
                          }`}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={customTopicInput}
                    onChange={(e) => setCustomTopicInput(e.target.value)}
                    onKeyDown={handleCustomTopicKeyDown}
                    placeholder={t.author.tagging.customTopicPlaceholder}
                    className="min-w-0 flex-1 rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomTopic}
                    disabled={!customTopicInput.trim()}
                    className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800 hover:bg-stone-100 disabled:opacity-40"
                  >
                    {t.author.tagging.addCustomBtn}
                  </button>
                </div>
              </div>

              {/* Optional Objective Presets + Custom Input */}
              <div className="space-y-1.5 border-t border-stone-100 pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-stone-500">
                    {t.author.tagging.studio.objectivePresetsLabel}
                  </span>
                  {objective.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        setObjective('');
                        syncFieldsToActiveDraft({ objective: '' });
                      }}
                      className="cursor-pointer text-[11px] font-medium text-stone-400 hover:text-stone-700"
                    >
                      {t.author.tagging.studio.objectiveClearBtn}
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1">
                  {objectivePresets.map((preset) => {
                    const active = objective === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          const next = active ? '' : preset;
                          setObjective(next);
                          syncFieldsToActiveDraft({ objective: next });
                        }}
                        className={`cursor-pointer rounded px-2 py-0.5 text-[11px] ${
                          active
                            ? 'bg-stone-900 font-semibold text-white'
                            : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
                        }`}
                      >
                        {preset}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="text"
                  value={objective}
                  onChange={(e) => {
                    setObjective(e.target.value);
                    syncFieldsToActiveDraft({ objective: e.target.value });
                  }}
                  placeholder={t.author.tagging.studio.objectiveCustomPlaceholder}
                  className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
                />
              </div>

              {/* AI Summary (if provided by KataGo miner) + Teaching Explanation */}
              {activeDraft?.aiSummary && (
                <div className="rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-2 text-[11px] text-stone-700">
                  <span className="font-semibold text-stone-900">
                    {t.author.tagging.studio.aiSummaryLabel}:{' '}
                  </span>
                  <span>{activeDraft.aiSummary}</span>
                </div>
              )}

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-stone-600">
                  {t.author.tagging.studio.explanationLabel}
                </label>
                <textarea
                  rows={2}
                  value={explanation}
                  onChange={(e) => {
                    setExplanation(e.target.value);
                    syncFieldsToActiveDraft({ explanation: e.target.value });
                  }}
                  placeholder={t.author.tagging.studio.explanationPlaceholder}
                  className="w-full resize-none rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
                />
              </div>

              {/* Decision Action Bar (pinned cleanly at bottom of Review panel) */}
              <div className="sticky bottom-0 mt-auto space-y-2 border-t border-stone-100 bg-white pt-3 pb-1">
                {editingIndex !== null && activeDraft ? (
                  <>
                    <div className="grid grid-cols-2 gap-1.5">
                      <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-2 py-2 text-[11px] font-semibold text-amber-950 hover:bg-amber-100/70">
                        <input
                          type="checkbox"
                          checked={aiQueueSet.has(activeDraft.id)}
                          onChange={() => toggleQueueForAi(activeDraft.id)}
                          className="h-3.5 w-3.5 shrink-0 rounded border-amber-400 accent-amber-600"
                        />
                        <span className="truncate">
                          {t.author.tagging.studio.queueForAiLabel}
                        </span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2 py-2 text-[11px] font-semibold text-indigo-950 hover:bg-indigo-100/70">
                        <input
                          type="checkbox"
                          checked={josekiQueueSet.has(activeDraft.id)}
                          onChange={() => toggleQueueForJoseki(activeDraft.id)}
                          className="h-3.5 w-3.5 shrink-0 rounded border-indigo-400 accent-indigo-600"
                        />
                        <span className="truncate">
                          {t.author.tagging.studio.queueForJosekiLabel}
                        </span>
                      </label>
                    </div>
                    {(() => {
                      const isReadyInPool =
                        isConfigured && Boolean(profile) && puzzleStatus === 'ready';
                      const isDirty = dirtyReadyIds.includes(activeDraft.id);
                      const isUpToDate = isReadyInPool && !isDirty;
                      return (
                        <button
                          type="button"
                          disabled={syncingPool || isUpToDate}
                          onClick={handleApproveAndNext}
                          className={`w-full rounded-lg py-2.5 text-xs font-bold shadow-xs transition ${
                            isUpToDate
                              ? 'cursor-default border border-emerald-200 bg-emerald-50 text-emerald-800'
                              : isReadyInPool && isDirty
                                ? 'cursor-pointer bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50'
                                : 'cursor-pointer bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50'
                          }`}
                        >
                          {isConfigured && profile
                            ? isUpToDate
                              ? t.author.tagging.alreadyInPoolBtn
                              : isReadyInPool
                                ? t.author.tagging.updatePoolBtn
                                : t.author.tagging.approveSavePoolBtn
                            : t.author.tagging.studio.approveNextBtn}
                        </button>
                      );
                    })()}
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={handleMarkDraft}
                        className="cursor-pointer rounded-lg border border-stone-300 bg-white py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                      >
                        {t.author.tagging.studio.markDraftBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteDraft(editingIndex)}
                        className="cursor-pointer rounded-lg border border-red-200 bg-white py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50"
                      >
                        {t.common.delete}
                      </button>
                    </div>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setDockTab('edit')}
                    className="w-full cursor-pointer rounded-lg bg-stone-900 py-2.5 text-xs font-semibold text-white hover:bg-stone-800"
                  >
                    {t.author.addDraftBtn}
                  </button>
                )}

                <p className="text-center text-[10px] text-stone-400">
                  {t.author.tagging.studio.shortcutHint}
                </p>
              </div>
            </div>
          ) : (
            /* Edit / Create New Puzzle Form */
            <form
              onSubmit={handleSaveDraft}
              className="mt-4 flex flex-1 flex-col space-y-3"
            >
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.author.puzzleIdLabel}
                </label>
                <input
                  type="text"
                  required
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  placeholder="orig-001"
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2.5 py-1.5 font-mono text-xs focus:border-stone-900 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.author.titleLabel}
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    syncFieldsToActiveDraft({ title: e.target.value });
                  }}
                  placeholder={t.author.titlePlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.author.objectiveLabel}
                </label>
                <input
                  type="text"
                  required
                  value={objective}
                  onChange={(e) => {
                    setObjective(e.target.value);
                    syncFieldsToActiveDraft({ objective: e.target.value });
                  }}
                  placeholder={t.author.objectivePlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
                />
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {objectivePresets.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        setObjective(preset);
                        syncFieldsToActiveDraft({ objective: preset });
                      }}
                      className="cursor-pointer rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-700 hover:bg-stone-200"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.author.boardSizeLabel}
                </label>
                <div className="mt-1 flex items-center gap-1">
                  {BOARD_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => handleBoardSizeChange(preset)}
                      className={`cursor-pointer rounded px-2 py-1 text-xs font-semibold ${
                        boardSize === preset
                          ? 'bg-stone-900 text-white'
                          : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      {preset}×{preset}
                    </button>
                  ))}
                  <input
                    type="number"
                    min={2}
                    max={19}
                    value={boardSize}
                    onChange={(e) =>
                      handleBoardSizeChange(Number(e.target.value) || 9)
                    }
                    aria-label={t.author.boardSizeLabel}
                    className="w-14 rounded border border-stone-300 px-2 py-1 text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.author.sideToPlayLabel}
                </label>
                <div className="mt-1 grid grid-cols-2 rounded-lg bg-stone-100 p-1 text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => {
                      setToPlay('B');
                      setPlaySequence([]);
                      setPlayStep(0);
                      syncFieldsToActiveDraft({ toPlay: 'B' });
                    }}
                    className={`cursor-pointer rounded-md py-1 ${
                      toPlay === 'B'
                        ? 'bg-stone-900 text-white'
                        : 'text-stone-600 hover:text-stone-900'
                    }`}
                  >
                    {t.author.blackToPlayOption}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setToPlay('W');
                      setPlaySequence([]);
                      setPlayStep(0);
                      syncFieldsToActiveDraft({ toPlay: 'W' });
                    }}
                    className={`cursor-pointer rounded-md py-1 ${
                      toPlay === 'W'
                        ? 'bg-white text-stone-900 shadow-xs'
                        : 'text-stone-600 hover:text-stone-900'
                    }`}
                  >
                    {t.author.whiteToPlayOption}
                  </button>
                </div>
              </div>

              <div className="mt-auto flex items-center justify-end gap-2 border-t border-stone-100 pt-3">
                <button
                  type="button"
                  onClick={() => startNewDraft()}
                  className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {t.author.resetForm}
                </button>
                <button
                  type="submit"
                  className="cursor-pointer rounded-lg bg-stone-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-stone-800"
                >
                  {editingIndex !== null
                    ? t.author.updateDraftBtn
                    : t.author.addDraftBtn}
                </button>
              </div>
            </form>
          )}
        </section>
      </div>
    </WrapperTag>
  );
}

export default AuthorPage;
