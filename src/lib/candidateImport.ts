import type { CandidatePuzzle, PuzzlePack, StoneColor } from '../types/curriculum.ts';
import type { CandidateSource } from '../types/puzzle.ts';
import { createDraftPack, normalizeDraftPuzzle } from './packExport.ts';
import { highlightsForMetrics, normalizePuzzleTags, stageForMove } from './puzzleTags.ts';

export interface CandidateImportOptions {
  /** Fallback for handicap/non-alternating sources; explicit candidate toPlay wins. */
  defaultToPlay?: StoneColor;
}

export const GTP_COLUMNS = 'ABCDEFGHJKLMNOPQRST';

export function gtpToPoint(coord: string, size: number): { x: number; y: number } | { type: 'pass' } | null {
  const move = coord.trim().toUpperCase();
  if (move === 'PASS') return { type: 'pass' };
  const match = /^([A-HJ-T])([1-9]\d*)$/.exec(move);
  if (!match) return null;
  const x = GTP_COLUMNS.indexOf(match[1]);
  const y = size - Number(match[2]);
  if (x < 0 || x >= size || y < 0 || y >= size) return null;
  return { x, y };
}

export function pointToGtp(x: number, y: number, size: number): string {
  return `${GTP_COLUMNS[x]}${size - y}`;
}

export interface ReplayStepStone {
  x: number;
  y: number;
  color: StoneColor;
  moveIndex?: number;
}

/**
 * Replays up to `stepCount` GTP moves from a pre-move stone list with capture removal.
 * Works for any boardSize 2..19 (used for live 变化图 preview in /author).
 */
export function replayVariation(
  boardSize: number,
  initialStones: readonly { x: number; y: number; color: StoneColor }[],
  startColor: StoneColor,
  pv: readonly string[],
  stepCount: number
): ReplayStepStone[] {
  const grid: (StoneColor | null)[][] = Array.from({ length: boardSize }, () =>
    Array<StoneColor | null>(boardSize).fill(null)
  );
  const moveNums: (number | undefined)[][] = Array.from({ length: boardSize }, () =>
    Array<number | undefined>(boardSize).fill(undefined)
  );

  for (const s of initialStones) {
    if (s.x >= 0 && s.x < boardSize && s.y >= 0 && s.y < boardSize) {
      grid[s.y][s.x] = s.color;
    }
  }

  const getGroupAndLibs = (sx: number, sy: number) => {
    const c = grid[sy][sx];
    const stack: [number, number][] = [[sx, sy]];
    const group: [number, number][] = [];
    const visited = new Set<string>([`${sx},${sy}`]);
    let libs = 0;
    while (stack.length) {
      const [cx, cy] = stack.pop()!;
      group.push([cx, cy]);
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= boardSize || ny >= boardSize) continue;
        const val = grid[ny][nx];
        if (val === null) {
          libs += 1;
        } else if (val === c) {
          const k = `${nx},${ny}`;
          if (!visited.has(k)) {
            visited.add(k);
            stack.push([nx, ny]);
          }
        }
      }
    }
    return { group, libs };
  };

  let curColor: StoneColor = startColor;
  const limit = Math.max(0, Math.min(stepCount, pv.length));
  for (let i = 0; i < limit; i += 1) {
    const parsed = gtpToPoint(pv[i], boardSize);
    if (parsed && !('type' in parsed)) {
      const { x, y } = parsed;
      grid[y][x] = curColor;
      moveNums[y][x] = i + 1;
      const opp: StoneColor = curColor === 'B' ? 'W' : 'B';
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < boardSize && ny < boardSize && grid[ny][nx] === opp) {
          const adj = getGroupAndLibs(nx, ny);
          if (adj.libs === 0) {
            for (const [gx, gy] of adj.group) {
              grid[gy][gx] = null;
              moveNums[gy][gx] = undefined;
            }
          }
        }
      }
      const own = getGroupAndLibs(x, y);
      if (own.libs === 0) {
        for (const [gx, gy] of own.group) {
          grid[gy][gx] = null;
          moveNums[gy][gx] = undefined;
        }
      }
    }
    curColor = curColor === 'B' ? 'W' : 'B';
  }

  const result: ReplayStepStone[] = [];
  for (let y = 0; y < boardSize; y += 1) {
    for (let x = 0; x < boardSize; x += 1) {
      const c = grid[y][x];
      if (c) {
        result.push({ x, y, color: c, moveIndex: moveNums[y][x] });
      }
    }
  }
  return result;
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path}: expected an object`);
  return value as Record<string, unknown>;
}

function metric(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${path}: expected a finite number`);
  return value;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Accept stone arrays as [{x, y, color}], Colab GTP pairs [['B', 'D4'], ...],
 * or grouped GTP maps { B: ['D4'], W: ['Q16'] }.
 */
function normalizeCandidateStones(value: unknown, size: number, path: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) => {
      if (Array.isArray(item)) {
        if (item.length !== 2 || typeof item[1] !== 'string') {
          throw new Error(`${path}[${idx}]: expected [color, gtp]`);
        }
        const parsed = gtpToPoint(item[1], size);
        if (!parsed || 'type' in parsed) {
          throw new Error(`${path}[${idx}]: invalid GTP stone coordinate ${JSON.stringify(item[1])}`);
        }
        return { x: parsed.x, y: parsed.y, color: item[0] };
      }
      return item;
    });
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.B) || Array.isArray(obj.W)) {
      const list: { x: number; y: number; color: StoneColor }[] = [];
      for (const col of ['B', 'W'] as const) {
        const coords = obj[col];
        if (!Array.isArray(coords)) continue;
        coords.forEach((coord, idx) => {
          if (typeof coord !== 'string') throw new Error(`${path}.${col}[${idx}]: expected GTP string`);
          const parsed = gtpToPoint(coord, size);
          if (!parsed || 'type' in parsed) {
            throw new Error(`${path}.${col}[${idx}]: invalid GTP coordinate ${JSON.stringify(coord)}`);
          }
          list.push({ x: parsed.x, y: parsed.y, color: col });
        });
      }
      return list;
    }
  }
  return value;
}

function detectFractionWinrates(raw: Record<string, unknown>, rawWinrateDrop: number, rawTopGap: number): boolean {
  if (raw.winrateUnit === 'fraction') return true;
  if (raw.winrateUnit === 'percent') return false;

  // If ANY winrate metric exceeds 1.0, input is definitely percentage points (0..100).
  if (Math.abs(rawWinrateDrop) > 1 || Math.abs(rawTopGap) > 1) return false;
  let sawFractionMoveWr = false;
  for (const field of ['rightMoves', 'wrongMoves'] as const) {
    const list = raw[field];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const wr = (item as Record<string, unknown>).winrate;
        if (typeof wr === 'number' && Number.isFinite(wr)) {
          if (wr > 1) return false;
          if (wr >= 0 && wr <= 1) sawFractionMoveWr = true;
        }
      }
    }
  }
  if (sawFractionMoveWr) return true;
  if (raw.scoreDrop !== undefined && (rawWinrateDrop !== 0 || rawTopGap !== 0)) {
    return true;
  }
  return false;
}

/** Accept Colab point/GTP objects (with pv/winrate/scoreLead/note), [x,y] pairs or GTP strings. */
function answers(value: unknown, size: number, path: string, scaleWinrate: boolean): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path}: required array`);
  return Array.from(value, (entry: unknown, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof entry === 'string') {
      const move = entry.trim().toUpperCase();
      if (move === 'PASS') return { type: 'pass' };
      const match = /^([A-HJ-T])([1-9]\d*)$/.exec(move);
      if (!match) throw new Error(`${itemPath}: expected a GTP coordinate or pass`);
      return { x: GTP_COLUMNS.indexOf(match[1]), y: size - Number(match[2]) };
    }
    if (Array.isArray(entry)) {
      if (entry.length !== 2) throw new Error(`${itemPath}: expected [x,y]`);
      return { x: entry[0], y: entry[1] };
    }
    const point = record(entry, itemPath);

    // Optional KataGo analysis metadata preserved when present
    const meta: Record<string, unknown> = {};
    if (typeof point.gtp === 'string' && point.gtp.trim()) meta.gtp = point.gtp.trim().toUpperCase();
    if (typeof point.winrate === 'number' && Number.isFinite(point.winrate)) {
      meta.winrate = scaleWinrate && point.winrate >= 0 && point.winrate <= 1
        ? round2(point.winrate * 100)
        : point.winrate;
    }
    if (typeof point.scoreLead === 'number' && Number.isFinite(point.scoreLead)) {
      meta.scoreLead = point.scoreLead;
    }
    if (typeof point.scoreDrop === 'number' && Number.isFinite(point.scoreDrop)) {
      meta.scoreDrop = point.scoreDrop;
    }
    if (Array.isArray(point.pv)) meta.pv = point.pv;
    if (typeof point.note === 'string' && point.note.trim()) meta.note = point.note.trim();

    if (point.type === 'pass') return { type: 'pass', ...meta };
    if (point.type !== undefined && point.type !== 'play') throw new Error(`${itemPath}: invalid move type`);

    // Support Colab { gtp: "E10", winrate, pv, ... } without explicit x/y
    if (point.x === undefined && point.y === undefined && typeof point.gtp === 'string') {
      const move = point.gtp.trim().toUpperCase();
      if (move === 'PASS') return { type: 'pass', ...meta };
      const match = /^([A-HJ-T])([1-9]\d*)$/.exec(move);
      if (!match) throw new Error(`${itemPath}.gtp: expected a GTP coordinate or pass`);
      return { x: GTP_COLUMNS.indexOf(match[1]), y: size - Number(match[2]), ...meta };
    }

    // Shared draft validation below checks integer coordinates and board bounds.
    return { x: point.x, y: point.y, ...meta };
  });
}

/** Pure conversion: all entries validate before the CLI performs any file writes. */
export function importCandidatePack(input: unknown, options: CandidateImportOptions = {}): PuzzlePack<CandidatePuzzle> {
  if (options.defaultToPlay !== undefined && !['B', 'W'].includes(options.defaultToPlay)) {
    throw new Error('defaultToPlay: expected B or W');
  }
  const entries = Array.isArray(input) ? input : record(input, 'input').candidates;
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('candidates: expected a non-empty array');
  const puzzles = Array.from(entries, (entry: unknown, index): CandidatePuzzle => {
    const path = `candidates[${index}]`;
    const raw = record(entry, path);
    if (typeof raw.sourceGame !== 'string' || !raw.sourceGame.trim()) throw new Error(`${path}.sourceGame: required string`);
    const sourceGame = raw.sourceGame.trim();
    if (typeof raw.moveNumber !== 'number' || !Number.isSafeInteger(raw.moveNumber) || raw.moveNumber < 1) {
      throw new Error(`${path}.moveNumber: expected a positive integer`);
    }
    if (typeof raw.boardSize !== 'number' || !Number.isInteger(raw.boardSize) || raw.boardSize < 2 || raw.boardSize > 19) {
      throw new Error(`${path}.boardSize: expected an integer in 2..19`);
    }
    const rawWinrateDrop = metric(raw.winrateDrop, `${path}.winrateDrop`);
    const rawTopGap = metric(raw.topGap, `${path}.topGap`);
    const isColabScoreDrop = raw.scoreLoss === undefined && raw.scoreDrop !== undefined;
    const rawScoreLoss = raw.scoreLoss !== undefined
      ? raw.scoreLoss
      : raw.scoreDrop === null
        ? 0
        : raw.scoreDrop;
    const scoreLoss = metric(rawScoreLoss, `${path}.scoreLoss`);

    const isFraction = detectFractionWinrates(raw, rawWinrateDrop, rawTopGap);
    const winrateDrop = isFraction ? round2(rawWinrateDrop * 100) : rawWinrateDrop;
    const topGap = isFraction ? round2(rawTopGap * 100) : rawTopGap;

    const source: CandidateSource = {
      sourceGame,
      moveNumber: raw.moveNumber,
      winrateDrop,
      topGap,
      scoreLoss,
    };
    const tags = normalizePuzzleTags(raw, path);
    const resolvedStage = tags.stage ?? stageForMove(source.moveNumber);
    const inferredHighlights = highlightsForMetrics(source).filter((flag) => {
      // Avoid mislabeling non-endgame Colab 恶手 puzzles (scoreDrop >= 3.0) as 官子亏目
      if (flag === '官子亏目' && isColabScoreDrop && resolvedStage !== '收官') return false;
      return true;
    });
    const aiHighlight = [...new Set([...tags.aiHighlight, ...inferredHighlights])];
    const normalized = normalizeDraftPuzzle({
      id: raw.id === undefined ? `candidate-${encodeURIComponent(sourceGame)}-m${raw.moveNumber}` : raw.id,
      title: raw.title === undefined ? `${sourceGame} · 第 ${raw.moveNumber} 手` : raw.title,
      objective: raw.objective === undefined ? '找到本局面的推荐下一手，并说明理由。' : raw.objective,
      boardSize: raw.boardSize,
      toPlay: raw.toPlay === undefined ? options.defaultToPlay ?? (raw.moveNumber % 2 === 1 ? 'B' : 'W') : raw.toPlay,
      stones: normalizeCandidateStones(raw.stones, raw.boardSize, `${path}.stones`),
      rightMoves: answers(raw.rightMoves, raw.boardSize, `${path}.rightMoves`, isFraction),
      wrongMoves: answers(raw.wrongMoves, raw.boardSize, `${path}.wrongMoves`, isFraction),
      ...(raw.moves !== undefined ? { moves: raw.moves } : {}),
      ...(raw.sourceCategory !== undefined ? { sourceCategory: raw.sourceCategory } : {}),
      ...(raw.playerTags !== undefined ? { playerTags: raw.playerTags } : {}),
      ...(typeof raw.gameEvent === 'string' && raw.gameEvent.trim() ? { gameEvent: raw.gameEvent } : {}),
      ...(typeof raw.gameDate === 'string' && raw.gameDate.trim() ? { gameDate: raw.gameDate } : {}),
      ...(raw.scoreLead !== undefined && raw.scoreLead !== null ? { scoreLead: raw.scoreLead } : {}),
      ...(typeof raw.aiSummary === 'string' && raw.aiSummary.trim() ? { aiSummary: raw.aiSummary } : {}),
      ...(typeof raw.explanation === 'string' ? { explanation: raw.explanation } : {}),
    }, path);
    if (!normalized.rightMoves!.length) throw new Error(`${path}.rightMoves: at least one recommended move required`);
    for (const move of normalized.rightMoves!) {
      if (!('type' in move) && normalized.stones.some((stone) => stone.x === move.x && stone.y === move.y)) {
        throw new Error(`${path}.rightMoves: recommended point is already occupied`);
      }
    }
    return {
      ...normalized,
      ...source,
      stage: resolvedStage,
      topic: tags.topic,
      aiHighlight,
      rightMoves: normalized.rightMoves!,
      wrongMoves: normalized.wrongMoves!,
      status: 'draft',
    };
  });
  createDraftPack(puzzles); // Shared checks include duplicate IDs and normalized answer overlap.
  return { schemaVersion: 1, licenseScope: 'proprietary', commercialUse: true, puzzles };
}
