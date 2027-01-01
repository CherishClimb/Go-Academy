import { opposite, type BoardNode, type GameMove } from './goEngine.ts';
import {
  getMoveAnnotationDef,
  invertAnnotationTag,
  outcomeForAnnotation,
} from './moveAnnotations.ts';
import { parseSgf } from './sgf.ts';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum.ts';
import type {
  MoveAnnotationTag,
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
    annotation?: MoveAnnotationTag;
    comment?: string;
    source?: 'teacher' | 'ai';
    blackWinrate?: number;
    blackScoreLead?: number;
  }
): VariationMoveNode[] {
  if (sequence.length === 0) return roots.map(cloneNode);

  const effectiveOutcome = options.annotation
    ? outcomeForAnnotation(options.annotation)
    : options.outcome;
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
              outcome: effectiveOutcome,
              ...(options.source ? { source: options.source } : {}),
              children: [],
            }
          : {
              color: move.color,
              x: move.x,
              y: move.y,
              outcome: effectiveOutcome,
              ...(options.source ? { source: options.source } : {}),
              children: [],
            };
      cursor.push(existing);
    } else if (!isLeaf) {
      // Upgrade an intermediate node to 'right' if we're adding a winning continuation through it
      if (effectiveOutcome === 'right' && existing.outcome !== 'right') {
        existing.outcome = 'right';
      }
    }

    if (isLeaf) {
      if (existing.children.length === 0 || effectiveOutcome === 'right') {
        existing.outcome = effectiveOutcome;
      }
      if (options.annotation !== undefined) {
        existing.annotation = options.annotation;
        existing.outcome = effectiveOutcome;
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

      const children = Array.isArray(node.children) ? node.children : [];
      if (children.length === 0) {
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
        walk(children, nextPath, nextMoves, nextGtp, comment, source);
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

/**
 * Sets a MultiGo-style grouped annotation on the node at `path`, automatically
 * deriving its `outcome` ('right' for positive annotations, 'wrong' for negative).
 * Propagates outcomes upward so marking any leaf/deeper move automatically marks
 * its branch and root move 'right' (if any right line exists) or 'wrong' (if all lines fail).
 */
export function setTreeNodeAnnotation(
  roots: readonly VariationMoveNode[],
  path: readonly number[],
  annotation: MoveAnnotationTag | undefined,
  comment?: string
): VariationMoveNode[] {
  if (path.length === 0) return roots.map(cloneNode);
  const nextRoots = roots.map(cloneNode);
  const derivedOutcome: VariationOutcome | undefined = annotation
    ? outcomeForAnnotation(annotation)
    : undefined;

  const chain: VariationMoveNode[] = [];
  let cursor = nextRoots;
  for (let d = 0; d < path.length; d += 1) {
    const idx = path[d];
    const node = cursor[idx];
    if (!node) break;
    chain.push(node);
    cursor = node.children;
  }
  if (chain.length === 0) return nextRoots;

  const target = chain[chain.length - 1];
  if (annotation) {
    target.annotation = annotation;
    target.outcome = derivedOutcome;
  } else {
    delete target.annotation;
    target.outcome = 'unknown';
  }
  if (comment !== undefined) {
    const clean = comment.trim();
    if (clean) target.comment = clean;
    else delete target.comment;
  }

  // Propagate outcome cleanly up the ancestor chain
  for (let i = chain.length - 2; i >= 0; i -= 1) {
    const ancestor = chain[i];
    if (derivedOutcome === 'right') {
      ancestor.outcome = 'right';
    } else if (derivedOutcome === 'wrong') {
      const hasRightChild = ancestor.children.some((c) => c.outcome === 'right');
      const hasExplicitRightSelf =
        ancestor.annotation !== undefined &&
        outcomeForAnnotation(ancestor.annotation) === 'right';
      if (!hasRightChild && !hasExplicitRightSelf) {
        ancestor.outcome = 'wrong';
      }
    } else {
      // Cleared annotation: recompute ancestor from explicit self or children
      if (ancestor.annotation) {
        ancestor.outcome = outcomeForAnnotation(ancestor.annotation);
      } else if (ancestor.children.some((c) => c.outcome === 'right')) {
        ancestor.outcome = 'right';
      } else if (
        ancestor.children.length > 0 &&
        ancestor.children.every((c) => c.outcome === 'wrong')
      ) {
        ancestor.outcome = 'wrong';
      } else {
        ancestor.outcome = 'unknown';
      }
    }
  }

  return nextRoots;
}

/** Updates only the text comment on the node at `path`. */
export function setTreeNodeComment(
  roots: readonly VariationMoveNode[],
  path: readonly number[],
  comment: string
): VariationMoveNode[] {
  if (path.length === 0) return roots.map(cloneNode);
  const nextRoots = roots.map(cloneNode);
  let cursor = nextRoots;
  for (let d = 0; d < path.length; d += 1) {
    const node = cursor[path[d]];
    if (!node) break;
    if (d === path.length - 1) {
      const clean = comment.trim();
      if (clean) node.comment = clean;
      else delete node.comment;
    }
    cursor = node.children;
  }
  return nextRoots;
}

/** Inverts Black <-> White across the entire variation tree (MultiGo color swap). */
export function invertTreeColors(
  roots: readonly VariationMoveNode[]
): VariationMoveNode[] {
  const flip = (n: VariationMoveNode): VariationMoveNode => ({
    ...n,
    color: opposite(n.color),
    ...(n.annotation ? { annotation: invertAnnotationTag(n.annotation) } : {}),
    ...(n.blackWinrate !== undefined
      ? { blackWinrate: Math.round((100 - n.blackWinrate) * 10) / 10 }
      : {}),
    ...(n.blackScoreLead !== undefined
      ? { blackScoreLead: Math.round(-n.blackScoreLead * 10) / 10 }
      : {}),
    children: n.children.map(flip),
  });
  return roots.map(flip);
}

/** Finds the path [i, j, ...] matching an exact sequence of GameMoves in `roots`, or null. */
export function findPathForSequence(
  roots: readonly VariationMoveNode[],
  sequence: readonly GameMove[]
): number[] | null {
  if (sequence.length === 0) return [];
  const path: number[] = [];
  let cursor: readonly VariationMoveNode[] = roots;
  for (const mv of sequence) {
    const idx = cursor.findIndex((n) => sameNodeAndMove(n, mv));
    if (idx < 0) return null;
    path.push(idx);
    cursor = cursor[idx].children;
  }
  return path;
}

function escapeSgfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/]/g, '\\]');
}

function xyToSgf(x: number, y: number): string {
  return `${String.fromCharCode(97 + x)}${String.fromCharCode(97 + y)}`;
}

/**
 * Exports any AuthorDraftPuzzle (setup stones + branching variation tree + MultiGo annotations)
 * as a clean, MultiGo / Sabaki compatible SGF string!
 */
export function exportPuzzleToSgf(puzzle: {
  title?: string;
  objective?: string;
  boardSize: number;
  toPlay: StoneColor;
  stones: readonly { x: number; y: number; color: StoneColor }[];
  moves?: readonly VariationMoveNode[];
  rightMoves?: readonly PuzzleAnswer[];
  wrongMoves?: readonly PuzzleAnswer[];
  ruleset?: 'chinese' | 'japanese';
  komi?: number;
}): string {
  const ab = puzzle.stones
    .filter((s) => s.color === 'B')
    .map((s) => `[${xyToSgf(s.x, s.y)}]`)
    .join('');
  const aw = puzzle.stones
    .filter((s) => s.color === 'W')
    .map((s) => `[${xyToSgf(s.x, s.y)}]`)
    .join('');

  const headerParts = [
    'FF[4]',
    'GM[1]',
    `SZ[${puzzle.boardSize}]`,
    'AP[FunWithGoAcademy:1.0]',
    `PL[${puzzle.toPlay}]`,
  ];
  if (puzzle.ruleset) headerParts.push(`RU[${puzzle.ruleset === 'japanese' ? 'Japanese' : 'Chinese'}]`);
  if (puzzle.komi !== undefined) headerParts.push(`KM[${puzzle.komi}]`);
  if (puzzle.title) headerParts.push(`GN[${escapeSgfText(puzzle.title)}]`);
  if (puzzle.objective) headerParts.push(`C[${escapeSgfText(puzzle.objective)}]`);
  if (ab) headerParts.push(`AB${ab}`);
  if (aw) headerParts.push(`AW${aw}`);

  const treeRoots = buildUnifiedMoveTree({
    boardSize: puzzle.boardSize,
    toPlay: puzzle.toPlay,
    moves: puzzle.moves ? [...puzzle.moves] : undefined,
    rightMoves: puzzle.rightMoves ? [...puzzle.rightMoves] : undefined,
    wrongMoves: puzzle.wrongMoves ? [...puzzle.wrongMoves] : undefined,
  });

  const emitNode = (node: VariationMoveNode): string => {
    const coord =
      node.pass || node.x === undefined || node.y === undefined
        ? ''
        : xyToSgf(node.x, node.y);
    const props = [`${node.color}[${coord}]`];
    const annDef = getMoveAnnotationDef(node.annotation);
    if (annDef) {
      props.push(annDef.sgfProp);
    } else if (node.outcome === 'right') {
      props.push('TE[1]');
    } else if (node.outcome === 'wrong') {
      props.push('BM[1]');
    }
    const commentParts: string[] = [];
    if (annDef) commentParts.push(`[${annDef.labelZh} / ${annDef.labelEn}]`);
    if (node.comment) commentParts.push(node.comment);
    if (commentParts.length > 0) {
      props.push(`C[${escapeSgfText(commentParts.join(' '))}]`);
    }
    const selfStr = `;${props.join('')}`;
    if (node.children.length === 0) return selfStr;
    if (node.children.length === 1) return selfStr + emitNode(node.children[0]);
    return selfStr + node.children.map((c) => `(${emitNode(c)})`).join('');
  };

  let body = '';
  if (treeRoots.length === 1) {
    body = emitNode(treeRoots[0]);
  } else if (treeRoots.length > 1) {
    body = treeRoots.map((r) => `(${emitNode(r)})`).join('');
  }

  return `(;${headerParts.join('')}${body})`;
}

function inferAnnotationFromSgfNode(
  node: BoardNode
): { annotation?: MoveAnnotationTag; outcome?: VariationOutcome } {
  const props = node.sgfProperties ?? {};
  const comment = (node.comment ?? '').trim();
  const lc = comment.toLowerCase();

  if (props.TE) {
    const v = props.TE[0];
    const ann: MoveAnnotationTag = v === '2' ? 'best' : 'correct';
    return { annotation: ann, outcome: 'right' };
  }
  if (props.IT) return { annotation: 'good', outcome: 'right' };
  if (props.GB) return { annotation: 'good_black', outcome: 'right' };
  if (props.GW) return { annotation: 'good_white', outcome: 'right' };
  if (props.DM) return { annotation: 'even', outcome: 'right' };
  if (props.BM) {
    const v = props.BM[0];
    const ann: MoveAnnotationTag = v === '2' ? 'blunder' : 'wrong';
    return { annotation: ann, outcome: 'wrong' };
  }
  if (props.DO) return { annotation: 'dubious', outcome: 'wrong' };

  // Fallback: detect common SGF comment conventions ("RIGHT", "CORRECT", "正解", "WRONG", "错解")
  if (/\b(right|correct)\b/.test(lc) || /正解|妙手|最佳/.test(comment)) {
    return { annotation: 'correct', outcome: 'right' };
  }
  if (/\b(wrong|fail|bad|blunder)\b/.test(lc) || /错解|失败|恶手|败着/.test(comment)) {
    return { annotation: 'wrong', outcome: 'wrong' };
  }
  return {};
}

/** What an SGF node says about its own move; undefined when it says nothing. */
export function outcomeOfSgfNode(node: BoardNode): VariationOutcome | undefined {
  return /^\s*UNKNOWN\b/.test(node.comment ?? '') ? 'unknown' : inferAnnotationFromSgfNode(node).outcome;
}

/**
 * Imports any MultiGo / Sabaki SGF file (setup stones + branching variation tree +
 * SGF move annotations TE/BM/DO/IT/GB/GW/DM + comments) directly into an editable
 * AuthorDraftPuzzle!
 */
export function importSgfToPuzzleDraft(
  sgfText: string,
  fileName: string,
  puzzleId: string,
  defaultObjective = 'Find the best move'
): AuthorDraftPuzzle {
  const parsed = parseSgf(sgfText.replace(/^\uFEFF/, ''));
  const { tree } = parsed;
  const root = tree.nodes[tree.rootNodeId];

  const stones: { x: number; y: number; color: StoneColor }[] = [];
  for (const p of root.setup?.AB ?? []) {
    stones.push({ x: p.x, y: p.y, color: 'B' });
  }
  for (const p of root.setup?.AW ?? []) {
    stones.push({ x: p.x, y: p.y, color: 'W' });
  }

  let toPlay: StoneColor = root.toPlay ?? 'B';

  const convertNode = (nodeId: string, depth: number): VariationMoveNode | null => {
    if (depth > 28) return null;
    const raw = tree.nodes[nodeId];
    if (!raw?.move) return null;
    const { annotation } = inferAnnotationFromSgfNode(raw);
    const outcome = outcomeOfSgfNode(raw);
    const children: VariationMoveNode[] = [];
    for (const cid of raw.children) {
      const converted = convertNode(cid, depth + 1);
      if (converted) children.push(converted);
    }

    // Bubble child outcomes up if this node wasn't explicitly annotated
    let finalOutcome = outcome;
    if (!finalOutcome && children.length > 0) {
      if (children.some((c) => c.outcome === 'right')) finalOutcome = 'right';
      else if (children.every((c) => c.outcome === 'wrong')) finalOutcome = 'wrong';
    }

    const base: VariationMoveNode =
      raw.move.type === 'pass'
        ? { color: raw.move.color, pass: true, children, source: 'teacher' }
        : {
            color: raw.move.color,
            x: raw.move.x,
            y: raw.move.y,
            children,
            source: 'teacher',
          };
    if (annotation) base.annotation = annotation;
    if (finalOutcome) base.outcome = finalOutcome;
    if (raw.comment?.trim()) base.comment = raw.comment.trim();
    return base;
  };

  const variationRoots: VariationMoveNode[] = [];
  for (const cid of root.children) {
    const converted = convertNode(cid, 1);
    if (converted) variationRoots.push(converted);
  }

  if (!root.toPlay && variationRoots.length > 0) {
    toPlay = variationRoots[0].color;
  }

  const rightMoves: PuzzleAnswer[] = [];
  const wrongMoves: PuzzleAnswer[] = [];
  for (const r of variationRoots) {
    const ans: PuzzleAnswer =
      r.pass || r.x === undefined || r.y === undefined
        ? { type: 'pass' }
        : { x: r.x, y: r.y };
    if (r.outcome === 'right') rightMoves.push(ans);
    else if (r.outcome === 'wrong') wrongMoves.push(ans);
  }

  const gn = root.sgfProperties?.GN?.[0]?.trim();
  const baseTitle = gn || fileName.replace(/\.sgf$/i, '').trim() || puzzleId;
  const objective = root.comment?.trim() || defaultObjective;

  return {
    id: puzzleId,
    title: baseTitle,
    boardSize: tree.boardSize,
    toPlay,
    objective,
    stones,
    ...(rightMoves.length > 0 ? { rightMoves } : {}),
    ...(wrongMoves.length > 0 ? { wrongMoves } : {}),
    ...(variationRoots.length > 0 ? { moves: variationRoots } : {}),
    aiHighlight: [],
    topic: [],
    status: 'draft',
  };
}
