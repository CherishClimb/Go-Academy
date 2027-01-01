/**
 * Deterministic synthetic player for test games. Same seed, same game.
 *
 * It only chooses moves that look like a beginner's (open on the third and fourth line, answer
 * nearby, capture, save stones, stop inside settled areas). Whether a move is legal is decided by
 * `applyMove` from the app's own engine alone. The games are test data, not model games.
 */
import { applyMove, replayMoves } from '../../src/lib/goEngine.ts';

const RESUME = { allowResumeAfterPasses: true };

function makeRng(seed) {
  let state = (seed * 2654435761) >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/** Labels every stone group (with liberties) and every empty region (with the colours it touches). */
function survey(board) {
  const size = board.length;
  const near = (x, y) =>
    [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].filter(
      ([a, b]) => a >= 0 && b >= 0 && a < size && b < size
    );
  const areaAt = Array.from({ length: size }, () => Array(size).fill(null));
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (areaAt[y][x]) continue;
      const color = board[y][x];
      const area = { color, count: 0, liberties: new Set(), touches: new Set() };
      const pending = [[x, y]];
      areaAt[y][x] = area;
      while (pending.length) {
        const [cx, cy] = pending.pop();
        area.count += 1;
        for (const [nx, ny] of near(cx, cy)) {
          const other = board[ny][nx];
          if (other === color) {
            if (!areaAt[ny][nx]) {
              areaAt[ny][nx] = area;
              pending.push([nx, ny]);
            }
          } else if (other === null) area.liberties.add(ny * size + nx);
          else area.touches.add(other);
        }
      }
    }
  }
  return { areaAt, near };
}

function rankMoves(position, lastMove, moveNumber, rng) {
  const { board, toPlay, boardSize: size } = position;
  const enemy = toPlay === 'B' ? 'W' : 'B';
  const { areaAt, near } = survey(board);
  const opening = moveNumber < size * 1.3;
  const ranked = [];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (board[y][x] !== null) continue;
      const region = areaAt[y][x];
      const around = near(x, y);
      const ownGroups = new Set();
      const enemyGroups = new Set();
      const liberties = new Set();
      for (const [nx, ny] of around) {
        const color = board[ny][nx];
        if (color === null) liberties.add(ny * size + nx);
        else (color === toPlay ? ownGroups : enemyGroups).add(areaAt[ny][nx]);
      }
      let captured = 0;
      for (const g of enemyGroups) if (g.liberties.size === 1) captured += g.count;
      for (const g of ownGroups) for (const l of g.liberties) liberties.add(l);
      liberties.delete(y * size + x);

      if (captured === 0) {
        // Settled: an area one colour has closed off is not worth another move.
        if (region.touches.size === 1) {
          const closedBy = [...region.touches][0];
          const limit = closedBy === enemy ? size * 1.6 : size * 4;
          if (region.count < limit) continue;
        }
        if (liberties.size <= 1) continue;
      }

      let score = rng() * 2;
      if (captured > 0) score += 7 + 3 * captured;
      for (const g of ownGroups) {
        if (g.liberties.size === 1 && liberties.size >= 2) score += 5 + 2 * g.count;
        else if (g.liberties.size === 2 && liberties.size >= 3) score += 2;
      }
      for (const g of enemyGroups) if (g.liberties.size === 2) score += 3;

      const line = Math.min(x, y, size - 1 - x, size - 1 - y) + 1;
      if (opening) {
        score += line === 3 || line === 4 ? 4 : line <= 2 ? -5 : 1;
        if (ownGroups.size === 0 && enemyGroups.size === 0) score += 2;
      } else if (line === 1) score -= 1.5;
      if (lastMove) {
        const distance = Math.abs(lastMove.x - x) + Math.abs(lastMove.y - y);
        score += Math.max(0, (opening ? 3 : 5) - distance);
      }
      ranked.push({ x, y, score });
    }
  }
  return ranked.sort((a, b) => b.score - a.score || a.y - b.y || a.x - b.x);
}

/**
 * Plays on from `prefix` until both sides pass, `maxMoves` is reached, or `captureTarget` stones
 * are captured.
 */
export function playSyntheticGame({
  boardSize,
  handicap = 0,
  seed,
  maxMoves = boardSize * boardSize * 2,
  captureTarget = null,
  prefix = [],
}) {
  const rng = makeRng(seed);
  const moves = [...prefix];
  let position = replayMoves(boardSize, moves, handicap, RESUME);
  let passes = 0;

  while (moves.length < maxMoves) {
    const last = moves.at(-1);
    const color = position.toPlay;
    let next = null;
    let move = null;
    for (const spot of rankMoves(position, last?.type === 'play' ? last : null, moves.length, rng)) {
      try {
        move = { type: 'play', color, x: spot.x, y: spot.y };
        next = applyMove(position, move, RESUME);
        break;
      } catch {
        next = null; // ko or suicide: the engine says no, try the next idea
      }
    }
    if (!next) {
      move = { type: 'pass', color };
      next = applyMove(position, move, RESUME);
    }
    moves.push(move);
    position = next;
    passes = move.type === 'pass' ? passes + 1 : 0;
    if (captureTarget && Math.max(position.captures.B, position.captures.W) >= captureTarget) {
      return { moves, position, ending: 'captured' };
    }
    if (passes >= 2) return { moves, position, ending: 'passes' };
  }
  return { moves, position, ending: 'stopped' };
}
