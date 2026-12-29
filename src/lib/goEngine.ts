export type BoardSize = 9 | 13 | 19;
export type StoneColor = 'B' | 'W';
export interface Point { x: number; y: number }
export type GameMove =
  | ({ type: 'play'; color: StoneColor } & Point)
  | { type: 'pass'; color: StoneColor };
export interface BoardMarker extends Point {
  type: 'TR' | 'SQ' | 'CR' | 'LB';
  label?: string;
}
export interface BoardNode {
  id: string;
  parentId: string | null;
  children: string[];
  move?: GameMove;
  setup?: { AB?: Point[]; AW?: Point[]; AE?: Point[] };
  toPlay?: StoneColor;
  markers: BoardMarker[];
  comment?: string;
  /** Preserves SGF properties outside the supported editable subset. */
  sgfProperties?: Record<string, string[]>;
}
export interface GameTreeState {
  boardSize: BoardSize;
  handicap: number;
  rootNodeId: string;
  activeNodeId: string;
  nodes: Record<string, BoardNode>;
}
export interface BoardPosition {
  boardSize: BoardSize;
  board: (StoneColor | null)[][];
  toPlay: StoneColor;
  captures: Record<StoneColor, number>;
  previousBoardKey: string | null;
  consecutivePasses: number;
  finished: boolean;
}

export function assertBoardSize(size: number): asserts size is BoardSize {
  if (![9, 13, 19].includes(size)) throw new Error('Board size must be 9, 13 or 19.');
}

export function assertPoint(point: Point, size: BoardSize): void {
  if (!point || !Number.isInteger(point.x) || !Number.isInteger(point.y)
    || point.x < 0 || point.y < 0 || point.x >= size || point.y >= size) {
    throw new Error(`Point must have integer coordinates in 0..${size - 1}.`);
  }
}

export function opposite(color: StoneColor): StoneColor {
  if (color !== 'B' && color !== 'W') throw new Error('Stone color must be B or W.');
  return color === 'B' ? 'W' : 'B';
}

export function getHandicapStones(boardSize: BoardSize, handicap: number): Point[] {
  assertBoardSize(boardSize);
  const max = boardSize === 9 ? 5 : 9;
  if (!Number.isInteger(handicap) || handicap < 0 || handicap === 1 || handicap > max) {
    throw new Error(`Invalid handicap ${handicap}: use 0 or 2..${max} on ${boardSize}x${boardSize}.`);
  }
  if (handicap === 0) return [];
  const low = boardSize === 9 ? 2 : 3;
  const high = boardSize - low - 1;
  const mid = (boardSize - 1) / 2;
  const points: Point[] = [{ x: high, y: low }, { x: low, y: high }];
  if (handicap >= 3) points.push({ x: high, y: high });
  if (handicap >= 4) points.push({ x: low, y: low });
  if (handicap >= 6) points.push({ x: low, y: mid }, { x: high, y: mid });
  if (handicap >= 8) points.push({ x: mid, y: low }, { x: mid, y: high });
  if ([5, 7, 9].includes(handicap)) points.push({ x: mid, y: mid });
  return points;
}

export function createPosition(boardSize: BoardSize, handicap = 0): BoardPosition {
  const stones = getHandicapStones(boardSize, handicap);
  const board: BoardPosition['board'] = Array.from({ length: boardSize },
    () => Array<StoneColor | null>(boardSize).fill(null));
  for (const { x, y } of stones) board[y][x] = 'B';
  return { boardSize, board, toPlay: handicap >= 2 ? 'W' : 'B',
    captures: { B: 0, W: 0 }, previousBoardKey: null, consecutivePasses: 0, finished: false };
}

function key(board: BoardPosition['board']): string {
  return board.map(row => row.map(cell => cell ?? '.').join('')).join('');
}

function neighbors(point: Point, size: BoardSize): Point[] {
  return [{ x: point.x - 1, y: point.y }, { x: point.x + 1, y: point.y },
    { x: point.x, y: point.y - 1 }, { x: point.x, y: point.y + 1 }]
    .filter(p => p.x >= 0 && p.y >= 0 && p.x < size && p.y < size);
}

function group(board: BoardPosition['board'], start: Point, size: BoardSize) {
  const color = board[start.y][start.x];
  const stones: Point[] = [];
  const seen = new Set<string>();
  const liberties = new Set<string>();
  const pending = [start];
  while (pending.length) {
    const point = pending.pop()!;
    const id = `${point.x},${point.y}`;
    if (seen.has(id)) continue;
    seen.add(id);
    stones.push(point);
    for (const p of neighbors(point, size)) {
      if (board[p.y][p.x] === null) liberties.add(`${p.x},${p.y}`);
      else if (board[p.y][p.x] === color) pending.push(p);
    }
  }
  return { stones, liberties };
}

export function applyMove(
  position: BoardPosition,
  move: GameMove,
  options?: { allowResumeAfterPasses?: boolean }
): BoardPosition {
  const effectivePosition =
    position.finished && options?.allowResumeAfterPasses
      ? { ...position, consecutivePasses: 0, finished: false, previousBoardKey: null }
      : position;
  if (effectivePosition.finished) throw new Error('Normal play has ended after two passes.');
  if (!move || !['play', 'pass'].includes(move.type)) throw new Error('Invalid move type.');
  opposite(move.color);
  if (move.color !== effectivePosition.toPlay) throw new Error('Wrong player to move.');
  const previousBoardKey = key(effectivePosition.board);
  if (move.type === 'pass') {
    const consecutivePasses = effectivePosition.consecutivePasses + 1;
    return { ...effectivePosition, board: effectivePosition.board.map(row => [...row]), captures: { ...effectivePosition.captures },
      toPlay: opposite(move.color), previousBoardKey, consecutivePasses, finished: consecutivePasses >= 2 };
  }
  assertPoint(move, effectivePosition.boardSize);
  if (effectivePosition.board[move.y][move.x] !== null) throw new Error('Point is occupied.');
  const board = effectivePosition.board.map(row => [...row]);
  board[move.y][move.x] = move.color;
  let captured = 0;
  for (const p of neighbors(move, effectivePosition.boardSize)) {
    if (board[p.y][p.x] !== opposite(move.color)) continue;
    const adjacent = group(board, p, effectivePosition.boardSize);
    if (adjacent.liberties.size === 0) {
      captured += adjacent.stones.length;
      for (const stone of adjacent.stones) board[stone.y][stone.x] = null;
    }
  }
  if (group(board, move, effectivePosition.boardSize).liberties.size === 0) throw new Error('Suicide is illegal.');
  if (key(board) === effectivePosition.previousBoardKey) throw new Error('Simple ko: immediate repetition is illegal.');
  return { ...effectivePosition, board, toPlay: opposite(move.color), previousBoardKey,
    captures: { ...effectivePosition.captures, [move.color]: effectivePosition.captures[move.color] + captured },
    consecutivePasses: 0, finished: false };
}

export function replayMoves(
  boardSize: BoardSize,
  moves: readonly GameMove[],
  handicap = 0,
  options?: { allowResumeAfterPasses?: boolean }
): BoardPosition {
  return moves.reduce(
    (pos, mv) => applyMove(pos, mv, options),
    createPosition(boardSize, handicap)
  );
}

export function createRoot(boardSize: BoardSize, handicap = 0): GameTreeState {
  const AB = getHandicapStones(boardSize, handicap);
  const root: BoardNode = { id: 'root', parentId: null, children: [], markers: [],
    toPlay: handicap >= 2 ? 'W' : 'B', setup: { AB } };
  return { boardSize, handicap, rootNodeId: root.id, activeNodeId: root.id, nodes: { [root.id]: root } };
}

export function getNodePosition(
  tree: GameTreeState,
  nodeId = tree.activeNodeId,
  options?: { allowResumeAfterPasses?: boolean }
): BoardPosition {
  assertBoardSize(tree.boardSize);
  const path: BoardNode[] = [];
  const visited = new Set<string>();
  let id: string | null = nodeId;
  while (id !== null) {
    if (visited.has(id)) throw new Error('Cycle in variation tree.');
    visited.add(id);
    const node: BoardNode | undefined = Object.hasOwn(tree.nodes, id) ? tree.nodes[id] : undefined;
    if (!node || node.id !== id) throw new Error(`Missing or invalid node: ${id}`);
    path.unshift(node);
    id = node.parentId;
  }
  if (path[0]?.id !== tree.rootNodeId) throw new Error('Node is not anchored to root.');
  return path.reduce((position, node) => applyNode(position, node, options), createPosition(tree.boardSize));
}

function applyNode(
  position: BoardPosition,
  node: BoardNode,
  options?: { allowResumeAfterPasses?: boolean }
): BoardPosition {
  if (node.move && (node.setup || node.toPlay)) throw new Error('Move and setup cannot share a node.');
  if (node.setup) {
    const board = position.board.map(row => [...row]);
    const seen = new Set<string>();
    for (const prop of ['AB', 'AW', 'AE'] as const) {
      for (const p of node.setup[prop] ?? []) {
        assertPoint(p, position.boardSize);
        const pointId = `${p.x},${p.y}`;
        if (seen.has(pointId)) throw new Error('Duplicate setup point.');
        seen.add(pointId);
        board[p.y][p.x] = prop === 'AE' ? null : prop === 'AB' ? 'B' : 'W';
      }
    }
    position = { ...position, board, previousBoardKey: null, consecutivePasses: 0, finished: false };
  }
  if (node.toPlay) position = { ...position, toPlay: opposite(opposite(node.toPlay)) };
  if (node.move) position = applyMove(position, node.move, options);
  const marked = new Set<string>();
  for (const marker of node.markers) {
    assertPoint(marker, position.boardSize);
    if (!['TR', 'SQ', 'CR', 'LB'].includes(marker.type)
      || (marker.type === 'LB' && (typeof marker.label !== 'string' || !marker.label.length))) {
      throw new Error('Invalid board marker.');
    }
    const pointId = `${marker.x},${marker.y}`;
    if (marked.has(pointId)) throw new Error('Duplicate marker point.');
    marked.add(pointId);
  }
  return position;
}

export function navigateToNode(tree: GameTreeState, nodeId: string): GameTreeState {
  getNodePosition(tree, nodeId);
  return { ...tree, activeNodeId: nodeId };
}

/** Rebuild child links from parent links; useful for merging student overlays. */
export function normalizeTree(
  tree: GameTreeState,
  options?: { allowResumeAfterPasses?: boolean }
): GameTreeState {
  if (Object.keys(tree.nodes).length > 2000) throw new Error('Tree limit is 2000 nodes.');
  const nodes: Record<string, BoardNode> = Object.create(null);
  for (const [id, node] of Object.entries(tree.nodes)) {
    if (id !== node.id) throw new Error(`Invalid node ID: ${id}`);
    nodes[id] = { ...node, children: [] };
  }
  if (!nodes[tree.rootNodeId] || nodes[tree.rootNodeId].parentId !== null) throw new Error('Invalid tree root.');
  for (const node of Object.values(nodes)) {
    if (node.parentId !== null) {
      if (!nodes[node.parentId]) throw new Error(`Missing parent: ${node.parentId}`);
      nodes[node.parentId].children.push(node.id);
    } else if (node.id !== tree.rootNodeId) throw new Error('Node is not anchored to root.');
  }
  // Validate each position once instead of replaying every root-to-leaf path.
  const positions = new Map<string, BoardPosition>();
  const queue = [tree.rootNodeId];
  for (let index = 0; index < queue.length; index++) {
    const node = nodes[queue[index]];
    const parent = node.parentId === null ? createPosition(tree.boardSize) : positions.get(node.parentId)!;
    positions.set(node.id, applyNode(parent, node, options));
    queue.push(...node.children);
  }
  if (positions.size !== Object.keys(nodes).length) throw new Error('Cycle or disconnected nodes in variation tree.');
  if (!positions.has(tree.activeNodeId)) throw new Error('Missing active node.');
  return { ...tree, nodes };
}

export function appendChildNode(
  tree: GameTreeState, parentId: string, content: Pick<BoardNode, 'move' | 'setup' | 'toPlay' | 'comment'> = {},
): GameTreeState {
  const parent = tree.nodes[parentId];
  if (!parent) throw new Error(`Missing parent: ${parentId}`);
  if (content.move) {
    const sibling = Object.values(tree.nodes).find(node => node.parentId === parentId
      && node.move?.type === content.move!.type && node.move.color === content.move!.color
      && (node.move.type === 'pass' || (content.move!.type === 'play'
        && node.move.x === content.move!.x && node.move.y === content.move!.y)));
    if (sibling) return navigateToNode(tree, sibling.id);
  }
  let index = Object.keys(tree.nodes).length;
  while (Object.hasOwn(tree.nodes, `n${index}`)) index++;
  const id = `n${index}`;
  const node: BoardNode = { ...structuredClone(content), id, parentId, children: [], markers: [] };
  const result = { ...tree, activeNodeId: id, nodes: { ...tree.nodes,
    [parentId]: { ...parent, children: [...parent.children, id] }, [id]: node } };
  getNodePosition(result, id);
  return result;
}

function replaceNode(tree: GameTreeState, nodeId: string, node: BoardNode): GameTreeState {
  const result = { ...tree, nodes: { ...tree.nodes, [nodeId]: node } };
  return normalizeTree(result);
}

export function placeSetupStone(tree: GameTreeState, nodeId: string, point: Point, color: StoneColor): GameTreeState {
  opposite(color);
  return editSetup(tree, nodeId, point, color === 'B' ? 'AB' : 'AW');
}

export function removeStone(tree: GameTreeState, nodeId: string, point: Point): GameTreeState {
  return editSetup(tree, nodeId, point, 'AE');
}

function editSetup(tree: GameTreeState, nodeId: string, point: Point, property: 'AB' | 'AW' | 'AE'): GameTreeState {
  assertPoint(point, tree.boardSize);
  const node = tree.nodes[nodeId];
  if (!node) throw new Error(`Missing node: ${nodeId}`);
  if (node.move) throw new Error('Create a separate setup node to edit a move position.');
  const setup: NonNullable<BoardNode['setup']> = {};
  for (const prop of ['AB', 'AW', 'AE'] as const) {
    setup[prop] = (node.setup?.[prop] ?? []).filter(p => p.x !== point.x || p.y !== point.y);
  }
  setup[property]!.push({ ...point });
  return replaceNode(tree, nodeId, { ...node, setup });
}

export function setMarkers(tree: GameTreeState, nodeId: string, markers: BoardMarker[]): GameTreeState {
  const node = tree.nodes[nodeId];
  if (!node) throw new Error(`Missing node: ${nodeId}`);
  return replaceNode(tree, nodeId, { ...node, markers: structuredClone(markers) });
}

export function removeMarker(tree: GameTreeState, nodeId: string, point: Point): GameTreeState {
  const node = tree.nodes[nodeId];
  if (!node) throw new Error(`Missing node: ${nodeId}`);
  return setMarkers(tree, nodeId, node.markers.filter(p => p.x !== point.x || p.y !== point.y));
}

export function setComment(tree: GameTreeState, nodeId: string, comment: string): GameTreeState {
  const node = tree.nodes[nodeId];
  if (!node) throw new Error(`Missing node: ${nodeId}`);
  return replaceNode(tree, nodeId, { ...node, comment });
}
