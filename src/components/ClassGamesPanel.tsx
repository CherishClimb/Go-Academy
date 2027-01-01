import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { fmt, useI18n } from '../context/LanguageContext';
import { subscribeToHomeHubConfig } from '../services/homeHubService';
import type { BoardSize } from '../lib/goEngine';
import { defaultKomiFor, type GoRuleset } from '../lib/goScoring';
import {
  defaultBoardSizeForTier,
  pairStudentsByRank,
} from '../lib/rankPairing';
import {
  cancelOpenGame,
  createOpenGame,
  createScheduledGame,
  fetchOlderClassGames,
  joinOpenGame,
  startScheduledGame,
  subscribeToClassGames,
  updateGameScheduleTime,
} from '../services/gameService';
import { SCALE_CONFIG } from '../config/scaleConfig';
import type { ClassDoc, UserProfile } from '../types/models';
import type { GameDoc, TimeControlConfig } from '../types/phase3';

type ClockPreset = 'none' | 'fast' | 'standard' | 'long';

const CLOCK_PRESETS: Record<ClockPreset, TimeControlConfig | null> = {
  none: null,
  fast: { mainSec: 600, byoYomiSec: 30, byoYomiPeriods: 3 },
  standard: { mainSec: 1200, byoYomiSec: 30, byoYomiPeriods: 3 },
  long: { mainSec: 1800, byoYomiSec: 30, byoYomiPeriods: 5 },
};

const BOARD_SIZES: readonly BoardSize[] = [9, 13, 19];

function downloadSgfText(sgf: string, fileName: string) {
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

export function ClassGamesPanel({
  classDoc,
  profile,
  canManage,
  enrolledStudents = [],
  onReviewInClassroom,
}: {
  classDoc: ClassDoc;
  profile: UserProfile;
  canManage: boolean;
  enrolledStudents?: readonly UserProfile[];
  onReviewInClassroom?: (payload: {
    id: string;
    title: string;
    sgf: string;
  }) => void;
}) {
  const { locale, t } = useI18n();
  const navigate = useNavigate();

  const [liveGames, setLiveGames] = useState<GameDoc[]>([]);
  const [rawLiveCount, setRawLiveCount] = useState(0);
  const [liveTailCursor, setLiveTailCursor] = useState<GameDoc['updatedAt']>(null);
  const [olderTailCursor, setOlderTailCursor] = useState<GameDoc['updatedAt']>(null);
  const [olderGames, setOlderGames] = useState<GameDoc[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  const [visibleArchiveCount, setVisibleArchiveCount] = useState(12);
  const [formMode, setFormMode] = useState<'none' | 'schedule' | 'open'>('none');

  // Shared game settings (Beginner classes default to 9×9, Intermediate 13×13, Advanced+ 19×19)
  const [boardSize, setBoardSize] = useState<BoardSize>(() =>
    classDoc.captureGoTarget ? 9 : defaultBoardSizeForTier(classDoc.tier)
  );
  const [ruleset, setRuleset] = useState<GoRuleset>('chinese');
  const [captureTarget, setCaptureTarget] = useState<number | null>(
    () => classDoc.captureGoTarget ?? null
  );
  const [handicap, setHandicap] = useState<number>(0);
  const [clockPreset, setClockPreset] = useState<ClockPreset>('standard');

  // Teacher pairing fields (unified routine time, no deadline!)
  const [routineTime, setRoutineTime] = useState('');
  const [blackUid, setBlackUid] = useState('');
  const [whiteUid, setWhiteUid] = useState('');

  // Inline schedule time editing
  const [editingTimeGameId, setEditingTimeGameId] = useState<string | null>(null);
  const [editingTimeValue, setEditingTimeValue] = useState('');

  const [handicapEnabled, setHandicapEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (classDoc.captureGoTarget) {
      setBoardSize(9);
      setCaptureTarget(classDoc.captureGoTarget);
    } else {
      setCaptureTarget(null);
    }
  }, [classDoc.captureGoTarget]);

  useEffect(() => {
    return subscribeToHomeHubConfig((cfg) => {
      setHandicapEnabled(cfg.handicapEnabled);
      if (!cfg.handicapEnabled) setHandicap(0);
    });
  }, []);

  useEffect(() => {
    setOlderGames([]);
    setRawLiveCount(0);
    setLiveTailCursor(null);
    setOlderTailCursor(null);
    setHasMoreOlder(true);
    setVisibleArchiveCount(12);
    return subscribeToClassGames(
      classDoc.id,
      (list) => {
        setRawLiveCount(list.length);
        const tail = list.slice().reverse().find((g) => g.updatedAt !== null)?.updatedAt ?? null;
        setLiveTailCursor(tail);
        setLiveGames(list.filter((g) => g.status !== 'cancelled'));
      },
      (err) => setFeedback(err.message)
    );
  }, [classDoc.id]);

  const games = useMemo(() => {
    if (olderGames.length === 0) return liveGames;
    const merged = new Map<string, GameDoc>();
    for (const g of liveGames) merged.set(g.id, g);
    for (const g of olderGames) {
      if (!merged.has(g.id) && g.status !== 'cancelled') {
        merged.set(g.id, g);
      }
    }
    return Array.from(merged.values()).sort((a, b) => {
      const aMs = (a.updatedAt ?? a.createdAt)?.toMillis() ?? Number.MAX_SAFE_INTEGER;
      const bMs = (b.updatedAt ?? b.createdAt)?.toMillis() ?? Number.MAX_SAFE_INTEGER;
      return bMs - aMs || a.id.localeCompare(b.id);
    });
  }, [liveGames, olderGames]);

  async function handleLoadEarlierGames() {
    if (loadingOlder) return;
    const oldestCursor = olderTailCursor ?? liveTailCursor;
    if (!oldestCursor) {
      setHasMoreOlder(false);
      return;
    }
    setLoadingOlder(true);
    setFeedback(null);
    try {
      const page = await fetchOlderClassGames(
        classDoc.id,
        oldestCursor,
        SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT
      );
      const nextTail =
        page.slice().reverse().find((g) => g.updatedAt !== null)?.updatedAt ?? null;
      if (nextTail) setOlderTailCursor(nextTail);
      const activePage = page.filter((g) => g.status !== 'cancelled');
      if (activePage.length > 0) {
        setOlderGames((prev) => {
          const seen = new Set(prev.map((g) => g.id));
          return [...prev, ...activePage.filter((g) => !seen.has(g.id))];
        });
        setVisibleArchiveCount((prev) => prev + activePage.length);
      }
      if (page.length < SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT) {
        setHasMoreOlder(false);
      }
    } catch (err: unknown) {
      setFeedback(
        err instanceof Error ? err.message : 'Failed to load earlier games.'
      );
    } finally {
      setLoadingOlder(false);
    }
  }

  const maxHandicap = boardSize === 9 ? 4 : boardSize === 13 ? 6 : 9;
  const handicapOptions = [0, 2, 3, 4, 5, 6, 7, 8, 9].filter(
    (h) => h <= maxHandicap
  );

  useEffect(() => {
    if (handicap > maxHandicap) setHandicap(0);
  }, [handicap, maxHandicap]);

  const { upcomingGames, finishedGames } = useMemo(() => {
    // Active/scheduled list focuses on after-class matches; archive keeps all finished SGFs (including in-class)
    const upcoming = games.filter(
      (g) => g.status !== 'finished' && g.sessionType !== 'in_class'
    );
    const finished = games.filter((g) => g.status === 'finished');
    return { upcomingGames: upcoming, finishedGames: finished };
  }, [games]);

  async function handleCreateOpenGame(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    setNotice(null);
    try {
      const effectiveHandicap = captureTarget
        ? 0
        : handicapEnabled
          ? handicap
          : 0;
      const gameId = await createOpenGame({
        classId: classDoc.id,
        boardSize: captureTarget ? 9 : boardSize,
        ruleset,
        captureTarget,
        handicap: effectiveHandicap,
        komi: captureTarget ? 0 : defaultKomiFor(ruleset, effectiveHandicap),
        timeControl: CLOCK_PRESETS[clockPreset],
        creatorUid: profile.uid,
        creatorName: profile.displayName,
      });
      setFormMode('none');
      navigate(`/academy/class/${classDoc.id}/game/${gameId}`);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to create game.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateScheduledPair(e: FormEvent) {
    e.preventDefault();
    const black = enrolledStudents.find((s) => s.uid === blackUid);
    const white = enrolledStudents.find((s) => s.uid === whiteUid);
    if (!black || !white || black.uid === white.uid) {
      setFeedback(t.games.selectTwoPlayersError);
      return;
    }
    setBusy(true);
    setFeedback(null);
    setNotice(null);
    try {
      const effectiveHandicap = captureTarget
        ? 0
        : handicapEnabled
          ? handicap
          : 0;
      await createScheduledGame({
        classId: classDoc.id,
        actorUid: profile.uid,
        blackUid: black.uid,
        blackName: black.displayName,
        whiteUid: white.uid,
        whiteName: white.displayName,
        boardSize: captureTarget ? 9 : boardSize,
        ruleset,
        captureTarget,
        handicap: effectiveHandicap,
        komi: captureTarget ? 0 : defaultKomiFor(ruleset, effectiveHandicap),
        timeControl: CLOCK_PRESETS[clockPreset],
        scheduledTime: routineTime.trim() || null,
      });
      setBlackUid('');
      setWhiteUid('');
      setNotice(
        fmt(t.games.pairingPublishedNotice, {
          black: black.displayName,
          white: white.displayName,
        })
      );
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to publish pairing.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleAutoPairAll() {
    if (enrolledStudents.length < 2) {
      setFeedback(t.games.needTwoStudentsAutoPair);
      return;
    }
    setBusy(true);
    setFeedback(null);
    setNotice(null);
    try {
      const { pairs, byeStudent } = pairStudentsByRank(enrolledStudents, boardSize);
      let created = 0;
      for (const pair of pairs) {
        const pairHandicap = captureTarget
          ? 0
          : handicapEnabled
            ? handicap > 0
              ? handicap
              : pair.suggestedHandicap
            : 0;
        await createScheduledGame({
          classId: classDoc.id,
          actorUid: profile.uid,
          blackUid: pair.black.uid,
          blackName: pair.black.displayName,
          whiteUid: pair.white.uid,
          whiteName: pair.white.displayName,
          boardSize: captureTarget ? 9 : boardSize,
          ruleset,
          captureTarget,
          handicap: pairHandicap,
          komi: captureTarget ? 0 : defaultKomiFor(ruleset, pairHandicap),
          timeControl: CLOCK_PRESETS[clockPreset],
          scheduledTime: routineTime.trim() || null,
        });
        created += 1;
      }
      setFormMode('none');
      const baseMsg = fmt(t.games.autoPairPublishedNotice, { count: created });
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
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to auto-pair.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveScheduledTime(gameId: string) {
    setBusy(true);
    setFeedback(null);
    try {
      await updateGameScheduleTime(gameId, profile.uid, editingTimeValue);
      setEditingTimeGameId(null);
      setEditingTimeValue('');
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to update match time.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStartScheduled(game: GameDoc) {
    setBusy(true);
    setFeedback(null);
    try {
      await startScheduledGame(game.id, profile.uid);
      navigate(`/academy/class/${classDoc.id}/game/${game.id}`);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to start match.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleJoin(game: GameDoc) {
    setBusy(true);
    setFeedback(null);
    try {
      await joinOpenGame(game.id, profile.uid, profile.displayName);
      navigate(`/academy/class/${classDoc.id}/game/${game.id}`);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to join game.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel(gameId: string) {
    setBusy(true);
    setFeedback(null);
    try {
      await cancelOpenGame(gameId, profile.uid);
    } catch (err: unknown) {
      setFeedback(
        `Error: ${err instanceof Error ? err.message : 'Failed to cancel game.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  function renderGameCard(g: GameDoc) {
    const isParticipant =
      g.blackUid === profile.uid || g.whiteUid === profile.uid;
    const canJoin = g.status === 'open' && g.blackUid !== profile.uid;
    const canStartScheduled =
      g.status === 'scheduled' && (isParticipant || canManage);
    const canEditTime = g.status === 'scheduled' && (isParticipant || canManage);
    const canCancel =
      (g.status === 'open' && (g.blackUid === profile.uid || canManage)) ||
      (g.status === 'scheduled' && canManage);

    const statusBadge =
      g.status === 'scheduled'
        ? 'bg-sky-100 text-sky-900'
        : g.status === 'open'
          ? 'bg-amber-100 text-amber-900'
          : g.status === 'active'
            ? 'bg-emerald-100 text-emerald-800'
            : g.status === 'scoring'
              ? 'bg-indigo-100 text-indigo-900'
              : 'bg-stone-200 text-stone-700';

    const statusText =
      g.status === 'scheduled'
        ? t.games.statusScheduled
        : g.status === 'open'
          ? t.games.statusOpen
          : g.status === 'active'
            ? t.games.statusActive
            : g.status === 'scoring'
              ? t.games.statusScoring
              : t.games.statusFinished;

    return (
      <div
        key={g.id}
        className={`flex flex-col justify-between gap-2.5 rounded-xl border p-3.5 text-xs ${
          g.status === 'scheduled' && isParticipant
            ? 'border-sky-300 bg-sky-50/40'
            : 'border-stone-200 bg-stone-50/50'
        }`}
      >
        <div>
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${statusBadge}`}
              >
                {statusText}
              </span>
              <span className="rounded bg-stone-200 px-1.5 py-0.5 font-mono text-[10px] font-bold text-stone-800">
                {g.boardSize}×{g.boardSize}
              </span>
              {g.captureTarget ? (
                <span className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                  🎯{' '}
                  {locale === 'de'
                    ? `Fang-Go (${g.captureTarget})`
                    : locale === 'zh'
                      ? `吃子棋 (${g.captureTarget}子)`
                      : `Capture (${g.captureTarget})`}
                </span>
              ) : (
                <span className="rounded border border-stone-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                  {(g.ruleset ?? 'chinese') === 'chinese'
                    ? t.games.rulesetBadgeChinese
                    : t.games.rulesetBadgeEuropean}{' '}
                  · K{g.komi}
                  {g.handicap >= 2 ? ` · H${g.handicap}` : ''}
                </span>
              )}
              {g.status === 'scoring' && g.scoring?.disputeRequested && (
                <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                  ⚠️ {t.games.disputeBadge}
                </span>
              )}
            </div>
            {g.result && (
              <span
                className={`text-xs font-extrabold ${
                  g.result === 'Pending'
                    ? 'rounded-full bg-amber-100 px-2 py-0.5 text-[10px] text-amber-900'
                    : 'font-mono text-stone-900'
                }`}
              >
                {g.result === 'Pending'
                  ? `⚖️ ${t.games.pendingTeacherVerdict}`
                  : g.result}
              </span>
            )}
          </div>

          <p className="mt-2 font-semibold text-stone-900">
            ● {g.blackName} vs ○ {g.whiteName ?? t.games.waitingOpponent}
          </p>

          {/* Routine / Agreed Match Time Row */}
          {g.status === 'scheduled' && (
            <div className="mt-1.5">
              {editingTimeGameId === g.id ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    type="text"
                    value={editingTimeValue}
                    onChange={(e) => setEditingTimeValue(e.target.value)}
                    placeholder={t.games.routineTimePlaceholder}
                    className="min-w-0 flex-1 rounded-md border border-stone-300 bg-white px-2 py-1 text-xs"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveScheduledTime(g.id)}
                    className="rounded-md bg-stone-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-stone-800"
                  >
                    {t.common.save}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingTimeGameId(null)}
                    className="rounded-md border border-stone-300 bg-white px-2 py-1 text-[11px] text-stone-600"
                  >
                    {t.common.cancel}
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1 font-medium text-sky-900">
                    🕒{' '}
                    {g.scheduledTime
                      ? g.scheduledTime
                      : t.games.timeNotSetYet}
                  </span>
                  {canEditTime && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTimeGameId(g.id);
                        setEditingTimeValue(g.scheduledTime ?? '');
                      }}
                      className="cursor-pointer font-semibold text-sky-700 hover:underline"
                    >
                      ✏️ {t.games.editTimeBtn}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {g.status !== 'scheduled' && (
            <p className="mt-0.5 text-[11px] text-stone-500">
              {fmt(t.games.moveCount, { count: g.moves.length })}
              {g.reviewRequested && (
                <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.25 text-[10px] font-semibold text-amber-900">
                  {t.games.reviewRequestedBadge}
                </span>
              )}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 border-t border-stone-200/70 pt-2">
          {canStartScheduled && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStartScheduled(g)}
              className="cursor-pointer rounded-md bg-emerald-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              ▶ {t.games.startMatchBtn}
            </button>
          )}
          {canJoin && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleJoin(g)}
              className="cursor-pointer rounded-md bg-emerald-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {t.games.joinBtn}
            </button>
          )}
          {g.status !== 'scheduled' && (
            <Link
              to={`/academy/class/${classDoc.id}/game/${g.id}`}
              className="rounded-md bg-stone-900 px-3 py-1 text-[11px] font-semibold text-white hover:bg-stone-800"
            >
              {t.games.enterBtn}
            </Link>
          )}
          {canManage && g.sgf && onReviewInClassroom && (() => {
            const alreadyPrepped = classDoc.preparedGames.some(
              (p) => p.refId === g.id && p.source === 'class_game'
            );
            return (
              <button
                type="button"
                onClick={() =>
                  onReviewInClassroom({
                    id: g.id,
                    title: `${g.blackName} vs ${g.whiteName ?? 'W'}${g.result ? ` (${g.result})` : ''}`,
                    sgf: g.sgf!,
                  })
                }
                className={`cursor-pointer rounded-md border px-2.5 py-1 text-[11px] font-bold transition ${
                  alreadyPrepped && !classDoc.isLive
                    ? 'border-teal-300 bg-teal-50 text-teal-900 hover:bg-teal-100'
                    : 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                }`}
              >
                📋{' '}
                {alreadyPrepped && !classDoc.isLive
                  ? locale === 'de'
                    ? '✓ Vorgemerkt'
                    : locale === 'zh'
                      ? '✓ 已加入备课'
                      : '✓ Prepped'
                  : t.games.reviewOnLiveBoardBtn}
              </button>
            );
          })()}
          {g.sgf && (
            <button
              type="button"
              onClick={() =>
                downloadSgfText(
                  g.sgf!,
                  `${g.blackName}_vs_${g.whiteName ?? 'W'}_${g.boardSize}x${g.boardSize}.sgf`
                )
              }
              className="cursor-pointer rounded-md border border-stone-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
            >
              {t.games.downloadSgfBtn}
            </button>
          )}
          {canCancel && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCancel(g.id)}
              className="ml-auto cursor-pointer text-[11px] font-semibold text-red-600 hover:underline"
            >
              {t.games.cancelBtn}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <section className="space-y-5 rounded-2xl border border-stone-200 bg-white p-5 shadow-xs sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-stone-900">
            ⚔️ {t.games.sectionTitle}
          </h2>
          <p className="mt-0.5 text-xs text-stone-500">{t.games.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <button
              type="button"
              onClick={() =>
                setFormMode((prev) =>
                  prev === 'schedule' ? 'none' : 'schedule'
                )
              }
              className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-stone-800"
            >
              {formMode === 'schedule'
                ? t.common.cancel
                : `🗓️ ${t.games.publishPairingsBtn}`}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              setFormMode((prev) => (prev === 'open' ? 'none' : 'open'))
            }
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50"
          >
            {formMode === 'open' ? t.common.cancel : t.games.newGameBtn}
          </button>
        </div>
      </div>

      {feedback && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-900">
          {feedback}
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-900">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="font-bold text-emerald-700 hover:underline"
          >
            ✕
          </button>
        </div>
      )}

      {/* TEACHER FORM: Publish Class Pairings with Unified Routine Time */}
      {formMode === 'schedule' && canManage && (
        <form
          onSubmit={handleCreateScheduledPair}
          className="space-y-3.5 rounded-xl border border-sky-200 bg-sky-50/40 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-bold text-stone-900">
                🗓️ {t.games.scheduleHeading}
              </h3>
              <p className="text-[11px] text-stone-500">
                {t.games.scheduleRoutineHint}
              </p>
            </div>
            {enrolledStudents.length >= 2 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAutoPairAll()}
                className="cursor-pointer rounded-lg border border-sky-300 bg-white px-3 py-1.5 text-xs font-bold text-sky-900 hover:bg-sky-50 disabled:opacity-50"
              >
                ✨ {t.games.autoPairAllBtn}
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                ● {t.games.blackPlayer}
              </label>
              <select
                value={blackUid}
                onChange={(e) => setBlackUid(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="">{t.games.selectPlayerPlaceholder}</option>
                {enrolledStudents.map((s) => (
                  <option key={s.uid} value={s.uid}>
                    {s.displayName} {s.rank ? `(${s.rank})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                ○ {t.games.whitePlayer}
              </label>
              <select
                value={whiteUid}
                onChange={(e) => setWhiteUid(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="">{t.games.selectPlayerPlaceholder}</option>
                {enrolledStudents.map((s) => (
                  <option key={s.uid} value={s.uid}>
                    {s.displayName} {s.rank ? `(${s.rank})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                🕒 {t.games.routineTimeLabel}
              </label>
              <input
                type="text"
                value={routineTime}
                onChange={(e) => setRoutineTime(e.target.value)}
                placeholder={t.games.routineTimePlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {t.games.boardSizeLabel}
              </label>
              <div className="mt-1 grid grid-cols-3 gap-1">
                {BOARD_SIZES.map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => {
                      setBoardSize(sz);
                      if (sz !== 9) setCaptureTarget(null);
                    }}
                    className={`cursor-pointer rounded-lg py-1.5 text-xs font-bold ${
                      boardSize === sz
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {sz}×{sz}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {t.games.rulesetLabel}
              </label>
              <select
                value={ruleset}
                onChange={(e) => setRuleset(e.target.value as GoRuleset)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="chinese">{t.games.rulesets.chinese}</option>
                <option value="japanese">{t.games.rulesets.japanese}</option>
              </select>
            </div>
            {handicapEnabled && (
              <div>
                <label className="block text-[11px] font-semibold text-stone-700">
                  {t.games.handicapLabel}
                </label>
                <select
                  value={handicap}
                  onChange={(e) => setHandicap(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                >
                  {handicapOptions.map((h) => (
                    <option key={h} value={h}>
                      {h === 0
                        ? t.games.handicapEven
                        : fmt(t.games.handicapN, { n: h })}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {t.games.clockLabel}
              </label>
              <select
                value={clockPreset}
                onChange={(e) => setClockPreset(e.target.value as ClockPreset)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                {(['none', 'fast', 'standard', 'long'] as const).map((k) => (
                  <option key={k} value={k}>
                    {t.games.clocks[k]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {boardSize === 9 ? (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => setCaptureTarget((prev) => (prev ? null : 3))}
                  className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                    captureTarget
                      ? 'bg-amber-600 text-white'
                      : 'border border-amber-300 bg-white text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  🎯{' '}
                  {locale === 'de'
                    ? '9×9 Fang-Go'
                    : locale === 'zh'
                      ? '9×9 吃子棋'
                      : '9×9 Capture Go'}
                </button>
                {captureTarget !== null && (
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] font-semibold text-amber-950">
                      {locale === 'de'
                        ? 'Ziel:'
                        : locale === 'zh'
                          ? '先吃够：'
                          : 'Target:'}
                    </span>
                    {[1, 3, 5, 10].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setCaptureTarget(n)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-bold ${
                          captureTarget === n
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
                      value={captureTarget}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) {
                          setCaptureTarget(Math.max(1, Math.min(20, Math.floor(v))));
                        }
                      }}
                      className="w-12 rounded border border-amber-300 bg-white px-1.5 py-0.5 text-center text-[11px] font-bold text-stone-900"
                    />
                  </div>
                )}
              </div>
            ) : (
              <span />
            )}
            <button
              type="submit"
              disabled={busy || !blackUid || !whiteUid}
              className="cursor-pointer rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {t.games.publishSinglePairBtn}
            </button>
          </div>
        </form>
      )}

      {/* OPEN CHALLENGE FORM */}
      {formMode === 'open' && (
        <form
          onSubmit={handleCreateOpenGame}
          className="space-y-3 rounded-xl border border-stone-200 bg-stone-50 p-4"
        >
          <h3 className="text-xs font-bold text-stone-900">
            {t.games.createHeading}
          </h3>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {t.games.boardSizeLabel}
              </label>
              <div className="mt-1 grid grid-cols-3 gap-1">
                {BOARD_SIZES.map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => {
                      setBoardSize(sz);
                      if (sz !== 9) setCaptureTarget(null);
                    }}
                    className={`cursor-pointer rounded-lg py-1.5 text-xs font-bold ${
                      boardSize === sz
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {sz}×{sz}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {t.games.rulesetLabel}
              </label>
              <select
                value={ruleset}
                onChange={(e) => setRuleset(e.target.value as GoRuleset)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="chinese">{t.games.rulesets.chinese}</option>
                <option value="japanese">{t.games.rulesets.japanese}</option>
              </select>
            </div>
            {handicapEnabled && (
              <div>
                <label className="block text-[11px] font-semibold text-stone-700">
                  {t.games.handicapLabel}
                </label>
                <select
                  value={handicap}
                  onChange={(e) => setHandicap(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                >
                  {handicapOptions.map((h) => (
                    <option key={h} value={h}>
                      {h === 0
                        ? t.games.handicapEven
                        : fmt(t.games.handicapN, { n: h })}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {t.games.clockLabel}
              </label>
              <select
                value={clockPreset}
                onChange={(e) => setClockPreset(e.target.value as ClockPreset)}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              >
                {(['none', 'fast', 'standard', 'long'] as const).map((k) => (
                  <option key={k} value={k}>
                    {t.games.clocks[k]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {boardSize === 9 ? (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => setCaptureTarget((prev) => (prev ? null : 3))}
                  className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                    captureTarget
                      ? 'bg-amber-600 text-white'
                      : 'border border-amber-300 bg-white text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  🎯{' '}
                  {locale === 'de'
                    ? '9×9 Fang-Go'
                    : locale === 'zh'
                      ? '9×9 吃子棋'
                      : '9×9 Capture Go'}
                </button>
                {captureTarget !== null && (
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] font-semibold text-amber-950">
                      {locale === 'de'
                        ? 'Ziel:'
                        : locale === 'zh'
                          ? '先吃够：'
                          : 'Target:'}
                    </span>
                    {[1, 3, 5, 10].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setCaptureTarget(n)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-bold ${
                          captureTarget === n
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
                      value={captureTarget}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) {
                          setCaptureTarget(Math.max(1, Math.min(20, Math.floor(v))));
                        }
                      }}
                      className="w-12 rounded border border-amber-300 bg-white px-1.5 py-0.5 text-center text-[11px] font-bold text-stone-900"
                    />
                  </div>
                )}
              </div>
            ) : (
              <span />
            )}
            <button
              type="submit"
              disabled={busy}
              className="cursor-pointer rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {t.games.createSubmit}
            </button>
          </div>
        </form>
      )}

      {games.length === 0 ? (
        <p className="rounded-xl border border-dashed border-stone-200 py-8 text-center text-xs text-stone-500">
          {t.games.emptyGames}
        </p>
      ) : (
        <div className="space-y-5">
          {upcomingGames.length > 0 && (
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wide text-stone-500">
                {t.games.activeAndScheduledHeading} ({upcomingGames.length})
              </h3>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {upcomingGames.map(renderGameCard)}
              </div>
            </div>
          )}

          {finishedGames.length > 0 && (
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wide text-stone-500">
                {t.games.completedArchiveHeading} ({finishedGames.length})
              </h3>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {finishedGames.slice(0, visibleArchiveCount).map(renderGameCard)}
              </div>
              {(finishedGames.length > visibleArchiveCount ||
                (rawLiveCount >= SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT &&
                  hasMoreOlder)) && (
                <div className="flex flex-wrap justify-center gap-2 pt-2">
                  {finishedGames.length > visibleArchiveCount && (
                    <button
                      type="button"
                      onClick={() => setVisibleArchiveCount((n) => n + 24)}
                      className="cursor-pointer rounded-lg border border-stone-300 bg-white px-4 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                    >
                      {locale === 'de'
                        ? `Mehr anzeigen (${finishedGames.length - visibleArchiveCount} weitere)`
                        : locale === 'zh'
                          ? `展开更多棋谱（还有 ${finishedGames.length - visibleArchiveCount} 盘）`
                          : `Show more (${finishedGames.length - visibleArchiveCount} more)`}
                    </button>
                  )}
                  {finishedGames.length <= visibleArchiveCount &&
                    rawLiveCount >= SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT &&
                    hasMoreOlder && (
                      <button
                        type="button"
                        disabled={loadingOlder}
                        onClick={() => void handleLoadEarlierGames()}
                        className="cursor-pointer rounded-lg border border-stone-300 bg-white px-4 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-50"
                      >
                        {loadingOlder
                          ? locale === 'de'
                            ? 'Lade ältere Partien…'
                            : locale === 'zh'
                              ? '正在加载更早棋谱…'
                              : 'Loading earlier games…'
                          : locale === 'de'
                            ? 'Ältere Partien laden'
                            : locale === 'zh'
                              ? '加载更早棋谱'
                              : 'Load earlier games'}
                      </button>
                    )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
