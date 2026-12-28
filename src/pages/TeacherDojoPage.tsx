import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  toGtpCoord,
  type BoardPoint,
  type BoardStone,
} from '../components/AuthorGoBoard';
import { WarmupRunner } from '../components/WarmupRunner';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { getDayIndex, getTodayDateKey } from '../data/dailyGoContent';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import { replayPositionWithCaptures } from '../lib/goScoring';
import { puzzleHasLevel } from '../lib/puzzleTags';
import { parseSgf } from '../lib/sgf';
import {
  playCorrectChime,
  playStoneClick,
  playWrongTone,
} from '../lib/stoneSound';
import {
  fromAcademyPuzzle,
  type WarmupDurationSec,
  type WarmupMode,
  type WarmupMoveDepth,
  type WarmupMoveNode,
  type WarmupPuzzle,
  type WarmupResultEntry,
} from '../lib/warmupAdapter';
import {
  listMergedGameAnalyses,
  type GameAnalysisDoc,
  type GameKeyMoment,
} from '../services/gameAnalysisService';
import {
  listOriginalGames,
  toOriginalAnalysisId,
  type OriginalGameDoc,
} from '../services/originalGameService';
import {
  fetchPuzzlesByIds,
  queryProblemPool,
  savePuzzleToPool,
  type PoolPuzzleDoc,
} from '../services/poolService';
import {
  addPuzzlesToStudyVault,
  emptyProgress,
  recordWorkbookPuzzleOutcome,
  recordWorkbookRushSession,
  subscribeToStudentProgress,
  type AcademyProgressDoc,
} from '../services/progressService';
import type { StoneColor } from '../types/curriculum';
import type { PuzzleLevel, PuzzleSourceCategory } from '../types/puzzle';

type DojoTab = 'tsumego' | 'vault' | 'rengo';
type RengoMode = 'coplay' | 'key_moves';

interface DailyDojoRecord {
  dateKey: string;
  tsumegoSeconds: number;
  proGamesDoneIds: string[];
  vaultSolvedToday: number;
}

function loadDailyDojoRecord(todayKey: string): DailyDojoRecord {
  try {
    const raw = localStorage.getItem(`fwga_dojo_daily_${todayKey}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DailyDojoRecord>;
      return {
        dateKey: todayKey,
        tsumegoSeconds: Number(parsed.tsumegoSeconds) || 0,
        proGamesDoneIds: Array.isArray(parsed.proGamesDoneIds)
          ? parsed.proGamesDoneIds.filter((v): v is string => typeof v === 'string')
          : [],
        vaultSolvedToday: Number(parsed.vaultSolvedToday) || 0,
      };
    }
  } catch {
    // ignore storage errors
  }
  return {
    dateKey: todayKey,
    tsumegoSeconds: 0,
    proGamesDoneIds: [],
    vaultSolvedToday: 0,
  };
}

function saveDailyDojoRecord(rec: DailyDojoRecord): void {
  try {
    localStorage.setItem(`fwga_dojo_daily_${rec.dateKey}`, JSON.stringify(rec));
  } catch {
    // ignore
  }
}

function shuffleArray<T>(items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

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

function extractMainLineMoves(sgfText: string): {
  boardSize: number;
  handicap: number;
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
  return {
    boardSize: metadata.boardSize,
    handicap: metadata.handicap,
    moves,
  };
}

function boardAtMove(
  boardSize: number,
  handicap: number,
  moves: readonly GameMove[],
  index: number
): { stones: BoardStone[]; toPlay: StoneColor; lastMove: BoardPoint | null } {
  const clamped = Math.max(0, Math.min(index, moves.length));
  const slice = moves.slice(0, clamped);
  const replayed = replayPositionWithCaptures(
    boardSize as 9 | 13 | 19,
    slice,
    handicap
  );
  const stones: BoardStone[] = [];
  for (let y = 0; y < boardSize; y += 1) {
    for (let x = 0; x < boardSize; x += 1) {
      const c = replayed.board[y]?.[x];
      if (c === 'B' || c === 'W') stones.push({ x, y, color: c });
    }
  }
  const latest = slice[slice.length - 1];
  const lastMove =
    latest && latest.type === 'play' ? { x: latest.x, y: latest.y } : null;
  return { stones, toPlay: replayed.toPlay, lastMove };
}

export function TeacherDojoPage() {
  const { profile } = useAuth();
  const { t } = useI18n();
  const d = t.dojo;

  const todayKey = useMemo(() => getTodayDateKey(), []);
  const dayIdx = useMemo(() => getDayIndex(), []);

  const [activeTab, setActiveTab] = useState<DojoTab>('tsumego');
  const [dailyRec, setDailyRec] = useState<DailyDojoRecord>(() =>
    loadDailyDojoRecord(todayKey)
  );
  const [progress, setProgress] = useState<AcademyProgressDoc>(emptyProgress);

  // Pool & Original Pro Games state (loaded on demand)
  const [poolPuzzles, setPoolPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [vaultPuzzles, setVaultPuzzles] = useState<PoolPuzzleDoc[]>([]);
  const [proGames, setProGames] = useState<OriginalGameDoc[]>([]);
  const [analyses, setAnalyses] = useState<Map<string, GameAnalysisDoc>>(
    () => new Map()
  );
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Tab 1: 15-min Fun with Tsumego controls
  const [sourceFilter, setSourceFilter] = useState<'all' | PuzzleSourceCategory>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | PuzzleLevel>('all');
  const [topicFilter, setTopicFilter] = useState<string>('死活');
  const [sprintDuration, setSprintDuration] = useState<WarmupDurationSec>(900);
  const [sprintMode, setSprintMode] = useState<WarmupMode>('set');
  const [sprintDepth, setSprintDepth] = useState<WarmupMoveDepth>(0);
  const [sprintKey, setSprintKey] = useState(0);
  const [lastResult, setLastResult] = useState<WarmupResultEntry | null>(null);

  // Tab 2: Study Vault single-puzzle interactive practice OR batch WarmupRunner
  const [vaultRunMode, setVaultRunMode] = useState<'browse' | 'sprint'>('browse');
  const [vaultSprintKey, setVaultSprintKey] = useState(0);
  const [activeVaultIdx, setActiveVaultIdx] = useState(0);
  const [vaultPlayedMoves, setVaultPlayedMoves] = useState<GameMove[]>([]);
  const [vaultCursor, setVaultCursor] = useState<WarmupMoveNode[]>([]);
  const [vaultPuzzleState, setVaultPuzzleState] = useState<
    'playing' | 'waiting' | 'solved' | 'wrong'
  >('playing');
  const [vaultMissedThisTry, setVaultMissedThisTry] = useState(false);
  const [vaultZoomLocal, setVaultZoomLocal] = useState(true);
  const vaultTimerRef = useRef<number | null>(null);

  // Tab 3: Practice Rengo (Daily 2 Pro Games)
  const [proPairOffset, setProPairOffset] = useState(0);
  const [selectedProKey, setSelectedProKey] = useState<string>('');
  const [rengoMode, setRengoMode] = useState<RengoMode>('key_moves');
  const [rengoColor, setRengoColor] = useState<StoneColor>('B');
  const [rengoStartMove, setRengoStartMove] = useState<number>(30);
  const [rengoMoveIdx, setRengoMoveIdx] = useState<number>(0);
  const [rengoKeyMomentIdx, setRengoKeyMomentIdx] = useState<number>(0);
  const [rengoLastGuess, setRengoLastGuess] = useState<{
    pt: BoardPoint;
    verdict: 'exact' | 'good' | 'miss';
    proMove: BoardPoint | null;
    proGtp: string;
  } | null>(null);
  const [rengoHintActive, setRengoHintActive] = useState(false);
  const [rengoStats, setRengoStats] = useState({
    attempts: 0,
    hits: 0,
    streak: 0,
  });
  const rengoAutoTimerRef = useRef<number | null>(null);

  const updateDaily = useCallback(
    (updater: (prev: DailyDojoRecord) => DailyDojoRecord) => {
      setDailyRec((prev) => {
        const next = updater(prev);
        saveDailyDojoRecord(next);
        return next;
      });
    },
    []
  );

  useEffect(() => {
    return () => {
      if (vaultTimerRef.current !== null) window.clearTimeout(vaultTimerRef.current);
      if (rengoAutoTimerRef.current !== null) {
        window.clearTimeout(rengoAutoTimerRef.current);
      }
    };
  }, []);

  // Subscribe to teacher's own single-doc AcademyProgress (Study Vault + Mastered + SRS!)
  useEffect(() => {
    if (!profile) return;
    return subscribeToStudentProgress(profile.uid, setProgress, () => {});
  }, [profile]);

  // Load problem pool + Pro Original Games + merged analyses once on mount (Spark-safe!)
  useEffect(() => {
    if (!profile) return;
    let cancelled = false;
    setLoading(true);
    Promise.all([
      queryProblemPool({ kind: 'puzzle', maxResults: 400 }),
      listOriginalGames(),
      listMergedGameAnalyses(),
    ])
      .then(([poolList, origList, mergedRes]) => {
        if (cancelled) return;
        setPoolPuzzles(poolList);
        const pros = origList.filter((g) => g.category === 'pro');
        setProGames(pros);
        setAnalyses(mergedRes.analyses);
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

  // Fetch exact Study Vault puzzle documents whenever vaultPuzzleIds changes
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

  // Filtered puzzles for Tab 1 (Fun with Tsumego)
  const filteredPoolPuzzles = useMemo(() => {
    const filtered = poolPuzzles.filter((p) => {
      if (sourceFilter !== 'all' && p.sourceCategory !== sourceFilter) {
        return false;
      }
      if (levelFilter !== 'all' && !puzzleHasLevel(p, levelFilter)) {
        return false;
      }
      if (topicFilter !== 'all') {
        const topics = p.topic ?? [];
        if (!topics.includes(topicFilter)) return false;
      }
      return true;
    });
    return shuffleArray(filtered);
  }, [poolPuzzles, sourceFilter, levelFilter, topicFilter, sprintKey]);

  const sprintWarmupPuzzles = useMemo<WarmupPuzzle[]>(
    () => filteredPoolPuzzles.slice(0, 60).map(fromAcademyPuzzle),
    [filteredPoolPuzzles]
  );

  const vaultWarmupPuzzles = useMemo<WarmupPuzzle[]>(
    () => vaultPuzzles.map(fromAcademyPuzzle),
    [vaultPuzzles]
  );

  // Due SRS count
  const dueSrsCount = useMemo(() => {
    const now = Date.now();
    return Object.values(progress.reviewSchedule).filter(
      (item) => item.nextDueMs <= now
    ).length;
  }, [progress.reviewSchedule]);

  // Handle Tab 1 Fun with Tsumego completion -> auto-log missed puzzles to Vault + log minutes!
  const handleSprintComplete = async (result: WarmupResultEntry) => {
    setLastResult(result);
    updateDaily((prev) => ({
      ...prev,
      tsumegoSeconds: prev.tsumegoSeconds + Math.max(10, result.elapsedSec),
    }));
    if (!profile) return;
    try {
      await recordWorkbookRushSession({
        uid: profile.uid,
        solvedCount: result.solvedCount,
        cleanFirstTryCount: result.cleanFirstTryCount,
        missedPuzzleIds: result.missedPuzzleIds,
      });
      setNotice(
        fmt(d.sprintSavedNotice, {
          solved: result.solvedCount,
          missed: result.missedPuzzleIds.length,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Handle Vault batch sprint completion -> graduate cleanly solved puzzles out of Vault!
  const handleVaultSprintComplete = async (result: WarmupResultEntry) => {
    updateDaily((prev) => ({
      ...prev,
      tsumegoSeconds: prev.tsumegoSeconds + Math.max(10, result.elapsedSec),
      vaultSolvedToday: prev.vaultSolvedToday + result.solvedCount,
    }));
    if (!profile) return;
    try {
      const missedSet = new Set(result.missedPuzzleIds);
      const solvedCleanIds = vaultPuzzles
        .slice(0, result.attemptedCount)
        .map((p) => p.id)
        .filter((id) => !missedSet.has(id));
      for (const pid of solvedCleanIds) {
        await recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: pid,
          solvedClean: true,
          fromVault: true,
        });
      }
      setNotice(
        fmt(d.vaultClearedNotice, { count: solvedCleanIds.length })
      );
      setVaultRunMode('browse');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Add all teacher self-game puzzles into personal Vault in 1 click!
  const handleImportMyTeacherPuzzlesToVault = async () => {
    if (!profile) return;
    const teacherIds = poolPuzzles
      .filter((p) => p.sourceCategory === 'teacher')
      .map((p) => p.id);
    if (teacherIds.length === 0) {
      setNotice(d.noTeacherPuzzlesNotice);
      return;
    }
    try {
      const added = await addPuzzlesToStudyVault(profile.uid, teacherIds);
      setNotice(fmt(d.addedTeacherToVaultNotice, { count: added }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Active single Vault puzzle interactive state
  const currentVaultPuzzle = vaultPuzzles[activeVaultIdx] ?? vaultPuzzles[0] ?? null;
  const currentVaultWarmup = useMemo(
    () => (currentVaultPuzzle ? fromAcademyPuzzle(currentVaultPuzzle) : null),
    [currentVaultPuzzle]
  );

  const resetCurrentVaultBoard = useCallback((wp: WarmupPuzzle | null) => {
    if (vaultTimerRef.current !== null) {
      window.clearTimeout(vaultTimerRef.current);
      vaultTimerRef.current = null;
    }
    setVaultPlayedMoves([]);
    setVaultCursor(wp?.moves ?? []);
    setVaultPuzzleState('playing');
    setVaultMissedThisTry(false);
  }, []);

  useEffect(() => {
    resetCurrentVaultBoard(currentVaultWarmup);
  }, [currentVaultWarmup?.id, resetCurrentVaultBoard]);

  const vaultRendered = useMemo(() => {
    if (!currentVaultWarmup) {
      return { stones: [] as BoardStone[], lastMove: null as BoardPoint | null, toPlay: 'B' as StoneColor };
    }
    return replayVariationToStep(
      currentVaultWarmup.boardSize,
      currentVaultWarmup.stones,
      currentVaultWarmup.toPlay,
      vaultPlayedMoves,
      vaultPlayedMoves.length
    );
  }, [currentVaultWarmup, vaultPlayedMoves]);

  const vaultCrop = useMemo(() => {
    if (!currentVaultWarmup || !vaultZoomLocal || currentVaultWarmup.boardSize <= 9) {
      return null;
    }
    const pts: BoardPoint[] = currentVaultWarmup.stones.map((s) => ({
      x: s.x,
      y: s.y,
    }));
    for (const m of currentVaultWarmup.moves) {
      if (m.x !== undefined && m.y !== undefined) pts.push({ x: m.x, y: m.y });
    }
    return pts.length > 0
      ? computeCropBounds(currentVaultWarmup.boardSize, pts, 3)
      : null;
  }, [currentVaultWarmup, vaultZoomLocal]);

  const handleVaultBoardClick = async (x: number, y: number) => {
    if (!currentVaultWarmup || !profile || vaultPuzzleState !== 'playing') return;
    if (vaultRendered.stones.some((s) => s.x === x && s.y === y)) return;

    const match = vaultCursor.find((n) => !n.pass && n.x === x && n.y === y);
    if (!match) {
      playWrongTone();
      setVaultMissedThisTry(true);
      setVaultPuzzleState('wrong');
      return;
    }

    playStoneClick();
    const move: GameMove = { type: 'play', color: match.color, x, y };
    const nextMoves = [...vaultPlayedMoves, move];
    setVaultPlayedMoves(nextMoves);

    if (match.outcome === 'wrong') {
      playWrongTone();
      setVaultMissedThisTry(true);
      setVaultPuzzleState('wrong');
      return;
    }

    const reply = getPreferredReply(match.children, 'right');
    if (!reply) {
      playCorrectChime();
      setVaultPuzzleState('solved');
      updateDaily((prev) => ({
        ...prev,
        vaultSolvedToday: prev.vaultSolvedToday + 1,
      }));
      if (!vaultMissedThisTry) {
        await recordWorkbookPuzzleOutcome({
          uid: profile.uid,
          puzzleId: currentVaultWarmup.id,
          solvedClean: true,
          fromVault: true,
        });
        setNotice(d.vaultGraduatedNotice);
      }
      return;
    }

    setVaultPuzzleState('waiting');
    vaultTimerRef.current = window.setTimeout(() => {
      const oppMove: GameMove =
        reply.pass || reply.x === undefined || reply.y === undefined
          ? { type: 'pass', color: reply.color }
          : { type: 'play', color: reply.color, x: reply.x, y: reply.y };
      const afterOpp = [...nextMoves, oppMove];
      setVaultPlayedMoves(afterOpp);
      if (reply.children.length === 0) {
        playCorrectChime();
        setVaultPuzzleState('solved');
        updateDaily((prev) => ({
          ...prev,
          vaultSolvedToday: prev.vaultSolvedToday + 1,
        }));
        if (!vaultMissedThisTry) {
          void recordWorkbookPuzzleOutcome({
            uid: profile.uid,
            puzzleId: currentVaultWarmup.id,
            solvedClean: true,
            fromVault: true,
          }).then(() => setNotice(d.vaultGraduatedNotice));
        }
      } else {
        setVaultCursor(reply.children);
        setVaultPuzzleState('playing');
      }
    }, 260);
  };

  // =========================================================================
  // TAB 3: DAILY 2 PRO GAMES — PRACTICE RENGO (Guess-the-Move & Key Moments)
  // =========================================================================
  const dailyTwoProGames = useMemo(() => {
    if (proGames.length === 0) return [] as OriginalGameDoc[];
    // Prefer pro games that already have annotated key moments!
    const sorted = [...proGames].sort((a, b) => {
      const ma = analyses.get(toOriginalAnalysisId(a.gameKey))?.moments.length ?? 0;
      const mb = analyses.get(toOriginalAnalysisId(b.gameKey))?.moments.length ?? 0;
      if ((mb > 0 ? 1 : 0) !== (ma > 0 ? 1 : 0)) return (mb > 0 ? 1 : 0) - (ma > 0 ? 1 : 0);
      return a.gameKey.localeCompare(b.gameKey);
    });
    const start = ((dayIdx * 2 + proPairOffset * 2) % sorted.length + sorted.length) % sorted.length;
    const pair: OriginalGameDoc[] = [sorted[start]];
    if (sorted.length > 1) {
      pair.push(sorted[(start + 1) % sorted.length]);
    }
    return pair;
  }, [proGames, analyses, dayIdx, proPairOffset]);

  useEffect(() => {
    if (!selectedProKey && dailyTwoProGames[0]) {
      setSelectedProKey(dailyTwoProGames[0].gameKey);
    }
  }, [selectedProKey, dailyTwoProGames]);

  const activeProGame = useMemo(
    () => proGames.find((g) => g.gameKey === selectedProKey) ?? dailyTwoProGames[0] ?? null,
    [proGames, selectedProKey, dailyTwoProGames]
  );

  const parsedProGame = useMemo(() => {
    if (!activeProGame) return null;
    try {
      return extractMainLineMoves(activeProGame.sgf);
    } catch {
      return null;
    }
  }, [activeProGame]);

  const activeProMoments = useMemo<GameKeyMoment[]>(() => {
    if (!activeProGame) return [];
    return analyses.get(toOriginalAnalysisId(activeProGame.gameKey))?.moments ?? [];
  }, [activeProGame, analyses]);

  // Reset Rengo session when game / mode / color / startMove changes
  const resetRengoSession = useCallback(
    (
      parsed: { moves: GameMove[] } | null,
      mode: RengoMode,
      color: StoneColor,
      startMv: number,
      moments: readonly GameKeyMoment[]
    ) => {
      if (rengoAutoTimerRef.current !== null) {
        window.clearTimeout(rengoAutoTimerRef.current);
        rengoAutoTimerRef.current = null;
      }
      setRengoLastGuess(null);
      setRengoHintActive(false);
      setRengoStats({ attempts: 0, hits: 0, streak: 0 });
      setRengoKeyMomentIdx(0);

      if (!parsed || parsed.moves.length === 0) {
        setRengoMoveIdx(0);
        return;
      }
      if (mode === 'key_moves' && moments.length > 0) {
        setRengoMoveIdx(Math.max(0, moments[0].moveNumber - 1));
        return;
      }
      let idx = Math.max(0, Math.min(startMv, parsed.moves.length - 1));
      // Advance 1 move if it's opponent's turn so user always starts on their own turn!
      if (parsed.moves[idx] && parsed.moves[idx].color !== color && idx + 1 < parsed.moves.length) {
        idx += 1;
      }
      setRengoMoveIdx(idx);
    },
    []
  );

  useEffect(() => {
    const effectiveMode: RengoMode =
      rengoMode === 'key_moves' && activeProMoments.length === 0
        ? 'coplay'
        : rengoMode;
    if (effectiveMode !== rengoMode) {
      setRengoMode(effectiveMode);
      return;
    }
    resetRengoSession(
      parsedProGame,
      effectiveMode,
      rengoColor,
      rengoStartMove,
      activeProMoments
    );
  }, [
    activeProGame?.gameKey,
    rengoMode,
    rengoColor,
    rengoStartMove,
    activeProMoments.length,
    parsedProGame,
    resetRengoSession,
  ]);

  const rengoBoard = useMemo(() => {
    if (!parsedProGame) {
      return { stones: [] as BoardStone[], toPlay: 'B' as StoneColor, lastMove: null as BoardPoint | null };
    }
    return boardAtMove(
      parsedProGame.boardSize,
      parsedProGame.handicap,
      parsedProGame.moves,
      rengoMoveIdx
    );
  }, [parsedProGame, rengoMoveIdx]);

  const currentRengoMoment = useMemo(() => {
    if (rengoMode === 'key_moves') {
      return activeProMoments[rengoKeyMomentIdx] ?? null;
    }
    return (
      activeProMoments.find((m) => m.moveNumber === rengoMoveIdx + 1) ?? null
    );
  }, [rengoMode, activeProMoments, rengoKeyMomentIdx, rengoMoveIdx]);

  const advanceCoplayTurn = useCallback(
    (fromIndex: number) => {
      if (!parsedProGame) return;
      // Step past user's move + opponent's reply to reach user's next turn
      let nextIdx = fromIndex + 1;
      if (nextIdx >= parsedProGame.moves.length) {
        setRengoMoveIdx(parsedProGame.moves.length);
        return;
      }
      setRengoMoveIdx(nextIdx);
      if (parsedProGame.moves[nextIdx]?.color !== rengoColor) {
        rengoAutoTimerRef.current = window.setTimeout(() => {
          playStoneClick();
          setRengoMoveIdx(Math.min(nextIdx + 1, parsedProGame.moves.length));
          setRengoLastGuess(null);
          setRengoHintActive(false);
        }, 420);
      } else {
        setRengoLastGuess(null);
        setRengoHintActive(false);
      }
    },
    [parsedProGame, rengoColor]
  );

  const handleRengoNextKeyMoment = () => {
    if (activeProMoments.length === 0) return;
    const next = rengoKeyMomentIdx + 1;
    if (next >= activeProMoments.length) {
      if (activeProGame && !dailyRec.proGamesDoneIds.includes(activeProGame.gameKey)) {
        updateDaily((prev) => ({
          ...prev,
          proGamesDoneIds: [...prev.proGamesDoneIds, activeProGame.gameKey],
        }));
      }
      setNotice(d.rengo.finishedGameNotice);
      return;
    }
    setRengoKeyMomentIdx(next);
    setRengoMoveIdx(Math.max(0, activeProMoments[next].moveNumber - 1));
    setRengoLastGuess(null);
    setRengoHintActive(false);
  };

  const handleRengoBoardClick = (x: number, y: number) => {
    if (!parsedProGame || !activeProGame) return;
    if (rengoMoveIdx >= parsedProGame.moves.length) return;
    if (rengoBoard.stones.some((s) => s.x === x && s.y === y)) return;

    const targetMove = parsedProGame.moves[rengoMoveIdx];
    if (!targetMove || targetMove.type !== 'play') {
      advanceCoplayTurn(rengoMoveIdx);
      return;
    }

    const proPt: BoardPoint = { x: targetMove.x, y: targetMove.y };
    const proGtp = toGtpCoord(proPt.x, proPt.y, parsedProGame.boardSize);
    const isExactPro = x === proPt.x && y === proPt.y;
    const isGreenBest =
      currentRengoMoment?.puzzle.rightMoves?.some(
        (r) => 'x' in r && 'y' in r && r.x === x && r.y === y
      ) ?? false;

    const verdict: 'exact' | 'good' | 'miss' = isExactPro
      ? 'exact'
      : isGreenBest
        ? 'good'
        : 'miss';

    if (verdict === 'miss') {
      playWrongTone();
    } else {
      playCorrectChime();
    }

    setRengoLastGuess({
      pt: { x, y },
      verdict,
      proMove: proPt,
      proGtp,
    });
    setRengoStats((prev) => ({
      attempts: prev.attempts + 1,
      hits: prev.hits + (verdict === 'miss' ? 0 : 1),
      streak: verdict === 'miss' ? 0 : prev.streak + 1,
    }));

    if (verdict !== 'miss' && rengoMode === 'coplay') {
      rengoAutoTimerRef.current = window.setTimeout(() => {
        advanceCoplayTurn(rengoMoveIdx);
      }, 600);
    }
  };

  const handleSaveRengoMomentToVault = async () => {
    if (!profile || !currentRengoMoment || !activeProGame) return;
    try {
      const poolId =
        currentRengoMoment.savedPoolId ||
        (await savePuzzleToPool(
          {
            ...currentRengoMoment.puzzle,
            sourceGame: activeProGame.fileName,
            sourceCategory: 'pro',
            moveNumber: currentRengoMoment.moveNumber,
            level: '4d+',
            levels: ['4d+'],
            status: 'ready',
          },
          profile.uid
        ));
      await addPuzzlesToStudyVault(profile.uid, [poolId]);
      setNotice(d.rengo.addedToVaultNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMarkProGameDone = () => {
    if (!activeProGame) return;
    if (!dailyRec.proGamesDoneIds.includes(activeProGame.gameKey)) {
      updateDaily((prev) => ({
        ...prev,
        proGamesDoneIds: [...prev.proGamesDoneIds, activeProGame.gameKey],
      }));
    }
    setNotice(d.rengo.finishedGameNotice);
  };

  if (!profile) return null;

  const tsumegoMinDone = Math.floor(dailyRec.tsumegoSeconds / 60);
  const tsumegoPct = Math.min(100, Math.round((dailyRec.tsumegoSeconds / 900) * 100));
  const proDoneCount = dailyRec.proGamesDoneIds.length;

  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-6">
      {/* Header + 5D→6D Daily Routine Strip */}
      <section className="rounded-2xl border border-amber-200/80 bg-gradient-to-br from-stone-900 via-stone-900 to-amber-950 p-5 text-white shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/20 px-3 py-0.5 text-[11px] font-bold text-amber-200">
              🔥 {d.badge}
            </span>
            <h1 className="mt-2 text-2xl font-extrabold tracking-tight">
              {d.title}
            </h1>
            <p className="mt-1 max-w-2xl text-xs text-stone-300">
              {d.subtitle}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/sgf-library"
              className="rounded-xl border border-white/20 bg-white/10 px-3.5 py-2 text-xs font-bold text-white hover:bg-white/20"
            >
              📚 {d.goUploadMyGameBtn}
            </Link>
            <Link
              to="/curriculum?tab=pool"
              className="rounded-xl border border-white/20 bg-white/10 px-3.5 py-2 text-xs font-bold text-white hover:bg-white/20"
            >
              🧩 {t.curriculum.tabs.pool}
            </Link>
          </div>
        </div>

        {/* Today's 3-Pillar High-Dan Checklist */}
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => setActiveTab('tsumego')}
            className="cursor-pointer rounded-xl border border-white/15 bg-white/10 p-3 text-left transition hover:bg-white/15"
          >
            <div className="flex items-center justify-between text-xs font-bold">
              <span>⏱ {d.dailyTsumegoGoal}</span>
              <span className="text-amber-300">
                {tsumegoMinDone} / 15 min {tsumegoMinDone >= 15 ? '✓' : ''}
              </span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full rounded-full bg-amber-400 transition-all"
                style={{ width: `${tsumegoPct}%` }}
              />
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('vault')}
            className="cursor-pointer rounded-xl border border-white/15 bg-white/10 p-3 text-left transition hover:bg-white/15"
          >
            <div className="flex items-center justify-between text-xs font-bold">
              <span>🔒 {d.dailyVaultGoal}</span>
              <span className="text-emerald-300">
                {fmt(d.vaultCountsShort, {
                  vault: progress.vaultPuzzleIds.length,
                  mastered: progress.masteredPuzzleIds.length,
                })}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] text-stone-300">
              {fmt(d.dueTodayShort, {
                due: dueSrsCount,
                done: dailyRec.vaultSolvedToday,
              })}
            </p>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('rengo')}
            className="cursor-pointer rounded-xl border border-white/15 bg-white/10 p-3 text-left transition hover:bg-white/15"
          >
            <div className="flex items-center justify-between text-xs font-bold">
              <span>🤝 {d.dailyProGoal}</span>
              <span className="text-sky-300">
                {proDoneCount} / 2 {proDoneCount >= 2 ? '✓' : ''}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] text-stone-300">
              {fmt(d.proAvailableShort, { count: proGames.length })}
            </p>
          </button>
        </div>
      </section>

      {/* Main 3-Tab Switcher */}
      <nav className="grid grid-cols-3 gap-2 rounded-2xl border border-stone-200 bg-white p-2 shadow-xs">
        {(
          [
            { id: 'tsumego' as const, icon: '⚔️', label: d.tabTsumego },
            {
              id: 'vault' as const,
              icon: '🔒',
              label: `${d.tabVault} (${progress.vaultPuzzleIds.length})`,
            },
            { id: 'rengo' as const, icon: '🤝', label: d.tabRengo },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`cursor-pointer rounded-xl px-3 py-2.5 text-xs font-bold transition sm:text-sm ${
              activeTab === tab.id
                ? 'bg-stone-900 text-white shadow-xs'
                : 'text-stone-700 hover:bg-stone-100'
            }`}
          >
            {tab.icon} {tab.label}
          </button>
        ))}
      </nav>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800">
          {error}
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-900">
          <span>✓ {notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-emerald-700 hover:underline"
          >
            ✕
          </button>
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl border border-stone-200 bg-white p-12 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : activeTab === 'tsumego' ? (
        /* ================================================================
         * TAB 1: 15-MINUTE FUN WITH TSUMEGO SPRINT
         * ================================================================ */
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={sourceFilter}
                onChange={(e) => {
                  setSourceFilter(e.target.value as 'all' | PuzzleSourceCategory);
                  setSprintKey((k) => k + 1);
                }}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value="all">{d.sourceAll}</option>
                <option value="teacher">👨‍🏫 {d.sourceMyGames}</option>
                <option value="pro">🏆 {d.sourcePro}</option>
                <option value="student">👦 {d.sourceStudent}</option>
              </select>

              <select
                value={levelFilter}
                onChange={(e) => {
                  setLevelFilter(e.target.value as 'all' | PuzzleLevel);
                  setSprintKey((k) => k + 1);
                }}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value="all">{d.levelAll}</option>
                <option value="4d+">4d+（高段）</option>
                <option value="1d-3d">1d–3d</option>
                <option value="3k-1k">3k–1k</option>
                <option value="8k-4k">8k–4k</option>
              </select>

              <select
                value={topicFilter}
                onChange={(e) => {
                  setTopicFilter(e.target.value);
                  setSprintKey((k) => k + 1);
                }}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value="all">{d.topicAll}</option>
                <option value="死活">死活</option>
                <option value="手筋">手筋</option>
                <option value="对杀">对杀</option>
                <option value="方向">方向</option>
                <option value="厚薄/攻防">厚薄/攻防</option>
                <option value="定式">定式</option>
                <option value="官子">官子</option>
              </select>

              <select
                value={sprintDuration}
                onChange={(e) => {
                  setSprintDuration(Number(e.target.value) as WarmupDurationSec);
                  setSprintKey((k) => k + 1);
                }}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value={900}>⏱ 15 min ({d.modeStandard})</option>
                <option value={300}>⚡ 5 min</option>
                <option value={180}>🔥 3 min</option>
              </select>

              <select
                value={sprintMode}
                onChange={(e) => {
                  setSprintMode(e.target.value as WarmupMode);
                  setSprintKey((k) => k + 1);
                }}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value="set">{d.formatTimedSet}</option>
                <option value="rush">{d.formatThreeLives}</option>
              </select>

              <select
                value={sprintDepth}
                onChange={(e) => {
                  setSprintDepth(Number(e.target.value) as WarmupMoveDepth);
                  setSprintKey((k) => k + 1);
                }}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value={0}>{t.classPage.liveStage.depthFull}</option>
                <option value={1}>{t.classPage.liveStage.depthOneMove}</option>
                <option value={2}>{t.classPage.liveStage.depthTwoMoves}</option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-stone-500">
                {fmt(d.matchedPuzzlesCount, { count: filteredPoolPuzzles.length })}
              </span>
              <button
                type="button"
                onClick={() => setSprintKey((k) => k + 1)}
                className="cursor-pointer rounded-lg border border-stone-300 bg-stone-50 px-3 py-1.5 text-xs font-bold text-stone-700 hover:bg-stone-100"
              >
                ↻ {d.reshuffleBtn}
              </button>
            </div>
          </div>

          {sprintWarmupPuzzles.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
              <p className="text-sm font-bold text-stone-700">
                {d.emptySprintTitle}
              </p>
              <p className="mt-1 text-xs text-stone-500">{d.emptySprintDesc}</p>
              <button
                type="button"
                onClick={() => {
                  setSourceFilter('all');
                  setLevelFilter('all');
                  setTopicFilter('all');
                }}
                className="mt-3 cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                {d.resetFiltersBtn}
              </button>
            </div>
          ) : (
            <WarmupRunner
              key={`dojo-sprint-${sprintKey}`}
              title={d.sprintRunnerTitle}
              puzzles={sprintWarmupPuzzles}
              mode={sprintMode}
              durationSec={sprintDuration}
              maxPlayerMoves={sprintDepth}
              studentUid={profile.uid}
              displayName={profile.displayName}
              onComplete={(res) => void handleSprintComplete(res)}
            />
          )}

          {lastResult && lastResult.missedPuzzleIds.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-950">
              <span>
                🔒{' '}
                {fmt(d.missedAutoVaultHint, {
                  count: lastResult.missedPuzzleIds.length,
                })}
              </span>
              <button
                type="button"
                onClick={() => setActiveTab('vault')}
                className="cursor-pointer rounded-lg bg-amber-600 px-3 py-1.5 font-bold text-white hover:bg-amber-700"
              >
                {d.goDrillVaultBtn} →
              </button>
            </div>
          )}
        </section>
      ) : activeTab === 'vault' ? (
        /* ================================================================
         * TAB 2: PERSONAL STUDY VAULT (Spaced Repetition Re-Drilling)
         * ================================================================ */
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
            <div>
              <h2 className="text-base font-extrabold text-stone-900">
                🔒 {d.vaultHeading} ({vaultPuzzles.length})
              </h2>
              <p className="mt-0.5 text-xs text-stone-500">{d.vaultDesc}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleImportMyTeacherPuzzlesToVault()}
                className="cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-900 hover:bg-amber-100"
              >
                + {d.addMyGamesToVaultBtn}
              </button>
              {vaultWarmupPuzzles.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (vaultRunMode === 'sprint') {
                      setVaultRunMode('browse');
                    } else {
                      setVaultSprintKey((k) => k + 1);
                      setVaultRunMode('sprint');
                    }
                  }}
                  className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
                >
                  {vaultRunMode === 'sprint'
                    ? `← ${d.backToVaultSingleBtn}`
                    : `⚔️ ${d.startVaultSprintBtn}`}
                </button>
              )}
            </div>
          </div>

          {vaultPuzzles.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-emerald-300 bg-emerald-50/40 p-10 text-center">
              <p className="text-3xl">🎉</p>
              <p className="mt-2 text-sm font-bold text-emerald-950">
                {d.vaultEmptyTitle}
              </p>
              <p className="mt-1 text-xs text-emerald-800">
                {d.vaultEmptyDesc}
              </p>
            </div>
          ) : vaultRunMode === 'sprint' ? (
            <WarmupRunner
              key={`dojo-vault-${vaultSprintKey}`}
              title={d.vaultHeading}
              puzzles={vaultWarmupPuzzles}
              mode="set"
              durationSec={900}
              maxPlayerMoves={0}
              autoStart
              studentUid={profile.uid}
              displayName={profile.displayName}
              onComplete={(res) => void handleVaultSprintComplete(res)}
            />
          ) : (
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
              {/* Interactive Single Vault Puzzle Board */}
              <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
                {currentVaultWarmup && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-xs font-bold text-amber-700">
                          {activeVaultIdx + 1} / {vaultPuzzles.length}
                        </span>
                        <h3 className="text-sm font-extrabold text-stone-900">
                          {currentVaultWarmup.title}
                        </h3>
                        <p className="text-xs text-stone-500">
                          {currentVaultWarmup.toPlay === 'B'
                            ? `● ${t.classPage.liveStage.blackToPlay}`
                            : `○ ${t.classPage.liveStage.whiteToPlay}`}{' '}
                          · {currentVaultWarmup.objective}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setVaultZoomLocal((v) => !v)}
                          className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-semibold text-stone-700"
                        >
                          {vaultZoomLocal
                            ? t.classPage.liveStage.fullBoardBtn
                            : t.classPage.liveStage.localZoomBtn}
                        </button>
                        <button
                          type="button"
                          onClick={() => resetCurrentVaultBoard(currentVaultWarmup)}
                          className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-semibold text-stone-700"
                        >
                          ↺ {t.home.dailyPuzzle.retryBtn}
                        </button>
                      </div>
                    </div>

                    <div className="mx-auto max-w-[540px]">
                      <AuthorGoBoard
                        boardSize={currentVaultWarmup.boardSize}
                        stones={vaultRendered.stones}
                        lastMove={vaultRendered.lastMove}
                        cropBounds={vaultCrop}
                        interactive={vaultPuzzleState === 'playing'}
                        activeTool="play"
                        playColor={vaultRendered.toPlay}
                        onPointAction={(x, y) => void handleVaultBoardClick(x, y)}
                        ariaLabel={currentVaultWarmup.title}
                      />
                    </div>

                    {vaultPuzzleState === 'solved' && (
                      <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-900">
                        <span>🎉 {t.home.dailyPuzzle.solvedPraise}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setActiveVaultIdx((i) => (i + 1) % vaultPuzzles.length)
                          }
                          className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1 text-white"
                        >
                          {d.nextVaultBtn} →
                        </button>
                      </div>
                    )}

                    {vaultPuzzleState === 'wrong' && (
                      <div className="flex items-center justify-between rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-bold text-rose-900">
                        <span>{t.home.dailyPuzzle.wrongTryAgain}</span>
                        <button
                          type="button"
                          onClick={() => resetCurrentVaultBoard(currentVaultWarmup)}
                          className="cursor-pointer rounded-lg bg-rose-600 px-3 py-1 text-white"
                        >
                          ↺ {t.home.dailyPuzzle.retryBtn}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Vault Queue Sidebar */}
              <aside className="max-h-[600px] space-y-2 overflow-y-auto rounded-2xl border border-stone-200 bg-stone-50/70 p-3">
                <p className="px-1 text-xs font-bold text-stone-700">
                  {d.vaultQueueLabel}
                </p>
                {vaultPuzzles.map((p, idx) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setActiveVaultIdx(idx)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition ${
                      idx === activeVaultIdx
                        ? 'border-stone-900 bg-white font-bold text-stone-900 shadow-xs'
                        : 'border-stone-200 bg-white text-stone-700 hover:border-stone-300'
                    }`}
                  >
                    <span className="truncate">
                      {idx + 1}. {p.title}
                    </span>
                    <span className="shrink-0 rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                      {p.stage}
                    </span>
                  </button>
                ))}
              </aside>
            </div>
          )}
        </section>
      ) : (
        /* ================================================================
         * TAB 3: DAILY 2 PRO GAMES — PRACTICE RENGO (Co-Play & Key Guess)
         * ================================================================ */
        <section className="space-y-4">
          {/* Today's 2 Recommended Pro Games Strip */}
          <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-extrabold text-stone-900">
                  🏆 {d.rengo.dailyTwoHeading}
                </h2>
                <p className="text-xs text-stone-500">{d.rengo.dailyTwoDesc}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setProPairOffset((o) => o + 1)}
                  className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-bold text-stone-700 hover:bg-stone-50"
                >
                  ↻ {d.rengo.swapPairBtn}
                </button>
                {proGames.length > 0 && (
                  <select
                    value={activeProGame?.gameKey ?? ''}
                    onChange={(e) => setSelectedProKey(e.target.value)}
                    className="max-w-[240px] rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
                  >
                    {proGames.map((g) => {
                      const mc =
                        analyses.get(toOriginalAnalysisId(g.gameKey))?.moments
                          .length ?? 0;
                      const label =
                        g.blackName || g.whiteName
                          ? `${g.blackName || '?'} vs ${g.whiteName || '?'}`
                          : g.fileName.replace(/\.sgf$/i, '');
                      return (
                        <option key={g.gameKey} value={g.gameKey}>
                          {label} {mc > 0 ? `(✨${mc})` : ''}
                        </option>
                      );
                    })}
                  </select>
                )}
              </div>
            </div>

            {dailyTwoProGames.length > 0 && (
              <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
                {dailyTwoProGames.map((g, idx) => {
                  const isActive = activeProGame?.gameKey === g.gameKey;
                  const isDone = dailyRec.proGamesDoneIds.includes(g.gameKey);
                  const mc =
                    analyses.get(toOriginalAnalysisId(g.gameKey))?.moments
                      .length ?? 0;
                  return (
                    <button
                      key={g.gameKey}
                      type="button"
                      onClick={() => setSelectedProKey(g.gameKey)}
                      className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border p-3 text-left transition ${
                        isActive
                          ? 'border-stone-900 bg-stone-900 text-white shadow-xs'
                          : 'border-stone-200 bg-stone-50 text-stone-800 hover:border-stone-300'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="text-[11px] font-bold opacity-75">
                          {fmt(d.rengo.proSlotLabel, { num: idx + 1 })}
                          {isDone ? ' · ✓' : ''}
                        </p>
                        <p className="truncate text-sm font-extrabold">
                          ● {g.blackName || g.fileName.replace(/\.sgf$/i, '')}
                          {g.whiteName ? ` vs ○ ${g.whiteName}` : ''}
                        </p>
                      </div>
                      {mc > 0 && (
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            isActive
                              ? 'bg-emerald-500/25 text-emerald-200'
                              : 'bg-emerald-100 text-emerald-900'
                          }`}
                        >
                          ✨ {mc}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {!activeProGame || !parsedProGame ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center text-xs text-stone-500">
              {d.rengo.noProGamesHint}
            </div>
          ) : (
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_330px]">
              {/* Big Interactive Rengo Board */}
              <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-extrabold text-stone-900">
                      ● {activeProGame.blackName || activeProGame.fileName}
                      {activeProGame.whiteName
                        ? ` vs ○ ${activeProGame.whiteName}`
                        : ''}{' '}
                      {activeProGame.result ? `(${activeProGame.result})` : ''}
                    </h3>
                    <p className="text-xs text-stone-500">
                      {rengoMode === 'key_moves'
                        ? fmt(d.rengo.keyMoveProgress, {
                            cur: rengoKeyMomentIdx + 1,
                            total: activeProMoments.length,
                            moveNum: rengoMoveIdx + 1,
                          })
                        : fmt(d.rengo.coplayProgress, {
                            moveNum: rengoMoveIdx + 1,
                            total: parsedProGame.moves.length,
                          })}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full bg-stone-100 px-2.5 py-1 text-xs font-bold text-stone-800">
                      {rengoBoard.toPlay === 'B'
                        ? `● ${t.classPage.liveStage.blackToPlay}`
                        : `○ ${t.classPage.liveStage.whiteToPlay}`}
                    </span>
                    <button
                      type="button"
                      onClick={() => setRengoHintActive(true)}
                      className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-900 hover:bg-amber-100"
                    >
                      💡 {d.rengo.hintBtn}
                    </button>
                  </div>
                </div>

                <div className="mx-auto max-w-[580px]">
                  <AuthorGoBoard
                    boardSize={parsedProGame.boardSize}
                    stones={rengoBoard.stones}
                    lastMove={rengoBoard.lastMove}
                    rightMoves={
                      rengoLastGuess?.proMove ? [rengoLastGuess.proMove] : []
                    }
                    wrongMoves={
                      rengoLastGuess?.verdict === 'miss'
                        ? [rengoLastGuess.pt]
                        : []
                    }
                    branchMarkers={
                      rengoHintActive &&
                      !rengoLastGuess &&
                      parsedProGame.moves[rengoMoveIdx]?.type === 'play'
                        ? [
                            {
                              x: (
                                parsedProGame.moves[rengoMoveIdx] as Extract<
                                  GameMove,
                                  { type: 'play' }
                                >
                              ).x,
                              y: (
                                parsedProGame.moves[rengoMoveIdx] as Extract<
                                  GameMove,
                                  { type: 'play' }
                                >
                              ).y,
                              label: '?',
                              outcome: 'right',
                            },
                          ]
                        : []
                    }
                    interactive={
                      rengoMoveIdx < parsedProGame.moves.length &&
                      rengoLastGuess === null
                    }
                    activeTool="play"
                    playColor={rengoBoard.toPlay}
                    onPointAction={(x, y) => handleRengoBoardClick(x, y)}
                    ariaLabel="Rengo Practice Board"
                  />
                </div>

                {/* Guess Result Feedback */}
                {rengoLastGuess && (
                  <div
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs font-bold ${
                      rengoLastGuess.verdict === 'miss'
                        ? 'border-rose-200 bg-rose-50 text-rose-900'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    }`}
                  >
                    <span>
                      {rengoLastGuess.verdict === 'exact'
                        ? `🎯 ${d.rengo.exactProHit}`
                        : rengoLastGuess.verdict === 'good'
                          ? `✨ ${fmt(d.rengo.goodMoveHit, { gtp: rengoLastGuess.proGtp })}`
                          : `📌 ${fmt(d.rengo.missedMoveMsg, { gtp: rengoLastGuess.proGtp })}`}
                    </span>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {rengoLastGuess.verdict === 'miss' && currentRengoMoment && (
                        <button
                          type="button"
                          onClick={() => void handleSaveRengoMomentToVault()}
                          className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-bold text-amber-900 hover:bg-amber-50"
                        >
                          🔒 {d.rengo.addToVaultBtn}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (rengoMode === 'key_moves') {
                            handleRengoNextKeyMoment();
                          } else {
                            advanceCoplayTurn(rengoMoveIdx);
                          }
                        }}
                        className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-[11px] font-bold text-white hover:bg-stone-800"
                      >
                        {d.rengo.nextMoveBtn} →
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Right Column: Rengo Mode & Score Controls */}
              <aside className="space-y-3 rounded-2xl border border-stone-200 bg-stone-50/70 p-4">
                <h3 className="text-sm font-extrabold text-stone-900">
                  🤝 {d.rengo.controlsHeading}
                </h3>

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={activeProMoments.length === 0}
                    onClick={() => setRengoMode('key_moves')}
                    className={`cursor-pointer rounded-xl px-2.5 py-2 text-xs font-bold transition disabled:opacity-40 ${
                      rengoMode === 'key_moves'
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-200 bg-white text-stone-700'
                    }`}
                  >
                    ⚡ {d.rengo.modeKeyMoves}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRengoMode('coplay')}
                    className={`cursor-pointer rounded-xl px-2.5 py-2 text-xs font-bold transition ${
                      rengoMode === 'coplay'
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-200 bg-white text-stone-700'
                    }`}
                  >
                    🤝 {d.rengo.modeCoplay}
                  </button>
                </div>

                {rengoMode === 'coplay' && (
                  <div className="space-y-2 rounded-xl border border-stone-200 bg-white p-3">
                    <div>
                      <p className="text-[11px] font-bold text-stone-500">
                        {d.rengo.yourColorLabel}
                      </p>
                      <div className="mt-1 grid grid-cols-2 gap-1.5">
                        {(['B', 'W'] as const).map((col) => (
                          <button
                            key={col}
                            type="button"
                            onClick={() => setRengoColor(col)}
                            className={`cursor-pointer rounded-lg py-1.5 text-xs font-bold ${
                              rengoColor === col
                                ? 'bg-stone-900 text-white'
                                : 'border border-stone-200 bg-stone-50 text-stone-700'
                            }`}
                          >
                            {col === 'B'
                              ? `● ${t.classPage.liveStage.playBlack}`
                              : `○ ${t.classPage.liveStage.playWhite}`}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <p className="text-[11px] font-bold text-stone-500">
                        {d.rengo.startFromMoveLabel}
                      </p>
                      <div className="mt-1 grid grid-cols-3 gap-1">
                        {[0, 30, 60].map((mv) => (
                          <button
                            key={mv}
                            type="button"
                            onClick={() => setRengoStartMove(mv)}
                            className={`cursor-pointer rounded-lg py-1 text-xs font-bold ${
                              rengoStartMove === mv
                                ? 'bg-amber-600 text-white'
                                : 'border border-stone-200 bg-stone-50 text-stone-700'
                            }`}
                          >
                            #{mv + 1}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* Live Accuracy Metrics */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-xl border border-stone-200 bg-white p-3 text-center">
                    <p className="text-[11px] font-semibold text-stone-500">
                      {d.rengo.accuracyLabel}
                    </p>
                    <p className="mt-1 text-xl font-extrabold text-stone-900">
                      {rengoStats.attempts > 0
                        ? `${Math.round((rengoStats.hits / rengoStats.attempts) * 100)}%`
                        : '—'}
                    </p>
                    <p className="text-[10px] text-stone-400">
                      {rengoStats.hits} / {rengoStats.attempts}
                    </p>
                  </div>
                  <div className="rounded-xl border border-stone-200 bg-white p-3 text-center">
                    <p className="text-[11px] font-semibold text-stone-500">
                      {d.rengo.streakLabel}
                    </p>
                    <p className="mt-1 text-xl font-extrabold text-emerald-700">
                      {rengoStats.streak}
                    </p>
                    <p className="text-[10px] text-stone-400">🔥 streak</p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleMarkProGameDone}
                  className="w-full cursor-pointer rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white shadow-xs hover:bg-emerald-700"
                >
                  ✓ {d.rengo.markDoneBtn}
                </button>
              </aside>
            </div>
          )}
        </section>
      )}
    </main>
  );
}
