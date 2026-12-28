import { useEffect, useMemo, useState } from 'react';
import { AuthorGoBoard } from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  generateCaptureRound,
  generateLibertyRound,
  type CaptureRound,
  type LibertyRound,
} from '../lib/miniGoLogic';
import { playCorrectChime, playStoneClick, playWrongTone } from '../lib/stoneSound';
import type {
  MiniGameDifficulty,
  MiniGameModeId,
} from '../services/homeHubService';

const BEST_STORAGE_KEY = 'fwga_mini_game_best_streak';

export function MiniLibertyGame({
  enabledModes = ['liberties', 'capture'],
  difficulty = 'easy',
}: {
  enabledModes?: readonly MiniGameModeId[];
  difficulty?: MiniGameDifficulty;
}) {
  const { t } = useI18n();
  const mg = t.home.miniGame;

  const activeModes: readonly MiniGameModeId[] =
    enabledModes.length > 0 ? enabledModes : ['liberties', 'capture'];

  const [mode, setMode] = useState<MiniGameModeId>(activeModes[0]);
  const [libRound, setLibRound] = useState<LibertyRound>(() =>
    generateLibertyRound(difficulty)
  );
  const [capRound, setCapRound] = useState<CaptureRound>(() =>
    generateCaptureRound(difficulty)
  );
  const [status, setStatus] = useState<'playing' | 'correct' | 'wrong'>(
    'playing'
  );
  const [streak, setStreak] = useState(0);
  const [bestStreak, setBestStreak] = useState(() => {
    try {
      return Number(localStorage.getItem(BEST_STORAGE_KEY) || '0') || 0;
    } catch {
      return 0;
    }
  });

  useEffect(() => {
    if (!activeModes.includes(mode)) {
      setMode(activeModes[0]);
      setStatus('playing');
    }
  }, [activeModes, mode]);

  useEffect(() => {
    setStatus('playing');
    setLibRound(generateLibertyRound(difficulty));
    setCapRound(generateCaptureRound(difficulty));
  }, [difficulty]);

  const recordWin = () => {
    playCorrectChime();
    setStatus('correct');
    setStreak((prev) => {
      const next = prev + 1;
      setBestStreak((b) => {
        const updated = Math.max(b, next);
        try {
          localStorage.setItem(BEST_STORAGE_KEY, String(updated));
        } catch {
          // ignore
        }
        return updated;
      });
      return next;
    });
  };

  const nextRound = (nextMode: MiniGameModeId = mode) => {
    setStatus('playing');
    if (nextMode === 'liberties') {
      setLibRound(generateLibertyRound(difficulty));
    } else {
      setCapRound(generateCaptureRound(difficulty));
    }
  };

  const handleSwitchMode = (nextMode: MiniGameModeId) => {
    setMode(nextMode);
    nextRound(nextMode);
  };

  const handleLibertyGuess = (choice: number) => {
    if (status !== 'playing') return;
    if (choice === libRound.answer) {
      recordWin();
    } else {
      playWrongTone();
      setStreak(0);
      setStatus('wrong');
    }
  };

  const handleCaptureClick = (x: number, y: number) => {
    if (status !== 'playing') return;
    if (capRound.stones.some((s) => s.x === x && s.y === y)) return;
    playStoneClick();
    if (x === capRound.capturePoint.x && y === capRound.capturePoint.y) {
      recordWin();
    } else {
      playWrongTone();
      setStreak(0);
      setStatus('wrong');
    }
  };

  const captureDisplayStones = useMemo(() => {
    if (status !== 'correct') return capRound.stones;
    return [
      ...capRound.stones.filter((s) => s.color === capRound.playerColor),
      {
        x: capRound.capturePoint.x,
        y: capRound.capturePoint.y,
        color: capRound.playerColor,
      },
    ];
  }, [capRound, status]);

  return (
    <section className="flex flex-col justify-between rounded-2xl border border-emerald-200/80 bg-gradient-to-br from-emerald-50/60 via-white to-teal-50/40 p-5 shadow-xs">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-600 text-base text-white shadow-xs">
              🎮
            </span>
            <div>
              <h2 className="text-sm font-extrabold text-stone-900">
                {mg.title}
              </h2>
              <p className="text-[11px] text-stone-500">{mg.subtitle}</p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 text-[11px] font-bold">
            {streak > 0 && (
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-amber-900">
                🔥 {fmt(mg.streakBadge, { count: streak })}
              </span>
            )}
            {bestStreak > 0 && (
              <span className="rounded-full bg-stone-100 px-2 py-0.5 text-stone-600">
                🏆 {fmt(mg.bestBadge, { count: bestStreak })}
              </span>
            )}
          </div>
        </div>

        {/* Mode Switcher (only shown if teacher enabled both modes) */}
        {activeModes.length > 1 && (
          <div className="mt-3 grid grid-cols-2 gap-1.5 rounded-xl bg-stone-100 p-1 text-xs font-bold">
            <button
              type="button"
              onClick={() => handleSwitchMode('liberties')}
              className={`cursor-pointer rounded-lg py-1.5 transition ${
                mode === 'liberties'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              🎈 {mg.modeLiberties}
            </button>
            <button
              type="button"
              onClick={() => handleSwitchMode('capture')}
              className={`cursor-pointer rounded-lg py-1.5 transition ${
                mode === 'capture'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              ⚡ {mg.modeCapture}
            </button>
          </div>
        )}

        <p className="mt-3 text-center text-xs font-bold text-stone-800">
          {mode === 'liberties'
            ? libRound.targetColor === 'B'
              ? mg.promptBlackLiberties
              : mg.promptWhiteLiberties
            : mg.promptCapture}
        </p>

        {/* Mini 7x7 Board */}
        <div className="mx-auto mt-2.5 max-w-[235px]">
          {mode === 'liberties' ? (
            <AuthorGoBoard
              boardSize={7}
              stones={libRound.stones}
              lastMove={libRound.targetPoint}
              rightMoves={status !== 'playing' ? libRound.libertyPoints : []}
              interactive={false}
              ariaLabel={mg.modeLiberties}
            />
          ) : (
            <AuthorGoBoard
              boardSize={7}
              stones={captureDisplayStones}
              lastMove={status === 'correct' ? capRound.capturePoint : null}
              rightMoves={status === 'wrong' ? [capRound.capturePoint] : []}
              interactive={status === 'playing'}
              activeTool="play"
              playColor={capRound.playerColor}
              onPointAction={(x, y) => handleCaptureClick(x, y)}
              ariaLabel={mg.modeCapture}
            />
          )}
        </div>
      </div>

      {/* Answer Buttons / Feedback */}
      <div className="mt-3 space-y-2">
        {mode === 'liberties' && status === 'playing' && (
          <div className="grid grid-cols-4 gap-1.5">
            {libRound.choices.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => handleLibertyGuess(n)}
                className="cursor-pointer rounded-xl border border-stone-200 bg-white py-2 text-sm font-extrabold text-stone-900 shadow-xs transition hover:border-emerald-400 hover:bg-emerald-50"
              >
                {n}
              </button>
            ))}
          </div>
        )}

        {status !== 'playing' && (
          <div
            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-bold ${
              status === 'correct'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-amber-200 bg-amber-50 text-amber-950'
            }`}
          >
            <span>
              {status === 'correct'
                ? `🎉 ${mg.correctMsg}`
                : mode === 'liberties'
                  ? fmt(mg.wrongLibertyMsg, { answer: libRound.answer })
                  : mg.wrongCaptureMsg}
            </span>
            <button
              type="button"
              onClick={() => nextRound()}
              className="shrink-0 cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-bold text-white hover:bg-stone-800"
            >
              {mg.nextRoundBtn} →
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
