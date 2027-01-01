import type { AuthorDraftPuzzle, PoolSection, PuzzlePack } from '../types/curriculum.ts';
import type {
  FocusBox,
  MoveAnalysisMeta,
  MoveAnnotationTag,
  PuzzleAnswer,
  VariationMoveNode,
} from '../types/puzzle.ts';
import { MOVE_ANNOTATIONS } from './moveAnnotations.ts';
import { normalizePuzzleTags } from './puzzleTags.ts';
import { buildUnifiedMoveTree } from './variationTree.ts';

const VALID_ANNOTATIONS = new Set<string>(MOVE_ANNOTATIONS.map((m) => m.id));

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${path}: required non-empty string`);
  }
  return value.trim();
}

function color(value: unknown, path: string): 'B' | 'W' {
  if (value !== 'B' && value !== 'W') {
    throw new Error(`${path}: expected B or W`);
  }
  return value;
}

function coordinate(value: unknown, boardSize: number, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= boardSize) {
    throw new Error(`${path}: expected an integer in 0..${boardSize - 1}`);
  }
  return value;
}

function optionalFiniteNumber(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${path}: expected a finite number`);
  }
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${path}: expected a string`);
  return value;
}

function normalizeAnswerMeta(move: Record<string, unknown>, path: string): MoveAnalysisMeta {
  const meta: MoveAnalysisMeta = {};
  const gtp = optionalString(move.gtp, `${path}.gtp`);
  if (gtp !== undefined && gtp.trim()) meta.gtp = gtp.trim();
  const winrate = optionalFiniteNumber(move.winrate, `${path}.winrate`);
  if (winrate !== undefined) meta.winrate = winrate;
  const scoreLead = optionalFiniteNumber(move.scoreLead, `${path}.scoreLead`);
  if (scoreLead !== undefined) meta.scoreLead = scoreLead;
  const scoreDrop = optionalFiniteNumber(move.scoreDrop, `${path}.scoreDrop`);
  if (scoreDrop !== undefined) meta.scoreDrop = scoreDrop;
  if (move.pv !== undefined && move.pv !== null) {
    if (!Array.isArray(move.pv) || !move.pv.every((step) => typeof step === 'string')) {
      throw new Error(`${path}.pv: expected an array of GTP move strings`);
    }
    meta.pv = move.pv.map((step) => step.trim()).filter(Boolean);
  }
  const note = optionalString(move.note, `${path}.note`);
  if (note !== undefined && note.trim()) meta.note = note.trim();
  return meta;
}

/**
 * Returns proprietary drafts.json content for public/packs/my-originals/.
 * Throws a field-specific Error on invalid input. No I/O or input mutations.
 * Positions remain unsolved drafts; this does not produce puzzles_solved.json
 * or change manifest.json. Only declared puzzle fields are serialized.
 */
export function exportDraftPack(drafts: readonly AuthorDraftPuzzle[]): string {
  return JSON.stringify(createDraftPack(drafts), null, 2);
}

export function createDraftPack(drafts: readonly AuthorDraftPuzzle[]): PuzzlePack {
  if (!Array.isArray(drafts) || drafts.length === 0) {
    throw new Error('puzzles: expected a non-empty array');
  }

  const ids = new Set<string>();
  const puzzles = Array.from(drafts, (value: unknown, index): AuthorDraftPuzzle => {
    const path = `puzzles[${index}]`;
    const puzzle = normalizeDraftPuzzle(value, path);
    const id = puzzle.id;
    if (ids.has(id)) throw new Error(`${path}.id: duplicate ID "${id}"`);
    ids.add(id);
    return puzzle;
  });

  return { schemaVersion: 1, licenseScope: 'proprietary', commercialUse: true, puzzles };
}

/**
 * Classifies any problemPool puzzle into one of the 3 Academy Problem Pool sections
 * (`real_game`, `original`, `classical`), with 100% backward compatibility for legacy documents.
 */
export function classifyPoolSection(
  puzzle: Pick<
    AuthorDraftPuzzle,
    | 'id'
    | 'poolSection'
    | 'collectionId'
    | 'moveNumber'
    | 'sourceGame'
    | 'sourceCategory'
    | 'playerTags'
  >
): PoolSection {
  if (
    puzzle.poolSection === 'real_game' ||
    puzzle.poolSection === 'original' ||
    puzzle.poolSection === 'classical'
  ) {
    return puzzle.poolSection;
  }
  if (puzzle.collectionId || puzzle.id.startsWith('sgfsolve-')) {
    return 'classical';
  }
  if (
    puzzle.moveNumber !== undefined ||
    puzzle.sourceCategory === 'pro' ||
    puzzle.sourceCategory === 'student' ||
    (puzzle.playerTags && puzzle.playerTags.length > 0) ||
    Boolean(puzzle.sourceGame)
  ) {
    return 'real_game';
  }
  return 'original';
}

/** Shared browser/CLI validation; only declared puzzle fields are serialized. */
export function normalizeDraftPuzzle(value: unknown, path = 'puzzle'): AuthorDraftPuzzle {
  const draft = record(value, path);
  const id = requiredText(draft.id, `${path}.id`);
  const title = requiredText(draft.title, `${path}.title`);
  const objective = (optionalString(draft.objective, `${path}.objective`) ?? '').trim();
  const boardSize = draft.boardSize;
  if (typeof boardSize !== 'number' || !Number.isInteger(boardSize) || boardSize < 2 || boardSize > 19) {
    throw new Error(`${path}.boardSize: expected an integer in 2..19`);
  }
  const toPlay = color(draft.toPlay, `${path}.toPlay`);
  if (!Array.isArray(draft.stones)) {
    throw new Error(`${path}.stones: required array (may be empty)`);
  }

  const occupied = new Set<string>();
  const stones = Array.from(draft.stones, (value: unknown, stoneIndex) => {
    const stonePath = `${path}.stones[${stoneIndex}]`;
    const stone = record(value, stonePath);
    const x = coordinate(stone.x, boardSize, `${stonePath}.x`);
    const y = coordinate(stone.y, boardSize, `${stonePath}.y`);
    const stoneColor = color(stone.color, `${stonePath}.color`);
    const point = `${x},${y}`;
    if (occupied.has(point)) throw new Error(`${stonePath}: duplicate occupied point (${point})`);
    occupied.add(point);
    return { x, y, color: stoneColor };
  });

  const puzzle: AuthorDraftPuzzle = {
    id,
    title,
    boardSize,
    toPlay,
    objective,
    stones,
    ...normalizePuzzleTags(draft, path),
  };
  if (draft.status !== undefined) {
    if (draft.status !== 'draft' && draft.status !== 'ready') throw new Error(`${path}.status: expected draft or ready`);
    puzzle.status = draft.status;
  }
  if (draft.kind !== undefined) {
    if (draft.kind !== 'puzzle' && draft.kind !== 'study') {
      throw new Error(`${path}.kind: expected puzzle or study`);
    }
    puzzle.kind = draft.kind;
  }
  if (draft.sourceCategory !== undefined) {
    if (
      draft.sourceCategory !== 'teacher' &&
      draft.sourceCategory !== 'pro' &&
      draft.sourceCategory !== 'student'
    ) {
      throw new Error(
        `${path}.sourceCategory: expected teacher, pro, or student`
      );
    }
    puzzle.sourceCategory = draft.sourceCategory;
  }
  if (draft.poolSection !== undefined) {
    if (
      draft.poolSection !== 'real_game' &&
      draft.poolSection !== 'original' &&
      draft.poolSection !== 'classical'
    ) {
      throw new Error(
        `${path}.poolSection: expected real_game, original, or classical`
      );
    }
    puzzle.poolSection = draft.poolSection;
  }
  const collectionId = optionalString(draft.collectionId, `${path}.collectionId`);
  if (collectionId !== undefined && collectionId.trim()) {
    puzzle.collectionId = collectionId.trim();
  }
  const collectionTitle = optionalString(
    draft.collectionTitle,
    `${path}.collectionTitle`
  );
  if (collectionTitle !== undefined && collectionTitle.trim()) {
    puzzle.collectionTitle = collectionTitle.trim();
  }
  const collectionAuthor = optionalString(
    draft.collectionAuthor,
    `${path}.collectionAuthor`
  );
  if (collectionAuthor !== undefined && collectionAuthor.trim()) {
    puzzle.collectionAuthor = collectionAuthor.trim();
  }
  if (draft.collectionIndex !== undefined && draft.collectionIndex !== null) {
    if (
      !Number.isSafeInteger(draft.collectionIndex) ||
      (draft.collectionIndex as number) < 1
    ) {
      throw new Error(`${path}.collectionIndex: expected a positive integer`);
    }
    puzzle.collectionIndex = draft.collectionIndex as number;
  }
  if (
    draft.licenseScope === 'public_domain_classical' ||
    draft.licenseScope === 'external_non_original'
  ) {
    puzzle.licenseScope = draft.licenseScope;
    puzzle.isOriginal = false;
  }
  if (draft.unlistedMoves === 'wrong' || draft.unlistedMoves === 'uncovered') {
    puzzle.unlistedMoves = draft.unlistedMoves;
  }
  if (draft.humanVerified === true) {
    puzzle.humanVerified = true;
  }
  if (draft.playerTags !== undefined && draft.playerTags !== null) {
    if (
      !Array.isArray(draft.playerTags) ||
      !draft.playerTags.every((name) => typeof name === 'string')
    ) {
      throw new Error(`${path}.playerTags: expected an array of player name strings`);
    }
    const cleanPlayers = Array.from(
      new Set(draft.playerTags.map((name) => name.trim()).filter(Boolean))
    );
    if (cleanPlayers.length > 0) puzzle.playerTags = cleanPlayers;
  }
  const gameEvent = optionalString(draft.gameEvent, `${path}.gameEvent`);
  if (gameEvent !== undefined && gameEvent.trim()) {
    puzzle.gameEvent = gameEvent.trim();
  }
  const gameDate = optionalString(draft.gameDate, `${path}.gameDate`);
  if (gameDate !== undefined && gameDate.trim()) {
    puzzle.gameDate = gameDate.trim();
  }
  if (draft.curriculumUnitIds !== undefined && draft.curriculumUnitIds !== null) {
    if (
      !Array.isArray(draft.curriculumUnitIds) ||
      !draft.curriculumUnitIds.every((uid) => typeof uid === 'string')
    ) {
      throw new Error(
        `${path}.curriculumUnitIds: expected an array of curriculum unit ID strings`
      );
    }
    const cleanUnits = Array.from(
      new Set(draft.curriculumUnitIds.map((uid) => uid.trim()).filter(Boolean))
    );
    if (cleanUnits.length > 0) puzzle.curriculumUnitIds = cleanUnits;
  }
  if (draft.sourceGame !== undefined) puzzle.sourceGame = requiredText(draft.sourceGame, `${path}.sourceGame`);
  if (draft.moveNumber !== undefined) {
    if (!Number.isSafeInteger(draft.moveNumber) || (draft.moveNumber as number) < 1) {
      throw new Error(`${path}.moveNumber: expected a positive integer`);
    }
    puzzle.moveNumber = draft.moveNumber as number;
  }
  for (const field of ['winrateDrop', 'topGap', 'scoreLoss'] as const) {
    const metric = draft[field];
    if (metric !== undefined) {
      if (typeof metric !== 'number' || !Number.isFinite(metric)) throw new Error(`${path}.${field}: expected a finite number`);
      puzzle[field] = metric;
    }
  }
  const scoreLead = optionalFiniteNumber(draft.scoreLead, `${path}.scoreLead`);
  if (scoreLead !== undefined) puzzle.scoreLead = scoreLead;
  const aiSummary = optionalString(draft.aiSummary, `${path}.aiSummary`);
  if (aiSummary !== undefined && aiSummary.trim()) puzzle.aiSummary = aiSummary.trim();
  const explanation = optionalString(draft.explanation, `${path}.explanation`);
  if (explanation !== undefined) puzzle.explanation = explanation;

  for (const field of ['rightMoves', 'wrongMoves'] as const) {
    if (draft[field] !== undefined) puzzle[field] = normalizeAnswers(draft[field], boardSize, `${path}.${field}`);
  }
  if (puzzle.rightMoves && puzzle.wrongMoves) {
    const correct = new Set(puzzle.rightMoves.map(answerKey));
    if (puzzle.wrongMoves.some((move) => correct.has(answerKey(move)))) {
      throw new Error(`${path}: rightMoves and wrongMoves overlap`);
    }
  }
  if (draft.moves !== undefined) {
    // An empty list is kept: it says that the tree was cleared, not that it is unknown.
    puzzle.moves = normalizeVariationTree(draft.moves, boardSize, `${path}.moves`);
  }
  if (draft.focusBox !== undefined && draft.focusBox !== null) {
    puzzle.focusBox = normalizeFocusBox(
      draft.focusBox,
      boardSize,
      `${path}.focusBox`
    );
  }
  return puzzle;
}

const answerKey = (answer: PuzzleAnswer) => ('type' in answer ? 'pass' : `${answer.x},${answer.y}`);

function normalizeAnswers(value: unknown, boardSize: number, path: string): PuzzleAnswer[] {
  if (!Array.isArray(value)) throw new Error(`${path}: expected an array`);
  const seen = new Set<string>();
  return Array.from(value, (entry: unknown, index) => {
    const itemPath = `${path}[${index}]`;
    const move = record(entry, itemPath);
    const meta = normalizeAnswerMeta(move, itemPath);
    let answer: PuzzleAnswer;
    if (move.type === 'pass') {
      answer = { type: 'pass', ...meta };
    } else {
      if (move.type !== undefined && move.type !== 'play') throw new Error(`${itemPath}.type: expected play or pass`);
      answer = {
        x: coordinate(move.x, boardSize, `${itemPath}.x`),
        y: coordinate(move.y, boardSize, `${itemPath}.y`),
        ...meta,
      };
    }
    const key = answerKey(answer);
    if (seen.has(key)) throw new Error(`${itemPath}: duplicate answer`);
    seen.add(key);
    return answer;
  });
}

// Same depth limit as Fun with Tsumego, so any pack it accepts can be stored here too.
const MAX_VARIATION_DEPTH = 128;
const MAX_VARIATION_NODES = 5000;

export function normalizeVariationTree(
  value: unknown,
  boardSize: number,
  path: string
): VariationMoveNode[] {
  if (!Array.isArray(value)) throw new Error(`${path}: expected an array`);
  let totalNodes = 0;

  const visit = (
    raw: unknown,
    nodePath: string,
    depth: number
  ): VariationMoveNode => {
    if (depth > MAX_VARIATION_DEPTH) {
      throw new Error(`${nodePath}: variation tree exceeds max depth ${MAX_VARIATION_DEPTH}`);
    }
    totalNodes += 1;
    if (totalNodes > MAX_VARIATION_NODES) {
      throw new Error(`${path}: variation tree exceeds max ${MAX_VARIATION_NODES} nodes`);
    }
    const obj = record(raw, nodePath);
    const nodeColor = color(obj.color, `${nodePath}.color`);
    const isPass = obj.pass === true;
    const node: VariationMoveNode = isPass
      ? { color: nodeColor, pass: true, children: [] }
      : {
          color: nodeColor,
          x: coordinate(obj.x, boardSize, `${nodePath}.x`),
          y: coordinate(obj.y, boardSize, `${nodePath}.y`),
          children: [],
        };

    if (obj.outcome !== undefined) {
      if (
        obj.outcome !== 'right' &&
        obj.outcome !== 'wrong' &&
        obj.outcome !== 'unknown'
      ) {
        throw new Error(`${nodePath}.outcome: expected right, wrong, or unknown`);
      }
      node.outcome = obj.outcome;
    }
    if (obj.annotation !== undefined) {
      if (typeof obj.annotation !== 'string' || !VALID_ANNOTATIONS.has(obj.annotation)) {
        throw new Error(`${nodePath}.annotation: invalid MoveAnnotationTag`);
      }
      node.annotation = obj.annotation as MoveAnnotationTag;
    }
    const comment = optionalString(obj.comment, `${nodePath}.comment`);
    if (comment !== undefined && comment.trim()) {
      node.comment = comment.trim();
    }
    const blackWinrate = optionalFiniteNumber(
      obj.blackWinrate,
      `${nodePath}.blackWinrate`
    );
    if (blackWinrate !== undefined) node.blackWinrate = blackWinrate;
    const blackScoreLead = optionalFiniteNumber(
      obj.blackScoreLead,
      `${nodePath}.blackScoreLead`
    );
    if (blackScoreLead !== undefined) node.blackScoreLead = blackScoreLead;
    if (obj.source !== undefined) {
      if (obj.source !== 'teacher' && obj.source !== 'ai') {
        throw new Error(`${nodePath}.source: expected teacher or ai`);
      }
      node.source = obj.source;
    }

    if (obj.children !== undefined) {
      if (!Array.isArray(obj.children)) {
        throw new Error(`${nodePath}.children: expected an array`);
      }
      node.children = obj.children.map((child, idx) =>
        visit(child, `${nodePath}.children[${idx}]`, depth + 1)
      );
    }

    return node;
  };

  return value.map((entry, idx) => visit(entry, `${path}[${idx}]`, 1));
}

function normalizeFocusBox(
  value: unknown,
  boardSize: number,
  path: string
): FocusBox {
  const obj = record(value, path);
  const minX = coordinate(obj.minX, boardSize, `${path}.minX`);
  const maxX = coordinate(obj.maxX, boardSize, `${path}.maxX`);
  const minY = coordinate(obj.minY, boardSize, `${path}.minY`);
  const maxY = coordinate(obj.maxY, boardSize, `${path}.maxY`);
  if (minX > maxX || minY > maxY) {
    throw new Error(`${path}: minX/minY must be <= maxX/maxY`);
  }
  return { minX, maxX, minY, maxY };
}

/** Parses current or legacy my-originals JSON without requiring UI or Firebase. */
export function parsePuzzlePack(json: string): PuzzlePack {
  const pack = record(JSON.parse(json.replace(/^\uFEFF/, '')), 'pack');
  if (pack.schemaVersion !== 1 || pack.licenseScope !== 'proprietary' || pack.commercialUse !== true) {
    throw new Error('pack: expected schemaVersion 1, licenseScope proprietary and commercialUse true');
  }
  if (!Array.isArray(pack.puzzles)) throw new Error('pack.puzzles: expected an array');
  return createDraftPack(pack.puzzles);
}

/**
 * Reads an array of puzzles, or any object with a `puzzles` array, checking every entry.
 * Damaged entries are reported instead of reaching the UI; the others stay usable.
 */
export function readPuzzleList(rawText: string): {
  puzzles: AuthorDraftPuzzle[];
  invalid: Array<{ index: number; reason: string }>;
} {
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  const entries = Array.isArray(parsed)
    ? (parsed as unknown[])
    : record(parsed, 'file').puzzles;
  if (!Array.isArray(entries)) throw new Error('file.puzzles: expected an array');
  const puzzles: AuthorDraftPuzzle[] = [];
  const invalid: Array<{ index: number; reason: string }> = [];
  const ids = new Set<string>();
  entries.forEach((entry: unknown, index) => {
    try {
      const puzzle = normalizeDraftPuzzle(entry, `puzzles[${index}]`);
      // A pack may list answers without a tree. They are its current answers, so they become the
      // tree; otherwise an older tree in the pool would go on hiding them.
      if (!puzzle.moves?.length && (puzzle.rightMoves?.length || puzzle.wrongMoves?.length)) {
        puzzle.moves = buildUnifiedMoveTree(puzzle);
      }
      if (ids.has(puzzle.id)) throw new Error(`puzzles[${index}].id: duplicate ID "${puzzle.id}"`);
      ids.add(puzzle.id);
      puzzles.push(puzzle);
    } catch (err: unknown) {
      invalid.push({ index: index + 1, reason: err instanceof Error ? err.message : 'invalid' });
    }
  });
  if (puzzles.length === 0) throw new Error(invalid[0]?.reason ?? 'The file contains no puzzles.');
  return { puzzles, invalid };
}
