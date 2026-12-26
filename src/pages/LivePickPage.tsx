import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AuthorGoBoard, type BoardStudentPick } from '../components/AuthorGoBoard';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { playStoneClick } from '../lib/stoneSound';
import { subscribeToClass } from '../services/classService';
import {
  aggregatePicksByPoint,
  closeLivePoll,
  setLivePollReveal,
  submitLivePick,
  subscribeToLivePicks,
  subscribeToLivePoll,
  type LivePickDoc,
  type LivePollDoc,
} from '../services/livePollService';
import type { ClassDoc } from '../types/models';

export function LivePickPage() {
  const { classId } = useParams<{ classId: string }>();
  const { profile } = useAuth();
  const { t } = useI18n();

  const [classDoc, setClassDoc] = useState<ClassDoc | null>(null);
  const [poll, setPoll] = useState<LivePollDoc | null>(null);
  const [picks, setPicks] = useState<LivePickDoc[]>([]);
  const [showNames, setShowNames] = useState(true);
  const [zoomLocal, setZoomLocal] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!classId) return;
    return subscribeToClass(
      classId,
      (docData) => setClassDoc(docData),
      () => {}
    );
  }, [classId]);

  useEffect(() => {
    if (!classId) return;
    return subscribeToLivePoll(
      classId,
      (docData) => setPoll(docData),
      (err) => setError(err.message)
    );
  }, [classId]);

  useEffect(() => {
    if (!classId || !poll?.pollId) {
      setPicks([]);
      return;
    }
    return subscribeToLivePicks(
      classId,
      poll.pollId,
      (list) => setPicks(list),
      () => {}
    );
  }, [classId, poll?.pollId]);

  const canManage =
    profile !== null &&
    classDoc !== null &&
    (profile.role === 'admin' ||
      (profile.role === 'teacher' && classDoc.teacherId === profile.uid));

  const myPick = useMemo(
    () => (profile ? picks.find((p) => p.studentUid === profile.uid) ?? null : null),
    [picks, profile]
  );

  // Teacher sees ALL picks immediately; students see only their own pick until teacher clicks Reveal!
  const visibleBoardPicks = useMemo<BoardStudentPick[]>(() => {
    if (!poll) return [];
    if (canManage || poll.revealToStudents) {
      return aggregatePicksByPoint(picks);
    }
    if (myPick) {
      return [
        {
          x: myPick.x,
          y: myPick.y,
          count: 1,
          names: [myPick.displayName],
          isCorrect: null, // Hide correctness from student until teacher reveals
        },
      ];
    }
    return [];
  }, [poll, canManage, picks, myPick]);

  const occupiedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const s of poll?.stones ?? []) set.add(`${s.x},${s.y}`);
    return set;
  }, [poll]);

  const correctCount = useMemo(
    () => picks.filter((p) => p.isCorrect === true).length,
    [picks]
  );

  if (!classId || !profile) return null;

  async function handleBoardClick(x: number, y: number, button: 'left' | 'right') {
    if (button === 'right' || !poll || !poll.active || busy || !classId || !profile) {
      return;
    }
    if (occupiedKeys.has(`${x},${y}`)) return;
    setBusy(true);
    setError(null);
    try {
      playStoneClick();
      await submitLivePick({
        classId,
        poll,
        studentUid: profile.uid,
        displayName: profile.displayName,
        x,
        y,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to submit pick.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-6xl space-y-4 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to={`/academy/class/${classId}`}
          className="text-xs font-semibold text-stone-500 hover:text-stone-900"
        >
          {t.livePick.backToClass}
        </Link>
        {poll && (
          <span
            className={`rounded-full px-3 py-0.5 text-[11px] font-bold uppercase ${
              poll.active
                ? 'bg-emerald-100 text-emerald-800'
                : 'bg-stone-200 text-stone-600'
            }`}
          >
            {poll.active ? t.livePick.liveBadge : t.livePick.pollClosedBadge}
          </span>
        )}
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-900">
          {error}
        </div>
      )}

      {!poll ? (
        <section className="rounded-2xl border-2 border-dashed border-stone-300 bg-white p-12 text-center">
          <h1 className="text-lg font-bold text-stone-900">
            🎯 {classDoc ? `${classDoc.name} · ` : ''}
            {t.livePick.pageTitle}
          </h1>
          <p className="mx-auto mt-2 max-w-lg text-xs leading-relaxed text-stone-500">
            {t.livePick.noActivePoll}
          </p>
        </section>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,600px)_minmax(0,1fr)]">
          {/* LEFT: Live Interactive Go Board */}
          <section className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full border ${
                    poll.toPlay === 'B'
                      ? 'border-stone-900 bg-stone-900'
                      : 'border-stone-400 bg-white'
                  }`}
                />
                <div>
                  <h1 className="text-sm font-bold text-stone-900">
                    {poll.title}
                  </h1>
                  <p className="text-xs text-stone-500">
                    {poll.toPlay === 'B'
                      ? t.author.blackToPlayShort
                      : t.author.whiteToPlayShort}
                    {poll.objective ? ` · ${poll.objective}` : ''}
                  </p>
                </div>
              </div>

              {poll.boardSize > 9 && poll.cropBounds && (
                <button
                  type="button"
                  onClick={() => setZoomLocal((z) => !z)}
                  className="cursor-pointer rounded border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                >
                  {zoomLocal
                    ? t.author.tagging.studio.zoomFull
                    : t.author.tagging.studio.zoomLocal}
                </button>
              )}
            </div>

            <AuthorGoBoard
              boardSize={poll.boardSize}
              stones={poll.stones}
              lastMove={poll.lastMove ?? null}
              rightMoves={
                canManage || poll.revealToStudents ? poll.rightPoints : []
              }
              studentPicks={visibleBoardPicks}
              showPickNames={showNames}
              cropBounds={zoomLocal ? poll.cropBounds ?? null : null}
              interactive={poll.active}
              activeTool="play"
              playColor={poll.toPlay}
              onPointAction={(x, y, btn) => void handleBoardClick(x, y, btn)}
              ariaLabel={poll.title}
            />

            {/* Student Pick Status Bar */}
            <div className="rounded-xl bg-stone-50 px-3.5 py-2.5 text-xs font-semibold text-stone-700">
              {!myPick ? (
                <span>{t.livePick.clickToPickHint}</span>
              ) : poll.revealToStudents && myPick.isCorrect === true ? (
                <span className="text-emerald-700">
                  {fmt(t.livePick.yourPickCorrect, { gtp: myPick.gtp })}
                </span>
              ) : poll.revealToStudents && myPick.isCorrect === false ? (
                <span className="text-rose-700">
                  {fmt(t.livePick.yourPickWrong, { gtp: myPick.gtp })}
                </span>
              ) : poll.active ? (
                <span className="text-indigo-700">
                  {fmt(t.livePick.yourPickSaved, { gtp: myPick.gtp })}
                </span>
              ) : (
                <span>{fmt(t.livePick.yourPickOpen, { gtp: myPick.gtp })}</span>
              )}
            </div>
          </section>

          {/* RIGHT: Live Teacher Control & Who Picked What Panel */}
          <aside className="space-y-4">
            {canManage && (
              <div className="space-y-2.5 rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4 shadow-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowNames((s) => !s)}
                    className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                  >
                    {showNames ? t.livePick.showNamesBtn : t.livePick.hideNamesBtn}
                  </button>

                  {poll.revealToStudents ? (
                    <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800">
                      {t.livePick.revealedBadge}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void setLivePollReveal(classId, true)}
                      className="cursor-pointer rounded-lg bg-indigo-700 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-indigo-800"
                    >
                      {t.livePick.revealBtn}
                    </button>
                  )}

                  {poll.active && (
                    <button
                      type="button"
                      onClick={() => void closeLivePoll(classId)}
                      className="ml-auto cursor-pointer rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50"
                    >
                      {t.livePick.closePollBtn}
                    </button>
                  )}
                </div>
              </div>
            )}

            {(canManage || poll.revealToStudents) && (
              <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-xs font-bold uppercase tracking-wide text-stone-700">
                    {fmt(t.livePick.picksHeading, { count: picks.length })}
                  </h2>
                  {poll.rightPoints.length > 0 && picks.length > 0 && (
                    <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                      {fmt(t.livePick.picksCorrectSummary, {
                        correct: correctCount,
                        total: picks.length,
                      })}
                    </span>
                  )}
                </div>

                {picks.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-stone-200 py-8 text-center text-xs text-stone-400">
                    {t.livePick.noPicksYet}
                  </p>
                ) : (
                  <ul className="divide-y divide-stone-100">
                    {picks.map((p) => (
                      <li
                        key={p.studentUid}
                        className="flex items-center justify-between gap-2 py-2 text-xs"
                      >
                        <span className="font-semibold text-stone-900">
                          {showNames ? p.displayName : 'Student'}
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="rounded bg-stone-100 px-2 py-0.5 font-mono font-bold text-stone-800">
                            {p.gtp}
                          </span>
                          {p.isCorrect === true && (
                            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                              ✓
                            </span>
                          )}
                          {p.isCorrect === false && (
                            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                              ✕
                            </span>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </aside>
        </div>
      )}
    </main>
  );
}

export default LivePickPage;
