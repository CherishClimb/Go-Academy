import {
  assertBoardSize, assertPoint, createRoot, normalizeTree,
  type BoardNode, type BoardSize, type GameMove, type GameTreeState, type Point,
} from './goEngine.ts';

export interface SgfMetadata {
  boardSize: BoardSize;
  handicap: number;
  komi: number;
  ruleset?: 'chinese' | 'japanese';
  blackName: string;
  whiteName: string;
  result: string;
}
export interface ParsedSgf { tree: GameTreeState; metadata: SgfMetadata }

const escape = (text: string) => text.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
const simpleText = (text: string) => text.replace(/\s/g, ' ');
const property = (name: string, value: string) => `${name}[${escape(value)}]`;
const pointText = (p: Point) => String.fromCharCode(97 + p.x, 97 + p.y);

export function exportTreeToSgf(
  tree: GameTreeState,
  info: Partial<SgfMetadata> = {},
  options?: { allowResumeAfterPasses?: boolean }
): string {
  const normalized = normalizeTree(tree, options);
  const metadata = { boardSize: tree.boardSize, handicap: tree.handicap,
    komi: tree.handicap >= 2 ? 0.5 : 6.5, blackName: '', whiteName: '', result: '', ...info };
  if (metadata.boardSize !== tree.boardSize || metadata.handicap !== tree.handicap) {
    throw new Error('SGF metadata must match tree board size and handicap.');
  }
  if (!Number.isFinite(metadata.komi)) throw new Error('Invalid komi.');
  // Validate supported handicap count without replacing explicitly placed stones.
  createRoot(tree.boardSize, tree.handicap);
  if (tree.handicap >= 2 && tree.nodes[tree.rootNodeId].setup?.AB?.length !== tree.handicap) {
    throw new Error('Handicap must match root AB stone count; use handicap 0 for a free setup.');
  }
  const header = `FF[4]GM[1]CA[UTF-8]SZ[${tree.boardSize}]`
    + (tree.handicap >= 2 ? `HA[${tree.handicap}]` : '')
    + (metadata.ruleset ? `RU[${metadata.ruleset === 'japanese' ? 'Japanese' : 'Chinese'}]` : '')
    + `KM[${metadata.komi}]`
    + property('PB', simpleText(metadata.blackName)) + property('PW', simpleText(metadata.whiteName))
    + (metadata.result ? property('RE', simpleText(metadata.result)) : '');
  const emitNode = (node: BoardNode): string => {
    let text = ';' + (node.id === tree.rootNodeId ? header : '');
    for (const prop of ['AB', 'AW', 'AE'] as const) {
      const points = node.setup?.[prop] ?? [];
      if (points.length) text += prop + points.map(p => `[${pointText(p)}]`).join('');
    }
    if (node.toPlay) text += `PL[${node.toPlay}]`;
    if (node.move) text += `${node.move.color}[${node.move.type === 'pass' ? '' : pointText(node.move)}]`;
    for (const type of ['TR', 'SQ', 'CR', 'LB'] as const) {
      const markers = node.markers.filter(marker => marker.type === type);
      if (markers.length) text += type + markers.map(marker => {
        const label = type === 'LB' ? ':' + escape(simpleText(marker.label!)).replace(/:/g, '\\:') : '';
        return `[${pointText(marker)}${label}]`;
      }).join('');
    }
    if (node.comment !== undefined) text += property('C', node.comment);
    for (const [name, values] of Object.entries(node.sgfProperties ?? {})) {
      if (!/^[A-Z]+$/.test(name) || MANAGED.has(name)) throw new Error(`Invalid extra SGF property: ${name}`);
      if (!values.length) throw new Error(`Missing SGF property value: ${name}`);
      text += name + values.map(value => `[${escape(value)}]`).join('');
    }
    return text;
  };
  function branch(startId: string, depth: number): string {
    if (depth > 128) throw new Error('SGF variation nesting limit is 128.');
    let text = '(';
    let node = normalized.nodes[startId];
    while (true) {
      text += emitNode(node);
      if (node.children.length === 1) node = normalized.nodes[node.children[0]];
      else {
        for (const child of node.children) text += branch(child, depth + 1);
        break;
      }
    }
    return text + ')';
  }
  return branch(tree.rootNodeId, 0);
}

export function exportGameToSgf(game: {
  boardSize: BoardSize; handicap: number; komi: number; ruleset?: 'chinese' | 'japanese';
  moves: readonly GameMove[]; blackName: string; whiteName: string | null; result: string | null;
}): string {
  const tree = createRoot(game.boardSize, game.handicap);
  for (const [index, move] of game.moves.entries()) {
    const id = `move${index}`;
    tree.nodes[tree.activeNodeId].children.push(id);
    tree.nodes[id] = { id, parentId: tree.activeNodeId, children: [], markers: [], move };
    tree.activeNodeId = id;
  }
  return exportTreeToSgf(
    tree,
    {
      komi: game.komi,
      ...(game.ruleset ? { ruleset: game.ruleset } : {}),
      blackName: game.blackName,
      whiteName: game.whiteName ?? '',
      result: game.result ?? '',
    },
    { allowResumeAfterPasses: true }
  );
}

const MANAGED = new Set(['FF', 'GM', 'CA', 'SZ', 'HA', 'KM', 'PB', 'PW', 'RE',
  'AB', 'AW', 'AE', 'PL', 'B', 'W', 'TR', 'SQ', 'CR', 'LB', 'C']);

/** One FF4 Go game per import. Unknown properties are preserved on nodes. */
export function parseSgf(sgf: string): ParsedSgf {
  if (sgf.length > 750_000) throw new Error('SGF exceeds the 750000 character import limit.');
  let offset = 0;
  const fail = (message: string): never => { throw new Error(`SGF at offset ${offset}: ${message}`); };
  const skip = () => { while (/\s/.test(sgf[offset] ?? '') && offset < sgf.length) offset++; };
  function value(): string {
    if (sgf[offset++] !== '[') fail('expected [');
    let text = '';
    while (offset < sgf.length) {
      let char = sgf[offset++];
      if (char === ']') return text;
      if (char === '\\') {
        if (offset >= sgf.length) fail('unfinished escape');
        char = sgf[offset++];
        if (char === '\r' || char === '\n') {
          if ((char === '\r' && sgf[offset] === '\n') || (char === '\n' && sgf[offset] === '\r')) offset++;
          continue;
        }
      }
      if (char === '\r' || char === '\n') {
        if ((char === '\r' && sgf[offset] === '\n') || (char === '\n' && sgf[offset] === '\r')) offset++;
        text += '\n';
      } else text += /\s/.test(char) ? ' ' : char;
    }
    return fail('unterminated property value');
  }
  type RawNode = { parentId: string | null; props: Record<string, string[]> };
  const raw: RawNode[] = [];
  function branch(parentId: string | null, depth: number): void {
    if (depth > 128) fail('variation nesting limit is 128');
    skip();
    if (sgf[offset++] !== '(') fail('expected (');
    skip();
    if (sgf[offset] !== ';') fail('empty game tree');
    let current = parentId;
    while (sgf[offset] === ';') {
      offset++;
      const props: Record<string, string[]> = Object.create(null);
      skip();
      while (/[A-Z]/.test(sgf[offset] ?? '') && offset < sgf.length) {
        const start = offset;
        while (/[A-Z]/.test(sgf[offset] ?? '') && offset < sgf.length) offset++;
        const name = sgf.slice(start, offset);
        if (Object.hasOwn(props, name)) fail(`duplicate property ${name}`);
        skip();
        const values: string[] = [];
        while (sgf[offset] === '[') { values.push(value()); skip(); }
        if (!values.length) fail(`missing value for ${name}`);
        props[name] = values;
      }
      raw.push({ parentId: current, props });
      if (raw.length > 2000) fail('node limit is 2000');
      current = `sgf${raw.length - 1}`;
      skip();
    }
    while (sgf[offset] === '(') { branch(current, depth + 1); skip(); }
    if (sgf[offset++] !== ')') fail('expected )');
  }
  branch(null, 0);
  skip();
  if (offset !== sgf.length) fail('trailing content or multiple games are not supported');
  const rootProps = raw[0].props;
  function single(props: Record<string, string[]>, name: string, fallback?: string): string {
    const values = props[name];
    if (!values) return fallback ?? '';
    if (values.length !== 1) return fail(`${name} requires exactly one value`);
    return values[0];
  }
  if (single(rootProps, 'FF', '4') !== '4' || single(rootProps, 'GM', '1') !== '1') fail('only FF[4] GM[1] is supported');
  if (!['UTF-8', 'UTF8'].includes(single(rootProps, 'CA', 'UTF-8').toUpperCase())) fail('only decoded UTF-8 SGF is supported');
  const sizeText = single(rootProps, 'SZ', '19');
  if (!/^(9|13|19)$/.test(sizeText)) fail('SZ must be 9, 13 or 19');
  const parsedSize = Number(sizeText);
  assertBoardSize(parsedSize);
  const boardSize: BoardSize = parsedSize;
  const handicapText = single(rootProps, 'HA', '0');
  if (!/^\d+$/.test(handicapText)) fail('invalid handicap');
  const handicap = Number(handicapText);
  createRoot(boardSize, handicap);
  const komiText = single(rootProps, 'KM', handicap >= 2 ? '0.5' : '6.5');
  if (!/^[+-]?\d+(\.\d+)?$/.test(komiText) || !Number.isFinite(Number(komiText))) fail('invalid komi');
  function point(text: string): Point {
    if (!/^[a-s]{2}$/.test(text)) return fail(`invalid point ${text}`);
    const p = { x: text.charCodeAt(0) - 97, y: text.charCodeAt(1) - 97 };
    assertPoint(p, boardSize);
    return p;
  }
  function points(values: string[]): Point[] {
    return values.flatMap(text => {
      if (!text.includes(':')) return [point(text)];
      const range = text.split(':');
      if (range.length !== 2) return fail('invalid point range');
      const a = point(range[0]); const b = point(range[1]);
      if (a.x > b.x || a.y > b.y) return fail('reversed point range');
      const list: Point[] = [];
      for (let y = a.y; y <= b.y; y++) for (let x = a.x; x <= b.x; x++) list.push({ x, y });
      return list;
    });
  }
  const nodes: Record<string, BoardNode> = Object.create(null);
  raw.forEach(({ parentId, props }, index) => {
    const id = `sgf${index}`;
    const node: BoardNode = { id, parentId, children: [], markers: [] };
    if (index > 0 && ['FF', 'GM', 'CA', 'SZ', 'HA', 'KM', 'PB', 'PW', 'RE'].some(p => props[p])) {
      fail('root/game metadata is supported only at the root');
    }
    if (props.B && props.W) fail('B and W cannot share a node');
    for (const color of ['B', 'W'] as const) {
      if (props[color]) {
        const text = single(props, color);
        node.move = text === '' || text === 'tt' ? { type: 'pass', color }
          : { type: 'play', color, ...point(text) };
      }
    }
    if (['AB', 'AW', 'AE'].some(p => props[p])) {
      node.setup = {};
      const occupied = new Set<string>();
      for (const prop of ['AB', 'AW', 'AE'] as const) if (props[prop]) {
        node.setup[prop] = points(props[prop]);
        for (const p of node.setup[prop]!) {
          const key = `${p.x},${p.y}`;
          if (occupied.has(key)) fail('duplicate setup point');
          occupied.add(key);
        }
      }
    }
    if (props.PL) {
      const player = single(props, 'PL');
      if (player !== 'B' && player !== 'W') fail('invalid PL');
      node.toPlay = player as 'B' | 'W';
    }
    if (node.move && (node.setup || props.PL)) fail('move and setup properties cannot share a node');
    if (index === 0 && !node.move && !node.toPlay) node.toPlay = handicap >= 2 ? 'W' : 'B';
    for (const type of ['TR', 'SQ', 'CR'] as const) {
      if (props[type]) node.markers.push(...points(props[type]).map(p => ({ ...p, type })));
    }
    for (const text of props.LB ?? []) {
      if (text[2] !== ':' || text.length < 4) fail('invalid LB label');
      node.markers.push({ ...point(text.slice(0, 2)), type: 'LB', label: simpleText(text.slice(3)) });
    }
    if (new Set(node.markers.map(marker => `${marker.x},${marker.y}`)).size !== node.markers.length) {
      fail('duplicate marker point');
    }
    if (props.C) node.comment = single(props, 'C');
    const extras = Object.fromEntries(Object.entries(props).filter(([name]) => !MANAGED.has(name)));
    if (Object.keys(extras).length) node.sgfProperties = extras;
    nodes[id] = node;
    if (parentId) nodes[parentId].children.push(id);
  });
  if (handicap >= 2 && nodes.sgf0.setup?.AB?.length !== handicap) fail('HA must match root AB stone count');
  const tree: GameTreeState = { boardSize, handicap, rootNodeId: 'sgf0', activeNodeId: 'sgf0', nodes };
  return { tree, metadata: { boardSize, handicap, komi: Number(komiText),
    blackName: simpleText(single(rootProps, 'PB')), whiteName: simpleText(single(rootProps, 'PW')),
    result: simpleText(single(rootProps, 'RE')) } };
}
