import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardPoint,
  type BoardStone,
} from '../components/AuthorGoBoard';
import { VariationTreeGraph } from '../components/VariationTreeGraph';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  normalizeBlackScoreLead,
  replayVariationToStep,
} from '../lib/authorPlayback';
import { importCandidatePack } from '../lib/candidateImport';
import {
  getNodePosition,
  opposite,
  type BoardNode,
  type GameMove,
} from '../lib/goEngine';
import { parsePuzzlePack } from '../lib/packExport';
import { parseSgf, type ParsedSgf } from '../lib/sgf';
import {
  buildUnifiedMoveTree,
  countVariationNodes,
  resolveTreePath,
} from '../lib/variationTree';
import { subscribeToClass } from '../services/classService';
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
import { queryProblemPool } from '../services/poolService';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum';
import type { ClassDoc } from '../types/models';

interface ReviewKeyMoment {
  moveNumber: number;
  puzzle: AuthorDraftPuzzle;
  origin: 'pool' | 'json';
}

function normalizeGameName(raw: string): string {
  const base = raw.replace(/^.*[/\\]/, '').trim().toLowerCase();
  return base.endsWith('.sgf') ? base.slice(0, -4) : base;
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

function stonesFromBoardNode(
  parsed: ParsedSgf,
  node: BoardNode
): { boardSize: number; stones: BoardStone[]; toPlay: StoneColor } {
  const pos = getNodePosition(parsed.tree, node.id, {
    allowResumeAfterPasses: true,
  });
  const stones: BoardStone[] = [];
  for (let y = 0; y < pos.boardSize; y += 1) {
    for (let x = 0; x < pos.boardSize; x += 1) {
      const c = pos.board[y][x];
      if (c) stones.push({ x, y, color: c });
    }
  }
  const toPlay: StoneColor =
    node.move ? opposite(node.move.color) : pos.toPlay;
  return { boardSize: pos.boardSize, stones, toPlay };
}

function parseAiMomentsJson(rawText: string): AuthorDraftPuzzle[] {
  const clean = rawText.replace(/^\uFEFF/, '');
  try {
    return parsePuzzlePack(clean).puzzles;
  } catch {
    // Try candidate pack or raw puzzle array
  }
  const parsed: unknown = JSON.parse(clean);
  try {
    return importCandidatePack(parsed).puzzles;
  } catch {
    // Try raw array or { puzzles }
  }
  if (Array.isArray(parsed)) {
    return parsed as AuthorDraftPuzzle[];
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { puzzles?: unknown }).puzzles)
  ) {
    return (parsed as { puzzles: AuthorDraftPuzzle[] }).puzzles;
  }
  throw new Error(
    'Unsupported JSON format. Upload candidates.json, *_solved.json, or puzzles_ready.json.'
  );
}

function mergeMomentsByMove(
  existing: readonly ReviewKeyMoment[],
  incoming: readonly ReviewKeyMoment[]
): ReviewKeyMoment[] {
  const map = new Map<number, ReviewKeyMoment>();
  for (const m of existing) map.set(m.moveNumber, m);
  for (const next of incoming) {
    const prev = map.get(next.moveNumber);
    if (!prev) {
      map.set(next.moveNumber, next);
      continue;
    }
    // Prefer whichever entry carries a richer variation tree
    const prevNodes = prev.puzzle.moves ? countVariationNodes(prev.puzzle.moves) : 0;
    const nextNodes = next.puzzle.moves ? countVariationNodes(next.puzzle.moves) : 0;
    if (nextNodes >= prevNodes) {
      map.set(next.moveNumber, next);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.moveNumber - b.moveNumber);
}

export function ClassReviewPage() {
  const { classId } = useParams<{ classId: string }>();
  const { profile } = useAuth();
  const { t } = useI18n();
  const isStaff = profile?.role === 'teacher' || profile?.role === 'admin';

  const sgfInputRef = useRef<HTMLInputElement | null>(null);
  const aiInputRef = useRef<HTMLInputElement | null>(null);

  const [classDoc, setClassDoc] = useState<ClassDoc | null>(null);

  // Loaded SGF game state
  const [sgfFileName, setSgfFileName] = useState<string>('');
  const [parsedSgf, setParsedSgf] = useState<ParsedSgf | null>(null);
  const [mainLine, setMainLine] = useState<BoardNode[]>([]);
  const [currentMove, setCurrentMove] = useState<number>(0);

  // Free teacher trial moves played directly on top of mainLine[currentMove]
  const [trialMoves, setTrialMoves] = useState<GameMove[]>([]);

  // Linked AI key moments (auto-matched from Problem Pool or uploaded from Colab JSON)
  const [moments, setMoments] = useState<ReviewKeyMoment[]>([]);
  const [matchingPool, setMatchingPool] = useState(false);

  // Active AI Variation View state (null = main game mode; non-null = viewing AI variation tree)
  const [activeAiMove, setActiveAiMove] = useState<number | null>(null);
  const [aiPath, setAiPath] = useState<number[]>([]);
  const [aiFreeMoves, setAiFreeMoves] = useState<GameMove[]>([]);
  const [zoomLocalAi, setZoomLocalAi] = useState(false);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Live Classroom Next-Move Poll state (teacher pushes position -> sees picks live on Review Board!)
  const [livePoll, setLivePoll] = useState<LivePollDoc | null>(null);
  const [livePicks, setLivePicks] = useState<LivePickDoc[]>([]);
  const [showPickNames, setShowPickNames] = useState(true);
  const [pushingPoll, setPushingPoll] = useState(false);

  useEffect(() => {
    if (!classId) return;
    return subscribeToLivePoll(
      classId,
      (docData) => setLivePoll(docData),
      () => {}
    );
  }, [classId]);

  useEffect(() => {
    if (!classId || !livePoll?.pollId || !livePoll.active) {
      setLivePicks([]);
      return;
    }
    return subscribeToLivePicks(
      classId,
      livePoll.pollId,
      (list) => setLivePicks(list),
      () => {}
    );
  }, [classId, livePoll?.pollId, livePoll?.active]);

  useEffect(() => {
    if (!classId) return;
    return subscribeToClass(
      classId,
      (docData) => setClassDoc(docData),
      () => {}
    );
  }, [classId]);

  const maxMove = Math.max(0, mainLine.length - 1);

  const momentByMove = useMemo(() => {
    const map = new Map<number, ReviewKeyMoment>();
    for (const m of moments) map.set(m.moveNumber, m);
    return map;
  }, [moments]);

  const currentMoveMoment = momentByMove.get(currentMove) ?? null;
  const activeAiMoment =
    activeAiMove !== null ? momentByMove.get(activeAiMove) ?? null : null;

  const autoMatchPoolForGame = useCallback(
    async (fileName: string, silent = false) => {
      if (!isStaff || !fileName) return;
      setMatchingPool(true);
      if (!silent) {
        setError(null);
        setFeedback(null);
      }
      try {
        const poolDocs = await queryProblemPool({
          kind: 'puzzle',
          maxResults: 200,
        });
        const targetNorm = normalizeGameName(fileName);
        const matched: ReviewKeyMoment[] = [];
        for (const p of poolDocs) {
          if (
            p.sourceGame &&
            p.moveNumber !== undefined &&
            normalizeGameName(p.sourceGame) === targetNorm
          ) {
            matched.push({
              moveNumber: p.moveNumber,
              puzzle: p,
              origin: 'pool',
            });
          }
        }
        if (matched.length > 0) {
          setMoments((prev) => mergeMomentsByMove(prev, matched));
        }
        if (!silent || matched.length > 0) {
          setFeedback(
            fmt(t.review.matchedPoolMsg, { count: matched.length })
          );
        }
      } catch (err: unknown) {
        if (!silent) {
          setError(
            err instanceof Error
              ? err.message
              : 'Failed to match AI moments from Problem Pool.'
          );
        }
      } finally {
        setMatchingPool(false);
      }
    },
    [isStaff, t.review.matchedPoolMsg]
  );

  async function handleUploadSgf(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setFeedback(null);
    try {
      const text = await file.text();
      const parsed = parseSgf(text);
      const line = extractMainLine(parsed);
      setSgfFileName(file.name);
      setParsedSgf(parsed);
      setMainLine(line);
      setCurrentMove(0);
      setTrialMoves([]);
      setActiveAiMove(null);
      setAiPath([]);
      setAiFreeMoves([]);
      setMoments([]);
      setFeedback(
        fmt(t.review.sgfLoadedMsg, {
          file: file.name,
          moves: Math.max(0, line.length - 1),
        })
      );
      if (isStaff) {
        void autoMatchPoolForGame(file.name, true);
      }
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Failed to parse SGF file.'
      );
    }
  }

  async function handleUploadAiJson(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setFeedback(null);
    try {
      const text = await file.text();
      const puzzles = parseAiMomentsJson(text);
      const withMoveNum = puzzles.filter(
        (p) => typeof p.moveNumber === 'number' && p.moveNumber >= 1
      );
      if (withMoveNum.length === 0) {
        throw new Error(
          'JSON file contains no puzzles with moveNumber metadata.'
        );
      }

      const targetNorm = sgfFileName ? normalizeGameName(sgfFileName) : '';
      const exactMatches = targetNorm
        ? withMoveNum.filter(
            (p) =>
              p.sourceGame && normalizeGameName(p.sourceGame) === targetNorm
          )
        : [];

      const chosen = exactMatches.length > 0 ? exactMatches : withMoveNum;
      const incoming: ReviewKeyMoment[] = chosen.map((p) => ({
        moveNumber: p.moveNumber!,
        puzzle: p,
        origin: 'json',
      }));

      setMoments((prev) => mergeMomentsByMove(prev, incoming));
      setFeedback(
        fmt(
          exactMatches.length > 0 || !targetNorm
            ? t.review.importedJsonMsg
            : t.review.importedJsonFallbackMsg,
          { count: incoming.length, file: file.name }
        )
      );
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Failed to parse AI JSON file.'
      );
    }
  }

  const jumpToMainMove = useCallback(
    (targetMove: number) => {
      const clamped = Math.max(0, Math.min(maxMove, targetMove));
      setActiveAiMove(null);
      setAiPath([]);
      setAiFreeMoves([]);
      setTrialMoves([]);
      setCurrentMove(clamped);
    },
    [maxMove]
  );

  const openAiVariationAt = useCallback(
    (moveNum: number) => {
      const clamped = Math.max(0, Math.min(maxMove, moveNum));
      setCurrentMove(clamped);
      setTrialMoves([]);
      setActiveAiMove(moveNum);
      setAiPath([]);
      setAiFreeMoves([]);
    },
    [maxMove]
  );

  const returnToMainGame = useCallback(() => {
    setActiveAiMove(null);
    setAiPath([]);
    setAiFreeMoves([]);
    setTrialMoves([]);
  }, []);

  // Build Main Game position (plus optional Teacher Free Trial stones!)
  const mainBasePosition = useMemo(() => {
    if (!parsedSgf || mainLine.length === 0) return null;
    const node = mainLine[Math.max(0, Math.min(mainLine.length - 1, currentMove))];
    const base = stonesFromBoardNode(parsedSgf, node);
    const lastMove: BoardPoint | null =
      node.move && node.move.type === 'play'
        ? { x: node.move.x, y: node.move.y }
        : null;
    return { ...base, lastMove };
  }, [parsedSgf, mainLine, currentMove]);

  const mainSnapshot = useMemo(() => {
    if (!mainBasePosition) return null;
    if (trialMoves.length === 0) {
      return {
        boardSize: mainBasePosition.boardSize,
        stones: mainBasePosition.stones,
        toPlay: mainBasePosition.toPlay,
        lastMove: mainBasePosition.lastMove,
      };
    }
    const snap = replayVariationToStep(
      mainBasePosition.boardSize,
      mainBasePosition.stones,
      mainBasePosition.toPlay,
      trialMoves,
      trialMoves.length
    );
    return {
      boardSize: mainBasePosition.boardSize,
      stones: snap.stones,
      toPlay: snap.toPlay,
      lastMove: snap.lastMove,
    };
  }, [mainBasePosition, trialMoves]);

  // Build AI Variation Mode position (anchored cleanly to pre-move before activeAiMove!)
  const aiMoveTree = useMemo(
    () => (activeAiMoment ? buildUnifiedMoveTree(activeAiMoment.puzzle) : []),
    [activeAiMoment]
  );

  const aiResolved = useMemo(
    () => resolveTreePath(aiMoveTree, aiPath),
    [aiMoveTree, aiPath]
  );

  const aiAllMoves = useMemo(
    () => [...aiResolved.moves, ...aiFreeMoves],
    [aiResolved.moves, aiFreeMoves]
  );

  const aiPreMoveBase = useMemo(() => {
    if (!activeAiMoment) return null;
    // Prefer exact SGF pre-move position if SGF is loaded and boardSize matches
    if (
      parsedSgf &&
      mainLine.length > 0 &&
      activeAiMoment.moveNumber >= 1 &&
      activeAiMoment.moveNumber < mainLine.length
    ) {
      const preNode = mainLine[activeAiMoment.moveNumber - 1];
      const base = stonesFromBoardNode(parsedSgf, preNode);
      if (base.boardSize === activeAiMoment.puzzle.boardSize) {
        return {
          boardSize: base.boardSize,
          stones: base.stones,
          toPlay: activeAiMoment.puzzle.toPlay,
        };
      }
    }
    return {
      boardSize: activeAiMoment.puzzle.boardSize,
      stones: activeAiMoment.puzzle.stones,
      toPlay: activeAiMoment.puzzle.toPlay,
    };
  }, [activeAiMoment, parsedSgf, mainLine]);

  const aiSnapshot = useMemo(() => {
    if (!aiPreMoveBase) return null;
    const snap = replayVariationToStep(
      aiPreMoveBase.boardSize,
      aiPreMoveBase.stones,
      aiPreMoveBase.toPlay,
      aiAllMoves,
      aiAllMoves.length
    );
    return {
      boardSize: aiPreMoveBase.boardSize,
      stones: snap.stones,
      toPlay: snap.toPlay,
      lastMove: snap.lastMove,
    };
  }, [aiPreMoveBase, aiAllMoves]);

  const aiBranchMarkers = useMemo<BoardBranchMarker[]>(() => {
    if (!activeAiMoment || aiFreeMoves.length > 0) return [];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const out: BoardBranchMarker[] = [];
    aiResolved.children.forEach((child, idx) => {
      if (!child.pass && child.x !== undefined && child.y !== undefined) {
        out.push({
          x: child.x,
          y: child.y,
          label: letters[idx] ?? String(idx + 1),
          outcome: child.outcome,
        });
      }
    });
    return out;
  }, [activeAiMoment, aiFreeMoves.length, aiResolved.children]);

  const aiCropBounds = useMemo(() => {
    if (!activeAiMoment || !zoomLocalAi || activeAiMoment.puzzle.boardSize <= 9) {
      return null;
    }
    if (activeAiMoment.puzzle.focusBox) return activeAiMoment.puzzle.focusBox;
    const focusPts: BoardPoint[] = [];
    for (const m of activeAiMoment.puzzle.rightMoves ?? []) {
      if (!('type' in m)) focusPts.push({ x: m.x, y: m.y });
    }
    for (const m of activeAiMoment.puzzle.wrongMoves ?? []) {
      if (!('type' in m)) focusPts.push({ x: m.x, y: m.y });
    }
    for (const root of aiMoveTree) {
      if (!root.pass && root.x !== undefined && root.y !== undefined) {
        focusPts.push({ x: root.x, y: root.y });
      }
    }
    if (focusPts.length === 0) return null;
    return computeCropBounds(activeAiMoment.puzzle.boardSize, focusPts, 4);
  }, [activeAiMoment, zoomLocalAi, aiMoveTree]);

  const displayedAiWinrate = useMemo(() => {
    if (!activeAiMoment) return null;
    if (aiResolved.node?.blackWinrate !== undefined) {
      return {
        blackWinrate: aiResolved.node.blackWinrate,
        blackScoreLead: aiResolved.node.blackScoreLead,
      };
    }
    const firstRoot = aiMoveTree.find((n) => n.blackWinrate !== undefined);
    const fallbackLead = normalizeBlackScoreLead(
      activeAiMoment.puzzle.scoreLead,
      activeAiMoment.puzzle.toPlay
    );
    if (firstRoot?.blackWinrate !== undefined) {
      return {
        blackWinrate: firstRoot.blackWinrate,
        blackScoreLead: firstRoot.blackScoreLead ?? fallbackLead,
      };
    }
    return null;
  }, [activeAiMoment, aiResolved.node, aiMoveTree]);

  const handleAiStepBack = useCallback(() => {
    if (aiFreeMoves.length > 0) {
      setAiFreeMoves((prev) => prev.slice(0, -1));
    } else if (aiPath.length > 0) {
      setAiPath((prev) => prev.slice(0, -1));
    }
  }, [aiFreeMoves.length, aiPath.length]);

  const handleAiStepForward = useCallback(() => {
    if (aiFreeMoves.length > 0 || aiResolved.children.length === 0) return;
    setAiPath((prev) => [...prev, 0]);
  }, [aiFreeMoves.length, aiResolved.children.length]);

  const handleAiJumpEnd = useCallback(() => {
    if (aiFreeMoves.length > 0) return;
    const next = [...aiPath];
    let children = aiResolved.children;
    let guard = 0;
    while (children.length > 0 && guard < 40) {
      next.push(0);
      children = children[0].children;
      guard += 1;
    }
    setAiPath(next);
  }, [aiFreeMoves.length, aiPath, aiResolved.children]);

  // Keyboard shortcuts for effortless live Zoom teaching
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if (e.key === 'Escape') {
        if (activeAiMove !== null || trialMoves.length > 0) {
          e.preventDefault();
          returnToMainGame();
        }
        return;
      }

      if (e.key === ' ') {
        if (activeAiMove !== null) {
          e.preventDefault();
          returnToMainGame();
        } else if (currentMoveMoment) {
          e.preventDefault();
          openAiVariationAt(currentMoveMoment.moveNumber);
        }
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (activeAiMove !== null) {
          handleAiStepBack();
        } else if (trialMoves.length > 0) {
          setTrialMoves((prev) => prev.slice(0, -1));
        } else {
          setCurrentMove((m) => Math.max(0, m - 1));
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (activeAiMove !== null) {
          handleAiStepForward();
        } else {
          setTrialMoves([]);
          setCurrentMove((m) => Math.min(maxMove, m + 1));
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeAiMove,
    trialMoves.length,
    currentMoveMoment,
    maxMove,
    returnToMainGame,
    openAiVariationAt,
    handleAiStepBack,
    handleAiStepForward,
  ]);

  function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    // AI Variation Mode click
    if (activeAiMoment && aiSnapshot && aiPreMoveBase) {
      if (button === 'right') {
        handleAiStepBack();
        return;
      }
      if (aiFreeMoves.length === 0) {
        const childIdx = aiResolved.children.findIndex(
          (c) => !c.pass && c.x === x && c.y === y
        );
        if (childIdx >= 0) {
          setAiPath((prev) => [...prev, childIdx]);
          return;
        }
      }
      const nextMove: GameMove = {
        type: 'play',
        color: aiSnapshot.toPlay,
        x,
        y,
      };
      const candidate = [...aiAllMoves, nextMove];
      const check = replayVariationToStep(
        aiPreMoveBase.boardSize,
        aiPreMoveBase.stones,
        aiPreMoveBase.toPlay,
        candidate,
        candidate.length
      );
      if (check.error) return;
      setAiFreeMoves((prev) => [...prev, nextMove]);
      return;
    }

    // Main Game Free Trial Sandbox click
    if (!mainBasePosition || !mainSnapshot) return;
    if (button === 'right') {
      if (trialMoves.length > 0) {
        setTrialMoves((prev) => prev.slice(0, -1));
      } else {
        setCurrentMove((m) => Math.max(0, m - 1));
      }
      return;
    }
    const nextMove: GameMove = {
      type: 'play',
      color: mainSnapshot.toPlay,
      x,
      y,
    };
    const candidate = [...trialMoves, nextMove];
    const check = replayVariationToStep(
      mainBasePosition.boardSize,
      mainBasePosition.stones,
      mainBasePosition.toPlay,
      candidate,
      candidate.length
    );
    if (check.error) return;
    setTrialMoves(candidate);
  }

  const activeBoardView = activeAiMoment ? aiSnapshot : mainSnapshot;

  const liveBoardPickMarkers = useMemo(
    () => (livePoll?.active ? aggregatePicksByPoint(livePicks) : []),
    [livePoll?.active, livePicks]
  );

  async function handlePushPositionToClass() {
    if (!classId || !profile || !activeBoardView) return;
    setPushingPoll(true);
    setError(null);
    try {
      const rightPts: BoardPoint[] = activeAiMoment
        ? (activeAiMoment.puzzle.rightMoves ?? []).flatMap((m) =>
            'type' in m ? [] : [{ x: m.x, y: m.y }]
          )
        : currentMoveMoment
          ? (currentMoveMoment.puzzle.rightMoves ?? []).flatMap((m) =>
              'type' in m ? [] : [{ x: m.x, y: m.y }]
            )
          : [];
      await publishLivePoll({
        classId,
        actorUid: profile.uid,
        title: `${sgfFileName || 'Game Review'} · #${activeAiMoment ? activeAiMoment.moveNumber : currentMove}`,
        boardSize: activeBoardView.boardSize,
        toPlay: activeBoardView.toPlay,
        objective: activeAiMoment?.puzzle.objective ?? '',
        stones: activeBoardView.stones,
        lastMove: activeBoardView.lastMove,
        rightPoints: rightPts,
        cropBounds: activeAiMoment ? aiCropBounds : null,
      });
      setFeedback(t.livePick.pushedMsg);
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Failed to push position to class.'
      );
    } finally {
      setPushingPoll(false);
    }
  }

  return (
    <main className="mx-auto max-w-7xl space-y-4 px-4 py-6 sm:px-6">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-5 py-3.5 shadow-xs">
        <div className="min-w-0">
          <Link
            to={`/academy/class/${classId}`}
            className="text-xs font-semibold text-stone-500 hover:text-stone-900"
          >
            {t.review.backToClass}
          </Link>
          <h1 className="mt-0.5 text-lg font-bold text-stone-900">
            📖 {classDoc ? `${classDoc.name} · ` : ''}
            {t.review.pageTitle}
          </h1>
          <p className="text-xs text-stone-500">{t.review.pageSubtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={sgfInputRef}
            type="file"
            accept=".sgf,text/plain"
            onChange={(e) => void handleUploadSgf(e)}
            className="hidden"
          />
          <input
            ref={aiInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => void handleUploadAiJson(e)}
            className="hidden"
          />

          <button
            type="button"
            onClick={() => sgfInputRef.current?.click()}
            className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-stone-800"
          >
            {t.review.uploadSgfBtn}
          </button>

          <button
            type="button"
            onClick={() => aiInputRef.current?.click()}
            className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-900 hover:bg-amber-100"
          >
            {t.review.uploadAiBtn}
          </button>

          {isStaff && sgfFileName && (
            <button
              type="button"
              disabled={matchingPool}
              onClick={() => void autoMatchPoolForGame(sgfFileName, false)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-50"
            >
              {matchingPool ? t.review.matchingPool : t.review.matchPoolBtn}
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs font-medium text-emerald-900">
          {feedback}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs font-medium text-red-900">
          {error}
        </div>
      )}

      {!parsedSgf || !activeBoardView ? (
        <section className="rounded-2xl border-2 border-dashed border-stone-300 bg-white p-12 text-center">
          <h2 className="text-base font-bold text-stone-900">
            {t.review.emptyTitle}
          </h2>
          <p className="mx-auto mt-2 max-w-xl text-xs leading-relaxed text-stone-500">
            {t.review.emptyDesc}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => sgfInputRef.current?.click()}
              className="cursor-pointer rounded-lg bg-stone-900 px-5 py-2.5 text-xs font-bold text-white hover:bg-stone-800"
            >
              {t.review.uploadSgfBtn}
            </button>
          </div>
        </section>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_370px]">
          {/* LEFT / MAIN BOARD STAGE */}
          <section className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs sm:p-5">
            {/* Game Metadata & Mode Status Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {activeAiMoment ? (
                  <span className="rounded-full bg-indigo-700 px-3 py-1 text-xs font-bold text-white">
                    ⚡{' '}
                    {fmt(t.review.modeAiVariation, {
                      num: activeAiMoment.moveNumber,
                    })}
                  </span>
                ) : trialMoves.length > 0 ? (
                  <span className="rounded-full bg-amber-600 px-3 py-1 text-xs font-bold text-white">
                    {fmt(t.review.modeTrialSandbox, {
                      count: trialMoves.length,
                    })}
                  </span>
                ) : (
                  <span className="rounded-full bg-stone-900 px-3 py-1 text-xs font-bold text-white">
                    {t.review.modeMainGame}
                  </span>
                )}

                <span className="text-xs font-semibold text-stone-800">
                  ● {parsedSgf.metadata.blackName || 'Black'} vs ○{' '}
                  {parsedSgf.metadata.whiteName || 'White'}
                  {parsedSgf.metadata.result
                    ? ` · ${parsedSgf.metadata.result}`
                    : ''}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {isStaff && (
                  <button
                    type="button"
                    disabled={pushingPoll}
                    onClick={() => void handlePushPositionToClass()}
                    className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {t.livePick.pushToClassBtn}
                  </button>
                )}
                {activeAiMoment && activeAiMoment.puzzle.boardSize > 9 && (
                  <button
                    type="button"
                    onClick={() => setZoomLocalAi((z) => !z)}
                    className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                  >
                    {zoomLocalAi
                      ? t.author.tagging.studio.zoomFull
                      : t.author.tagging.studio.zoomLocal}
                  </button>
                )}

                {activeAiMoment && (
                  <button
                    type="button"
                    onClick={returnToMainGame}
                    className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-bold text-white hover:bg-stone-800"
                  >
                    {fmt(t.review.returnToMainBtn, {
                      num: activeAiMoment.moveNumber,
                    })}
                  </button>
                )}

                {!activeAiMoment && trialMoves.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setTrialMoves([])}
                    className="cursor-pointer rounded-lg border border-amber-400 bg-amber-50 px-3 py-1 text-xs font-bold text-amber-900 hover:bg-amber-100"
                  >
                    {fmt(t.review.clearTrialBtn, { num: currentMove })}
                  </button>
                )}
              </div>
            </div>

            {/* Non-Intrusive AI Key Moment Banner when stepping onto a flagged move */}
            {!activeAiMoment && currentMoveMoment && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-extrabold text-indigo-950">
                      ⚡{' '}
                      {fmt(t.review.aiMomentBannerTitle, {
                        num: currentMoveMoment.moveNumber,
                      })}
                    </span>
                    {(currentMoveMoment.puzzle.aiHighlight ?? []).map((h) => (
                      <span
                        key={h}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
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
                    {currentMoveMoment.puzzle.winrateDrop !== undefined &&
                      currentMoveMoment.puzzle.winrateDrop > 0 && (
                        <span className="font-mono text-[11px] font-semibold text-rose-700">
                          WR -{currentMoveMoment.puzzle.winrateDrop.toFixed(1)}%
                        </span>
                      )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-indigo-900/80">
                    {t.review.aiMomentBannerHint}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => openAiVariationAt(currentMoveMoment.moveNumber)}
                  className="shrink-0 cursor-pointer rounded-lg bg-indigo-700 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-indigo-800"
                >
                  {t.review.switchToAiBtn}
                </button>
              </div>
            )}

            {/* Winrate Bar in AI Variation Mode */}
            {activeAiMoment && displayedAiWinrate && (
              <div className="rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2">
                <div className="flex items-center justify-between text-xs font-bold">
                  <span className="text-stone-900">
                    ●{' '}
                    {fmt(t.author.tagging.studio.winrateBlack, {
                      pct: displayedAiWinrate.blackWinrate.toFixed(1),
                    })}
                  </span>
                  {displayedAiWinrate.blackScoreLead !== undefined && (
                    <span className="font-mono text-[11px] text-stone-600">
                      {displayedAiWinrate.blackScoreLead >= 0
                        ? fmt(t.author.tagging.studio.scoreBlackLead, {
                            pts: displayedAiWinrate.blackScoreLead.toFixed(1),
                          })
                        : fmt(t.author.tagging.studio.scoreWhiteLead, {
                            pts: Math.abs(
                              displayedAiWinrate.blackScoreLead
                            ).toFixed(1),
                          })}
                    </span>
                  )}
                  <span className="text-stone-600">
                    {fmt(t.author.tagging.studio.winrateWhite, {
                      pct: (100 - displayedAiWinrate.blackWinrate).toFixed(1),
                    })}{' '}
                    ○
                  </span>
                </div>
                <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-stone-200">
                  <div
                    className="h-full bg-stone-900 transition-all"
                    style={{
                      width: `${Math.max(0, Math.min(100, displayedAiWinrate.blackWinrate))}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {/* Interactive Go Board */}
            <div className="mx-auto max-w-[600px]">
              <AuthorGoBoard
                boardSize={activeBoardView.boardSize}
                stones={activeBoardView.stones}
                lastMove={activeBoardView.lastMove}
                branchMarkers={aiBranchMarkers}
                studentPicks={liveBoardPickMarkers}
                showPickNames={showPickNames}
                cropBounds={activeAiMoment ? aiCropBounds : null}
                interactive
                activeTool="play"
                playColor={activeBoardView.toPlay}
                onPointAction={handleBoardClick}
                ariaLabel={sgfFileName || t.review.pageTitle}
              />
            </div>

            {/* Playback Controls: Main Game Timeline OR AI Variation Stepper */}
            {activeAiMoment ? (
              <div className="space-y-1.5 rounded-xl bg-stone-50 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={aiAllMoves.length === 0}
                      onClick={() => {
                        setAiPath([]);
                        setAiFreeMoves([]);
                      }}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2.5 py-1 font-mono text-xs hover:bg-stone-100 disabled:opacity-35"
                    >
                      |&lt;
                    </button>
                    <button
                      type="button"
                      disabled={aiAllMoves.length === 0}
                      onClick={handleAiStepBack}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-3.5 py-1 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-35"
                    >
                      &lt;
                    </button>
                    <button
                      type="button"
                      disabled={
                        aiFreeMoves.length > 0 || aiResolved.children.length === 0
                      }
                      onClick={handleAiStepForward}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-3.5 py-1 font-mono text-xs font-bold hover:bg-stone-100 disabled:opacity-35"
                    >
                      &gt;
                    </button>
                    <button
                      type="button"
                      disabled={
                        aiFreeMoves.length > 0 || aiResolved.children.length === 0
                      }
                      onClick={handleAiJumpEnd}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2.5 py-1 font-mono text-xs hover:bg-stone-100 disabled:opacity-35"
                    >
                      &gt;|
                    </button>
                  </div>
                  <span className="font-mono text-xs font-bold text-stone-700">
                    #{aiAllMoves.length}
                    {aiFreeMoves.length > 0 ? ' (free)' : ''}
                  </span>
                </div>
                <p className="text-[11px] text-stone-500">{t.review.aiTreeHint}</p>
              </div>
            ) : (
              <div className="space-y-2 rounded-xl bg-stone-50 px-3.5 py-3">
                {/* Timeline Scrubber + AI Key Moment Marker Pins */}
                <div className="relative pt-1 pb-3">
                  <input
                    type="range"
                    min={0}
                    max={maxMove}
                    value={currentMove}
                    onChange={(e) => jumpToMainMove(Number(e.target.value))}
                    aria-label={t.review.modeMainGame}
                    className="h-1.5 w-full cursor-pointer accent-stone-900"
                  />
                  {maxMove > 0 && moments.length > 0 && (
                    <div className="pointer-events-none relative mt-0.5 h-3 w-full">
                      {moments.map((m) => {
                        const pct = Math.max(
                          0,
                          Math.min(100, (m.moveNumber / maxMove) * 100)
                        );
                        const isBrilliant = (m.puzzle.aiHighlight ?? []).includes(
                          '妙手'
                        );
                        const isBlunder = (m.puzzle.aiHighlight ?? []).includes(
                          '恶手'
                        );
                        const dotColor = isBlunder
                          ? 'bg-rose-500 ring-rose-200'
                          : isBrilliant
                            ? 'bg-emerald-500 ring-emerald-200'
                            : 'bg-amber-500 ring-amber-200';
                        return (
                          <button
                            key={m.moveNumber}
                            type="button"
                            onClick={() => jumpToMainMove(m.moveNumber)}
                            title={`#${m.moveNumber} · ${m.puzzle.title}`}
                            style={{ left: `${pct}%` }}
                            className={`pointer-events-auto absolute top-0 h-2.5 w-2.5 -translate-x-1/2 cursor-pointer rounded-full ring-2 transition hover:scale-125 ${dotColor}`}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Main Game Transport Buttons */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => jumpToMainMove(0)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs hover:bg-stone-100"
                    >
                      |&lt;
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToMainMove(currentMove - 5)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs hover:bg-stone-100"
                    >
                      -5
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToMainMove(currentMove - 1)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-3.5 py-1 font-mono text-xs font-bold hover:bg-stone-100"
                    >
                      &lt;
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToMainMove(currentMove + 1)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-3.5 py-1 font-mono text-xs font-bold hover:bg-stone-100"
                    >
                      &gt;
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToMainMove(currentMove + 5)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs hover:bg-stone-100"
                    >
                      +5
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToMainMove(maxMove)}
                      className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs hover:bg-stone-100"
                    >
                      &gt;|
                    </button>
                  </div>

                  <span className="font-mono text-xs font-bold text-stone-700">
                    {fmt(t.review.moveCounter, {
                      current: currentMove,
                      total: maxMove,
                    })}
                  </span>
                </div>

                <p className="text-[11px] text-stone-500">
                  {t.review.sandboxHint}
                </p>
              </div>
            )}

            <p className="text-center text-[10px] text-stone-400">
              {t.review.shortcutHint}
            </p>
          </section>

          {/* RIGHT DOCK: Live Student Picks (when pushed) + AI Variation Tree + Key Moments */}
          <aside className="space-y-4">
            {isStaff && livePoll?.active && classId && (
              <div className="space-y-2.5 rounded-2xl border border-emerald-200 bg-emerald-50/50 p-3.5 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-extrabold text-emerald-950">
                    🎯 {fmt(t.livePick.picksHeading, { count: livePicks.length })}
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
                        onClick={() => void setLivePollReveal(classId, true)}
                        className="cursor-pointer rounded bg-indigo-700 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-indigo-800"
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
                      onClick={() => void closeLivePoll(classId)}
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
                  <ul className="max-h-36 divide-y divide-emerald-100 overflow-y-auto rounded-lg bg-white px-2.5">
                    {livePicks.map((p) => (
                      <li
                        key={p.studentUid}
                        className="flex items-center justify-between gap-2 py-1 text-xs"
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

            {activeAiMoment && (
              <div className="space-y-3">
                <VariationTreeGraph
                  roots={aiMoveTree}
                  boardSize={activeAiMoment.puzzle.boardSize}
                  activePath={aiPath}
                  onSelectPath={(path) => {
                    setAiFreeMoves([]);
                    setAiPath(path);
                  }}
                />

                {(activeAiMoment.puzzle.explanation ||
                  activeAiMoment.puzzle.aiSummary) && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3 text-xs text-stone-700">
                    <p className="font-semibold text-amber-900">
                      {t.author.tagging.studio.explanationLabel}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap leading-relaxed">
                      {activeAiMoment.puzzle.explanation ||
                        activeAiMoment.puzzle.aiSummary}
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* AI Key Moments Chronological Panel */}
            <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="text-xs font-bold uppercase tracking-wide text-stone-700">
                  ⚡ {fmt(t.review.momentsHeading, { count: moments.length })}
                </h2>
              </div>

              {moments.length === 0 ? (
                <p className="rounded-xl border border-dashed border-stone-200 px-3 py-6 text-center text-xs leading-relaxed text-stone-500">
                  {t.review.momentsEmpty}
                </p>
              ) : (
                <ul className="max-h-[460px] space-y-2 overflow-y-auto pr-0.5">
                  {moments.map((m) => {
                    const isAtMove = currentMove === m.moveNumber;
                    const isViewingAi = activeAiMove === m.moveNumber;
                    return (
                      <li
                        key={m.moveNumber}
                        className={`rounded-xl border p-2.5 text-xs transition ${
                          isViewingAi
                            ? 'border-indigo-500 bg-indigo-50/80 shadow-xs'
                            : isAtMove
                              ? 'border-amber-400 bg-amber-50/60'
                              : 'border-stone-200 bg-stone-50/40 hover:border-stone-300'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="rounded bg-stone-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                              #{m.moveNumber}
                            </span>
                            {(m.puzzle.aiHighlight ?? []).map((h) => (
                              <span
                                key={h}
                                className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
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
                            <span className="rounded bg-stone-200/80 px-1 py-0.5 text-[9px] font-semibold text-stone-600">
                              {m.origin === 'pool'
                                ? t.review.sourcePoolBadge
                                : t.review.sourceJsonBadge}
                            </span>
                          </div>

                          {m.puzzle.winrateDrop !== undefined &&
                            m.puzzle.winrateDrop > 0 && (
                              <span className="shrink-0 font-mono text-[10px] font-semibold text-rose-700">
                                -{m.puzzle.winrateDrop.toFixed(1)}%
                              </span>
                            )}
                        </div>

                        {m.puzzle.objective && (
                          <p className="mt-1 truncate text-[11px] text-stone-600">
                            {m.puzzle.objective}
                          </p>
                        )}

                        <div className="mt-2 flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => jumpToMainMove(m.moveNumber)}
                            className="flex-1 cursor-pointer rounded-md border border-stone-300 bg-white py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                          >
                            {t.review.jumpBtn}
                          </button>
                          <button
                            type="button"
                            onClick={() => openAiVariationAt(m.moveNumber)}
                            className={`flex-1 cursor-pointer rounded-md py-1 text-[11px] font-bold transition ${
                              isViewingAi
                                ? 'bg-indigo-700 text-white'
                                : 'bg-indigo-600 text-white hover:bg-indigo-700'
                            }`}
                          >
                            ⚡ {t.review.aiTreeBtn}
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
        </div>
      )}
    </main>
  );
}

export default ClassReviewPage;
