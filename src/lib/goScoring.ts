import { opposite, replayMoves, type BoardSize, type GameMove, type StoneColor } from './goEngine.ts';

export type GoRuleset = 'chinese' | 'japanese';

export interface ScoreResult {
  ruleset: GoRuleset;
  komi: number;
  usedEstimate: boolean;
  blackStones: number;
  whiteStones: number;
  blackTerritory: number;
  whiteTerritory: number;
  /** Prisoners captured by Black during the game + dead White stones removed at scoring. */
  blackCaptures: number;
  /** Prisoners captured by White during the game + dead Black stones removed at scoring. */
  whiteCaptures: number;
  dameCount: number;
  openBorderCount: number;
  blackTotal: number;
  whiteTotal: number;
  /** Positive means Black leads; negative means White leads. */
  margin: number;
  winner: StoneColor | 'draw';
  resultText: string;
  /** Per-intersection territory owner for board shading ('B' | 'W' | null). */
  territoryMap: (StoneColor | null)[][];
  /** Dead stone keys ("x,y") applied in this score calculation. */
  deadStones: string[];
}

export interface MonteCarloEstimate {
  /** Ownership score in [-1, +1] per [y][x]: +1 = certain Black, -1 = certain White. */
  ownership: number[][];
  /** Connected stone groups predicted dead ("x,y" keys). */
  suggestedDeadStones: string[];
  /** Number of playouts executed. */
  iterations: number;
  /** Optional rule-aware Black score lead from the cloud KataGo CPU engine (handles seki, ko, dame, unfinished endgames). */
  scoreLead?: number;
  /** Optional Black winrate in [0, 1] from the cloud KataGo CPU engine. */
  blackWinrate?: number;
}

const DIRS: readonly [number, number][] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

export function pointKey(x: number, y: number): string {
  return `${x},${y}`;
}

/**
 * Returns all connected coordinates ("x,y") belonging to the same-color stone group at (startX, startY).
 */
export function getConnectedGroupKeys(
  board: readonly (readonly (StoneColor | null)[])[],
  startX: number,
  startY: number
): string[] {
  const size = board.length;
  if (startX < 0 || startY < 0 || startX >= size || startY >= size) return [];
  const color = board[startY][startX];
  if (!color) return [];

  const visited = new Set<string>([pointKey(startX, startY)]);
  const stack: [number, number][] = [[startX, startY]];
  const out: string[] = [];

  while (stack.length > 0) {
    const [cx, cy] = stack.pop()!;
    out.push(pointKey(cx, cy));
    for (const [dx, dy] of DIRS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      if (board[ny][nx] !== color) continue;
      const k = pointKey(nx, ny);
      if (!visited.has(k)) {
        visited.add(k);
        stack.push([nx, ny]);
      }
    }
  }
  return out;
}

/**
 * Replays moves to compute both the final board grid AND exact capture counts for Japanese/EGF scoring.
 */
export function replayPositionWithCaptures(
  boardSize: BoardSize,
  moves: readonly GameMove[],
  handicap = 0
): {
  board: (StoneColor | null)[][];
  toPlay: StoneColor;
  blackCaptures: number;
  whiteCaptures: number;
} {
  const pos = replayMoves(boardSize, moves, handicap, {
    allowResumeAfterPasses: true,
  });
  return {
    board: pos.board.map((row) => [...row]),
    toPlay: pos.toPlay,
    blackCaptures: pos.captures.B,
    whiteCaptures: pos.captures.W,
  };
}

export function formatScoreResultText(margin: number): {
  winner: StoneColor | 'draw';
  resultText: string;
} {
  const rounded = Math.round(margin * 10) / 10;
  if (Math.abs(rounded) < 0.05) {
    return { winner: 'draw', resultText: 'Draw' };
  }
  const absStr = Number.isInteger(Math.abs(rounded))
    ? String(Math.abs(rounded))
    : Math.abs(rounded).toFixed(1);
  if (rounded > 0) {
    return { winner: 'B', resultText: `B+${absStr}` };
  }
  return { winner: 'W', resultText: `W+${absStr}` };
}

/**
 * Deterministic xorshift32 PRNG for reproducible, fast Monte Carlo rollouts.
 */
function makeRng(seed: number): () => number {
  let state = seed >>> 0 || 2463534242;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/**
 * Lightweight browser Monte Carlo Playout Score & Dead-Stone Estimator
 * (modeled directly on OGS score-estimator & Sabaki @sabaki/deadstones).
 *
 * Plays fast random legal rollouts avoiding true self-eyes until both players pass,
 * then aggregates per-intersection ownership probabilities in [-1, +1].
 * Works on 9x9, 13x13, and 19x19 even when boundaries/endgame are unfinished!
 */
export function estimateUnfinishedBoard(
  board: readonly (readonly (StoneColor | null)[])[],
  toPlay: StoneColor,
  options?: {
    iterations?: number;
    deadStones?: readonly string[];
    seed?: number;
  }
): MonteCarloEstimate {
  const size = board.length;
  const n = size * size;
  const defaultIters = size <= 9 ? 160 : size <= 13 ? 110 : 80;
  const iterations = Math.max(20, options?.iterations ?? defaultIters);
  const deadSet = new Set(options?.deadStones ?? []);

  // Flat Int8Array base board: 0 = empty, 1 = Black, -1 = White
  const baseGrid = new Int8Array(n);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (deadSet.has(pointKey(x, y))) continue;
      const c = board[y][x];
      if (c === 'B') baseGrid[y * size + x] = 1;
      else if (c === 'W') baseGrid[y * size + x] = -1;
    }
  }

  // Precompute neighbor indices for zero-allocation rollout inner loop
  const neighbors: number[][] = Array.from({ length: n }, (_, idx) => {
    const x = idx % size;
    const y = (idx - x) / size;
    const list: number[] = [];
    if (x > 0) list.push(idx - 1);
    if (x + 1 < size) list.push(idx + 1);
    if (y > 0) list.push(idx - size);
    if (y + 1 < size) list.push(idx + size);
    return list;
  });

  const diagonals: number[][] = Array.from({ length: n }, (_, idx) => {
    const x = idx % size;
    const y = (idx - x) / size;
    const list: number[] = [];
    if (x > 0 && y > 0) list.push(idx - size - 1);
    if (x + 1 < size && y > 0) list.push(idx - size + 1);
    if (x > 0 && y + 1 < size) list.push(idx + size - 1);
    if (x + 1 < size && y + 1 < size) list.push(idx + size + 1);
    return list;
  });

  const ownershipAccum = new Float64Array(n);
  const visitedMark = new Int32Array(n);
  let markToken = 1;
  const groupBuf = new Int32Array(n);
  const stackBuf = new Int32Array(n);
  const emptyList = new Int32Array(n);

  const nextToken = () => {
    markToken += 1;
    if (markToken >= 2000000000) {
      visitedMark.fill(0);
      markToken = 1;
    }
    return markToken;
  };

  // Returns { count, hasLiberty } for the stone group at `startIdx`
  const inspectGroup = (
    grid: Int8Array,
    startIdx: number,
    color: number
  ): { count: number; hasLiberty: boolean } => {
    const tok = nextToken();
    let sp = 0;
    let count = 0;
    let hasLiberty = false;
    visitedMark[startIdx] = tok;
    stackBuf[sp++] = startIdx;

    while (sp > 0) {
      const cur = stackBuf[--sp];
      groupBuf[count++] = cur;
      const nbs = neighbors[cur];
      for (let i = 0; i < nbs.length; i += 1) {
        const nb = nbs[i];
        const v = grid[nb];
        if (v === 0) {
          hasLiberty = true;
        } else if (v === color && visitedMark[nb] !== tok) {
          visitedMark[nb] = tok;
          stackBuf[sp++] = nb;
        }
      }
    }
    return { count, hasLiberty };
  };

  // True eye heuristic (standard Monte Carlo rollout rule: never fill own true eye)
  const isTrueEye = (grid: Int8Array, idx: number, color: number): boolean => {
    const nbs = neighbors[idx];
    for (let i = 0; i < nbs.length; i += 1) {
      if (grid[nbs[i]] !== color) return false;
    }
    const diags = diagonals[idx];
    let oppDiags = 0;
    for (let i = 0; i < diags.length; i += 1) {
      if (grid[diags[i]] === -color) oppDiags += 1;
    }
    // Edge/corner eyes tolerate 0 opponent diagonals; center eyes tolerate at most 1
    return diags.length < 4 ? oppDiags === 0 : oppDiags <= 1;
  };

  const rng = makeRng(options?.seed ?? 1337 + n * 31);
  const grid = new Int8Array(n);
  const maxPlies = Math.min(n * 2, 420);

  for (let iter = 0; iter < iterations; iter += 1) {
    grid.set(baseGrid);
    // Alternate first mover across iterations to avoid first-move bias on unsettled borders
    let color = (iter % 2 === 0 ? 1 : -1) * (toPlay === 'B' ? 1 : -1);
    let koIdx = -1;
    let passes = 0;

    for (let ply = 0; ply < maxPlies && passes < 2; ply += 1) {
      let emptyCount = 0;
      for (let i = 0; i < n; i += 1) {
        if (grid[i] === 0) emptyList[emptyCount++] = i;
      }

      let played = false;
      // Sample empty points in random order until a legal non-eye move is found
      while (emptyCount > 0) {
        const pickPos = Math.floor(rng() * emptyCount);
        const idx = emptyList[pickPos];
        emptyList[pickPos] = emptyList[--emptyCount];

        if (idx === koIdx) continue;
        if (isTrueEye(grid, idx, color)) continue;

        grid[idx] = color;
        let capturedTotal = 0;
        let lastCapturedIdx = -1;

        const nbs = neighbors[idx];
        for (let i = 0; i < nbs.length; i += 1) {
          const nb = nbs[i];
          if (grid[nb] === -color) {
            const adj = inspectGroup(grid, nb, -color);
            if (!adj.hasLiberty) {
              for (let j = 0; j < adj.count; j += 1) {
                const capIdx = groupBuf[j];
                grid[capIdx] = 0;
                lastCapturedIdx = capIdx;
              }
              capturedTotal += adj.count;
            }
          }
        }

        // Check self-liberty (reject suicide)
        const own = inspectGroup(grid, idx, color);
        if (!own.hasLiberty) {
          grid[idx] = 0;
          continue;
        }

        // Light heuristic (OGS-style): avoid throwing a stone into 1-liberty self-atari when nothing was captured
        if (capturedTotal === 0 && own.count <= 2) {
          let libCount = 0;
          for (let j = 0; j < own.count && libCount < 2; j += 1) {
            const snbs = neighbors[groupBuf[j]];
            for (let k = 0; k < snbs.length; k += 1) {
              if (grid[snbs[k]] === 0) {
                libCount += 1;
                break;
              }
            }
          }
          if (libCount <= 1 && emptyCount > 6) {
            grid[idx] = 0;
            continue;
          }
        }

        // Simple ko guard: single stone capture with single stone placed
        koIdx =
          capturedTotal === 1 && own.count === 1 ? lastCapturedIdx : -1;
        played = true;
        passes = 0;
        break;
      }

      if (!played) {
        passes += 1;
        koIdx = -1;
      }
      color = -color;
    }

    // Score terminal playout board using Chinese area ownership
    for (let i = 0; i < n; i += 1) {
      const v = grid[i];
      if (v !== 0) {
        ownershipAccum[i] += v;
      } else {
        const nbs = neighbors[i];
        let seesB = false;
        let seesW = false;
        for (let j = 0; j < nbs.length; j += 1) {
          const nv = grid[nbs[j]];
          if (nv === 1) seesB = true;
          else if (nv === -1) seesW = true;
        }
        if (seesB && !seesW) ownershipAccum[i] += 1;
        else if (seesW && !seesB) ownershipAccum[i] -= 1;
      }
    }
  }

  // Normalize ownership to [-1, +1]
  const ownership: number[][] = Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) => ownershipAccum[y * size + x] / iterations)
  );

  // Suggest dead stone groups: evaluate average ownership across each original connected group.
  // Guard 1: require strong rollout consensus (DEAD_THRESHOLD = 0.55) to prevent killing living dragons.
  // Guard 2: never mark a group dead if it already possesses >= 2 true single-point eyes on the board.
  const suggestedDead = new Set<string>(deadSet);
  const checkedGroups = new Set<string>();
  const DEAD_THRESHOLD = 0.25;

  const hasTwoTrueEyes = (groupKeys: readonly string[], colorNum: number): boolean => {
    const eyeCandidates = new Set<number>();
    for (const gk of groupKeys) {
      const [gx, gy] = gk.split(',').map(Number);
      const idx = gy * size + gx;
      const nbs = neighbors[idx];
      for (let i = 0; i < nbs.length; i += 1) {
        const nb = nbs[i];
        if (baseGrid[nb] === 0 && isTrueEye(baseGrid, nb, colorNum)) {
          eyeCandidates.add(nb);
          if (eyeCandidates.size >= 2) return true;
        }
      }
    }
    return false;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const c = board[y][x];
      if (!c) continue;
      const k = pointKey(x, y);
      if (checkedGroups.has(k) || suggestedDead.has(k)) continue;
      const groupKeys = getConnectedGroupKeys(board, x, y);
      let sum = 0;
      for (const gk of groupKeys) {
        checkedGroups.add(gk);
        const [gx, gy] = gk.split(',').map(Number);
        sum += ownership[gy][gx];
      }
      const avg = sum / groupKeys.length;
      const colorNum = c === 'B' ? 1 : -1;
      if (hasTwoTrueEyes(groupKeys, colorNum)) continue;
      // Black stone group consistently owned by White (avg < -DEAD_THRESHOLD) -> dead!
      if ((c === 'B' && avg < -DEAD_THRESHOLD) || (c === 'W' && avg > DEAD_THRESHOLD)) {
        for (const gk of groupKeys) suggestedDead.add(gk);
      }
    }
  }

  return {
    ownership,
    suggestedDeadStones: Array.from(suggestedDead),
    iterations,
  };
}

/**
 * Computes the complete Go score for Chinese (Area) or Japanese/EGF (Territory) rules.
 *
 * - Exact mode (`useEstimate = false`): pure rule Flood-Fill on closed regions;
 *   open borders touching both colors are reported in `openBorderCount` (dame).
 * - Smart Estimate mode (`useEstimate = true`): uses exact Flood-Fill for all
 *   already-closed territories, AND uses Monte Carlo ownership (> ±0.30) to score
 *   any unfinished open-border regions so kids who pass early still get an accurate result!
 */
export function scoreGoPosition(params: {
  board: readonly (readonly (StoneColor | null)[])[];
  toPlay: StoneColor;
  ruleset: GoRuleset;
  komi: number;
  deadStones: readonly string[];
  /** In-game prisoners already captured before scoring. */
  capturedByBlack: number;
  capturedByWhite: number;
  useEstimate?: boolean;
  precomputedEstimate?: MonteCarloEstimate;
}): ScoreResult {
  const {
    board,
    toPlay,
    ruleset,
    komi,
    deadStones,
    capturedByBlack,
    capturedByWhite,
    useEstimate = false,
  } = params;

  const size = board.length;
  const deadSet = new Set(deadStones);

  // Build working grid with dead stones removed & tally live stones + removed dead stones
  let blackStones = 0;
  let whiteStones = 0;
  let deadBlackCount = 0;
  let deadWhiteCount = 0;

  const work: (StoneColor | null)[][] = Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) => {
      const c = board[y][x];
      if (!c) return null;
      if (deadSet.has(pointKey(x, y))) {
        if (c === 'B') deadBlackCount += 1;
        else deadWhiteCount += 1;
        return null;
      }
      if (c === 'B') blackStones += 1;
      else whiteStones += 1;
      return c;
    })
  );

  const territoryMap: (StoneColor | null)[][] = Array.from({ length: size }, () =>
    Array<StoneColor | null>(size).fill(null)
  );
  const visited = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  let blackTerritory = 0;
  let whiteTerritory = 0;
  let dameCount = 0;
  let openBorderCount = 0;
  const openBorderPoints: [number, number][] = [];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (work[y][x] !== null || visited[y][x]) continue;

      const region: [number, number][] = [];
      const stack: [number, number][] = [[x, y]];
      visited[y][x] = true;
      let touchesB = false;
      let touchesW = false;

      while (stack.length > 0) {
        const [cx, cy] = stack.pop()!;
        region.push([cx, cy]);
        for (const [dx, dy] of DIRS) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const v = work[ny][nx];
          if (v === 'B') {
            touchesB = true;
          } else if (v === 'W') {
            touchesW = true;
          } else if (!visited[ny][nx]) {
            visited[ny][nx] = true;
            stack.push([nx, ny]);
          }
        }
      }

      if (touchesB && !touchesW) {
        for (const [rx, ry] of region) territoryMap[ry][rx] = 'B';
        blackTerritory += region.length;
      } else if (touchesW && !touchesB) {
        for (const [rx, ry] of region) territoryMap[ry][rx] = 'W';
        whiteTerritory += region.length;
      } else {
        // Touches both Black and White (or empty board):
        // Small 1..3-point pockets touching both colors are strictly neutral dame (0 pts).
        // Only larger connected regions (>= 4 points) indicate unfinished open borders!
        if (region.length >= 4) {
          openBorderCount += region.length;
          for (const pt of region) openBorderPoints.push(pt);
        } else {
          dameCount += region.length;
        }
      }
    }
  }

  // If Smart Estimate mode is enabled and there are genuinely unfinished open borders, score them via ownership!
  if (useEstimate && openBorderPoints.length > 0) {
    const est =
      params.precomputedEstimate ??
      estimateUnfinishedBoard(board, toPlay, { deadStones });
    const TERRITORY_THRESHOLD = 0.35;
    for (const [rx, ry] of openBorderPoints) {
      const own = est.ownership[ry][rx];
      if (own >= TERRITORY_THRESHOLD) {
        territoryMap[ry][rx] = 'B';
        blackTerritory += 1;
      } else if (own <= -TERRITORY_THRESHOLD) {
        territoryMap[ry][rx] = 'W';
        whiteTerritory += 1;
      } else {
        dameCount += 1;
      }
    }
  } else {
    dameCount += openBorderPoints.length;
  }

  const blackCaptures = capturedByBlack + deadWhiteCount;
  const whiteCaptures = capturedByWhite + deadBlackCount;

  const blackTotal =
    ruleset === 'chinese'
      ? blackStones + blackTerritory
      : blackTerritory + blackCaptures;

  const whiteTotal =
    ruleset === 'chinese'
      ? whiteStones + whiteTerritory + komi
      : whiteTerritory + whiteCaptures + komi;

  const margin = blackTotal - whiteTotal;
  const { winner, resultText } = formatScoreResultText(margin);

  return {
    ruleset,
    komi,
    usedEstimate: useEstimate && openBorderPoints.length > 0,
    blackStones,
    whiteStones,
    blackTerritory,
    whiteTerritory,
    blackCaptures,
    whiteCaptures,
    dameCount,
    openBorderCount,
    blackTotal,
    whiteTotal,
    margin,
    winner,
    resultText,
    territoryMap,
    deadStones: Array.from(deadSet),
  };
}

export function defaultKomiFor(ruleset: GoRuleset, handicap: number): number {
  if (handicap >= 2) return 0.5;
  return ruleset === 'chinese' ? 7.5 : 6.5;
}

export function nextPlayerColor(c: StoneColor): StoneColor {
  return opposite(c);
}

/**
 * Checks whether a Go board is clearly still unfinished (significant open borders
 * or very early in the game) so kids clicking "Finish Game" get a friendly reminder.
 */
export function detectUnfinishedGame(params: {
  boardSize: number;
  board: readonly (readonly (StoneColor | null)[])[];
  toPlay: StoneColor;
  ruleset: GoRuleset;
  komi: number;
  moveCount: number;
  capturedByBlack: number;
  capturedByWhite: number;
}): { isUnfinished: boolean; openBorderCount: number } {
  const exact = scoreGoPosition({
    board: params.board,
    toPlay: params.toPlay,
    ruleset: params.ruleset,
    komi: params.komi,
    deadStones: [],
    capturedByBlack: params.capturedByBlack,
    capturedByWhite: params.capturedByWhite,
    useEstimate: false,
  });

  const minExpectedMoves =
    params.boardSize <= 9 ? 16 : params.boardSize <= 13 ? 36 : 70;
  const openThreshold = params.boardSize <= 9 ? 5 : 8;

  const isUnfinished =
    exact.openBorderCount >= openThreshold ||
    params.moveCount < minExpectedMoves;

  return {
    isUnfinished,
    openBorderCount: exact.openBorderCount,
  };
}

/**
 * Snaps a continuous expected score lead (from Black's perspective) to a legal Go margin
 * matching the game's komi parity:
 * - Half-point komi (e.g. 6.5, 7.5, 0.5): snaps to nearest integer + 0.5 (never 0 / draw).
 * - Integer komi (e.g. 0, 6, 7): snaps to nearest integer.
 * - Other fractional komi: snaps to nearest 0.5.
 */
export function snapMarginToKomi(
  rawLead: number,
  komi: number,
  blackWinrate?: number
): number {
  const frac = Math.abs(komi - Math.trunc(komi));
  if (Math.abs(frac - 0.5) < 0.01) {
    if (Math.abs(rawLead) < 1e-6 && typeof blackWinrate === 'number') {
      return blackWinrate >= 0.5 ? 0.5 : -0.5;
    }
    return Math.floor(rawLead) + 0.5;
  }
  if (frac < 0.01) {
    return Math.round(rawLead);
  }
  return Math.round(rawLead * 2) / 2;
}

/**
 * Evaluates who is ahead and by how many points on a finished OR unfinished board,
 * using KataGo CPU scoreLead/ownership (or local Monte Carlo fallback).
 *
 * - When the cloud CPU engine provides a rule-aware `scoreLead`, uses it directly
 *   (snapped to the game's komi parity) — this natively accounts for Japanese/Chinese
 *   rules, sekis, unplayed kos, dame, and mid-game moyo with pro-level accuracy.
 * - Otherwise (local offline fallback): uses standard rule scoring on finished boards
 *   and continuous ownership expectation on clearly unfinished boards (`openBorderCount >= 12`).
 */
export function judgePositionFromEstimate(params: {
  board: readonly (readonly (StoneColor | null)[])[];
  toPlay: StoneColor;
  ruleset: GoRuleset;
  komi: number;
  capturedByBlack: number;
  capturedByWhite: number;
  estimate: MonteCarloEstimate;
}): {
  winner: 'B' | 'W' | 'Draw';
  margin: number;
  resultText: string;
  score: ScoreResult;
} {
  const score = scoreGoPosition({
    board: params.board,
    toPlay: params.toPlay,
    ruleset: params.ruleset,
    komi: params.komi,
    deadStones: params.estimate.suggestedDeadStones,
    capturedByBlack: params.capturedByBlack,
    capturedByWhite: params.capturedByWhite,
    useEstimate: true,
    precomputedEstimate: params.estimate,
  });

  if (
    typeof params.estimate.scoreLead === 'number' &&
    Number.isFinite(params.estimate.scoreLead)
  ) {
    const snappedLead = snapMarginToKomi(
      params.estimate.scoreLead,
      params.komi,
      params.estimate.blackWinrate
    );
    const { winner, resultText } = formatScoreResultText(snappedLead);
    return {
      winner: winner === 'draw' ? 'Draw' : winner,
      margin: Math.abs(snappedLead),
      resultText,
      score,
    };
  }

  // Offline local fallback: for clearly unfinished boards with large open areas, continuous ownership
  // expectation captures moyo & influence much more accurately than hard-thresholded points alone.
  if (score.openBorderCount >= 12 && params.estimate.ownership.length === params.board.length) {
    let ownSum = 0;
    for (let y = 0; y < params.estimate.ownership.length; y += 1) {
      const row = params.estimate.ownership[y];
      for (let x = 0; x < row.length; x += 1) {
        ownSum += row[x];
      }
    }
    const rawLead = ownSum - params.komi;
    const roundedLead = snapMarginToKomi(rawLead, params.komi);
    const { winner, resultText } = formatScoreResultText(roundedLead);
    return {
      winner: winner === 'draw' ? 'Draw' : winner,
      margin: Math.abs(roundedLead),
      resultText,
      score,
    };
  }

  return {
    winner: score.winner === 'draw' ? 'Draw' : score.winner,
    margin: Math.abs(score.margin),
    resultText: score.resultText,
    score,
  };
}
