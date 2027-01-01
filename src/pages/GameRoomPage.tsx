import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AuthorGoBoard,
  type BoardPoint,
  type BoardStone,
} from '../components/AuthorGoBoard';
import { UnfinishedGameModal } from '../components/UnfinishedGameModal';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  detectUnfinishedGame,
  estimateUnfinishedBoard,
  getConnectedGroupKeys,
  replayPositionWithCaptures,
  scoreGoPosition,
  type MonteCarloEstimate,
  type ScoreResult,
} from '../lib/goScoring';
import {
  isConfirmMoveEnabled,
  subscribeConfirmMoveEnabled,
  toggleConfirmMoveEnabled,
} from '../lib/confirmMovePref';
import { automaticVerdict, canResumePlay, storedScore } from '../lib/gameState';
import { playCorrectChime, playStoneClick } from '../lib/stoneSound';
import { subscribeToClass } from '../services/classService';
import { decodeOwnershipMap } from '../services/gameAnalysisService';
import { confirmMutualEndWithJudgment } from '../services/gameEndHelper';
import {
  agreeToScoring,
  applyScoringPrecisionEstimate,
  cancelMutualEndGame,
  cancelOpenGame,
  claimTimeoutWin,
  computeRemainingClock,
  joinOpenGame,
  markGameReviewed,
  requestMutualEndGame,
  requestScoringDispute,
  resignGame,
  resolveTurnStartMs,
  resumeGameFromScoring,
  setGameReviewRequested,
  setScoringEstimateMode,
  startScheduledGame,
  submitGameMove,
  subscribeToGame,
  teacherAdjudicateScore,
  teacherEnterScoring,
  teacherManualVerdict,
  toggleScoringDeadGroup,
} from '../services/gameService';
import {
  checkPositionWhatIf,
  isCpuWhatIfConfigured,
  type LivePositionCheckResult,
} from '../services/positionCheckService';
import {
  isCpuScoringConfigured,
  requestCpuScore,
} from '../services/scoreService';
import type { ClassDoc } from '../types/models';
import type { GameDoc } from '../types/phase3';

function formatClockText(
  mainSec: number,
  periods: number,
  byoYomiLeftSec: number,
  hasByoYomi: boolean
): string {
  if (mainSec > 0) {
    const m = Math.floor(mainSec / 60);
    const s = mainSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  if (hasByoYomi && periods > 0) {
    return `${byoYomiLeftSec}s (${periods}×)`;
  }
  return '0:00';
}

function downloadSgf(sgf: string, fileName: string) {
  const blob = new Blob([sgf], { type: 'application/x-go-sgf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function GameRoomPage() {
  const { classId, gameId } = useParams<{ classId: string; gameId: string }>();
  const navigate = useNavigate();
  const { profile } = useAuth();
  const { locale, t } = useI18n();
  const [confirmMoveOn, setConfirmMoveOn] = useState<boolean>(() =>
    isConfirmMoveEnabled()
  );
  useEffect(() => subscribeConfirmMoveEnabled(setConfirmMoveOn), []);

  const [classDoc, setClassDoc] = useState<ClassDoc | null>(null);
  const [game, setGame] = useState<GameDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [subRetry, setSubRetry] = useState(0);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showLiveEstimate, setShowLiveEstimate] = useState(false);
  const [unfinishedPrompt, setUnfinishedPrompt] = useState<{
    openBorderCount: number;
  } | null>(null);
  const [judgingEndGame, setJudgingEndGame] = useState(false);
  const [teacherJudge, setTeacherJudge] = useState<{
    key: string;
    result: LivePositionCheckResult;
  } | null>(null);
  const [teacherJudgeLoading, setTeacherJudgeLoading] = useState(false);
  const teacherJudgeAbortRef = useRef<AbortController | null>(null);
  const [cpuEstimate, setCpuEstimate] = useState<{
    key: string;
    estimate: MonteCarloEstimate;
  } | null>(null);
  const [scoringRefining, setScoringRefining] = useState(false);
  const cpuRequestedKeyRef = useRef<string | null>(null);
  const [manualMargin, setManualMargin] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!classId) return;
    return subscribeToClass(
      classId,
      (docData) => setClassDoc(docData),
      () => {}
    );
  }, [classId]);

  useEffect(() => {
    if (!gameId || !profile?.uid) return;
    setLoading(true);
    setError(null);
    let retryTimer: number | null = null;
    const unsub = subscribeToGame(
      gameId,
      (docData) => {
        setGame(docData);
        setLoading(false);
      },
      (err) => {
        if (subRetry < 1) {
          retryTimer = window.setTimeout(() => setSubRetry((n) => n + 1), 650);
          return;
        }
        setError(err.message);
        setLoading(false);
      }
    );
    return () => {
      unsub();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [gameId, profile?.uid, subRetry]);

  // 1-second local UI clock tick (zero Firestore writes!)
  useEffect(() => {
    if (!game || game.status !== 'active' || !game.clock || !game.timeControl) {
      return;
    }
    const tid = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(tid);
  }, [game]);

  const canManage =
    profile !== null &&
    classDoc !== null &&
    (profile.role === 'admin' ||
      (profile.role === 'teacher' && classDoc.teacherId === profile.uid));

  const replayed = useMemo(() => {
    if (!game) return null;
    return replayPositionWithCaptures(game.boardSize, game.moves, game.handicap);
  }, [game]);

  const boardStones = useMemo<BoardStone[]>(() => {
    if (!replayed) return [];
    const list: BoardStone[] = [];
    for (let y = 0; y < replayed.board.length; y += 1) {
      for (let x = 0; x < replayed.board[y].length; x += 1) {
        const c = replayed.board[y][x];
        if (c) list.push({ x, y, color: c });
      }
    }
    return list;
  }, [replayed]);

  const lastMove = useMemo<BoardPoint | null>(() => {
    if (!game || game.moves.length === 0) return null;
    const last = game.moves[game.moves.length - 1];
    return last.type === 'play' ? { x: last.x, y: last.y } : null;
  }, [game]);

  const scoringPosKey = game
    ? `${game.id}:${game.status}:${game.moves.length}`
    : null;
  const matchedCpuEstimate =
    cpuEstimate && cpuEstimate.key === scoringPosKey
      ? cpuEstimate.estimate
      : undefined;

  const latestGameRef = useRef(game);
  const latestReplayedRef = useRef(replayed);
  latestGameRef.current = game;
  latestReplayedRef.current = replayed;

  const gameStatusVal = game?.status;
  const gamePrecisionAppliedVal = Boolean(game?.scoring?.precisionApplied);
  const isParticipantVal = Boolean(
    profile?.uid &&
      game &&
      (profile.uid === game.blackUid || profile.uid === game.whiteUid)
  );

  // Automatically upgrade scoring/live estimate with lightweight CPU KataGo when configured;
  // keyed strictly to position signature + mode so metadata updates never cancel an in-flight score request (Codex Hot Spot #4).
  useEffect(() => {
    const g = latestGameRef.current;
    const rep = latestReplayedRef.current;
    if (!g || !rep || !profile?.uid || !scoringPosKey) return;
    if (!isCpuScoringConfigured()) return;

    const canEditNow =
      gameStatusVal === 'scoring' && (isParticipantVal || canManage);
    const shouldFetchForScoring =
      canEditNow && Boolean(g.scoring) && !gamePrecisionAppliedVal;
    const shouldFetchForLiveEst =
      gameStatusVal === 'active' && showLiveEstimate;

    if (!shouldFetchForScoring && !shouldFetchForLiveEst) return;
    if (cpuRequestedKeyRef.current === scoringPosKey) return;
    cpuRequestedKeyRef.current = scoringPosKey;

    let cancelled = false;
    setScoringRefining(true);

    void requestCpuScore({
      boardSize: g.boardSize,
      board: rep.board,
      toPlay: rep.toPlay,
      ruleset: g.ruleset ?? 'chinese',
      komi: g.komi,
      handicap: g.handicap,
      moves: g.moves,
    })
      .then(async (res) => {
        if (cancelled) return;
        if (!res) {
          cpuRequestedKeyRef.current = null;
          return;
        }
        const estimate: MonteCarloEstimate = {
          ownership: res.ownership,
          suggestedDeadStones: res.deadStones,
          iterations: res.visits,
        };
        setCpuEstimate({ key: scoringPosKey, estimate });
        if (shouldFetchForScoring) {
          try {
            await applyScoringPrecisionEstimate(
              g.id,
              profile.uid,
              res.deadStones,
              estimate
            );
          } catch {
            // Silent fallback: keep local scoring active if concurrent write occurred
          }
        }
      })
      .catch(() => {
        if (!cancelled) cpuRequestedKeyRef.current = null;
      })
      .finally(() => {
        setScoringRefining(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    scoringPosKey,
    gameStatusVal,
    gamePrecisionAppliedVal,
    isParticipantVal,
    profile?.uid,
    canManage,
    showLiveEstimate,
  ]);

  // Teacher-only instant 形势判断 via lightweight CPU KataGo (/analyze_position, ~1s, 0 Firestore writes!)
  useEffect(() => {
    if (
      !canManage ||
      !showLiveEstimate ||
      !game ||
      !replayed ||
      !scoringPosKey ||
      !isCpuWhatIfConfigured()
    ) {
      teacherJudgeAbortRef.current?.abort();
      teacherJudgeAbortRef.current = null;
      setTeacherJudgeLoading(false);
      return;
    }
    if (teacherJudge && teacherJudge.key === scoringPosKey) return;

    teacherJudgeAbortRef.current?.abort();
    const controller = new AbortController();
    teacherJudgeAbortRef.current = controller;
    setTeacherJudgeLoading(true);

    void checkPositionWhatIf({
      boardSize: game.boardSize,
      stones: boardStones,
      toPlay: replayed.toPlay,
      ruleset: game.ruleset ?? 'chinese',
      komi: game.komi,
      handicap: game.handicap,
      moves: game.moves,
      mode: 'cpu',
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setTeacherJudge({ key: scoringPosKey, result: res });
      })
      .catch(() => {
        // Silent fallback: existing /score + local estimator still renders cleanly
      })
      .finally(() => {
        if (!controller.signal.aborted) setTeacherJudgeLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    canManage,
    showLiveEstimate,
    game,
    replayed,
    boardStones,
    scoringPosKey,
    teacherJudge,
  ]);

  const activeTeacherJudge =
    canManage && showLiveEstimate && teacherJudge && teacherJudge.key === scoringPosKey
      ? teacherJudge.result
      : null;

  const teacherOwnershipGrid = useMemo(() => {
    if (!activeTeacherJudge?.ownershipMap || !game) return null;
    return decodeOwnershipMap(activeTeacherJudge.ownershipMap, game.boardSize);
  }, [activeTeacherJudge?.ownershipMap, game]);

  // Compute live Scoring Phase OR optional mid-game Estimate overlay
  const activeScore = useMemo<(ScoreResult & { detailsFit?: boolean }) | null>(() => {
    if (!game || !replayed || game.status === 'finished') return null;
    if (game.status === 'scoring' && game.scoring) {
      const { scoring } = game;
      const withEstimate = (precomputedEstimate?: MonteCarloEstimate) => () =>
        scoreGoPosition({
          board: replayed.board,
          toPlay: replayed.toPlay,
          ruleset: game.ruleset ?? 'chinese',
          komi: game.komi,
          deadStones: scoring.deadStones,
          capturedByBlack: replayed.blackCaptures,
          capturedByWhite: replayed.whiteCaptures,
          useEstimate: scoring.useEstimate,
          precomputedEstimate,
        });
      return storedScore(
        scoring,
        matchedCpuEstimate
          ? [withEstimate(matchedCpuEstimate), withEstimate()]
          : [withEstimate()]
      );
    }
    if (showLiveEstimate) {
      const est =
        matchedCpuEstimate ??
        estimateUnfinishedBoard(replayed.board, replayed.toPlay);
      return scoreGoPosition({
        board: replayed.board,
        toPlay: replayed.toPlay,
        ruleset: game.ruleset ?? 'chinese',
        komi: game.komi,
        deadStones: est.suggestedDeadStones,
        capturedByBlack: replayed.blackCaptures,
        capturedByWhite: replayed.whiteCaptures,
        useEstimate: true,
        precomputedEstimate: est,
      });
    }
    return null;
  }, [game, replayed, showLiveEstimate, matchedCpuEstimate]);

  // Live clock display calculations (clock starts ticking after both players play move 1 & 2)
  const clockDisplay = useMemo(() => {
    if (!game?.clock || !game?.timeControl) return null;
    const tc = game.timeControl;
    const hasByo = tc.byoYomiSec > 0 && tc.byoYomiPeriods > 0;
    const clockTicking =
      game.status === 'active' &&
      game.moves.length >= 2 &&
      game.clock.lastMoveAtMs !== null;
    const refStartMs = resolveTurnStartMs(game.clock, game.updatedAt);
    const blackLive =
      clockTicking && game.toPlay === 'B'
        ? computeRemainingClock(game.clock, tc, 'B', nowMs, refStartMs)
        : {
            mainSec: game.clock.blackMainSec,
            periods: game.clock.blackPeriods,
            byoYomiLeftSec: tc.byoYomiSec,
            expired: false,
          };
    const whiteLive =
      clockTicking && game.toPlay === 'W'
        ? computeRemainingClock(game.clock, tc, 'W', nowMs, refStartMs)
        : {
            mainSec: game.clock.whiteMainSec,
            periods: game.clock.whitePeriods,
            byoYomiLeftSec: tc.byoYomiSec,
            expired: false,
          };
    return {
      blackText: formatClockText(
        blackLive.mainSec,
        blackLive.periods,
        blackLive.byoYomiLeftSec,
        hasByo
      ),
      whiteText: formatClockText(
        whiteLive.mainSec,
        whiteLive.periods,
        whiteLive.byoYomiLeftSec,
        hasByo
      ),
      blackLow:
        blackLive.mainSec === 0 && blackLive.byoYomiLeftSec <= 10,
      whiteLow:
        whiteLive.mainSec === 0 && whiteLive.byoYomiLeftSec <= 10,
      activeExpired:
        (game.toPlay === 'B' && blackLive.expired) ||
        (game.toPlay === 'W' && whiteLive.expired),
    };
  }, [game, nowMs]);

  if (!classId || !gameId || !profile) return null;

  if (loading) {
    return (
      <main className="flex min-h-[45vh] items-center justify-center text-sm text-stone-500">
        {t.common.loading}
      </main>
    );
  }

  if (error || !game || !replayed) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <div className="space-y-3 rounded-xl border border-red-200 bg-red-50 p-6 text-xs text-red-900">
          <p>
            {error ||
              (locale === 'de'
                ? 'Partie wurde nicht gefunden.'
                : locale === 'zh'
                  ? '未找到该对局。'
                  : 'Game not found.')}
          </p>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSubRetry((n) => n + 1)}
              className="cursor-pointer rounded-md bg-stone-900 px-3 py-1.5 font-semibold text-white hover:bg-stone-800"
            >
              Retry
            </button>
            <Link
              to={`/academy/class/${classId}`}
              className="font-semibold underline"
            >
              {t.games.backToClass}
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const isBlack = profile.uid === game.blackUid;
  const isWhite = profile.uid === game.whiteUid;
  const isParticipant = isBlack || isWhite;
  const isMyTurn =
    game.status === 'active' &&
    ((game.toPlay === 'B' && isBlack) || (game.toPlay === 'W' && isWhite));
  const canEditScoring = game.status === 'scoring' && (isParticipant || canManage);
  const ruleset = game.ruleset ?? 'chinese';

  async function runAction(fn: () => Promise<void>) {
    setActionBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setActionBusy(false);
    }
  }

  function handleRequestFinishClick() {
    if (!game || !replayed || !profile || actionBusy) return;
    const check = detectUnfinishedGame({
      boardSize: game.boardSize,
      board: replayed.board,
      toPlay: replayed.toPlay,
      ruleset,
      komi: game.komi,
      moveCount: game.moves.length,
      capturedByBlack: replayed.blackCaptures,
      capturedByWhite: replayed.whiteCaptures,
    });
    if (check.isUnfinished) {
      setUnfinishedPrompt({ openBorderCount: check.openBorderCount });
      return;
    }
    void runAction(() => requestMutualEndGame(game.id, profile.uid, false));
  }

  function handleConfirmMutualEnd() {
    if (!game || !replayed || !profile || actionBusy) return;
    void runAction(async () => {
      setJudgingEndGame(true);
      try {
        await confirmMutualEndWithJudgment({
          game,
          actorUid: profile.uid,
          board: replayed.board,
          toPlay: replayed.toPlay,
          blackCaptures: replayed.blackCaptures,
          whiteCaptures: replayed.whiteCaptures,
        });
      } finally {
        setJudgingEndGame(false);
      }
    });
  }

  function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    if (button === 'right' || actionBusy || !game || !replayed || !profile) {
      return;
    }

    if (game.status === 'scoring' && canEditScoring) {
      const group = getConnectedGroupKeys(replayed.board, x, y);
      if (group.length === 0) return;
      void runAction(() => toggleScoringDeadGroup(game.id, profile.uid, group));
      return;
    }

    if (isMyTurn) {
      void runAction(async () => {
        playStoneClick();
        await submitGameMove(game.id, profile.uid, {
          type: 'play',
          color: game.toPlay,
          x,
          y,
        });
      });
    }
  }

  const verdict = automaticVerdict(game);

  return (
    <main className="mx-auto max-w-6xl space-y-4 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to={`/academy/class/${classId}`}
          className="text-xs font-semibold text-stone-500 hover:text-stone-900"
        >
          {t.games.backToClass}
        </Link>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="rounded bg-stone-900 px-2 py-0.5 font-mono font-bold text-white">
            {game.boardSize}×{game.boardSize}
          </span>
          <span className="rounded bg-stone-100 px-2 py-0.5 font-semibold text-stone-700">
            {ruleset === 'chinese'
              ? t.games.rulesets.chinese
              : t.games.rulesets.japanese}
          </span>
          {game.handicap >= 2 && (
            <span className="rounded bg-amber-100 px-2 py-0.5 font-semibold text-amber-900">
              {fmt(t.games.handicapN, { n: game.handicap })}
            </span>
          )}
        </div>
      </div>

      {actionError && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-900">
          {actionError}
        </div>
      )}

      {/* Finished Banner */}
      {game.status === 'finished' && (
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 px-5 py-4 shadow-xs ${
            game.result === 'Pending'
              ? 'border-amber-300 bg-amber-50'
              : 'border-emerald-300 bg-emerald-50'
          }`}
        >
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold text-white ${
                  game.result === 'Pending' ? 'bg-amber-600' : 'bg-emerald-600'
                }`}
              >
                🏁 {t.games.statusFinished}
              </span>
              {verdict && (
                <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-[11px] font-bold text-indigo-900">
                  📊 {t.games.judgedBadge}
                </span>
              )}
              <h1
                className={`text-base font-extrabold ${
                  game.result === 'Pending'
                    ? 'text-amber-950'
                    : 'text-emerald-950'
                }`}
              >
                {game.captureTarget &&
                (game.result === 'B+C' || game.result === 'W+C')
                  ? (() => {
                      const winnerName =
                        game.result === 'B+C'
                          ? game.blackName
                          : game.whiteName ?? t.games.whitePlayer;
                      return `🏆 ${
                        locale === 'de'
                          ? `${winnerName} gewinnt (${game.captureTarget} Steine gefangen)!`
                          : locale === 'zh'
                            ? `${winnerName} 先吃满 ${game.captureTarget} 子获胜！`
                            : `${winnerName} wins (captured ${game.captureTarget} stones)!`
                      }`;
                    })()
                  : game.result === 'Pending'
                  ? `⚖️ ${t.games.pendingTeacherVerdict}`
                  : verdict
                    ? `🏆 ${
                        verdict.winner === 'B'
                          ? fmt(t.games.judgedWinBlack, {
                              pts: verdict.margin.toFixed(1),
                            })
                          : verdict.winner === 'W'
                            ? fmt(t.games.judgedWinWhite, {
                                pts: verdict.margin.toFixed(1),
                              })
                            : t.games.judgedDraw
                      }`
                    : `🏆 ${fmt(t.games.finishedHeading, { result: game.result ?? '' })}`}
              </h1>
            </div>
            <p
              className={`mt-1 text-xs ${
                game.result === 'Pending' ? 'text-amber-900' : 'text-emerald-800'
              }`}
            >
              ● {game.blackName} vs ○ {game.whiteName ?? 'White'} ·{' '}
              {fmt(t.games.moveCount, { count: game.moves.length })}
              {game.result === 'Pending'
                ? ` · ${t.games.pendingVerdictBannerNote}`
                : verdict
                  ? ` · 📩 ${t.games.judgedSentToTeacherNote}`
                  : ''}
            </p>
            {isParticipant && (
              <p className="mt-1.5 text-xs font-bold text-stone-800">
                {game.result === 'Pending'
                  ? t.games.finishPraisePending
                  : (isBlack && game.result?.startsWith('B+')) ||
                      (isWhite && game.result?.startsWith('W+'))
                    ? t.games.finishPraiseWin
                    : t.games.finishPraisePlayed}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isParticipant && !canManage && (
              <Link
                to={`/academy/class/${classId}?tab=fourth`}
                className="rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-extrabold text-white shadow-xs hover:bg-amber-600"
              >
                {t.games.viewMyGrowthBtn}
              </Link>
            )}
            {canManage && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() =>
                  void runAction(async () => {
                    if (!game.reviewedAt) {
                      await markGameReviewed(game.id);
                    }
                    navigate(`/academy/class/${classId}`);
                  })
                }
                className="cursor-pointer rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                ✕ {t.games.teacherCloseGameBtn}
              </button>
            )}
            {game.sgf && (
              <button
                type="button"
                onClick={() =>
                  downloadSgf(
                    game.sgf!,
                    `${game.blackName}_vs_${game.whiteName ?? 'W'}.sgf`
                  )
                }
                className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                {t.games.downloadSgfBtn}
              </button>
            )}
            {isParticipant && !game.reviewRequested && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() =>
                  void runAction(() => setGameReviewRequested(game.id, true))
                }
                className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-900 hover:bg-amber-100"
              >
                {t.games.requestReviewBtn}
              </button>
            )}
            {game.reviewRequested && (
              <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-900">
                ✓ {t.games.reviewRequestedBadge}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Open Game Join Banner */}
      {game.status === 'open' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/70 px-5 py-3.5">
          <p className="text-xs font-semibold text-amber-950">
            ● {game.blackName} — {t.games.waitingOpponent}
          </p>
          {!isBlack && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() =>
                void runAction(() =>
                  joinOpenGame(game.id, profile.uid, profile.displayName)
                )
              }
              className="cursor-pointer rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700"
            >
              {t.games.joinBtn}
            </button>
          )}
        </div>
      )}

      {game.status === 'scheduled' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-sky-200 bg-sky-50 px-5 py-3.5 text-sm text-sky-950">
          <div>
            <p className="font-bold">
              🗓️ {t.games.statusScheduled}: ● {game.blackName} vs ○{' '}
              {game.whiteName}
            </p>
            {game.scheduledTime && (
              <p className="text-xs text-sky-800">🕒 {game.scheduledTime}</p>
            )}
          </div>
          {(isParticipant || canManage) && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() =>
                void runAction(() => startScheduledGame(game.id, profile.uid))
              }
              className="cursor-pointer rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700"
            >
              ▶ {t.games.startMatchBtn}
            </button>
          )}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,620px)_minmax(0,1fr)]">
        {/* LEFT: Go Board */}
        <section className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
          {game.captureTarget && game.captureTarget >= 1 && replayed && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-extrabold text-amber-950">
              <span>
                🎯{' '}
                {locale === 'de'
                  ? `Fang-Go: Wer zuerst ${game.captureTarget} Steine fängt, gewinnt!`
                  : locale === 'zh'
                    ? `吃子棋：先吃满 ${game.captureTarget} 个棋子获胜！`
                    : `Capture Go: First to capture ${game.captureTarget} stones wins!`}
              </span>
              <span className="font-mono text-amber-900">
                ● {replayed.blackCaptures}/{game.captureTarget} · ○{' '}
                {replayed.whiteCaptures}/{game.captureTarget}
              </span>
            </div>
          )}

          {game.status === 'active' && isParticipant && (
            <div
              className={`rounded-xl px-3.5 py-2 text-center text-xs font-extrabold ${
                isMyTurn
                  ? 'border border-emerald-300 bg-emerald-50 text-emerald-900'
                  : 'border border-stone-200 bg-stone-50 text-stone-600'
              }`}
            >
              {isMyTurn
                ? fmt(t.games.turnBannerMine, {
                    color:
                      game.toPlay === 'B'
                        ? t.games.blackPlayer
                        : t.games.whitePlayer,
                  })
                : fmt(t.games.turnBannerOpponent, {
                    color:
                      game.toPlay === 'B'
                        ? t.games.blackPlayer
                        : t.games.whitePlayer,
                  })}
            </div>
          )}

          {game.status === 'active' && game.consecutivePasses === 1 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
              {t.games.passNotice}
            </div>
          )}

          {unfinishedPrompt && game.status === 'active' && isParticipant && (
            <UnfinishedGameModal
              openBorderCount={unfinishedPrompt.openBorderCount}
              busy={actionBusy}
              onKeepPlaying={() => setUnfinishedPrompt(null)}
              onStillEnd={() => {
                setUnfinishedPrompt(null);
                void runAction(() =>
                  requestMutualEndGame(game.id, profile.uid, true)
                );
              }}
            />
          )}

          {judgingEndGame && (
            <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2.5 text-xs font-bold text-indigo-900">
              ⏳ {t.games.endGameJudgingNotice}
            </div>
          )}

          {(game.status === 'active' || game.status === 'scoring') &&
            game.endRequestedBy &&
            isParticipant && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-sky-300 bg-sky-50 px-3.5 py-2.5 text-xs text-sky-950">
                <p className="font-semibold">
                  {(isBlack && game.endRequestedBy === 'B') ||
                  (isWhite && game.endRequestedBy === 'W')
                    ? `⏳ ${t.games.endGameRequestedWaiting}`
                    : `🤝 ${t.games.endGameOpponentAsked}`}
                </p>
                <div className="flex items-center gap-1.5">
                  {(isBlack && game.endRequestedBy === 'B') ||
                  (isWhite && game.endRequestedBy === 'W') ? (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() =>
                        void runAction(() =>
                          cancelMutualEndGame(game.id, profile.uid)
                        )
                      }
                      className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-45"
                    >
                      {t.games.cancelEndRequestBtn}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={actionBusy || judgingEndGame}
                        onClick={handleConfirmMutualEnd}
                        className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-45"
                      >
                        {judgingEndGame
                          ? `⏳ ${t.common.loading}`
                          : t.games.agreeEndGameBtn}
                      </button>
                      <button
                        type="button"
                        disabled={actionBusy || judgingEndGame}
                        onClick={() =>
                          void runAction(() =>
                            cancelMutualEndGame(game.id, profile.uid)
                          )
                        }
                        className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-45"
                      >
                        {t.games.declineEndGameBtn}
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

          <AuthorGoBoard
            boardSize={game.boardSize}
            stones={boardStones}
            lastMove={lastMove}
            ownershipMap={
              canManage && showLiveEstimate && game.status === 'active'
                ? teacherOwnershipGrid
                : null
            }
            territoryMap={
              canManage && showLiveEstimate && teacherOwnershipGrid
                ? null
                : activeScore?.territoryMap ?? null
            }
            deadStones={activeScore?.deadStones ?? []}
            interactive={isMyTurn || canEditScoring}
            confirmBeforePlace={confirmMoveOn && game.status === 'active'}
            activeTool="play"
            playColor={game.toPlay}
            onPointAction={handleBoardClick}
            ariaLabel={`${game.blackName} vs ${game.whiteName ?? 'White'}`}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-semibold text-stone-600">
                {fmt(t.games.moveCount, { count: game.moves.length })}
              </span>
              {game.status === 'active' && (
                <button
                  type="button"
                  onClick={() => setConfirmMoveOn(toggleConfirmMoveEnabled())}
                  aria-pressed={confirmMoveOn}
                  title={
                    locale === 'zh'
                      ? '防误触开关（默认关闭）：开启后轻点一下预览虚影，再点同一交叉点确认落子'
                      : locale === 'de'
                        ? 'Fehlklick-Schutz (standardmäßig aus): 1× tippen zeigt Vorschau, 2× tippen setzt den Stein'
                        : 'Anti-misclick confirm (default off): tap once to preview, tap again to place'
                  }
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                    confirmMoveOn
                      ? 'border-emerald-500 bg-emerald-50 text-emerald-900'
                      : 'border-stone-200 bg-white text-stone-500 hover:bg-stone-50'
                  }`}
                >
                  {confirmMoveOn ? '🛡️ ' : '👆 '}
                  {locale === 'zh'
                    ? confirmMoveOn
                      ? '防误触开（双击确认）'
                      : '防误触关'
                    : locale === 'de'
                      ? confirmMoveOn
                        ? 'Doppelt tippen: an'
                        : 'Doppelt tippen: aus'
                      : confirmMoveOn
                        ? '2-Tap: On'
                        : '2-Tap: Off'}
                </button>
              )}
            </div>

            {game.status === 'active' && (
              <div className="flex flex-wrap items-center gap-1.5">
                {canManage && (
                  <button
                    type="button"
                    onClick={() => setShowLiveEstimate((s) => !s)}
                    className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      showLiveEstimate
                        ? 'border-indigo-600 bg-indigo-600 text-white'
                        : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {showLiveEstimate
                      ? t.games.hideEstimateBtn
                      : t.games.estimateBtn}
                  </button>
                )}
                {isMyTurn && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() =>
                      void runAction(() =>
                        submitGameMove(game.id, profile.uid, {
                          type: 'pass',
                          color: game.toPlay,
                        })
                      )
                    }
                    className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                  >
                    {t.games.passBtn}
                  </button>
                )}
                {isParticipant && !game.endRequestedBy && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={handleRequestFinishClick}
                    className="cursor-pointer rounded-lg border border-sky-300 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-900 hover:bg-sky-100 disabled:opacity-40"
                  >
                    🤝 {t.games.requestEndGameBtn}
                  </button>
                )}
                {isParticipant && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => {
                      if (!window.confirm(t.games.resignConfirm)) return;
                      void runAction(() => resignGame(game.id, profile.uid));
                    }}
                    className="cursor-pointer rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-40"
                  >
                    {t.games.resignBtn}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>

        {/* RIGHT: Player Clocks + Live Estimate / Scoring Phase Panel */}
        <aside className="space-y-4">
          {/* Player Cards + Clocks */}
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-1">
            {/* Black Card */}
            <div
              className={`rounded-2xl border p-4 shadow-xs transition ${
                game.status === 'active' && game.toPlay === 'B'
                  ? 'border-stone-900 bg-stone-900 text-white'
                  : 'border-stone-200 bg-white text-stone-900'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold opacity-75">
                    ● {t.games.blackPlayer}
                    {game.status === 'active' && game.toPlay === 'B' && isBlack
                      ? ` · ${t.games.yourTurn}`
                      : ''}
                  </p>
                  <p className="truncate text-base font-bold">{game.blackName}</p>
                </div>
                {clockDisplay && (
                  <span
                    className={`rounded-lg px-2.5 py-1 font-mono text-sm font-extrabold ${
                      clockDisplay.blackLow
                        ? 'bg-rose-600 text-white'
                        : game.toPlay === 'B' && game.status === 'active'
                          ? 'bg-white/15 text-white'
                          : 'bg-stone-100 text-stone-800'
                    }`}
                  >
                    ⏱ {clockDisplay.blackText}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] opacity-75">
                {fmt(t.games.capturesLabel, { count: replayed.blackCaptures })}
              </p>
            </div>

            {/* White Card */}
            <div
              className={`rounded-2xl border p-4 shadow-xs transition ${
                game.status === 'active' && game.toPlay === 'W'
                  ? 'border-amber-500 bg-amber-50 text-stone-900 ring-2 ring-amber-300'
                  : 'border-stone-200 bg-white text-stone-900'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold text-stone-500">
                    ○ {t.games.whitePlayer} ({fmt(t.games.komiLabel, { komi: game.komi })})
                    {game.status === 'active' && game.toPlay === 'W' && isWhite
                      ? ` · ${t.games.yourTurn}`
                      : ''}
                  </p>
                  <p className="truncate text-base font-bold">
                    {game.whiteName ?? t.games.waitingOpponent}
                  </p>
                </div>
                {clockDisplay && (
                  <span
                    className={`rounded-lg px-2.5 py-1 font-mono text-sm font-extrabold ${
                      clockDisplay.whiteLow
                        ? 'bg-rose-600 text-white'
                        : 'bg-stone-100 text-stone-800'
                    }`}
                  >
                    ⏱ {clockDisplay.whiteText}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] text-stone-500">
                {fmt(t.games.capturesLabel, { count: replayed.whiteCaptures })}
              </p>
            </div>
          </div>

          {/* Timeout Claim Button if active player's clock hit 0 */}
          {game.status === 'active' &&
            clockDisplay?.activeExpired &&
            (isParticipant || canManage) && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() =>
                  void runAction(() => claimTimeoutWin(game.id, profile.uid))
                }
                className="w-full cursor-pointer rounded-xl bg-rose-600 py-2.5 text-xs font-bold text-white shadow-xs hover:bg-rose-700"
              >
                {t.games.claimTimeoutBtn}
              </button>
            )}

          {/* SCORING PHASE / LIVE ESTIMATE PANEL */}
          {activeScore && (
            <div className="space-y-3 rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-extrabold text-indigo-950">
                  {game.status === 'scoring'
                    ? `🧮 ${t.games.scoringTitle}`
                    : t.games.estimateBtn}
                </h2>
                <span className="rounded-lg bg-stone-900 px-2.5 py-1 font-mono text-sm font-extrabold text-amber-200">
                  {activeScore.resultText}
                </span>
              </div>

              {game.status === 'scoring' && (
                <p className="text-xs text-stone-600">{t.games.scoringHint}</p>
              )}

              {(scoringRefining || teacherJudgeLoading) && (
                <p className="rounded-lg border border-indigo-200 bg-white/80 px-2.5 py-1.5 text-[11px] font-semibold text-indigo-700">
                  ⏳ {teacherJudgeLoading ? t.games.estimateLoading : t.games.refiningScore}
                </p>
              )}

              {/* Teacher-Only Instant CPU 形势判断 (Lead + Winrate Bar) */}
              {activeTeacherJudge && (
                <div className="space-y-1.5 rounded-xl border border-indigo-300 bg-white p-3">
                  <div className="flex items-center justify-between text-xs font-extrabold">
                    <span className="text-indigo-950">
                      {Math.abs(activeTeacherJudge.blackScoreLead) < 0.5
                        ? `⚖ ${t.games.estimateEven}`
                        : activeTeacherJudge.blackScoreLead > 0
                          ? `● ${fmt(t.games.estimateLeadBlack, {
                              pts: activeTeacherJudge.blackScoreLead.toFixed(1),
                            })}`
                          : `○ ${fmt(t.games.estimateLeadWhite, {
                              pts: Math.abs(
                                activeTeacherJudge.blackScoreLead
                              ).toFixed(1),
                            })}`}
                    </span>
                    <span className="font-mono text-[11px] text-stone-600">
                      ● {activeTeacherJudge.blackWinrate.toFixed(1)}% · ○{' '}
                      {(100 - activeTeacherJudge.blackWinrate).toFixed(1)}%
                    </span>
                  </div>
                  <div className="flex h-2 w-full overflow-hidden rounded-full border border-stone-300 bg-white">
                    <div
                      className="h-full bg-stone-900 transition-all duration-300"
                      style={{
                        width: `${Math.max(
                          2,
                          Math.min(98, activeTeacherJudge.blackWinrate)
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Score Breakdown (Chinese Area OR Japanese/EGF Territory) */}
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-xl border border-stone-200 bg-white p-3">
                  <p className="font-bold text-stone-900">
                    ● {t.games.blackPlayer}: {activeScore.blackTotal}
                  </p>
                  {activeScore.detailsFit !== false && (
                    <p className="mt-0.5 text-[11px] text-stone-500">
                      {ruleset === 'chinese'
                        ? fmt(t.games.scoreBreakdownChinese, {
                            stones: activeScore.blackStones,
                            territory: activeScore.blackTerritory,
                          })
                        : fmt(t.games.scoreBreakdownJapanese, {
                            territory: activeScore.blackTerritory,
                            captures: activeScore.blackCaptures,
                          })}
                    </p>
                  )}
                </div>
                <div className="rounded-xl border border-stone-200 bg-white p-3">
                  <p className="font-bold text-stone-900">
                    ○ {t.games.whitePlayer}: {activeScore.whiteTotal}
                  </p>
                  {activeScore.detailsFit !== false && (
                    <p className="mt-0.5 text-[11px] text-stone-500">
                      {ruleset === 'chinese'
                        ? fmt(t.games.scoreBreakdownChinese, {
                            stones: activeScore.whiteStones,
                            territory: activeScore.whiteTerritory,
                          })
                        : fmt(t.games.scoreBreakdownJapanese, {
                            territory: activeScore.whiteTerritory,
                            captures: activeScore.whiteCaptures,
                          })}{' '}
                      · {fmt(t.games.komiLabel, { komi: activeScore.komi })}
                    </p>
                  )}
                </div>
              </div>

              {/* Scoring Phase Controls */}
              {game.status === 'scoring' && game.scoring && (
                <div className="space-y-2.5 border-t border-indigo-200/70 pt-3">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-indigo-200 bg-white p-2.5 text-xs">
                    <input
                      type="checkbox"
                      checked={game.scoring.useEstimate}
                      disabled={!canEditScoring || actionBusy}
                      onChange={(e) =>
                        void runAction(() =>
                          setScoringEstimateMode(
                            game.id,
                            profile.uid,
                            e.target.checked
                          )
                        )
                      }
                      className="mt-0.5 h-4 w-4 rounded accent-indigo-700"
                    />
                    <span>
                      <strong className="block text-stone-900">
                        {t.games.smartEstimateToggle}
                      </strong>
                      <span className="text-[11px] text-stone-500">
                        {t.games.smartEstimateHint}
                      </span>
                    </span>
                  </label>

                  {!game.scoring.useEstimate && activeScore.openBorderCount > 0 && (
                    <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-950">
                      ⚠️{' '}
                      {fmt(t.games.openBordersWarn, {
                        count: activeScore.openBorderCount,
                      })}
                    </p>
                  )}

                  {/* Agreement Status Pills */}
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span
                      className={`rounded-full px-2.5 py-1 font-semibold ${
                        game.scoring.blackAgreed
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-stone-200 text-stone-600'
                      }`}
                    >
                      ● {game.blackName}:{' '}
                      {game.scoring.blackAgreed
                        ? t.games.agreedBadge
                        : t.games.waitingAgreeBadge}
                    </span>
                    <span
                      className={`rounded-full px-2.5 py-1 font-semibold ${
                        game.scoring.whiteAgreed
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-stone-200 text-stone-600'
                      }`}
                    >
                      ○ {game.whiteName}:{' '}
                      {game.scoring.whiteAgreed
                        ? t.games.agreedBadge
                        : t.games.waitingAgreeBadge}
                    </span>
                  </div>

                  {game.scoring.disputeRequested && (
                    <div className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-900">
                      ⚠️ {t.games.disputeBanner}
                    </div>
                  )}

                  {/* Action Buttons */}
                  <div className="flex flex-wrap items-center gap-2">
                    {isParticipant && (
                      <button
                        type="button"
                        disabled={
                          actionBusy ||
                          (isBlack && game.scoring.blackAgreed) ||
                          (isWhite && game.scoring.whiteAgreed)
                        }
                        onClick={() =>
                          void runAction(async () => {
                            playCorrectChime();
                            await agreeToScoring(game.id, profile.uid, game.scoring);
                          })
                        }
                        className="flex-1 cursor-pointer rounded-lg bg-emerald-600 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-45"
                      >
                        {t.games.agreeBtn}
                      </button>
                    )}
                    {canEditScoring && canResumePlay(game) && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() =>
                          void runAction(() =>
                            resumeGameFromScoring(game.id, profile.uid)
                          )
                        }
                        className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-45"
                      >
                        {t.games.resumeBtn}
                      </button>
                    )}
                  </div>

                  {isParticipant && !game.scoring.disputeRequested && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() =>
                        void runAction(() =>
                          requestScoringDispute(game.id, profile.uid)
                        )
                      }
                      className="w-full cursor-pointer rounded-lg border border-amber-300 bg-amber-50 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-45"
                    >
                      {t.games.disputeBtn}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TEACHER ADJUDICATION PANEL (Active, Scoring, Pending, or Early-Judged Verdict!) */}
          {canManage &&
            (game.status === 'active' ||
              game.status === 'scoring' ||
              (game.status === 'finished' &&
                (game.result === 'Pending' ||
                  Boolean(game.endedEarlyUnfinished)))) && (
              <div className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50/50 p-4 shadow-xs">
                <h2 className="text-xs font-extrabold text-amber-950">
                  👨‍🏫 {t.games.teacherPanelTitle}
                </h2>

                {/* Mode A: Mark dead stones -> let program confirm score */}
                <div className="space-y-2 rounded-xl border border-amber-200/80 bg-white p-3">
                  <p className="text-[11px] font-bold text-stone-800">
                    {t.games.teacherModeProgramLabel}
                  </p>
                  {game.status !== 'scoring' ? (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() =>
                        void runAction(() =>
                          teacherEnterScoring(game.id, profile.uid)
                        )
                      }
                      className="w-full cursor-pointer rounded-lg bg-indigo-700 py-2 text-xs font-bold text-white hover:bg-indigo-800 disabled:opacity-45"
                    >
                      {t.games.teacherEnterScoringBtn}
                    </button>
                  ) : (
                    <>
                      <p className="text-[11px] text-stone-500">
                        {t.games.teacherMarkDeadHint}
                      </p>
                      <button
                        type="button"
                        disabled={actionBusy || !activeScore}
                        onClick={() => {
                          if (!activeScore) return;
                          if (
                            !window.confirm(
                              fmt(t.games.teacherVerdictConfirm, {
                                result: activeScore.resultText,
                              })
                            )
                          ) {
                            return;
                          }
                          void runAction(async () => {
                            playCorrectChime();
                            await teacherAdjudicateScore(game.id, profile.uid);
                          });
                        }}
                        className="w-full cursor-pointer rounded-lg bg-indigo-700 py-2 text-xs font-bold text-white hover:bg-indigo-800 disabled:opacity-45"
                      >
                        {fmt(t.games.teacherAdjudicateBtn, {
                          result: activeScore?.resultText ?? '',
                        })}
                      </button>
                    </>
                  )}
                </div>

                {/* Mode B: Teacher direct manual verdict */}
                <div className="space-y-2 rounded-xl border border-amber-200/80 bg-white p-3">
                  <p className="text-[11px] font-bold text-stone-800">
                    {t.games.teacherModeManualLabel}
                  </p>
                  <input
                    type="text"
                    value={manualMargin}
                    onChange={(e) => setManualMargin(e.target.value)}
                    placeholder={t.games.teacherManualMarginPlaceholder}
                    className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
                  />
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        {
                          side: 'B' as const,
                          label: t.games.teacherVerdictBlackBtn,
                          cls: 'bg-stone-900 text-white hover:bg-stone-800',
                        },
                        {
                          side: 'W' as const,
                          label: t.games.teacherVerdictWhiteBtn,
                          cls: 'border border-stone-300 bg-white text-stone-900 hover:bg-stone-100',
                        },
                        {
                          side: 'Draw' as const,
                          label: t.games.teacherVerdictDrawBtn,
                          cls: 'border border-stone-300 bg-stone-100 text-stone-700 hover:bg-stone-200',
                        },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.side}
                        type="button"
                        disabled={actionBusy}
                        onClick={() => {
                          const cleanedMargin = manualMargin
                            .trim()
                            .replace(/^[+-]/, '');
                          const resultText =
                            opt.side === 'Draw'
                              ? 'Draw'
                              : cleanedMargin
                                ? `${opt.side}+${cleanedMargin}`
                                : `${opt.side}+Adj`;
                          if (
                            !window.confirm(
                              fmt(t.games.teacherVerdictConfirm, {
                                result: resultText,
                              })
                            )
                          ) {
                            return;
                          }
                          void runAction(async () => {
                            playCorrectChime();
                            await teacherManualVerdict(
                              game.id,
                              profile.uid,
                              resultText
                            );
                          });
                        }}
                        className={`cursor-pointer rounded-lg py-2 text-xs font-bold disabled:opacity-45 ${opt.cls}`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          {canManage &&
            (game.status === 'active' || game.status === 'scoring') && (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    if (!window.confirm(t.games.teacherCloseGameConfirm)) return;
                    void runAction(async () => {
                      await cancelOpenGame(game.id, profile.uid);
                      navigate(`/academy/class/${classId}`);
                    });
                  }}
                  className="cursor-pointer rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                >
                  ✕ {t.games.teacherCloseGameBtn}
                </button>
              </div>
            )}
        </aside>
      </div>
    </main>
  );
}

export default GameRoomPage;
