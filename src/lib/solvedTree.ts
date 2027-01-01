/**
 * The `moves` tree is the single source of truth for a problem's answers.
 * Everything else (the Studio's candidate list, `rightMoves`, `wrongMoves`) is derived from it
 * here, and every edit goes through a function that returns a new tree.
 */
import type { StoneColor } from './goEngine.ts';
import {
  findPathForSequence,
  flattenVariationBranches,
  mergeSequenceIntoTree,
  moveToGtp,
  nodeToGameMove,
} from './variationTree.ts';
import type { AutoSolvedCandidate } from './sgfAutoSolve.ts';
import type { GameMove } from './goEngine.ts';
import type { PuzzleAnswer, VariationMoveNode, VariationOutcome } from '../types/puzzle.ts';

export type NoteLocale = 'zh' | 'en' | 'de';
type PlacedMove = { x: number; y: number; color: StoneColor };

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Marks one node, and every node below it that shared its old outcome, as judged by a teacher. */
function withOutcome(node: VariationMoveNode, next: VariationOutcome): VariationMoveNode {
  const previous = node.outcome ?? 'unknown';
  const visit = (n: VariationMoveNode): VariationMoveNode => {
    const changes = (n.outcome ?? 'unknown') === previous;
    const copy: VariationMoveNode = { ...n, children: n.children.map(visit) };
    if (changes && previous !== next) {
      copy.outcome = next;
      copy.source = 'teacher';
      delete copy.annotation;
    }
    return copy;
  };
  return visit(node);
}

const NOTE_WORDS = {
  zh: { main: '正解', also: '同样可行', wrong: '错解', open: '待确认', loses: '亏', points: '目', reply: '对手应' },
  en: { main: 'Correct', also: 'Also works', wrong: 'Wrong', open: 'To be checked', loses: 'loses', points: 'points', reply: 'answered by' },
  de: { main: 'Richtig', also: 'Auch möglich', wrong: 'Falsch', open: 'Noch zu prüfen', loses: 'verliert', points: 'Punkte', reply: 'Antwort' },
};

/** The outcome a note written by `answerNote` claims; null for a teacher's own words. */
function outcomeInNote(note: string): VariationOutcome | null {
  for (const w of Object.values(NOTE_WORDS)) {
    for (const [head, outcome] of [[w.main, 'right'], [w.also, 'right'], [w.wrong, 'wrong'], [w.open, 'unknown']] as const) {
      if (note.startsWith(`${head} `) && /^[A-Z](（.*）| \(.*\))?$/.test(note.slice(head.length + 1))) return outcome;
    }
  }
  return null;
}

/** Removes automatic notes such as "错解 A（亏 3.0 目）" from first moves now judged otherwise. */
function dropOutdatedNotes(roots: readonly VariationMoveNode[]): VariationMoveNode[] {
  return roots.map((node) => {
    const claimed = node.comment ? outcomeInNote(node.comment.trim()) : null;
    if (claimed === null || claimed === (node.outcome ?? 'unknown')) return node;
    const copy = { ...node };
    delete copy.comment;
    return copy;
  });
}

/** Changes the outcome of the branch at `path`, leaving opposite sub-branches as they are. */
export function setBranchOutcome(
  roots: readonly VariationMoveNode[],
  path: readonly number[],
  outcome: VariationOutcome
): VariationMoveNode[] {
  return dropOutdatedNotes(changeOutcomeAt(roots, path, outcome));
}

function changeOutcomeAt(
  roots: readonly VariationMoveNode[],
  path: readonly number[],
  outcome: VariationOutcome
): VariationMoveNode[] {
  if (path.length === 0) return [...roots];
  const [head, ...rest] = path;
  return roots.map((node, idx) => {
    if (idx !== head) return node;
    if (rest.length === 0) return withOutcome(node, outcome);
    const children = changeOutcomeAt(node.children, rest, outcome);
    const copy: VariationMoveNode = { ...node, children };
    // A line that contains a correct continuation starts with a correct move.
    if (outcome === 'right') copy.outcome = 'right';
    return copy;
  });
}

export function hasRightAnswer(roots: readonly VariationMoveNode[] | undefined): boolean {
  return Boolean(roots?.some((n) => n.outcome === 'right'));
}

/** Adds a played line by its full path. Existing branches on the same first move stay. */
export function mergeVariation(
  roots: readonly VariationMoveNode[],
  line: readonly GameMove[],
  outcome: VariationOutcome,
  options: { comment?: string } = {}
): VariationMoveNode[] {
  if (line.length === 0) return [...roots];
  const alreadyThere = findPathForSequence(roots, line);
  const merged = mergeSequenceIntoTree(roots, line, {
    outcome,
    source: 'teacher',
    ...(options.comment ? { comment: options.comment } : {}),
  });
  return alreadyThere ? setBranchOutcome(merged, alreadyThere, outcome) : dropOutdatedNotes(merged);
}

const rootIndexAt = (roots: readonly VariationMoveNode[], at: { x: number; y: number }) =>
  roots.findIndex((n) => !n.pass && n.x === at.x && n.y === at.y);

export function setFirstMoveOutcome(
  roots: readonly VariationMoveNode[],
  at: { x: number; y: number },
  outcome: VariationOutcome
): VariationMoveNode[] {
  const idx = rootIndexAt(roots, at);
  return idx < 0 ? [...roots] : setBranchOutcome(roots, [idx], outcome);
}

export function removeFirstMove(
  roots: readonly VariationMoveNode[],
  at: { x: number; y: number }
): VariationMoveNode[] {
  const idx = rootIndexAt(roots, at);
  return roots.filter((_, i) => i !== idx);
}

/** Makes a first move the main answer: correct, and listed first. */
export function promoteFirstMove(
  roots: readonly VariationMoveNode[],
  at: { x: number; y: number }
): VariationMoveNode[] {
  const idx = rootIndexAt(roots, at);
  if (idx < 0) return [...roots];
  const next = setBranchOutcome(roots, [idx], 'right');
  return [next[idx], ...next.filter((_, i) => i !== idx)];
}

/** Lines a teacher entered by hand (used to keep them when the engine runs again). */
export function mergeTeacherLines(
  fresh: readonly VariationMoveNode[],
  previous: readonly VariationMoveNode[],
  boardSize: number
): VariationMoveNode[] {
  let out = [...fresh];
  for (const branch of flattenVariationBranches(previous, boardSize)) {
    if (branch.source !== 'teacher') continue;
    out = mergeVariation(out, branch.moves, branch.outcome, { comment: branch.comment });
  }
  return out;
}

function answerNote(
  c: Pick<AutoSolvedCandidate, 'outcome' | 'winrate' | 'scoreDrop' | 'pv' | 'gtp'>,
  label: string,
  isMain: boolean,
  locale: NoteLocale
): string {
  const words = NOTE_WORDS[locale];
  const head =
    c.outcome === 'right' ? (isMain ? words.main : words.also) : c.outcome === 'wrong' ? words.wrong : words.open;
  const facts: string[] = [];
  if (c.outcome === 'wrong' && c.pv[1]) facts.push(`${words.reply} ${c.pv[1]}`);
  if (c.outcome === 'wrong' && c.scoreDrop) {
    facts.push(`${words.loses} ${c.scoreDrop.toFixed(1)} ${words.points}`);
  }
  if (facts.length === 0) return `${head} ${label}`;
  return locale === 'zh' ? `${head} ${label}（${facts.join('，')}）` : `${head} ${label} (${facts.join(', ')})`;
}

/** Builds the tree for freshly computed candidates. */
export function treeFromCandidates(
  candidates: readonly AutoSolvedCandidate[],
  locale: NoteLocale = 'zh'
): VariationMoveNode[] {
  let roots: VariationMoveNode[] = [];
  const mainIdx = candidates.findIndex((c) => c.outcome === 'right');
  candidates.forEach((c, idx) => {
    if (c.moves.length === 0) return;
    const color = c.moves[0].color;
    const note = answerNote(c, String.fromCharCode(65 + (idx % 26)), idx === mainIdx, locale);
    const options = { outcome: c.outcome, source: 'ai' as const };
    const play = (m: PlacedMove): GameMove => ({ type: 'play', x: m.x, y: m.y, color: m.color });
    roots = mergeSequenceIntoTree(roots, c.moves.map(play), options);
    for (const line of c.extraMoves ?? []) {
      roots = mergeSequenceIntoTree(roots, line.map(play), options);
    }
    const root = roots.find((n) => n.x === c.x && n.y === c.y);
    if (!root) return;
    root.comment = note;
    if (c.winrate !== undefined) {
      root.blackWinrate = round1(color === 'B' ? c.winrate : 100 - c.winrate);
    }
    if (c.scoreLead !== undefined) {
      root.blackScoreLead = round1(color === 'B' ? c.scoreLead : -c.scoreLead);
    }
  });
  return roots;
}

/** Losses relative to the main answer; left out when either side was never measured. */
export function withDrops(candidates: readonly AutoSolvedCandidate[]): AutoSolvedCandidate[] {
  const ref = candidates.find((c) => c.outcome === 'right') ?? candidates[0];
  return candidates.map((c) => {
    const rest = { ...c };
    delete rest.winrateDrop;
    delete rest.scoreDrop;
    const drop = (best?: number, own?: number) =>
      best === undefined || own === undefined ? undefined : Math.max(0, round1(best - own));
    const winrateDrop = drop(ref?.winrate, c.winrate);
    const scoreDrop = drop(ref?.scoreLead, c.scoreLead);
    return {
      ...rest,
      ...(winrateDrop === undefined ? {} : { winrateDrop }),
      ...(scoreDrop === undefined ? {} : { scoreDrop }),
    };
  });
}

function placedPrefix(moves: readonly GameMove[]): PlacedMove[] {
  const out: PlacedMove[] = [];
  for (const m of moves) {
    if (m.type === 'pass') break;
    out.push({ x: m.x, y: m.y, color: m.color });
  }
  return out;
}

/**
 * The candidate list the Studio shows: one entry per first move, in tree order.
 * `measured` supplies engine figures; nothing is invented for moves without any.
 */
export function candidatesFromTree(
  boardSize: number,
  roots: readonly VariationMoveNode[],
  measured: readonly AutoSolvedCandidate[] = []
): AutoSolvedCandidate[] {
  const list: AutoSolvedCandidate[] = [];
  let mainSeen = false;
  for (const node of roots) {
    if (node.pass || node.x === undefined || node.y === undefined) continue;
    const { x, y, color } = node;
    const lines = flattenVariationBranches([node], boardSize)
      .map((b) => placedPrefix(b.moves))
      .filter((line) => line.length > 0);
    const gtps = (line: readonly PlacedMove[]) =>
      line.map((m) => moveToGtp({ type: 'play', ...m }, boardSize));
    const known = measured.find((c) => c.x === x && c.y === y);
    const outcome = node.outcome ?? 'unknown';
    const winrate =
      known?.winrate ??
      (node.blackWinrate === undefined
        ? undefined
        : round1(color === 'B' ? node.blackWinrate : 100 - node.blackWinrate));
    const scoreLead =
      known?.scoreLead ??
      (node.blackScoreLead === undefined
        ? undefined
        : round1(color === 'B' ? node.blackScoreLead : -node.blackScoreLead));
    const annotation =
      outcome === 'unknown'
        ? undefined
        : outcome === 'wrong'
          ? ('bad' as const)
          : mainSeen
            ? ('good' as const)
            : ('best' as const);
    if (outcome === 'right') mainSeen = true;
    const [main, ...others] = lines;
    list.push({
      id: known?.id ?? `tree-${color}-${x}-${y}`,
      gtp: gtps(main)[0],
      x,
      y,
      ...(winrate === undefined ? {} : { winrate }),
      ...(scoreLead === undefined ? {} : { scoreLead }),
      ...(known?.prior === undefined ? {} : { prior: known.prior }),
      ...(known?.visits === undefined ? {} : { visits: known.visits }),
      ...(known?.deepRefuted && outcome === 'wrong' ? { deepRefuted: true } : {}),
      outcome,
      ...(annotation ? { annotation } : {}),
      pv: gtps(main),
      moves: main,
      ...(others.length > 0 ? { extraMoves: others, extraPvs: others.map(gtps) } : {}),
    });
  }
  return withDrops(list);
}

type Judged<T> = {
  color: StoneColor;
  x?: number;
  y?: number;
  pass?: boolean;
  outcome?: VariationOutcome;
  children: T[];
};

/** First move of a node or an answer, as one key. */
export const firstMoveKey = (m: object): string => {
  const { x, y, pass, type } = m as { x?: number; y?: number; pass?: boolean; type?: string };
  return pass === true || type === 'pass' || x === undefined ? 'pass' : `${x},${y}`;
};

/**
 * Fills in the outcomes a tree from an older version or another program leaves out. A first move
 * is what the answer lists call it; any other move is what the moves below it say: right if one
 * of them is right, wrong if all are wrong. Where nothing is said, it is `unknown`, never right.
 */
export function resolveOutcomes<T extends Judged<T>>(
  roots: readonly T[],
  rightMoves: readonly PuzzleAnswer[] = [],
  wrongMoves: readonly PuzzleAnswer[] = []
): T[] {
  const resolve = (node: T): T => {
    const children = node.children.map(resolve);
    const outcome: VariationOutcome =
      node.outcome ??
      (children.some((c) => c.outcome === 'right')
        ? 'right'
        : children.length > 0 && children.every((c) => c.outcome === 'wrong')
          ? 'wrong'
          : 'unknown');
    return { ...node, outcome, children };
  };
  const right = new Set(rightMoves.map(firstMoveKey));
  const wrong = new Set(wrongMoves.map(firstMoveKey));
  return roots.map((root) => {
    const key = firstMoveKey(root);
    const listed = right.has(key) ? 'right' : wrong.has(key) ? 'wrong' : undefined;
    return resolve(root.outcome || !listed ? root : { ...root, outcome: listed });
  });
}

/** `rightMoves` / `wrongMoves` for the pool. First moves still to be checked appear in neither. */
export function answersFromTree(
  boardSize: number,
  roots: readonly VariationMoveNode[],
  measured: readonly AutoSolvedCandidate[] = []
): { rightMoves: PuzzleAnswer[]; wrongMoves: PuzzleAnswer[] } {
  const rightMoves: PuzzleAnswer[] = [];
  const wrongMoves: PuzzleAnswer[] = [];
  const seen = new Set<string>();
  const facts = candidatesFromTree(boardSize, roots, measured);
  for (const node of roots) {
    if (node.outcome !== 'right' && node.outcome !== 'wrong') continue;
    const move = nodeToGameMove(node);
    const key = move.type === 'pass' ? 'pass' : `${move.x},${move.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const note = node.comment?.trim();
    const target = node.outcome === 'right' ? rightMoves : wrongMoves;
    if (move.type === 'pass') {
      target.push({ type: 'pass', ...(note ? { note } : {}) });
      continue;
    }
    const c = facts.find((f) => f.x === move.x && f.y === move.y);
    target.push({
      x: move.x,
      y: move.y,
      gtp: moveToGtp(move, boardSize),
      ...(c ? { pv: c.pv } : {}),
      ...(c?.winrate === undefined ? {} : { winrate: c.winrate }),
      ...(c?.scoreLead === undefined ? {} : { scoreLead: c.scoreLead }),
      ...(c?.scoreDrop === undefined ? {} : { scoreDrop: c.scoreDrop }),
      ...(note ? { note } : {}),
    });
  }
  return { rightMoves, wrongMoves };
}

/** A puzzle with a new tree; its answers follow from the tree, also when it is now empty. */
export function withEditedTree<T extends { boardSize: number; moves?: VariationMoveNode[] }>(
  puzzle: T,
  roots: readonly VariationMoveNode[]
): T & { moves: VariationMoveNode[]; rightMoves: PuzzleAnswer[]; wrongMoves: PuzzleAnswer[] } {
  return { ...puzzle, moves: [...roots], ...answersFromTree(puzzle.boardSize, roots) };
}
