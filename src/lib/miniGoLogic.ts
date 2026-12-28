import type { BoardPoint, BoardStone } from '../components/AuthorGoBoard';
import type { MiniGameDifficulty } from '../services/homeHubService';
import type { StoneColor } from '../types/curriculum';

export interface LibertyRound {
  boardSize: 7;
  stones: BoardStone[];
  targetColor: StoneColor;
  targetPoint: BoardPoint;
  libertyPoints: BoardPoint[];
  answer: number;
  choices: number[];
}

export interface CaptureRound {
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

export function getGroupAndLiberties(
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

/**
 * Ensures every single group on the board has >= 1 liberty (100% legal Go position).
 */
export function hasZeroLibertyGroup(board: (StoneColor | null)[][]): boolean {
  const size = board.length;
  const seen = new Set<string>();
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!board[y][x] || seen.has(`${x},${y}`)) continue;
      const g = getGroupAndLiberties(board, x, y);
      for (const s of g.stones) seen.add(`${s.x},${s.y}`);
      if (g.liberties.length === 0) return true;
    }
  }
  return false;
}

export function generateLibertyRound(
  difficulty: MiniGameDifficulty = 'easy'
): LibertyRound {
  const size = 7;
  const maxGroup = difficulty === 'easy' ? 2 : 4;
  const maxBlockers = difficulty === 'easy' ? 2 : 3;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const board: (StoneColor | null)[][] = Array.from({ length: size }, () =>
      Array<StoneColor | null>(size).fill(null)
    );
    const targetColor: StoneColor = Math.random() < 0.5 ? 'B' : 'W';
    const oppColor: StoneColor = targetColor === 'B' ? 'W' : 'B';

    const sx = Math.floor(Math.random() * size);
    const sy = Math.floor(Math.random() * size);
    board[sy][sx] = targetColor;

    const groupSize = 1 + Math.floor(Math.random() * maxGroup);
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

    const initial = getGroupAndLiberties(board, sx, sy);
    const blockCount = Math.min(
      Math.max(0, initial.liberties.length - 1),
      Math.floor(Math.random() * (maxBlockers + 1))
    );
    const shuffledLibs = [...initial.liberties].sort(() => Math.random() - 0.5);
    for (let i = 0; i < blockCount; i += 1) {
      const pt = shuffledLibs[i];
      board[pt.y][pt.x] = oppColor;
      if (hasZeroLibertyGroup(board)) {
        board[pt.y][pt.x] = null;
      }
    }

    if (hasZeroLibertyGroup(board)) continue;
    const finalInfo = getGroupAndLiberties(board, sx, sy);
    const ans = finalInfo.liberties.length;
    if (ans < 1 || ans > 8) continue;

    const stones: BoardStone[] = [];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const c = board[y][x];
        if (c) stones.push({ x, y, color: c });
      }
    }

    const choiceSet = new Set<number>([ans]);
    const deltas = [-2, -1, 1, 2, 3];
    for (const d of deltas.sort(() => Math.random() - 0.5)) {
      if (choiceSet.size >= 4) break;
      const cand = ans + d;
      if (cand >= 1 && cand <= 9) choiceSet.add(cand);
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

export function generateCaptureRound(
  difficulty: MiniGameDifficulty = 'easy'
): CaptureRound {
  const size = 7;
  const maxPrey = difficulty === 'easy' ? 2 : 3;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const board: (StoneColor | null)[][] = Array.from({ length: size }, () =>
      Array<StoneColor | null>(size).fill(null)
    );
    const playerColor: StoneColor = 'B';
    const preyColor: StoneColor = 'W';

    const sx = Math.floor(Math.random() * size);
    const sy = Math.floor(Math.random() * size);
    board[sy][sx] = preyColor;

    const targetSize = 1 + Math.floor(Math.random() * maxPrey);
    const preyPts: BoardPoint[] = [{ x: sx, y: sy }];
    for (let i = 1; i < targetSize; i += 1) {
      const base = preyPts[Math.floor(Math.random() * preyPts.length)];
      const shuffled = [...DIRS].sort(() => Math.random() - 0.5);
      for (const [dx, dy] of shuffled) {
        const nx = base.x + dx;
        const ny = base.y + dy;
        if (inBounds(nx, ny, size) && board[ny][nx] === null) {
          board[ny][nx] = preyColor;
          preyPts.push({ x: nx, y: ny });
          break;
        }
      }
    }

    const info = getGroupAndLiberties(board, sx, sy);
    if (info.liberties.length < 2) continue;

    const shuffledLibs = [...info.liberties].sort(() => Math.random() - 0.5);
    const capturePoint = shuffledLibs[0];
    for (let i = 1; i < shuffledLibs.length; i += 1) {
      const p = shuffledLibs[i];
      board[p.y][p.x] = playerColor;
    }

    if (hasZeroLibertyGroup(board)) continue;
    const verified = getGroupAndLiberties(board, sx, sy);
    if (
      verified.liberties.length !== 1 ||
      verified.liberties[0].x !== capturePoint.x ||
      verified.liberties[0].y !== capturePoint.y
    ) {
      continue;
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
