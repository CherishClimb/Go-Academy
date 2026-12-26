import { opposite, type GameMove } from './goEngine.ts';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum.ts';
import type {
  PuzzleAnswer,
  VariationMoveNode,
  VariationOutcome,
} from '../types/puzzle.ts';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export interface VariationBranch {
  /** Child-index path from root to leaf, e.g. [0, 1, 0]. */
  path: number[];
  id: string;
  moves: GameMove[];
  gtpMoves: string[];
  outcome: VariationOutcome;
  comment?: string;
  source?: 'teacher' | 'ai';
  blackWinrate?: number;
  blackScoreLead?: number;
}

export function moveToGtp(move: GameMove, boardSize: number): string {
  if (move.type === 'pass') return 'PASS';
  const col = GTP_COLS[move.x] ?? '?';
  const row = boardSize - move.y;
  return `${col}${row}`;
}

export function nodeToGameMove(node: VariationMoveNode): GameMove {
  if (node.pass || node.x === undefined || node.y === undefined) {
    return { type: 'pass', color: node.color };
  }
  return { type: 'play', color: node.color, x: node.x, y: node.y };
}

function sameNodeAndMove(node: VariationMoveNode, move: GameMove): boolean {
  if (node.color !== move.color) return false;
  if (move.type === 'pass') return Boolean(node.pass);
  return !node.pass && node.x === move.x && node.y === move.y;
}

function cloneNode(node: VariationMoveNode): VariationMoveNode {
  return {
    ...node,
    children: node.children.map(cloneNode),
  };
}

/**
 * Merges a played sequence into a branching VariationMoveNode[] tree immutably.
 * - Shared prefixes reuse existing nodes (enabling true branching at move 2, 3, 4...).
 * - If saving a 'right' branch through an existing ancestor, upgrades ancestor outcome to 'right'.
 * - If saving a 'wrong' follow-up under an existing 'right' ancestor, keeps ancestor 'right'
 *   while marking the new diverging branch and leaf 'wrong'.
 */
export function mergeSequenceIntoTree(
  roots: readonly VariationMoveNode[],
  sequence: readonly GameMove[],
  options: {
    outcome: VariationOutcome;
    comment?: string;
    source?: 'teacher' | 'ai';
    blackWinrate?: number;
    blackScoreLead?: number;
  }
): VariationMoveNode[] {
  if (sequence.length === 0) return roots.map(cloneNode);

  const nextRoots = roots.map(cloneNode);
  let cursor = nextRoots;

  for (let i = 0; i < sequence.length; i += 1) {
    const move = sequence[i];
    const isLeaf = i === sequence.length - 1;
    let existing = cursor.find((n) => sameNodeAndMove(n, move));

    if (!existing) {
      existing =
        move.type === 'pass'
          ? {
              color: move.color,
              pass: true,
              outcome: options.outcome,
              ...(options.source ? { source: options.source } : {}),
              children: [],
            }
          : {
              color: move.color,
              x: move.x,
              y: move.y,
              outcome: options.outcome,
              ...(options.source ? { source: options.source } : {}),
              children: [],
            };
      cursor.push(existing);
    } else if (!isLeaf) {
      // Upgrade an intermediate node to 'right' if we're adding a winning continuation through it
      if (options.outcome === 'right' && existing.outcome !== 'right') {
        existing.outcome = 'right';
      }
    }

    if (isLeaf) {
      if (existing.children.length === 0 || options.outcome === 'right') {
        existing.outcome = options.outcome;
      }
      if (options.comment !== undefined) {
        const clean = options.comment.trim();
        if (clean) existing.comment = clean;
      }
      if (options.source) existing.source = options.source;
      if (options.blackWinrate !== undefined) {
        existing.blackWinrate = options.blackWinrate;
      }
      if (options.blackScoreLead !== undefined) {
        existing.blackScoreLead = options.blackScoreLead;
      }
    }

    cursor = existing.children;
  }

  return nextRoots;
}

/**
 * Deletes the branch ending at `path` (array of child indices) and prunes any
 * now-childless ancestor nodes that were only part of that branch.
 */
export function deleteVariationBranch(
  roots: readonly VariationMoveNode[],
  path: readonly number[]
): VariationMoveNode[] {
  if (path.length === 0) return roots.map(cloneNode);

  const removeAt = (
    nodes: readonly VariationMoveNode[],
    depth: number
  ): VariationMoveNode[] => {
    const targetIdx = path[depth];
    if (targetIdx < 0 || targetIdx >= nodes.length) {
      return nodes.map(cloneNode);
    }

    const out: VariationMoveNode[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (i !== targetIdx) {
        out.push(cloneNode(nodes[i]));
        continue;
      }
      if (depth === path.length - 1) {
        // Delete this leaf node
        continue;
      }
      const nextChildren = removeAt(nodes[i].children, depth + 1);
      // Prune ancestor if its only child branch was deleted
      if (nextChildren.length > 0) {
        out.push({
          ...nodes[i],
          children: nextChildren,
        });
      }
    }
    return out;
  };

  return removeAt(roots, 0);
}

/**
 * Flattens all root-to-leaf paths in a VariationMoveNode[] tree into selectable branches.
 */
export function flattenVariationBranches(
  roots: readonly VariationMoveNode[],
  boardSize: number
): VariationBranch[] {
  const branches: VariationBranch[] = [];

  const walk = (
    nodes: readonly VariationMoveNode[],
    pathPrefix: number[],
    movesPrefix: GameMove[],
    gtpPrefix: string[],
    inheritedComment?: string,
    inheritedSource?: 'teacher' | 'ai'
  ) => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const move = nodeToGameMove(node);
      const nextPath = [...pathPrefix, i];
      const nextMoves = [...movesPrefix, move];
      const nextGtp = [...gtpPrefix, moveToGtp(move, boardSize)];
      const comment = node.comment ?? inheritedComment;
      const source = node.source ?? inheritedSource;

      if (node.children.length === 0) {
        branches.push({
          path: nextPath,
          id: `tree-${nextPath.join('-')}`,
          moves: nextMoves,
          gtpMoves: nextGtp,
          outcome: node.outcome ?? 'unknown',
          comment,
          source,
          blackWinrate: node.blackWinrate,
          blackScoreLead: node.blackScoreLead,
        });
      } else {
        walk(node.children, nextPath, nextMoves, nextGtp, comment, source);
      }
    }
  };

  walk(roots, [], [], []);
  return branches;
}

export function countVariationNodes(
  roots: readonly VariationMoveNode[]
): number {
  let count = 0;
  const walk = (nodes: readonly VariationMoveNode[]) => {
    for (const node of nodes) {
      count += 1;
      if (node.children.length > 0) walk(node.children);
    }
  };
  walk(roots);
  return count;
}

function parseGtpCoordSimple(
  gtp: string,
  boardSize: number
): { x: number; y: number } | { pass: true } | null {
  const clean = gtp.trim().toUpperCase();
  if (clean === 'PASS' || clean === '') return { pass: true };
  const match = /^([A-HJ-T])([1-9]\d*)$/.exec(clean);
  if (!match) return null;
  const x = GTP_COLS.indexOf(match[1]);
  const y = boardSize - Number(match[2]);
  if (x < 0 || x >= boardSize || y < 0 || y >= boardSize) return null;
  return { x, y };
}

function normalizeBlackWr(
  wr: number | undefined,
  toPlay: StoneColor
): number | undefined {
  if (typeof wr !== 'number' || !Number.isFinite(wr)) return undefined;
  const pct = wr <= 1 ? wr * 100 : wr;
  const clamped = Math.max(0, Math.min(100, pct));
  return toPlay === 'B' ? clamped : Math.max(0, Math.min(100, 100 - clamped));
}

function normalizeBlackLead(
  lead: number | undefined,
  toPlay: StoneColor
): number | undefined {
  if (typeof lead !== 'number' || !Number.isFinite(lead)) return undefined;
  return toPlay === 'B' ? lead : -lead;
}

/**
 * Returns a clean unified VariationMoveNode[] tree for any puzzle:
 * - Uses `puzzle.moves[]` directly if present (Task 2 / Task 3 / Teacher trees).
 * - Otherwise converts legacy `rightMoves` / `wrongMoves` (with their PVs) into a tree
 *   so every puzzle renders identically on the interactive VariationTreeGraph.
 */
export function buildUnifiedMoveTree(
  puzzle: Pick<
    AuthorDraftPuzzle,
    'boardSize' | 'toPlay' | 'moves' | 'rightMoves' | 'wrongMoves'
  >
): VariationMoveNode[] {
  if (puzzle.moves && puzzle.moves.length > 0) {
    return puzzle.moves;
  }

  let roots: VariationMoveNode[] = [];

  const addAnswer = (ans: PuzzleAnswer, outcome: VariationOutcome) => {
    const seq: GameMove[] = [];
    const first: GameMove =
      'type' in ans && ans.type === 'pass'
        ? { type: 'pass', color: puzzle.toPlay }
        : {
            type: 'play',
            color: puzzle.toPlay,
            x: (ans as { x: number; y: number }).x,
            y: (ans as { x: number; y: number }).y,
          };
    seq.push(first);

    if (Array.isArray(ans.pv) && ans.pv.length > 0) {
      let curColor = opposite(puzzle.toPlay);
      const pvStart = ans.pv.length >= 1 ? 1 : 0;
      for (const stepGtp of ans.pv.slice(pvStart)) {
        const pt = parseGtpCoordSimple(stepGtp, puzzle.boardSize);
        if (!pt) break;
        seq.push(
          'pass' in pt
            ? { type: 'pass', color: curColor }
            : { type: 'play', color: curColor, x: pt.x, y: pt.y }
        );
        curColor = opposite(curColor);
      }
    }

    const blackWinrate = normalizeBlackWr(ans.winrate, puzzle.toPlay);
    const blackScoreLead = normalizeBlackLead(ans.scoreLead, puzzle.toPlay);

    roots = mergeSequenceIntoTree(roots, seq, {
      outcome,
      comment: ans.note,
      source: 'ai',
      blackWinrate,
      blackScoreLead,
    });
    // Also attach root winrate/comment on the first node of this branch so step 1 shows it
    const firstRoot = roots.find((n) => sameNodeAndMove(n, first));
    if (firstRoot) {
      if (blackWinrate !== undefined && firstRoot.blackWinrate === undefined) {
        firstRoot.blackWinrate = blackWinrate;
      }
      if (
        blackScoreLead !== undefined &&
        firstRoot.blackScoreLead === undefined
      ) {
        firstRoot.blackScoreLead = blackScoreLead;
      }
      if (ans.note && !firstRoot.comment) {
        firstRoot.comment = ans.note;
      }
    }
  };

  for (const ans of puzzle.rightMoves ?? []) addAnswer(ans, 'right');
  for (const ans of puzzle.wrongMoves ?? []) addAnswer(ans, 'wrong');
  return roots;
}

/**
 * Resolves a child-index path (e.g. [0, 1, 0]) in a VariationMoveNode[] tree,
 * returning the active node (null for root []), the sequence of GameMoves along
 * the path, and the next available child nodes.
 */
export function resolveTreePath(
  roots: readonly VariationMoveNode[],
  path: readonly number[]
): {
  node: VariationMoveNode | null;
  moves: GameMove[];
  children: readonly VariationMoveNode[];
  nodesAlongPath: VariationMoveNode[];
} {
  const moves: GameMove[] = [];
  const nodesAlongPath: VariationMoveNode[] = [];
  let cursor: readonly VariationMoveNode[] = roots;
  let current: VariationMoveNode | null = null;

  for (const idx of path) {
    const next = cursor[idx];
    if (!next) break;
    current = next;
    nodesAlongPath.push(next);
    moves.push(nodeToGameMove(next));
    cursor = next.children;
  }

  return { node: current, moves, children: cursor, nodesAlongPath };
}
