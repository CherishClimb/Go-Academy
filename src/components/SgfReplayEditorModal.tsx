import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardMoveNumber,
  type BoardPoint,
  type BoardStone,
} from './AuthorGoBoard';
import { LivePositionCheckBar } from './LivePositionCheckBar';
import { MultiGoToolbar } from './MultiGoToolbar';
import { WinrateChart } from './WinrateChart';
import { fmt, useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import { describePoolSaveError } from '../lib/poolPayload';
import {
  CURRICULUM_UNITS_CATALOG,
  getCurriculumUnitTitle,
  suggestCurriculumUnits,
} from '../lib/curriculumTagMap';
import type { BoardSize, GameMove } from '../lib/goEngine';
import { replayPositionWithCaptures } from '../lib/goScoring';
import {
  getPuzzleLevels,
  PUZZLE_LEVELS,
  PUZZLE_STAGES,
  PUZZLE_TOPICS,
  stageForMove,
} from '../lib/puzzleTags';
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
  getMergedGameAnalysis,
  hideReplayKeyMoment,
  parseGtpPoint,
  parsePvToGameMoves,
  restoreHiddenReplayMoments,
  saveGameAnalysis,
  updateGameMomentMeta,
  type GameAccuracyStats,
  type GameKeyMoment,
  type KeyMomentKind,
} from '../services/gameAnalysisService';
import type { LivePositionCheckResult } from '../services/positionCheckService';
import { savePuzzleToPool } from '../services/poolService';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum';
import type {
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
  PuzzleTopic,
} from '../types/puzzle';

interface MomentBranchOption {
  label: string;
  isPlayedMove?: boolean;
  x: number;
  y: number;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
}

interface ActiveBranchState {
  moment: GameKeyMoment;
  label: string;
  outcome: 'right' | 'wrong' | 'unknown';
  moves: GameMove[];
  step: number;
}

interface MomentTagDraft {
  includeInPool: boolean;
  levels: PuzzleLevel[];
  stage: PuzzleStage;
  topics: PuzzleTopic[];
  curriculumUnitIds: string[];
  objective: string;
  /** True once teacher explicitly changed tags on this moment (so bulk level copy won't overwrite it). */
  touched: boolean;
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

function extractMomentBranches(
  puzzle: AuthorDraftPuzzle,
  playedPoint: BoardPoint | null,
  momentKind: KeyMomentKind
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

function buildInitialDraftForMoment(
  m: GameKeyMoment,
  category: PuzzleSourceCategory,
  defaultObjective: string
): MomentTagDraft {
  const existingLevels = getPuzzleLevels(m.puzzle);
  const fallbackLevel: PuzzleLevel =
    category === 'pro' ? '1d-3d' : category === 'teacher' ? '8k-4k' : '15k-9k';
  const levels = existingLevels.length > 0 ? existingLevels : [fallbackLevel];
  const stage: PuzzleStage = m.puzzle.stage ?? stageForMove(m.moveNumber);
  const topics: PuzzleTopic[] =
    Array.isArray(m.puzzle.topic) && m.puzzle.topic.length > 0
      ? [...m.puzzle.topic]
      : [];
  const existingUnits =
    Array.isArray(m.puzzle.curriculumUnitIds) &&
    m.puzzle.curriculumUnitIds.length > 0
      ? [...m.puzzle.curriculumUnitIds]
      : suggestCurriculumUnits(levels, stage, topics)
          .slice(0, 1)
          .map((u) => u.id);

  return {
    includeInPool: true,
    levels,
    stage,
    topics,
    curriculumUnitIds: existingUnits,
    objective: m.puzzle.objective?.trim() || defaultObjective,
    touched: Boolean(m.savedPoolId),
  };
}

export interface SgfReplayEditorModalProps {
  analysisId: string;
  classId: string;
  title: string;
  sourceFileName: string;
  category: PuzzleSourceCategory;
  sgf: string;
  initialMoments: readonly GameKeyMoment[];
  initialHiddenMoves: readonly number[];
  blackWinrates?: readonly number[];
  blackScoreLeads?: readonly number[];
  gameStats?: GameAccuracyStats;
  moveBestPvs?: readonly string[];
  actorUid: string;
  /** Optional: focus right away on the first unsaved moment (when opened via "Tag to Pool"). */
  initialFocusTagging?: boolean;
  onChanged: (nextMoments: GameKeyMoment[], nextHidden: number[]) => void;
  onOpenInLiveClass?: () => void;
  onClose: () => void;
}

export function SgfReplayEditorModal({
  analysisId,
  classId,
  title,
  sourceFileName,
  category,
  sgf,
  initialMoments,
  initialHiddenMoves,
  blackWinrates,
  blackScoreLeads,
  gameStats,
  moveBestPvs,
  actorUid,
  initialFocusTagging = false,
  onChanged,
  onOpenInLiveClass,
  onClose,
}: SgfReplayEditorModalProps) {
  const { t, locale } = useI18n();
  const ls = t.classPage.liveStage;
  const ed = t.sgfLibrary.editor;
  const qt = t.sgfLibrary.quickTag;
  const defaultObjective = t.author.tagging.studio.objectivePresets.bestNext;

  const parsedGame = useMemo(() => {
    try {
      return extractMainLineMoves(sgf);
    } catch {
      return {
        boardSize: 19,
        handicap: 0,
        komi: 7.5,
        ruleset: 'chinese' as const,
        moves: [] as GameMove[],
      };
    }
  }, [sgf]);

  const [moments, setMoments] = useState<GameKeyMoment[]>(() => [
    ...initialMoments,
  ]);
  const [hiddenMoves, setHiddenMoves] = useState<number[]>(() => [
    ...initialHiddenMoves,
  ]);

  const firstFocusMove = useMemo(() => {
    if (initialFocusTagging) {
      const unsaved = initialMoments.find((m) => !m.savedPoolId);
      if (unsaved) return unsaved.moveNumber;
    }
    return initialMoments[0]?.moveNumber ?? 0;
  }, [initialMoments, initialFocusTagging]);

  const [moveIndex, setMoveIndex] = useState<number>(firstFocusMove);
  const [refMoveIndex, setRefMoveIndex] = useState<number>(firstFocusMove);
  const [showRefBoard, setShowRefBoard] = useState<boolean>(true);
  const [localZoom, setLocalZoom] = useState<boolean>(false);
  const [showAllUnits, setShowAllUnits] = useState<boolean>(false);

  const [activeBranch, setActiveBranch] = useState<ActiveBranchState | null>(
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
  const isProOrTeacher = category === 'pro' || category === 'teacher';

  const [draftsByMove, setDraftsByMove] = useState<
    Record<number, MomentTagDraft>
  >(() => {
    const map: Record<number, MomentTagDraft> = {};
    for (const m of initialMoments) {
      map[m.moveNumber] = buildInitialDraftForMoment(
        m,
        category,
        defaultObjective
      );
    }
    return map;
  });

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Sync any freshly added moments into draftsByMove without overwriting existing edits
  useEffect(() => {
    setDraftsByMove((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const m of moments) {
        if (!next[m.moveNumber]) {
          next[m.moveNumber] = buildInitialDraftForMoment(
            m,
            category,
            defaultObjective
          );
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [moments, category, defaultObjective]);

  // Refresh merged moments (explicit + pool-linked) on open
  useEffect(() => {
    let cancelled = false;
    getMergedGameAnalysis(analysisId, sourceFileName)
      .then((fresh) => {
        if (cancelled) return;
        setMoments(fresh);
        if (fresh.length > 0 && moveIndex === 0) {
          const target = initialFocusTagging
            ? fresh.find((m) => !m.savedPoolId)?.moveNumber ??
              fresh[0].moveNumber
            : fresh[0].moveNumber;
          setMoveIndex(target);
          setRefMoveIndex(target);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [analysisId, sourceFileName]);

  const currentMoment = useMemo(
    () => moments.find((m) => m.moveNumber === moveIndex) ?? null,
    [moments, moveIndex]
  );

  const currentMomentIdx = useMemo(
    () => moments.findIndex((m) => m.moveNumber === moveIndex),
    [moments, moveIndex]
  );

  const currentDraft: MomentTagDraft | null = currentMoment
    ? draftsByMove[currentMoment.moveNumber] ??
      buildInitialDraftForMoment(currentMoment, category, defaultObjective)
    : null;

  const playedPointAtCurrentMove = useMemo<BoardPoint | null>(() => {
    if (moveIndex < 1) return null;
    const mv = parsedGame.moves[moveIndex - 1];
    if (!mv || mv.type !== 'play') return null;
    return { x: mv.x, y: mv.y };
  }, [parsedGame.moves, moveIndex]);

  const currentBranches = useMemo<MomentBranchOption[]>(() => {
    const target = activeBranch?.moment ?? currentMoment;
    if (!target) return [];
    const mv = parsedGame.moves[target.moveNumber - 1];
    const playedPt =
      mv && mv.type === 'play' ? { x: mv.x, y: mv.y } : playedPointAtCurrentMove;
    return extractMomentBranches(target.puzzle, playedPt, target.kind);
  }, [activeBranch, currentMoment, parsedGame.moves, playedPointAtCurrentMove]);

  // Left Board: Main Game OR Active Variation Branch
  const baseBoard = useMemo(() => {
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
      parsedGame.boardSize as BoardSize,
      parsedGame.moves.slice(0, moveIndex),
      parsedGame.handicap
    );
    const stones: BoardStone[] = [];
    for (let y = 0; y < parsedGame.boardSize; y += 1) {
      for (let x = 0; x < parsedGame.boardSize; x += 1) {
        const c = pos.board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }
    const lastMv = moveIndex > 0 ? parsedGame.moves[moveIndex - 1] : null;
    const lastMove =
      lastMv && lastMv.type === 'play' ? { x: lastMv.x, y: lastMv.y } : null;
    const toPlay: StoneColor =
      lastMv?.color === 'B'
        ? 'W'
        : lastMv?.color === 'W'
          ? 'B'
          : parsedGame.handicap >= 2
            ? 'W'
            : 'B';
    return {
      boardSize: parsedGame.boardSize,
      stones,
      lastMove,
      toPlay,
    };
  }, [customBranch, activeBranch, parsedGame, moveIndex]);

  const renderedBoard = useMemo(() => {
    if (trialMoves.length === 0) {
      return { stones: baseBoard.stones, lastMove: baseBoard.lastMove };
    }
    return computeBoardWithTrialMoves(
      baseBoard.boardSize,
      baseBoard.stones,
      trialMoves
    );
  }, [baseBoard, trialMoves]);

  const studyBoardMoveNumbers = useMemo<BoardMoveNumber[]>(() => {
    if (moveNumberMode === 'none') return [];
    const seq: readonly GameMove[] = customBranch
      ? customBranch.moves.slice(0, customBranch.step)
      : activeBranch
        ? activeBranch.moves.slice(0, activeBranch.step)
        : parsedGame.moves.slice(0, moveIndex);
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
    for (const st of renderedBoard.stones) {
      const n = numMap.get(`${st.x},${st.y}`);
      if (n !== undefined && n >= minNum) out.push({ x: st.x, y: st.y, num: n });
    }
    return out;
  }, [moveNumberMode, customBranch, activeBranch, parsedGame.moves, moveIndex, trialMoves, renderedBoard.stones]);

  // Center Board: Original Real-Game Reference Position (independent stepper!)
  const refBoard = useMemo(() => {
    const clamped = Math.max(0, Math.min(parsedGame.moves.length, refMoveIndex));
    const pos = replayPositionWithCaptures(
      parsedGame.boardSize as BoardSize,
      parsedGame.moves.slice(0, clamped),
      parsedGame.handicap
    );
    const stones: BoardStone[] = [];
    for (let y = 0; y < parsedGame.boardSize; y += 1) {
      for (let x = 0; x < parsedGame.boardSize; x += 1) {
        const c = pos.board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }
    const lastMv = clamped > 0 ? parsedGame.moves[clamped - 1] : null;
    const lastMove =
      lastMv && lastMv.type === 'play' ? { x: lastMv.x, y: lastMv.y } : null;
    return {
      boardSize: parsedGame.boardSize,
      stones,
      lastMove,
      moveNum: clamped,
    };
  }, [parsedGame, refMoveIndex]);

  // Optional Local Zoom crop around current moment's stones + candidate moves
  const refBoardMoveNumbers = useMemo<BoardMoveNumber[]>(() => {
    if (moveNumberMode === 'none') return [];
    const clamped = Math.max(0, Math.min(parsedGame.moves.length, refMoveIndex));
    if (clamped === 0) return [];
    const minNum = moveNumberMode === 'last10' ? Math.max(1, clamped - 9) : 1;
    const numMap = new Map<string, number>();
    parsedGame.moves.slice(0, clamped).forEach((mv, idx) => {
      if (mv.type === 'play') numMap.set(`${mv.x},${mv.y}`, idx + 1);
    });
    const out: BoardMoveNumber[] = [];
    for (const st of refBoard.stones) {
      const n = numMap.get(`${st.x},${st.y}`);
      if (n !== undefined && n >= minNum) out.push({ x: st.x, y: st.y, num: n });
    }
    return out;
  }, [moveNumberMode, parsedGame.moves, refMoveIndex, refBoard.stones]);

  const activeCropBounds = useMemo(() => {
    if (!localZoom || baseBoard.boardSize <= 9 || !currentMoment) return null;
    const pts: BoardPoint[] = [];
    for (const b of currentBranches) pts.push({ x: b.x, y: b.y });
    if (playedPointAtCurrentMove) pts.push(playedPointAtCurrentMove);
    if (pts.length === 0) return null;
    return computeCropBounds(baseBoard.boardSize, pts, 4);
  }, [localZoom, baseBoard.boardSize, currentMoment, currentBranches, playedPointAtCurrentMove]);

  const effectivePlayColor = useMemo<StoneColor>(() => {
    if (stoneMode === 'B' || stoneMode === 'W') return stoneMode;
    if (trialMoves.length > 0) {
      return trialMoves[trialMoves.length - 1].color === 'B' ? 'W' : 'B';
    }
    return baseBoard.toPlay;
  }, [stoneMode, trialMoves, baseBoard.toPlay]);

  const boardBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (activeBranch || customBranch) return [];
    if (liveCheckResult && liveCheckResult.bestMoves.length > 0) {
      return liveCheckResult.bestMoves.slice(0, 3).map((mv, idx) => ({
        x: mv.x,
        y: mv.y,
        label: String.fromCharCode(65 + idx),
        outcome: 'right' as const,
      }));
    }
    if (!currentMoment) return [];
    const out: BoardBranchMarker[] = [];
    for (const b of currentBranches) {
      out.push({
        x: b.x,
        y: b.y,
        label: b.isPlayedMove ? '' : b.label,
        outcome: b.outcome,
      });
    }
    return out;
  }, [activeBranch, customBranch, liveCheckResult, currentMoment, currentBranches]);

  const nextMovePass1Pv = useMemo(() => {
    if (!isProOrTeacher || activeBranch || customBranch || trialMoves.length > 0) {
      return null;
    }
    const pvStr = moveBestPvs?.[moveIndex];
    if (!pvStr) return null;
    const moves = parsePvToGameMoves(pvStr, baseBoard.toPlay, baseBoard.boardSize);
    if (moves.length === 0) return null;
    const gtp = pvStr.split(',')[0]?.trim() || '';
    return { gtp, point: parseGtpPoint(gtp, baseBoard.boardSize), moves };
  }, [
    isProOrTeacher,
    activeBranch,
    customBranch,
    trialMoves.length,
    moveBestPvs,
    moveIndex,
    baseBoard.toPlay,
    baseBoard.boardSize,
  ]);

  const editorOwnershipGrid = useMemo(() => {
    if (!isProOrTeacher || !showHeatmap) return null;
    const encoded =
      liveCheckResult?.ownershipMap ??
      currentMoment?.puzzle.ownershipMap ??
      null;
    return decodeOwnershipMap(encoded, baseBoard.boardSize);
  }, [
    isProOrTeacher,
    showHeatmap,
    liveCheckResult?.ownershipMap,
    currentMoment?.puzzle.ownershipMap,
    baseBoard.boardSize,
  ]);

  const hasEditorHeatmap =
    isProOrTeacher &&
    Boolean(liveCheckResult?.ownershipMap || currentMoment?.puzzle.ownershipMap);

  const editorCheckMoves = useMemo<GameMove[] | undefined>(() => {
    if (activeBranch || customBranch) return undefined;
    const base = parsedGame.moves.slice(0, moveIndex);
    const extra: GameMove[] = trialMoves.map((tm) => ({
      type: 'play',
      color: tm.color,
      x: tm.x,
      y: tm.y,
    }));
    return [...base, ...extra];
  }, [activeBranch, customBranch, parsedGame.moves, moveIndex, trialMoves]);

  const enterLiveEditorBranch = useCallback(
    (mv: { gtp: string; pv: string[] }, label: string) => {
      const anchor = liveCheckAnchor ?? {
        boardSize: baseBoard.boardSize,
        stones: renderedBoard.stones,
        toPlay: effectivePlayColor,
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
    },
    [liveCheckAnchor, baseBoard.boardSize, renderedBoard.stones, effectivePlayColor]
  );

  const enterEditorPass1Branch = useCallback(() => {
    if (!nextMovePass1Pv) return;
    setActiveBranch(null);
    setTrialMoves([]);
    setCustomBranch({
      label: `一选 ${nextMovePass1Pv.gtp}`,
      gtp: nextMovePass1Pv.gtp,
      boardSize: baseBoard.boardSize,
      baseStones: baseBoard.stones,
      baseToPlay: baseBoard.toPlay,
      moves: nextMovePass1Pv.moves,
      step: Math.min(1, nextMovePass1Pv.moves.length),
    });
    playStoneClick();
  }, [nextMovePass1Pv, baseBoard]);

  const stepMainLine = useCallback(
    (nextIdx: number, syncRef = false) => {
      const clamped = Math.max(0, Math.min(parsedGame.moves.length, nextIdx));
      setActiveBranch(null);
      setCustomBranch(null);
      setLiveCheckResult(null);
      setLiveCheckAnchor(null);
      setTrialMoves([]);
      setMoveIndex(clamped);
      if (syncRef) {
        setRefMoveIndex(clamped);
      }
    },
    [parsedGame.moves.length]
  );

  // Keyboard ← / → stepping across mainline, key-moment branch, and AI live branch
  useEffect(() => {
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
        stepMainLine(moveIndex + delta);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [customBranch, activeBranch, moveIndex, stepMainLine]);

  const selectMomentMove = useCallback(
    (moveNum: number) => {
      stepMainLine(moveNum, true);
      setNotice(null);
    },
    [stepMainLine]
  );

  const enterBranch = useCallback(
    (moment: GameKeyMoment, branch: MomentBranchOption) => {
      setCustomBranch(null);
      setLiveCheckResult(null);
      setLiveCheckAnchor(null);
      setTrialMoves([]);
      setActiveBranch({
        moment,
        label: branch.label,
        outcome: branch.outcome,
        moves: branch.moves,
        step: Math.min(1, branch.moves.length),
      });
      playStoneClick();
    },
    []
  );

  const stepBranch = useCallback((nextStep: number) => {
    setTrialMoves([]);
    setLiveCheckResult(null);
    setLiveCheckAnchor(null);
    setActiveBranch((prev) => {
      if (!prev) return null;
      const clamped = Math.max(0, Math.min(prev.moves.length, nextStep));
      return { ...prev, step: clamped };
    });
  }, []);

  const handlePointClick = useCallback(
    (x: number, y: number, button: 'left' | 'right') => {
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
          enterLiveEditorBranch(mv, `${letter} (${mv.gtp})`);
          return;
        }
      }
      if (!activeBranch && !customBranch && currentMoment) {
        const hit = currentBranches.find(
          (b) => b.x === x && b.y === y && Boolean(b.label)
        );
        if (hit) {
          enterBranch(currentMoment, hit);
          return;
        }
      }
      if (
        showMoveHint &&
        !currentMoment &&
        nextMovePass1Pv?.point &&
        nextMovePass1Pv.point.x === x &&
        nextMovePass1Pv.point.y === y
      ) {
        enterEditorPass1Branch();
        return;
      }
      if (renderedBoard.stones.some((s) => s.x === x && s.y === y)) {
        return;
      }
      setLiveCheckResult(null);
      setLiveCheckAnchor(null);
      const placedCanonicalColor: StoneColor =
        colorsInverted && (stoneMode === 'B' || stoneMode === 'W')
          ? effectivePlayColor === 'B'
            ? 'W'
            : 'B'
          : effectivePlayColor;
      setTrialMoves((prev) => [
        ...prev,
        {
          x,
          y,
          color: placedCanonicalColor,
          byUid: actorUid,
          byName: 'Teacher',
        },
      ]);
      playStoneClick();
    },
    [
      activeBranch,
      customBranch,
      liveCheckResult,
      enterLiveEditorBranch,
      currentMoment,
      currentBranches,
      enterBranch,
      showMoveHint,
      nextMovePass1Pv,
      enterEditorPass1Branch,
      renderedBoard.stones,
      colorsInverted,
      stoneMode,
      effectivePlayColor,
      actorUid,
    ]
  );

  // Keyboard navigation (← / → steps active/custom branch or main line; Esc exits branch first)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Escape') {
        if (customBranch) {
          setCustomBranch(null);
          setTrialMoves([]);
          setLiveCheckResult(null);
        } else if (activeBranch) {
          setActiveBranch(null);
          setTrialMoves([]);
          setLiveCheckResult(null);
        } else {
          onClose();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (customBranch) {
          setCustomBranch((b) => (b ? { ...b, step: Math.max(0, b.step - 1) } : null));
        } else if (activeBranch) {
          stepBranch(activeBranch.step - 1);
        } else {
          stepMainLine(moveIndex - 1);
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (customBranch) {
          setCustomBranch((b) =>
            b ? { ...b, step: Math.min(b.moves.length, b.step + 1) } : null
          );
        } else if (activeBranch) {
          stepBranch(activeBranch.step + 1);
        } else {
          stepMainLine(moveIndex + 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeBranch, customBranch, moveIndex, onClose, stepBranch, stepMainLine]);

  // Per-moment tag updater
  const patchCurrentDraft = (
    updater: (prev: MomentTagDraft) => MomentTagDraft
  ) => {
    if (!currentMoment) return;
    const moveNum = currentMoment.moveNumber;
    setDraftsByMove((prev) => {
      const base =
        prev[moveNum] ??
        buildInitialDraftForMoment(currentMoment, category, defaultObjective);
      return {
        ...prev,
        [moveNum]: updater(base),
      };
    });
  };

  const handleToggleDraftLevel = (lvl: PuzzleLevel) => {
    patchCurrentDraft((d) => {
      const nextLevels = d.levels.includes(lvl)
        ? d.levels.length > 1
          ? d.levels.filter((x) => x !== lvl)
          : d.levels
        : [...d.levels, lvl];
      const suggested = suggestCurriculumUnits(nextLevels, d.stage, d.topics);
      const validIds = new Set(suggested.map((u) => u.id));
      const kept = d.curriculumUnitIds.filter((id) => validIds.has(id));
      const nextUnits =
        kept.length > 0
          ? kept
          : suggested.slice(0, 1).map((u) => u.id);
      return {
        ...d,
        levels: nextLevels,
        curriculumUnitIds: nextUnits,
        touched: true,
      };
    });
  };

  const handleSetDraftStage = (nextStage: PuzzleStage) => {
    patchCurrentDraft((d) => {
      const suggested = suggestCurriculumUnits(d.levels, nextStage, d.topics);
      const nextUnits =
        d.curriculumUnitIds.length > 0
          ? d.curriculumUnitIds
          : suggested.slice(0, 1).map((u) => u.id);
      return {
        ...d,
        stage: nextStage,
        curriculumUnitIds: nextUnits,
        touched: true,
      };
    });
  };

  const handleToggleDraftTopic = (top: PuzzleTopic) => {
    patchCurrentDraft((d) => {
      const nextTopics = d.topics.includes(top)
        ? d.topics.filter((x) => x !== top)
        : [...d.topics, top];
      const suggested = suggestCurriculumUnits(d.levels, d.stage, nextTopics);
      const nextUnits =
        d.curriculumUnitIds.length > 0
          ? d.curriculumUnitIds
          : suggested.slice(0, 1).map((u) => u.id);
      return {
        ...d,
        topics: nextTopics,
        curriculumUnitIds: nextUnits,
        touched: true,
      };
    });
  };

  const handleToggleDraftUnit = (unitId: string) => {
    patchCurrentDraft((d) => {
      const exists = d.curriculumUnitIds.includes(unitId);
      return {
        ...d,
        curriculumUnitIds: exists
          ? d.curriculumUnitIds.filter((id) => id !== unitId)
          : [...d.curriculumUnitIds, unitId],
        touched: true,
      };
    });
  };

  const handleCopyLevelsToUntouched = () => {
    if (!currentDraft) return;
    setDraftsByMove((prev) => {
      const next = { ...prev };
      for (const m of moments) {
        const existing =
          next[m.moveNumber] ??
          buildInitialDraftForMoment(m, category, defaultObjective);
        if (!existing.touched) {
          const suggested = suggestCurriculumUnits(
            currentDraft.levels,
            existing.stage,
            existing.topics
          );
          next[m.moveNumber] = {
            ...existing,
            levels: [...currentDraft.levels],
            curriculumUnitIds: suggested.slice(0, 1).map((u) => u.id),
          };
        }
      }
      return next;
    });
    setNotice(ed.copiedLevelsNotice);
  };

  // Capture current real-game move from the Reference Board as a new teacher key moment!
  const handleCaptureFromRefBoard = async () => {
    if (refMoveIndex < 1 || refMoveIndex > parsedGame.moves.length) return;
    const existing = moments.find((m) => m.moveNumber === refMoveIndex);
    if (existing) {
      selectMomentMove(refMoveIndex);
      return;
    }
    const mv = parsedGame.moves[refMoveIndex - 1];
    if (!mv || mv.type !== 'play') return;

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const posBefore = replayPositionWithCaptures(
        parsedGame.boardSize as BoardSize,
        parsedGame.moves.slice(0, refMoveIndex - 1),
        parsedGame.handicap
      );
      const stonesBefore: BoardStone[] = [];
      for (let y = 0; y < parsedGame.boardSize; y += 1) {
        for (let x = 0; x < parsedGame.boardSize; x += 1) {
          const c = posBefore.board[y][x];
          if (c) stonesBefore.push({ x, y, color: c });
        }
      }
      const slug = analysisId.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 24);
      const newMoment: GameKeyMoment = {
        moveNumber: refMoveIndex,
        kind: 'brilliant',
        savedPoolId: null,
        puzzle: {
          id: `manual_${slug}_m${refMoveIndex}`,
          kind: 'puzzle',
          title: `第 ${refMoveIndex} 手 · 老师精选`,
          objective: defaultObjective,
          boardSize: parsedGame.boardSize,
          toPlay: mv.color,
          stones: stonesBefore,
          rightMoves: [{ x: mv.x, y: mv.y }],
          wrongMoves: [],
          moveNumber: refMoveIndex,
          sourceGame: sourceFileName || title,
          sourceCategory: category,
          stage: stageForMove(refMoveIndex),
          topic: [],
          aiHighlight: ['妙手'],
          status: 'ready',
        },
      };
      const nextMoments = [...moments, newMoment].sort(
        (a, b) => a.moveNumber - b.moveNumber
      );
      const nextHidden = hiddenMoves.filter((n) => n !== refMoveIndex);
      await saveGameAnalysis({
        gameId: analysisId,
        classId,
        moments: nextMoments,
        hiddenMoveNumbers: nextHidden,
        actorUid,
      });
      setMoments(nextMoments);
      setHiddenMoves(nextHidden);
      onChanged(nextMoments, nextHidden);
      selectMomentMove(refMoveIndex);
      setNotice(fmt(ed.capturedMoveNotice, { num: refMoveIndex }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Hide a single key moment from THIS game's replay ONLY (NEVER touches problemPool!)
  const handleHideMoment = async (moveNumber: number) => {
    setBusy(true);
    setError(null);
    try {
      const nextHidden = await hideReplayKeyMoment({
        gameId: analysisId,
        classId,
        moments,
        hiddenMoveNumbers: hiddenMoves,
        moveNumber,
        actorUid,
      });
      const remaining = moments.filter((m) => m.moveNumber !== moveNumber);
      setHiddenMoves(nextHidden);
      setMoments(remaining);
      if (activeBranch?.moment.moveNumber === moveNumber) {
        setActiveBranch(null);
      }
      if (moveIndex === moveNumber) {
        const fallback = remaining[0]?.moveNumber ?? 0;
        setMoveIndex(fallback);
        setRefMoveIndex(fallback);
      }
      onChanged(remaining, nextHidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreHidden = async () => {
    setBusy(true);
    setError(null);
    try {
      await restoreHiddenReplayMoments({
        gameId: analysisId,
        classId,
        moments,
        actorUid,
      });
      const fresh = await getMergedGameAnalysis(analysisId, sourceFileName);
      setHiddenMoves([]);
      setMoments(fresh);
      onChanged(fresh, []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleKind = async (moveNumber: number) => {
    const target = moments.find((m) => m.moveNumber === moveNumber);
    if (!target) return;
    const nextKind: KeyMomentKind =
      target.kind === 'brilliant' ? 'mistake' : 'brilliant';
    setBusy(true);
    setError(null);
    try {
      const updated = await updateGameMomentMeta({
        gameId: analysisId,
        classId,
        moments,
        moveNumber,
        patch: { kind: nextKind },
        actorUid,
      });
      setMoments(updated);
      onChanged(updated, hiddenMoves);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Save a list of moments (single moment OR all checked moments) to problemPool with each moment's OWN tags!
  const saveMomentsToPool = async (
    targetList: readonly GameKeyMoment[],
    advanceNext = false
  ) => {
    if (targetList.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const slug = analysisId.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 24);
      const savedByMove = new Map<
        number,
        { poolId: string; draft: MomentTagDraft }
      >();

      for (const m of targetList) {
        const draft =
          draftsByMove[m.moveNumber] ??
          buildInitialDraftForMoment(m, category, defaultObjective);
        const kindLabel =
          m.kind === 'brilliant'
            ? ls.replay.brilliantLabel
            : ls.replay.mistakeLabel;
        const docPayload: AuthorDraftPuzzle = {
          ...m.puzzle,
          id: m.savedPoolId || `${category}_${slug}_m${m.moveNumber}`,
          title:
            m.puzzle.title?.trim() ||
            fmt(ls.replay.bannerTitle, { num: m.moveNumber, kind: kindLabel }),
          objective: draft.objective.trim() || defaultObjective,
          sourceGame: sourceFileName || m.puzzle.sourceGame,
          moveNumber: m.moveNumber,
          sourceCategory: category,
          level: draft.levels[0] ?? '15k-9k',
          levels: [...draft.levels],
          stage: draft.stage,
          topic: [...draft.topics],
          curriculumUnitIds:
            draft.curriculumUnitIds.length > 0
              ? [...draft.curriculumUnitIds]
              : undefined,
          aiHighlight: [m.kind === 'brilliant' ? '妙手' : '恶手'],
          status: 'ready',
        };
        const poolId = await savePuzzleToPool(docPayload, actorUid);
        savedByMove.set(m.moveNumber, { poolId, draft });
      }

      const updatedMoments = moments.map((m) => {
        const saved = savedByMove.get(m.moveNumber);
        if (!saved) return m;
        return {
          ...m,
          savedPoolId: saved.poolId,
          puzzle: {
            ...m.puzzle,
            objective: saved.draft.objective.trim() || defaultObjective,
            level: saved.draft.levels[0] ?? '15k-9k',
            levels: [...saved.draft.levels],
            stage: saved.draft.stage,
            topic: [...saved.draft.topics],
            curriculumUnitIds:
              saved.draft.curriculumUnitIds.length > 0
                ? [...saved.draft.curriculumUnitIds]
                : undefined,
            sourceCategory: category,
          },
        };
      });

      await saveGameAnalysis({
        gameId: analysisId,
        classId,
        moments: updatedMoments,
        hiddenMoveNumbers: hiddenMoves,
        actorUid,
      });

      setMoments(updatedMoments);
      onChanged(updatedMoments, hiddenMoves);
      setNotice(fmt(qt.savedNotice, { count: targetList.length }));

      if (advanceNext && currentMomentIdx >= 0 && currentMomentIdx < updatedMoments.length - 1) {
        const nextM = updatedMoments[currentMomentIdx + 1];
        if (nextM) selectMomentMove(nextM.moveNumber);
      }
    } catch (err) {
      setError(describePoolSaveError(err, locale));
    } finally {
      setBusy(false);
    }
  };

  const checkedMoments = useMemo(
    () =>
      moments.filter((m) => {
        const d = draftsByMove[m.moveNumber];
        return d ? d.includeInPool : true;
      }),
    [moments, draftsByMove]
  );

  const recommendedUnits = useMemo(() => {
    if (!currentDraft) return [];
    return suggestCurriculumUnits(
      currentDraft.levels,
      currentDraft.stage,
      currentDraft.topics
    );
  }, [currentDraft]);

  const displayedUnits = useMemo(() => {
    if (showAllUnits) return [...CURRICULUM_UNITS_CATALOG];
    const map = new Map(recommendedUnits.map((u) => [u.id, u]));
    // Always keep any explicitly checked unit visible even if filters changed
    for (const uid of currentDraft?.curriculumUnitIds ?? []) {
      const found = CURRICULUM_UNITS_CATALOG.find((u) => u.id === uid);
      if (found) map.set(found.id, found);
    }
    return Array.from(map.values());
  }, [showAllUnits, recommendedUnits, currentDraft?.curriculumUnitIds]);

  const poolLink = `/problem-bank?tab=pool&q=${encodeURIComponent(
    sourceFileName || title
  )}`;

  const refDelta = currentMoment ? refMoveIndex - currentMoment.moveNumber : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/70 p-2"
      onClick={onClose}
    >
      <div
        className="flex h-[96vh] w-[98vw] max-w-[1720px] flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Compact Top Bar: Game Title + Key Moments Switcher Strip + Controls */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-stone-50/80 px-4 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="max-w-[260px] truncate text-sm font-extrabold text-stone-900">
              🔍 {title}
            </h2>

            {/* Key Moments Quick Switcher right in the top bar (saves vertical space for bigger boards!) */}
            {moments.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {moments.map((m) => {
                  const active = moveIndex === m.moveNumber;
                  const draft = draftsByMove[m.moveNumber];
                  const kindShort =
                    m.kind === 'brilliant'
                      ? ls.replay.brilliantLabel
                      : ls.replay.mistakeLabel;
                  return (
                    <button
                      key={m.moveNumber}
                      type="button"
                      onClick={() => selectMomentMove(m.moveNumber)}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                        active
                          ? 'bg-stone-900 text-white shadow-2xs'
                          : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      <span
                        className={`inline-block h-2 w-2 rounded-full ${
                          m.kind === 'brilliant'
                            ? 'bg-emerald-500'
                            : 'bg-rose-500'
                        }`}
                      />
                      <span>#{m.moveNumber}</span>
                      <span className="hidden sm:inline opacity-80">
                        {kindShort}
                      </span>
                      {m.savedPoolId ? (
                        <span
                          className={
                            active ? 'text-emerald-300' : 'text-emerald-600'
                          }
                        >
                          ✓
                        </span>
                      ) : draft?.touched ? (
                        <span
                          className={
                            active ? 'text-amber-300' : 'text-amber-500'
                          }
                        >
                          ●
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}

            {hiddenMoves.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRestoreHidden()}
                className="cursor-pointer rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-900 hover:bg-amber-100"
              >
                ↩ {fmt(ed.hiddenShortBadge, { count: hiddenMoves.length })} ·{' '}
                {ed.restoreHiddenBtn}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowRefBoard((v) => !v)}
              className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                showRefBoard
                  ? 'border border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100'
                  : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
              }`}
            >
              📖 {showRefBoard ? ed.hideRefBoardBtn : ed.showRefBoardBtn}
            </button>
            {onOpenInLiveClass && (
              <button
                type="button"
                onClick={onOpenInLiveClass}
                className="cursor-pointer rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-bold text-white hover:bg-amber-700"
              >
                🎓 {t.sgfLibrary.reviewInClassBtn}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
            >
              {t.common.close}
            </button>
          </div>
        </div>

        {(error || notice) && (
          <div className="shrink-0">
            {error && (
              <div className="border-b border-rose-200 bg-rose-50 px-4 py-1.5 text-xs font-medium text-rose-800">
                ⚠ {error}
              </div>
            )}
            {notice && (
              <div className="flex items-center justify-between border-b border-emerald-200 bg-emerald-50 px-4 py-1.5 text-xs font-semibold text-emerald-900">
                <span>✓ {notice}</span>
                <div className="flex items-center gap-3">
                  <Link
                    to={poolLink}
                    onClick={onClose}
                    className="font-bold text-emerald-800 underline"
                  >
                    {qt.openFullPoolBtn} →
                  </Link>
                  <button
                    type="button"
                    onClick={() => setNotice(null)}
                    className="cursor-pointer text-emerald-700"
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Main 3-Column Widescreen Body (Fits ENTIRE screen cleanly with LARGE unclipped boards!) */}
        <div
          className={`grid min-h-0 flex-1 gap-2.5 overflow-y-auto p-2.5 lg:overflow-hidden ${
            showRefBoard
              ? 'grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_315px] xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_345px]'
              : 'grid-cols-1 lg:grid-cols-[minmax(0,1fr)_350px]'
          }`}
        >
          {/* COLUMN 1 (LEFT): Key Moment Variations Study Board */}
          <div className="flex min-h-0 flex-col justify-between gap-1.5 rounded-xl border border-stone-200 bg-white p-2.5">
            {/* Viewport-Fitted BIG Square Board (NEVER clipped!) */}
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <div className="mx-auto w-full max-w-[min(100%,calc(96vh-205px))]">
                <AuthorGoBoard
                  boardSize={baseBoard.boardSize}
                  stones={
                    colorsInverted
                      ? renderedBoard.stones.map((s) => ({
                          ...s,
                          color: s.color === 'B' ? 'W' : 'B',
                        }))
                      : renderedBoard.stones
                  }
                  lastMove={renderedBoard.lastMove}
                  moveNumbers={studyBoardMoveNumbers}
                  cropBounds={activeCropBounds}
                  branchMarkers={customBranch ? [] : boardBranchMarkers}
                  ownershipMap={
                    colorsInverted && editorOwnershipGrid
                      ? editorOwnershipGrid.map((row) => row.map((v) => -v))
                      : editorOwnershipGrid
                  }
                  bestHintPoint={
                    showMoveHint &&
                    !currentMoment &&
                    !(liveCheckResult && liveCheckResult.bestMoves.length > 0)
                      ? nextMovePass1Pv?.point ?? null
                      : null
                  }
                  interactive
                  activeTool="play"
                  playColor={
                    colorsInverted && stoneMode === 'auto'
                      ? effectivePlayColor === 'B'
                        ? 'W'
                        : 'B'
                      : effectivePlayColor
                  }
                  onPointAction={handlePointClick}
                  ariaLabel={title}
                />
              </div>
            </div>

            {/* Compact Variation / Stepper Bar — directly BELOW the board! */}
            <div
              className={`shrink-0 rounded-lg border px-2.5 py-1.5 ${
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
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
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
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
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
                    className="min-w-[70px] flex-1 accent-sky-600"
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
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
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
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ▶|
                  </button>
                  <span className="font-mono text-[11px] font-semibold text-stone-700">
                    {customBranch.step}/{customBranch.moves.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setCustomBranch(null);
                      setTrialMoves([]);
                    }}
                    className="ml-auto cursor-pointer rounded-md bg-stone-900 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-stone-800"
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
                        : activeBranch.outcome === 'wrong'
                          ? 'bg-rose-600'
                          : 'bg-stone-700'
                    }`}
                  >
                    {fmt(ls.replay.variationChipLabel, {
                      label: activeBranch.label,
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={() => stepBranch(0)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    |◀
                  </button>
                  <button
                    type="button"
                    onClick={() => stepBranch(activeBranch.step - 1)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ◀
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={activeBranch.moves.length}
                    value={activeBranch.step}
                    onChange={(e) => stepBranch(Number(e.target.value))}
                    className="min-w-[70px] flex-1 accent-emerald-600"
                  />
                  <button
                    type="button"
                    onClick={() => stepBranch(activeBranch.step + 1)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    onClick={() => stepBranch(activeBranch.moves.length)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ▶|
                  </button>
                  <span className="font-mono text-[11px] font-semibold text-stone-600">
                    {activeBranch.step}/{activeBranch.moves.length}
                  </span>
                  <div className="flex items-center gap-1">
                    {currentBranches
                      .filter((b) => Boolean(b.label))
                      .map((b) => (
                        <button
                          key={b.label}
                          type="button"
                          onClick={() => enterBranch(activeBranch.moment, b)}
                          className={`cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                            activeBranch.label === b.label
                              ? b.outcome === 'right'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-rose-600 text-white'
                              : b.outcome === 'right'
                                ? 'border border-emerald-300 bg-emerald-50 text-emerald-900'
                                : 'border border-rose-300 bg-rose-50 text-rose-900'
                          }`}
                        >
                          {b.label}
                        </button>
                      ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveBranch(null);
                      setTrialMoves([]);
                    }}
                    className="ml-auto cursor-pointer rounded-md bg-stone-900 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-stone-800"
                  >
                    ↩ {ls.replay.returnToMainShort}
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-stone-900 px-1.5 py-0.5 text-[10px] font-bold text-white">
                    {ed.variationBoardBadge}
                  </span>
                  <button
                    type="button"
                    onClick={() => stepMainLine(0)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    |◀
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex - 5)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    -5
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex - 1)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ◀
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={parsedGame.moves.length}
                    value={moveIndex}
                    onChange={(e) => stepMainLine(Number(e.target.value))}
                    className="min-w-[70px] flex-1 accent-stone-900"
                  />
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex + 1)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(moveIndex + 5)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    +5
                  </button>
                  <button
                    type="button"
                    onClick={() => stepMainLine(parsedGame.moves.length)}
                    className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                  >
                    ▶|
                  </button>
                  <span className="font-mono text-[11px] font-semibold text-stone-600">
                    #{moveIndex}/{parsedGame.moves.length}
                  </span>
                </div>
              )}
            </div>

            {/* Compact MultiGo Free-Play Toolbar (●○ / ● / ○ / ⇄ / ↩ / ↺ / #手数) */}
            <div className="shrink-0 pt-0.5">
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
                  <>
                    {currentMoment && baseBoard.boardSize > 9 && (
                      <button
                        type="button"
                        onClick={() => setLocalZoom((z) => !z)}
                        className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                          localZoom
                            ? 'bg-indigo-600 text-white'
                            : 'border border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                        }`}
                      >
                        {localZoom ? ls.fullBoardBtn : ls.localZoomBtn}
                      </button>
                    )}
                    {hasEditorHeatmap && (
                      <button
                        type="button"
                        onClick={() => setShowHeatmap((v) => !v)}
                        className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-bold ${
                          showHeatmap
                            ? 'bg-indigo-600 text-white'
                            : 'border border-indigo-200 bg-indigo-50 text-indigo-900 hover:bg-indigo-100'
                        }`}
                      >
                        🗺️ {showHeatmap ? '关热力图' : '厚薄图'}
                      </button>
                    )}
                    {isProOrTeacher && nextMovePass1Pv && !activeBranch && !customBranch && (
                      <>
                        <button
                          type="button"
                          onClick={() => setShowMoveHint((v) => !v)}
                          className={`cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${
                            showMoveHint
                              ? 'bg-sky-600 text-white'
                              : 'border border-sky-200 bg-white text-sky-800'
                          }`}
                        >
                          ★ {nextMovePass1Pv.gtp}
                        </button>
                        <button
                          type="button"
                          onClick={enterEditorPass1Branch}
                          className="cursor-pointer rounded-md bg-emerald-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-emerald-700"
                        >
                          ▶ 摆{nextMovePass1Pv.moves.length}步
                        </button>
                      </>
                    )}
                  </>
                }
              />
              {currentMoment &&
                !activeBranch &&
                currentBranches.some((b) => Boolean(b.label)) && (
                  <p className="mt-1 text-[10px] font-semibold text-emerald-700">
                    {ls.replay.clickBoardMarkerHint}
                  </p>
                )}
            </div>
          </div>

          {/* COLUMN 2 (CENTER, default ON): Original Real-Game Comparison Board */}
          {showRefBoard && (
            <div className="flex min-h-0 flex-col justify-between gap-1.5 rounded-xl border border-amber-200/80 bg-amber-50/30 p-2.5">
              {/* Matched-Size BIG Square Reference Board */}
              <div className="flex min-h-0 flex-1 items-center justify-center">
                <div className="mx-auto w-full max-w-[min(100%,calc(96vh-205px))]">
                  <AuthorGoBoard
                    boardSize={refBoard.boardSize}
                    stones={
                      colorsInverted
                        ? refBoard.stones.map((s) => ({
                            ...s,
                            color: s.color === 'B' ? 'W' : 'B',
                          }))
                        : refBoard.stones
                    }
                    lastMove={refBoard.lastMove}
                    moveNumbers={refBoardMoveNumbers}
                    interactive={false}
                    ariaLabel={`${title} Reference`}
                  />
                </div>
              </div>

              {/* Compact Reference Stepper Bar — directly BELOW reference board! */}
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-lg border border-amber-200 bg-white px-2.5 py-1.5">
                <span className="rounded bg-amber-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                  📖 {ed.refBoardBadge}
                </span>
                <button
                  type="button"
                  onClick={() => setRefMoveIndex(0)}
                  className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                >
                  |◀
                </button>
                <button
                  type="button"
                  onClick={() => setRefMoveIndex((n) => Math.max(0, n - 5))}
                  className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                >
                  -5
                </button>
                <button
                  type="button"
                  onClick={() => setRefMoveIndex((n) => Math.max(0, n - 1))}
                  className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                >
                  ◀
                </button>
                <input
                  type="range"
                  min={0}
                  max={parsedGame.moves.length}
                  value={refMoveIndex}
                  onChange={(e) => setRefMoveIndex(Number(e.target.value))}
                  className="min-w-[60px] flex-1 accent-amber-600"
                />
                <button
                  type="button"
                  onClick={() =>
                    setRefMoveIndex((n) =>
                      Math.min(parsedGame.moves.length, n + 1)
                    )
                  }
                  className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                >
                  ▶
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setRefMoveIndex((n) =>
                      Math.min(parsedGame.moves.length, n + 5)
                    )
                  }
                  className="cursor-pointer rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold hover:bg-stone-100"
                >
                  +5
                </button>
                <span className="font-mono text-[11px] font-semibold text-amber-900">
                  #{refBoard.moveNum}/{parsedGame.moves.length}
                </span>
              </div>

              {/* Reference Board Context & Capture Action */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-amber-200/60 pt-1.5">
                <span className="text-[11px] font-medium text-amber-950/80">
                  {currentMoment
                    ? refDelta === 0
                      ? fmt(ed.refSyncedHint, { num: currentMoment.moveNumber })
                      : fmt(ed.refOffsetHint, {
                          num: refBoard.moveNum,
                          delta:
                            refDelta > 0 ? `+${refDelta}` : String(refDelta),
                        })
                    : ed.refBrowseHint}
                </span>
                <div className="flex items-center gap-1.5">
                  {currentMoment && refDelta !== 0 && (
                    <button
                      type="button"
                      onClick={() => setRefMoveIndex(currentMoment.moveNumber)}
                      className="cursor-pointer rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-50"
                    >
                      🎯 {ed.syncRefToMomentBtn}
                    </button>
                  )}
                  {refMoveIndex >= 1 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleCaptureFromRefBoard()}
                      className="cursor-pointer rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-amber-700 disabled:opacity-40"
                    >
                      ➕ {fmt(ed.captureMoveBtn, { num: refMoveIndex })}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* COLUMN 3 (RIGHT): Winrate + Live What-If + Independent Per-Puzzle Tagging Panel */}
          <aside className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-stone-200 bg-stone-50/90">
            {/* Persistent Game-Level Winrate, Accuracy & Live What-If Check (visible on ANY move!) */}
            {((blackWinrates && blackWinrates.length >= 2) || isProOrTeacher) && (
              <div className="shrink-0 space-y-2 border-b border-stone-200 bg-white p-2.5">
                {blackWinrates && blackWinrates.length >= 2 && (
                  <WinrateChart
                    blackWinrates={blackWinrates}
                    blackScoreLeads={blackScoreLeads}
                    currentMove={moveIndex}
                    moments={moments}
                    onSelectMove={(n) => stepMainLine(n, true)}
                    compact
                  />
                )}
                {isProOrTeacher && gameStats && (
                  <div className="flex flex-wrap items-center justify-between gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-[10px] font-semibold text-stone-700">
                    <span>
                      ● 黑均损 <strong className="font-mono">{gameStats.black.avgCappedLoss.toFixed(2)}</strong>目/手 (大勺{gameStats.black.blunders})
                    </span>
                    <span>
                      ○ 白均损 <strong className="font-mono">{gameStats.white.avgCappedLoss.toFixed(2)}</strong>目/手 (大勺{gameStats.white.blunders})
                    </span>
                  </div>
                )}
                {isProOrTeacher && (
                  <>
                    {(!moveBestPvs || moveBestPvs.length === 0) && moments.length > 0 && (
                      <p className="rounded-lg border border-amber-200/70 bg-amber-50/50 px-2.5 py-1 text-[10px] text-amber-900">
                        ℹ️ 旧版复盘暂不含全盘逐手一选，在原谱库点「重跑覆盖」后即可启用。
                      </p>
                    )}
                    <LivePositionCheckBar
                      boardSize={baseBoard.boardSize as BoardSize}
                      stones={renderedBoard.stones}
                      toPlay={effectivePlayColor}
                      ruleset={parsedGame.ruleset}
                      komi={parsedGame.komi}
                      handicap={parsedGame.handicap}
                      moves={editorCheckMoves}
                      result={liveCheckResult}
                      activeBranchGtp={customBranch?.gtp ?? null}
                      onResult={(res) => {
                        setLiveCheckResult(res);
                        if (res) {
                          setLiveCheckAnchor({
                            boardSize: baseBoard.boardSize,
                            stones: renderedBoard.stones,
                            toPlay: effectivePlayColor,
                          });
                          if (res.ownershipMap) setShowHeatmap(true);
                        } else {
                          setLiveCheckAnchor(null);
                        }
                      }}
                      onPlayBranch={(mv, label) => enterLiveEditorBranch(mv, label)}
                    />
                  </>
                )}
              </div>
            )}

            {currentMoment && currentDraft ? (
              <>
                <div className="flex-1 space-y-3 overflow-y-auto p-3">
                  {/* Per-Question Header & Classroom Hide Controls */}
                  <div className="rounded-xl border border-stone-200 bg-white p-2.5 shadow-2xs">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-sm font-extrabold text-stone-900">
                          #{currentMoment.moveNumber}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            currentMoment.kind === 'brilliant'
                              ? 'bg-emerald-100 text-emerald-900'
                              : 'bg-rose-100 text-rose-800'
                          }`}
                        >
                          {currentMoment.kind === 'brilliant'
                            ? ls.replay.brilliantLabel
                            : ls.replay.mistakeLabel}
                        </span>
                        {currentMoment.savedPoolId && (
                          <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                            ✓ {ed.inPoolBadge}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busy}
                          title={ls.replay.toggleKindTitle}
                          onClick={() =>
                            void handleToggleKind(currentMoment.moveNumber)
                          }
                          className="cursor-pointer rounded border border-stone-200 bg-stone-50 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600 hover:bg-stone-100"
                        >
                          ⇄
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          title={ed.removeFromReplayTitle}
                          onClick={() =>
                            void handleHideMoment(currentMoment.moveNumber)
                          }
                          className="cursor-pointer rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-40"
                        >
                          ⊘ {ed.hideMomentBtn}
                        </button>
                      </div>
                    </div>

                    <label className="mt-2 flex cursor-pointer items-center gap-2 border-t border-stone-100 pt-2 text-xs font-semibold text-stone-800">
                      <input
                        type="checkbox"
                        checked={currentDraft.includeInPool}
                        onChange={(e) =>
                          patchCurrentDraft((d) => ({
                            ...d,
                            includeInPool: e.target.checked,
                          }))
                        }
                        className="h-3.5 w-3.5 accent-emerald-600"
                      />
                      <span>{ed.includeThisInPoolLabel}</span>
                    </label>
                  </div>

                  {/* 1. Per-Question Difficulty / Levels (Multi-Select) */}
                  <div className="space-y-1.5 rounded-xl border border-stone-200 bg-white p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] font-bold text-stone-700">
                        {qt.levelsLabel}
                      </p>
                      {moments.length > 1 && (
                        <button
                          type="button"
                          onClick={handleCopyLevelsToUntouched}
                          className="cursor-pointer text-[10px] font-semibold text-indigo-700 hover:underline"
                        >
                          {ed.copyLevelsToUntouchedBtn}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {PUZZLE_LEVELS.map((lvl) => {
                        const active = currentDraft.levels.includes(lvl);
                        return (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => handleToggleDraftLevel(lvl)}
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-bold transition ${
                              active
                                ? 'bg-stone-900 text-white'
                                : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                            }`}
                          >
                            {lvl}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 2. Per-Question Stage (Single Select) */}
                  <div className="space-y-1.5 rounded-xl border border-stone-200 bg-white p-2.5">
                    <p className="text-[11px] font-bold text-stone-700">
                      {qt.stageLabel}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {PUZZLE_STAGES.map((st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => handleSetDraftStage(st)}
                          className={`cursor-pointer rounded-full px-3 py-0.5 text-[11px] font-bold transition ${
                            currentDraft.stage === st
                              ? 'bg-amber-600 text-white'
                              : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                          }`}
                        >
                          {st}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 3. Per-Question Existing Topics (Multi-Select, unchanged 8 topics) */}
                  <div className="space-y-1.5 rounded-xl border border-stone-200 bg-white p-2.5">
                    <p className="text-[11px] font-bold text-stone-700">
                      {qt.topicsLabel}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {PUZZLE_TOPICS.map((top) => {
                        const active = currentDraft.topics.includes(top);
                        return (
                          <button
                            key={top}
                            type="button"
                            onClick={() => handleToggleDraftTopic(top)}
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-bold transition ${
                              active
                                ? 'bg-emerald-600 text-white'
                                : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                            }`}
                          >
                            {top}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 4. Linked 5x5 Curriculum Matrix Units (Auto-suggested for Rapid Lecture Assembly!) */}
                  <div className="space-y-1.5 rounded-xl border border-indigo-200/80 bg-indigo-50/40 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] font-bold text-indigo-950">
                        🗂️ {ed.curriculumUnitsLabel}
                      </p>
                      <button
                        type="button"
                        onClick={() => setShowAllUnits((v) => !v)}
                        className="cursor-pointer text-[10px] font-semibold text-indigo-700 hover:underline"
                      >
                        {showAllUnits
                          ? ed.showSuggestedUnitsBtn
                          : ed.showAllUnitsBtn}
                      </button>
                    </div>
                    {displayedUnits.length === 0 ? (
                      <p className="text-[10px] text-indigo-800/70">
                        {ed.noSuggestedUnitsHint}
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {displayedUnits.map((u) => {
                          const active = currentDraft.curriculumUnitIds.includes(
                            u.id
                          );
                          return (
                            <button
                              key={u.id}
                              type="button"
                              onClick={() => handleToggleDraftUnit(u.id)}
                              className={`cursor-pointer rounded-lg px-2 py-1 text-left text-[10px] font-bold transition ${
                                active
                                  ? 'bg-indigo-600 text-white shadow-2xs'
                                  : 'border border-indigo-200 bg-white text-indigo-950 hover:bg-indigo-50'
                              }`}
                            >
                              {active ? '✓ ' : '+ '}
                              {u.levelTag} · {getCurriculumUnitTitle(u, locale)}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 5. Per-Question Objective */}
                  <div className="space-y-1 rounded-xl border border-stone-200 bg-white p-2.5">
                    <p className="text-[11px] font-bold text-stone-700">
                      {qt.objectiveLabel}
                    </p>
                    <input
                      type="text"
                      value={currentDraft.objective}
                      onChange={(e) =>
                        patchCurrentDraft((d) => ({
                          ...d,
                          objective: e.target.value,
                          touched: true,
                        }))
                      }
                      className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs text-stone-800"
                    />
                  </div>
                </div>

                {/* Sticky Bottom Action Footer inside Right Column */}
                <div className="shrink-0 space-y-1.5 border-t border-stone-200 bg-white p-2.5">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={currentMomentIdx <= 0}
                      onClick={() => {
                        const prevM = moments[currentMomentIdx - 1];
                        if (prevM) selectMomentMove(prevM.moveNumber);
                      }}
                      className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
                    >
                      ◀ {ed.prevMomentBtn}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void saveMomentsToPool([currentMoment], true)
                      }
                      className="flex-1 cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                    >
                      {currentMomentIdx < moments.length - 1
                        ? `${ed.saveOneAndNextBtn} ▶`
                        : `✓ ${ed.saveOneBtn}`}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={busy || checkedMoments.length === 0}
                    onClick={() => void saveMomentsToPool(checkedMoments, false)}
                    className="w-full cursor-pointer rounded-lg bg-emerald-600 px-3 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
                  >
                    {busy
                      ? t.common.loading
                      : fmt(qt.saveBtn, { count: checkedMoments.length })}
                  </button>
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center p-5 text-center">
                <p className="text-2xl">🎯</p>
                <p className="mt-2 text-xs font-bold text-stone-700">
                  {moments.length === 0
                    ? ed.noMomentsInReplay
                    : ed.selectMomentToTagHint}
                </p>
                {moments.length > 0 && (
                  <button
                    type="button"
                    onClick={() => selectMomentMove(moments[0].moveNumber)}
                    className="mt-3 cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
                  >
                    {fmt(ed.jumpToFirstMomentBtn, {
                      num: moments[0].moveNumber,
                    })}
                  </button>
                )}
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
