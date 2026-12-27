import { useMemo, useState } from 'react';
import { AuthorGoBoard, type BoardPoint, type BoardStone } from './AuthorGoBoard';
import { fmt, useI18n } from '../context/LanguageContext';
import { playCorrectChime, playStoneClick, playWrongTone } from '../lib/stoneSound';
import type { StoneColor } from '../types/curriculum';

type MiniGameMode = 'liberties' | 'capture';

interface LibertyRound {
  boardSize: 7;
  stones: BoardStone[];
  targetColor: StoneColor;
  targetPoint: BoardPoint;
  libertyPoints: BoardPoint[];
  answer: number;
  choices: number[];
}

interface CaptureRound {
  boardSize: 7;
  stones: BoardStone[];
  playerColor: StoneColor;
  capturePoint: BoardPoint;
}

const DIRS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function inBounds(x: number, y: number, size: number): boolean {
  return x >= 0 && y >= 0 && x < size && y < size;
}

function getGroupAndLiberties(
  board: (StoneColor | null)[][],
  sx: number,
  sy: number
): { stones: BoardPoint[]; liberties: BoardPoint[] } {
  const size = board.length;
  const color = board[sy][sx];
  if (!color) return { stones: [], liberties: [] };
  const visited = new Set<string>();
  const libMap = new Map<string, BoardPoint>();
  const stones: BoardPoint[] = [];
  const stack: BoardPoint[] = [{ x: sx, y: sy }];

  while (stack.length > 0) {
    const p = stack.pop()!;
    const k = `${p.x},${p.y}`;
    if (visited.has(k)) continue;
    visited.add(k);
    stones.push(p);
    for (const [dx, dy] of DIRS) {
      const nx = p.x + dx;
      const ny = p.y + dy;
      if (!inBounds(nx, ny, size)) continue;
      const c = board[ny][nx];
      if (c === null) libMap.set(`${nx},${ny}`, { x: nx, y: ny });
      else if (c === color && !visited.has(`${nx},${ny}`)) {
        stack.push({ x: nx, y: ny });
      }
    }
  }
  return { stones, liberties: Array.from(libMap.values()) };
}

function generateLibertyRound(): LibertyRound {
  const size = 7;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const board: (StoneColor | null)[][] = Array.from({ length: size }, () =>
      Array<StoneColor | null>(size).fill(null)
    );
    const targetColor: StoneColor = Math.random() < 0.5 ? 'B' : 'W';
    const oppColor: StoneColor = targetColor === 'B' ? 'W' : 'B';

    // Pick a seed point (include corners, edges, and center!)
    const sx = Math.floor(Math.random() * size);
    const sy = Math.floor(Math.random() * size);
    board[sy][sx] = targetColor;

    // Grow a friendly connected shape of 1..3 stones
    const groupSize = 1 + Math.floor(Math.random() * 3);
    const groupPts: BoardPoint[] = [{ x: sx, y: sy }];
    for (let i = 1; i < groupSize; i += 1) {
      const base = groupPts[Math.floor(Math.random() * groupPts.length)];
      const shuffled = [...DIRS].sort(() => Math.random() - 0.5);
      for (const [dx, dy] of shuffled) {
        const nx = base.x + dx;
        const ny = base.y + dy;
        if (inBounds(nx, ny, size) && board[ny][nx] === null) {
          board[ny][nx] = targetColor;
          groupPts.push({ x: nx, y: ny });
          break;
        }
      }
    }

    // Place 0..3 opponent stones adjacent to some liberties so counting stays fun & varied
    const initial = getGroupAndLiberties(board, sx, sy);
    const blockCount = Math.min(
      Math.max(0, initial.liberties.length - 1),
      Math.floor(Math.random() * 3)
    );
    const shuffledLibs = [...initial.liberties].sort(() => Math.random() - 0.5);
    for (let i = 0; i < blockCount; i += 1) {
      const pt = shuffledLibs[i];
      board[pt.y][pt.x] = oppColor;
    }

    const finalInfo = getGroupAndLiberties(board, sx, sy);
    const ans = finalInfo.liberties.length;
    if (ans < 1 || ans > 7) continue;

    const stones: BoardStone[] = [];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const c = board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }

    // Build 4 distinct friendly choices including answer
    const choiceSet = new Set<number>([ans]);
    const deltas = [-2, -1, 1, 2, 3];
    for (const d of deltas.sort(() => Math.random() - 0.5)) {
      if (choiceSet.size >= 4) break;
      const cand = ans + d;
      if (cand >= 1 && cand <= 8) choiceSet.add(cand);
    }
    let fill = 1;
    while (choiceSet.size < 4) {
      choiceSet.add(fill);
      fill += 1;
    }
    const choices = Array.from(choiceSet).sort((a, b) => a - b);

    return {
      boardSize: 7,
      stones,
      targetColor,
      targetPoint: { x: sx, y: sy },
      libertyPoints: finalInfo.liberties,
      answer: ans,
      choices,
    };
  }

  // Deterministic safe fallback
  return {
    boardSize: 7,
    stones: [
      { x: 3, y: 3, color: 'B' },
      { x: 3, y: 2, color: 'W' },
    ],
    targetColor: 'B',
    targetPoint: { x: 3, y: 3 },
    libertyPoints: [
      { x: 2, y: 3 },
      { x: 4, y: 3 },
      { x: 3, y: 4 },
    ],
    answer: 3,
    choices: [1, 2, 3, 4],
  };
}

function generateCaptureRound(): CaptureRound {
  const size = 7;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const board: (StoneColor | null)[][] = Array.from({ length: size }, () =>
      Array<StoneColor | null>(size).fill(null)
    );
    const playerColor: StoneColor = 'B';
    const preyColor: StoneColor = 'W';

    const sx = Math.floor(Math.random() * size);
    const sy = Math.floor(Math.random() * size);
    board[sy][sx] = preyColor;

    // 1 or 2 prey stones
    if (Math.random() < 0.45) {
      const shuffled = [...DIRS].sort(() => Math.random() - 0.5);
      for (const [dx, dy] of shuffled) {
        const nx = sx + dx;
        const ny = sy + dy;
        if (inBounds(nx, ny, size)) {
          board[ny][nx] = preyColor;
          break;
        }
      }
    }

    const info = getGroupAndLiberties(board, sx, sy);
    if (info.liberties.length < 2) continue;

    // Surround all liberties EXCEPT 1!
    const shuffledLibs = [...info.liberties].sort(() => Math.random() - 0.5);
    const capturePoint = shuffledLibs[0];
    for (let i = 1; i < shuffledLibs.length; i += 1) {
      const p = shuffledLibs[i];
      board[p.y][p.x] = playerColor;
    }

    const stones: BoardStone[] = [];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const c = board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }

    return {
      boardSize: 7,
      stones,
      playerColor,
      capturePoint,
    };
  }

  return {
    boardSize: 7,
    stones: [
      { x: 3, y: 3, color: 'W' },
      { x: 3, y: 2, color: 'B' },
      { x: 2, y: 3, color: 'B' },
      { x: 4, y: 3, color: 'B' },
    ],
    playerColor: 'B',
    capturePoint: { x: 3, y: 4 },
  };
}

const BEST_STORAGE_KEY = 'fwga_mini_game_best_streak';

export function MiniLibertyGame() {
  const { t } = useI18n();
  const mg = t.home.miniGame;

  const [mode, setMode] = useState<MiniGameMode>('liberties');
  const [libRound, setLibRound] = useState<LibertyRound>(() =>
    generateLibertyRound()
  );
  const [capRound, setCapRound] = useState<CaptureRound>(() =>
    generateCaptureRound()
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

  const nextRound = (nextMode: MiniGameMode = mode) => {
    setStatus('playing');
    if (nextMode === 'liberties') {
      setLibRound(generateLibertyRound());
    } else {
      setCapRound(generateCaptureRound());
    }
  };

  const handleSwitchMode = (nextMode: MiniGameMode) => {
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

  // Board stones to display in capture mode (remove captured white stones when solved!)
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

        {/* 2 Fun Mini Modes */}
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

        <p className="mt-3 text-center text-xs font-bold text-stone-800">
          {mode === 'liberties'
            ? libRound.targetColor === 'B'
              ? mg.promptBlackLiberties
              : mg.promptWhiteLiberties
            : mg.promptCapture}
        </p>

        {/* Mini 7x7 Board */}
        <div className="mx-auto mt-2.5 max-w-[240px]">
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
