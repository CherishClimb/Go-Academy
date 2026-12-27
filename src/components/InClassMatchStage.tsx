import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AuthorGoBoard,
  type BoardPoint,
  type BoardStone,
} from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  getConnectedGroupKeys,
  replayPositionWithCaptures,
} from '../lib/goScoring';
import { playCorrectChime, playStoneClick } from '../lib/stoneSound';
import {
  agreeToScoring,
  cancelOpenGame,
  computeRemainingClock,
  markGameReviewed,
  requestScoringDispute,
  resignGame,
  resumeGameFromScoring,
  submitGameMove,
  toggleScoringDeadGroup,
} from '../services/gameService';
import type { UserProfile } from '../types/models';
import type { GameDoc } from '../types/phase3';

function formatShortClock(
  mainSec: number,
  periods: number,
  byoSec: number,
  hasByo: boolean
): string {
  if (mainSec > 0) {
    const m = Math.floor(mainSec / 60);
    const s = mainSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  if (hasByo && periods > 0) {
    return `${byoSec}s (${periods}×)`;
  }
  return '0:00';
}

function replayGameBoard(game: GameDoc): {
  stones: BoardStone[];
  lastMove: BoardPoint | null;
  board: ReturnType<typeof replayPositionWithCaptures>['board'];
  blackCaptures: number;
  whiteCaptures: number;
} {
  const replayed = replayPositionWithCaptures(
    game.boardSize,
    game.moves,
    game.handicap
  );
  const stones: BoardStone[] = [];
  for (let y = 0; y < game.boardSize; y += 1) {
    for (let x = 0; x < game.boardSize; x += 1) {
      const c = replayed.board[y]?.[x];
      if (c === 'B' || c === 'W') stones.push({ x, y, color: c });
    }
  }
  const latest = game.moves[game.moves.length - 1];
  const lastMove =
    latest && latest.type === 'play' ? { x: latest.x, y: latest.y } : null;
  return {
    stones,
    lastMove,
    board: replayed.board,
    blackCaptures: replayed.blackCaptures,
    whiteCaptures: replayed.whiteCaptures,
  };
}

function LiveMiniGameCard({
  classId,
  game,
  nowMs,
  canManage,
  actorUid,
  onReviewOnBigBoard,
}: {
  classId: string;
  game: GameDoc;
  nowMs: number;
  canManage: boolean;
  actorUid: string;
  onReviewOnBigBoard?: (game: GameDoc) => void;
}) {
  const { t } = useI18n();
  const ic = t.classPage.liveStage.inClassPlay;
  const boardData = useMemo(() => replayGameBoard(game), [game]);

  const clocks = useMemo(() => {
    if (!game.clock || !game.timeControl) return null;
    const tc = game.timeControl;
    const hasByo = tc.byoYomiSec > 0 && tc.byoYomiPeriods > 0;
    const b =
      game.status === 'active' && game.toPlay === 'B'
        ? computeRemainingClock(game.clock, tc, 'B', nowMs)
        : {
            mainSec: game.clock.blackMainSec,
            periods: game.clock.blackPeriods,
            byoYomiLeftSec: tc.byoYomiSec,
          };
    const w =
      game.status === 'active' && game.toPlay === 'W'
        ? computeRemainingClock(game.clock, tc, 'W', nowMs)
        : {
            mainSec: game.clock.whiteMainSec,
            periods: game.clock.whitePeriods,
            byoYomiLeftSec: tc.byoYomiSec,
          };
    return {
      bText: formatShortClock(b.mainSec, b.periods, b.byoYomiLeftSec, hasByo),
      wText: formatShortClock(w.mainSec, w.periods, w.byoYomiLeftSec, hasByo),
    };
  }, [game, nowMs]);

  const statusPill =
    game.status === 'active'
      ? 'bg-emerald-100 text-emerald-800'
      : game.status === 'scoring'
        ? 'bg-indigo-100 text-indigo-900'
        : 'bg-stone-200 text-stone-700';

  const statusText =
    game.status === 'active'
      ? t.games.statusActive
      : game.status === 'scoring'
        ? t.games.statusScoring
        : game.result || t.games.statusFinished;

  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-stone-200 bg-white p-3.5 shadow-xs">
      {/* Players & Live Turn Header */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${statusPill}`}>
            {statusText}
          </span>
          <span className="font-mono text-[11px] font-semibold text-stone-500">
            {game.boardSize}×{game.boardSize} · #{game.moves.length}
          </span>
          {game.scoring?.disputeRequested && (
            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
              ⚠️ {t.games.disputeBadge}
            </span>
          )}
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => {
              if (game.status === 'finished') {
                void markGameReviewed(game.id);
              } else {
                void cancelOpenGame(game.id, actorUid);
              }
            }}
            className="cursor-pointer rounded-md border border-stone-200 bg-stone-50 px-2 py-0.5 text-[11px] font-semibold text-stone-600 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
            title={t.games.teacherCloseGameBtn}
          >
            ✕ {t.games.closeShortBtn}
          </button>
        )}
      </div>

      {game.status === 'finished' && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-extrabold text-emerald-900">
          <span>🏁 {t.games.statusFinished}</span>
          <span className="font-mono">{game.result}</span>
        </div>
      )}

      {/* Black vs White pills */}
      <div className="grid grid-cols-2 gap-1.5 text-xs">
        <div
          className={`flex items-center justify-between rounded-lg px-2.5 py-1.5 ${
            game.status === 'active' && game.toPlay === 'B'
              ? 'bg-stone-900 text-white'
              : 'bg-stone-100 text-stone-800'
          }`}
        >
          <span className="truncate font-bold">● {game.blackName}</span>
          {clocks && <span className="font-mono text-[10px]">{clocks.bText}</span>}
        </div>
        <div
          className={`flex items-center justify-between rounded-lg px-2.5 py-1.5 ${
            game.status === 'active' && game.toPlay === 'W'
              ? 'border border-amber-400 bg-amber-50 text-stone-900'
              : 'bg-stone-100 text-stone-800'
          }`}
        >
          <span className="truncate font-bold">○ {game.whiteName}</span>
          {clocks && <span className="font-mono text-[10px]">{clocks.wText}</span>}
        </div>
      </div>

      {/* Live Miniature Board */}
      <div className="mx-auto w-full max-w-[300px]">
        <AuthorGoBoard
          boardSize={game.boardSize}
          stones={boardData.stones}
          lastMove={boardData.lastMove}
          deadStones={game.scoring?.deadStones ?? []}
          interactive={false}
          ariaLabel={`${game.blackName} vs ${game.whiteName ?? ''}`}
        />
      </div>

      {/* Teacher Quick Actions */}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-stone-100 pt-2">
        <Link
          to={`/academy/class/${classId}/game/${game.id}`}
          className="rounded-lg bg-stone-900 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-stone-800"
        >
          🔍 {ic.spectateBtn}
        </Link>
        {canManage && onReviewOnBigBoard && (
          <button
            type="button"
            onClick={() => onReviewOnBigBoard(game)}
            className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-bold text-amber-900 hover:bg-amber-100"
          >
            📺 {ic.reviewOnBigBoardBtn}
          </button>
        )}
      </div>
    </div>
  );
}

interface InClassMatchStageProps {
  classId: string;
  profile: UserProfile;
  isTeacherView: boolean;
  games: readonly GameDoc[];
  onReviewOnBigBoard?: (game: GameDoc) => void;
}

export function InClassMatchStage({
  classId,
  profile,
  isTeacherView,
  games,
  onReviewOnBigBoard,
}: InClassMatchStageProps) {
  const { t } = useI18n();
  const ic = t.classPage.liveStage.inClassPlay;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const inClassGames = useMemo(
    () =>
      games.filter(
        (g) =>
          g.sessionType === 'in_class' &&
          g.status !== 'cancelled' &&
          !g.reviewedAt
      ),
    [games]
  );

  const finishedInClassGames = useMemo(
    () => inClassGames.filter((g) => g.status === 'finished'),
    [inClassGames]
  );

  const hasActiveTimed = useMemo(
    () => inClassGames.some((g) => g.status === 'active' && g.clock && g.timeControl),
    [inClassGames]
  );

  useEffect(() => {
    if (!hasActiveTimed) return;
    const tid = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(tid);
  }, [hasActiveTimed]);

  // =========================================================================
  // TEACHER LIVE MULTI-BOARD SUPERVISION VIEW
  // =========================================================================
  if (isTeacherView) {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/70 px-4 py-3">
          <div>
            <h2 className="text-sm font-bold text-emerald-950">
              ⚔️ {ic.teacherMonitorTitle} ({inClassGames.length})
            </h2>
            <p className="text-xs text-emerald-800">{ic.teacherMonitorDesc}</p>
          </div>
          {finishedInClassGames.length > 0 && (
            <button
              type="button"
              onClick={() => {
                void Promise.allSettled(
                  finishedInClassGames.map((g) => markGameReviewed(g.id))
                );
              }}
              className="cursor-pointer rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
            >
              ✕ {ic.closeAllFinishedBtn} ({finishedInClassGames.length})
            </button>
          )}
        </div>

        {inClassGames.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center text-xs text-stone-500">
            {ic.noInClassGamesYet}
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            {inClassGames.map((g) => (
              <LiveMiniGameCard
                key={g.id}
                classId={classId}
                game={g}
                nowMs={nowMs}
                canManage
                actorUid={profile.uid}
                onReviewOnBigBoard={onReviewOnBigBoard}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // STUDENT LIVE IN-CLASS MATCH PLAYER (Zero Navigation!)
  // =========================================================================
  const myGame = useMemo(
    () =>
      inClassGames.find(
        (g) =>
          (g.status === 'active' || g.status === 'scoring') &&
          (g.blackUid === profile.uid || g.whiteUid === profile.uid)
      ) ??
      inClassGames.find(
        (g) => g.blackUid === profile.uid || g.whiteUid === profile.uid
      ) ??
      null,
    [inClassGames, profile.uid]
  );

  const myBoardData = useMemo(
    () => (myGame ? replayGameBoard(myGame) : null),
    [myGame]
  );

  const myClocks = useMemo(() => {
    if (!myGame?.clock || !myGame?.timeControl) return null;
    const tc = myGame.timeControl;
    const hasByo = tc.byoYomiSec > 0 && tc.byoYomiPeriods > 0;
    const b =
      myGame.status === 'active' && myGame.toPlay === 'B'
        ? computeRemainingClock(myGame.clock, tc, 'B', nowMs)
        : {
            mainSec: myGame.clock.blackMainSec,
            periods: myGame.clock.blackPeriods,
            byoYomiLeftSec: tc.byoYomiSec,
          };
    const w =
      myGame.status === 'active' && myGame.toPlay === 'W'
        ? computeRemainingClock(myGame.clock, tc, 'W', nowMs)
        : {
            mainSec: myGame.clock.whiteMainSec,
            periods: myGame.clock.whitePeriods,
            byoYomiLeftSec: tc.byoYomiSec,
          };
    return {
      bText: formatShortClock(b.mainSec, b.periods, b.byoYomiLeftSec, hasByo),
      wText: formatShortClock(w.mainSec, w.periods, w.byoYomiLeftSec, hasByo),
    };
  }, [myGame, nowMs]);

  if (!myGame || !myBoardData) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="rounded-2xl border border-stone-200 bg-white px-6 py-8 text-center shadow-xs">
          <p className="text-2xl">⚔️</p>
          <p className="mt-2 text-base font-bold text-stone-900">
            {ic.studentWaitingPairTitle}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {ic.studentWaitingPairDesc}
          </p>
        </div>
        {inClassGames.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            {inClassGames.map((g) => (
              <LiveMiniGameCard
                key={g.id}
                classId={classId}
                game={g}
                nowMs={nowMs}
                canManage={false}
                actorUid={profile.uid}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  const isBlack = profile.uid === myGame.blackUid;
  const isWhite = profile.uid === myGame.whiteUid;
  const isMyTurn =
    myGame.status === 'active' &&
    ((myGame.toPlay === 'B' && isBlack) || (myGame.toPlay === 'W' && isWhite));
  const isScoring = myGame.status === 'scoring';

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePointClick = (x: number, y: number) => {
    if (busy) return;
    if (isScoring) {
      const groupKeys = getConnectedGroupKeys(myBoardData.board, x, y);
      if (groupKeys.length === 0) return;
      void runAction(() =>
        toggleScoringDeadGroup(myGame.id, profile.uid, groupKeys)
      );
      return;
    }
    if (isMyTurn) {
      if (myBoardData.board[y]?.[x] !== null) return;
      void runAction(async () => {
        playStoneClick();
        await submitGameMove(myGame.id, profile.uid, {
          type: 'play',
          color: myGame.toPlay,
          x,
          y,
        });
      });
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-900">
          ⚔️ {ic.studentPlayingBanner}
        </span>
        <div className="flex items-center gap-2 text-xs">
          <span className="font-mono font-semibold text-stone-500">
            {fmt(t.games.moveCount, { count: myGame.moves.length })}
          </span>
          <Link
            to={`/academy/class/${classId}/game/${myGame.id}`}
            className="rounded-md border border-stone-300 px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-50"
          >
            ↗ {ic.openFullRoomBtn}
          </Link>
        </div>
      </div>

      {actionError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {actionError}
        </div>
      )}

      {/* Player Bars */}
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div
          className={`flex items-center justify-between rounded-xl px-3 py-2 ${
            myGame.status === 'active' && myGame.toPlay === 'B'
              ? 'bg-stone-900 text-white'
              : 'border border-stone-200 bg-stone-50 text-stone-800'
          }`}
        >
          <span className="truncate font-bold">
            ● {myGame.blackName}
            {isBlack ? ` (${t.common.you})` : ''}
          </span>
          {myClocks && <span className="font-mono">{myClocks.bText}</span>}
        </div>
        <div
          className={`flex items-center justify-between rounded-xl px-3 py-2 ${
            myGame.status === 'active' && myGame.toPlay === 'W'
              ? 'border-2 border-amber-400 bg-amber-50 text-stone-900'
              : 'border border-stone-200 bg-stone-50 text-stone-800'
          }`}
        >
          <span className="truncate font-bold">
            ○ {myGame.whiteName}
            {isWhite ? ` (${t.common.you})` : ''}
          </span>
          {myClocks && <span className="font-mono">{myClocks.wText}</span>}
        </div>
      </div>

      {myGame.status === 'finished' && (
        <div className="space-y-1 rounded-xl border-2 border-emerald-300 bg-emerald-50 px-4 py-3 text-center">
          <p className="text-sm font-extrabold text-emerald-950">
            🏁 {t.games.statusFinished} ·{' '}
            {fmt(t.games.finishedHeading, { result: myGame.result ?? '' })}
          </p>
          <p className="text-[11px] text-emerald-800">{ic.finishedSavedNote}</p>
        </div>
      )}

      {myGame.status === 'active' && myGame.consecutivePasses === 1 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
          {t.games.passNotice}
        </div>
      )}

      {/* Playable Go Board */}
      <div className="mx-auto max-w-[540px]">
        <AuthorGoBoard
          boardSize={myGame.boardSize}
          stones={myBoardData.stones}
          lastMove={myBoardData.lastMove}
          deadStones={myGame.scoring?.deadStones ?? []}
          interactive={isMyTurn || isScoring}
          activeTool="play"
          playColor={myGame.toPlay}
          onPointAction={handlePointClick}
          ariaLabel={`${myGame.blackName} vs ${myGame.whiteName ?? ''}`}
        />
      </div>

      {/* Controls */}
      {myGame.status === 'active' && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-2.5 text-xs">
          <span className="font-semibold text-stone-600">
            {isMyTurn ? `✨ ${t.games.yourTurn}` : t.games.waitingOpponent}
          </span>
          <div className="flex items-center gap-2">
            {isMyTurn && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    submitGameMove(myGame.id, profile.uid, {
                      type: 'pass',
                      color: myGame.toPlay,
                    })
                  )
                }
                className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 font-bold text-white hover:bg-stone-800 disabled:opacity-40"
              >
                {t.games.passBtn}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!window.confirm(t.games.resignConfirm)) return;
                void runAction(() => resignGame(myGame.id, profile.uid));
              }}
              className="cursor-pointer rounded-lg border border-rose-200 bg-white px-3 py-1.5 font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-40"
            >
              {t.games.resignBtn}
            </button>
          </div>
        </div>
      )}

      {isScoring && myGame.scoring && (
        <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50/70 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-bold text-indigo-950">
              {t.games.scoringTitle}: {myGame.scoring.resultPreview}
            </span>
            <span className="text-[11px] text-indigo-800">
              {t.games.scoringHint}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={
                busy ||
                (isBlack && myGame.scoring.blackAgreed) ||
                (isWhite && myGame.scoring.whiteAgreed)
              }
              onClick={() =>
                void runAction(async () => {
                  await agreeToScoring(myGame.id, profile.uid);
                  playCorrectChime();
                })
              }
              className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {t.games.agreeBtn}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(() =>
                  resumeGameFromScoring(myGame.id, profile.uid)
                )
              }
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-semibold text-stone-700 hover:bg-stone-100"
            >
              {t.games.resumeBtn}
            </button>
            <button
              type="button"
              disabled={busy || Boolean(myGame.scoring.disputeRequested)}
              onClick={() =>
                void runAction(() =>
                  requestScoringDispute(myGame.id, profile.uid)
                )
              }
              className="cursor-pointer rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 font-bold text-rose-800 hover:bg-rose-100 disabled:opacity-50"
            >
              {t.games.disputeBtn}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
