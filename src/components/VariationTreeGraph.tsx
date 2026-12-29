import { useMemo } from 'react';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  getAnnotationLabel,
  getMoveAnnotationDef,
  NEGATIVE_ANNOTATIONS,
  POSITIVE_ANNOTATIONS,
} from '../lib/moveAnnotations';
import {
  moveToGtp,
  nodeToGameMove,
  resolveTreePath,
} from '../lib/variationTree';
import type {
  MoveAnnotationTag,
  VariationMoveNode,
  VariationOutcome,
} from '../types/puzzle';

const BRANCH_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

interface LaidOutNode {
  key: string;
  path: number[];
  col: number;
  row: number;
  isRoot: boolean;
  node: VariationMoveNode | null;
  gtp: string;
  outcome?: VariationOutcome;
}

interface LaidOutEdge {
  key: string;
  fromCol: number;
  fromRow: number;
  toCol: number;
  toRow: number;
  toPathKey: string;
  outcome?: VariationOutcome;
}

function pathKey(path: readonly number[]): string {
  return path.length === 0 ? 'root' : path.join('-');
}

function layoutHorizontalTree(
  roots: readonly VariationMoveNode[],
  boardSize: number
): {
  nodes: LaidOutNode[];
  edges: LaidOutEdge[];
  maxCol: number;
  maxRow: number;
} {
  const nodes: LaidOutNode[] = [
    {
      key: 'root',
      path: [],
      col: 0,
      row: 0,
      isRoot: true,
      node: null,
      gtp: '',
    },
  ];
  const edges: LaidOutEdge[] = [];

  // Track highest occupied row per depth column so sibling branches pack compactly without overlap
  let globalMaxRow = 0;
  let maxCol = 0;

  const visit = (
    children: readonly VariationMoveNode[],
    parentPath: number[],
    parentCol: number,
    parentRow: number
  ) => {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      const childCol = parentCol + 1;
      const childRow = i === 0 ? parentRow : (globalMaxRow += 1);
      if (childCol > maxCol) maxCol = childCol;
      if (childRow > globalMaxRow) globalMaxRow = childRow;

      const childPath = [...parentPath, i];
      const cKey = pathKey(childPath);
      const gtp = moveToGtp(nodeToGameMove(child), boardSize);

      nodes.push({
        key: cKey,
        path: childPath,
        col: childCol,
        row: childRow,
        isRoot: false,
        node: child,
        gtp,
        outcome: child.outcome,
      });
      edges.push({
        key: `${pathKey(parentPath)}->${cKey}`,
        fromCol: parentCol,
        fromRow: parentRow,
        toCol: childCol,
        toRow: childRow,
        toPathKey: cKey,
        outcome: child.outcome,
      });

      if (child.children.length > 0) {
        visit(child.children, childPath, childCol, childRow);
      }
    }
  };

  visit(roots, [], 0, 0);
  return { nodes, edges, maxCol, maxRow: globalMaxRow };
}

interface VariationTreeGraphProps {
  roots: readonly VariationMoveNode[];
  boardSize: number;
  activePath: readonly number[];
  onSelectPath: (path: number[]) => void;
  /** Optional: enables MultiGo-style grouped annotation palette right on the tree (auto right/wrong!). */
  onAnnotatePath?: (path: number[], annotation: MoveAnnotationTag | undefined) => void;
  /** Optional: enables inline comment editing for the selected tree node. */
  onUpdateComment?: (path: number[], comment: string) => void;
  /** Optional: enables deleting the selected branch directly from the tree. */
  onDeletePath?: (path: number[]) => void;
  compact?: boolean;
}

export function VariationTreeGraph({
  roots,
  boardSize,
  activePath,
  onSelectPath,
  onAnnotatePath,
  onUpdateComment,
  onDeletePath,
  compact = false,
}: VariationTreeGraphProps) {
  const { t, locale } = useI18n();

  const { nodes, edges, maxCol, maxRow } = useMemo(
    () => layoutHorizontalTree(roots, boardSize),
    [roots, boardSize]
  );

  const activeKey = pathKey(activePath);
  const activePrefixKeys = useMemo(() => {
    const set = new Set<string>(['root']);
    for (let i = 1; i <= activePath.length; i += 1) {
      set.add(pathKey(activePath.slice(0, i)));
    }
    return set;
  }, [activePath]);

  const resolved = useMemo(
    () => resolveTreePath(roots, activePath),
    [roots, activePath]
  );

  const colStep = compact ? 32 : 36;
  const rowStep = compact ? 28 : 32;
  const padX = 22;
  const padY = 20;
  const radius = compact ? 10 : 11;

  const svgWidth = Math.max(220, padX * 2 + maxCol * colStep + 12);
  const svgHeight = Math.max(56, padY * 2 + maxRow * rowStep + 8);

  const cx = (col: number) => padX + col * colStep;
  const cy = (row: number) => padY + row * rowStep;

  const edgeColor = (outcome?: VariationOutcome) => {
    if (outcome === 'right') return '#10b981';
    if (outcome === 'wrong') return '#f43f5e';
    return '#a8a29e';
  };

  const activeNode = resolved.node;
  const activeGtp = activeNode
    ? moveToGtp(nodeToGameMove(activeNode), boardSize)
    : null;

  return (
    <div className="flex flex-col rounded-xl border border-stone-200 bg-white shadow-xs">
      {/* Header + Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 px-3 py-2">
        <span className="text-xs font-bold text-stone-900">
          {fmt(t.author.tagging.studio.treeHeading, {
            count: Math.max(0, nodes.length - 1),
          })}
        </span>
        <div className="flex items-center gap-2.5 text-[10px] font-semibold text-stone-500">
          <span className="flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
            {t.author.tagging.studio.treeOutcomeRight}
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full bg-rose-500" />
            {t.author.tagging.studio.treeOutcomeWrong}
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full border-2 border-amber-500 bg-white" />
            {activePath.length === 0
              ? t.author.tagging.studio.variationInitial
              : `#${activePath.length}`}
          </span>
        </div>
      </div>

      {/* Horizontal Scrollable Move Tree SVG (1A + 2A) */}
      <div
        className={`overflow-auto bg-stone-50/60 p-1 ${
          compact ? 'max-h-[200px]' : 'max-h-[360px]'
        }`}
      >
        {roots.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-400">
            {t.author.tagging.studio.treeEmptyHint}
          </p>
        ) : (
          <svg
            width={svgWidth}
            height={svgHeight}
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className="block select-none"
            role="img"
            aria-label="Go variation move tree"
          >
            {/* Branch Edges */}
            {edges.map((edge) => {
              const x1 = cx(edge.fromCol);
              const y1 = cy(edge.fromRow);
              const x2 = cx(edge.toCol);
              const y2 = cy(edge.toRow);
              const isOnActivePath = activePrefixKeys.has(edge.toPathKey);
              const d =
                y1 === y2
                  ? `M ${x1} ${y1} L ${x2} ${y2}`
                  : `M ${x1} ${y1} L ${x1 + Math.round(colStep * 0.42)} ${y2} L ${x2} ${y2}`;
              return (
                <path
                  key={edge.key}
                  d={d}
                  fill="none"
                  stroke={edgeColor(edge.outcome)}
                  strokeWidth={isOnActivePath ? 2.6 : 1.5}
                  strokeOpacity={isOnActivePath ? 1 : 0.65}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              );
            })}

            {/* Move Nodes (2A: Black/White stones with move number 1, 2, 3...) */}
            {nodes.map((item) => {
              const x = cx(item.col);
              const y = cy(item.row);
              const isActive = item.key === activeKey;
              const isBlack = item.node?.color === 'B';
              const hasComment = Boolean(item.node?.comment);
              const tooltip = item.isRoot
                ? t.author.tagging.studio.variationInitial
                : [
                    `#${item.col}`,
                    `${item.node?.color ?? ''} ${item.gtp}`,
                    item.node?.blackWinrate !== undefined
                      ? `B ${item.node.blackWinrate.toFixed(1)}%`
                      : null,
                    item.node?.comment ?? null,
                  ]
                    .filter(Boolean)
                    .join(' · ');

              return (
                <g
                  key={item.key}
                  onClick={() => onSelectPath(item.path)}
                  className="cursor-pointer"
                >
                  <title>{tooltip}</title>

                  {/* Active selection outer halo */}
                  {isActive && (
                    <circle
                      cx={x}
                      cy={y}
                      r={radius + 3.5}
                      fill="rgba(245, 158, 11, 0.22)"
                      stroke="#d97706"
                      strokeWidth={2.2}
                    />
                  )}

                  {/* Subtle outcome ring */}
                  {!item.isRoot && !isActive && item.outcome && item.outcome !== 'unknown' && (
                    <circle
                      cx={x}
                      cy={y}
                      r={radius + 1.8}
                      fill="none"
                      stroke={edgeColor(item.outcome)}
                      strokeWidth={1.3}
                      strokeOpacity={0.75}
                    />
                  )}

                  {/* Stone circle */}
                  {item.isRoot ? (
                    <circle
                      cx={x}
                      cy={y}
                      r={radius - 1}
                      fill="#f5f5f4"
                      stroke="#78716c"
                      strokeWidth={1.5}
                    />
                  ) : (
                    <circle
                      cx={x}
                      cy={y}
                      r={radius}
                      fill={isBlack ? '#1c1917' : '#ffffff'}
                      stroke={isBlack ? '#09090b' : '#78716c'}
                      strokeWidth={1.2}
                    />
                  )}

                  {/* Move number inside stone */}
                  <text
                    x={x}
                    y={y + 3.5}
                    textAnchor="middle"
                    fontSize={item.col >= 10 ? 9 : 10}
                    fontWeight={700}
                    fill={item.isRoot ? '#57534e' : isBlack ? '#fafaf9' : '#1c1917'}
                    pointerEvents="none"
                  >
                    {item.col}
                  </text>

                  {/* Tiny comment indicator pip */}
                  {hasComment && (
                    <circle
                      cx={x + radius - 1.5}
                      cy={y - radius + 1.5}
                      r={2.8}
                      fill="#f59e0b"
                      stroke="#ffffff"
                      strokeWidth={0.9}
                    />
                  )}

                  {/* Semantic annotation mini-badge (★, ✓, 👍, ✕, 👎, ?!) */}
                  {!item.isRoot && item.node?.annotation && (() => {
                    const def = getMoveAnnotationDef(item.node.annotation);
                    if (!def) return null;
                    return (
                      <text
                        x={x + radius + 1}
                        y={y + radius + 1}
                        textAnchor="middle"
                        fontSize={8.5}
                        fontWeight={800}
                        fill={def.group === 'right' ? '#047857' : '#be123c'}
                        pointerEvents="none"
                      >
                        {def.symbol}
                      </text>
                    );
                  })()}
                </g>
              );
            })}
          </svg>
        )}
      </div>

      {/* Selected Node Details + Quick A/B/C Branch Switcher */}
      <div className="space-y-1.5 border-t border-stone-100 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5">
            {activeNode ? (
              <>
                <span
                  className={`inline-block h-3 w-3 rounded-full border ${
                    activeNode.color === 'B'
                      ? 'border-stone-900 bg-stone-900'
                      : 'border-stone-400 bg-white'
                  }`}
                />
                <span className="font-mono font-bold text-stone-900">
                  #{activePath.length} · {activeGtp}
                </span>
                {activeNode.annotation && (() => {
                  const def = getMoveAnnotationDef(activeNode.annotation);
                  if (!def) return null;
                  return (
                    <span
                      className={`rounded px-1.5 py-0.25 text-[10px] font-extrabold ${
                        def.group === 'right'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-rose-600 text-white'
                      }`}
                    >
                      {def.symbol} {getAnnotationLabel(def, locale)}
                    </span>
                  );
                })()}
                {activeNode.outcome && (
                  <span
                    className={`rounded px-1.5 py-0.25 text-[10px] font-bold ${
                      activeNode.outcome === 'right'
                        ? 'bg-emerald-100 text-emerald-800'
                        : activeNode.outcome === 'wrong'
                          ? 'bg-rose-100 text-rose-800'
                          : 'bg-stone-100 text-stone-700'
                    }`}
                  >
                    {activeNode.outcome === 'right'
                      ? t.author.tagging.studio.treeOutcomeRight
                      : activeNode.outcome === 'wrong'
                        ? t.author.tagging.studio.treeOutcomeWrong
                        : t.author.tagging.studio.treeOutcomeUnknown}
                  </span>
                )}
                {onDeletePath && activePath.length > 0 && (
                  <button
                    type="button"
                    title="删除此分支 / Delete Branch"
                    onClick={() => onDeletePath([...activePath])}
                    className="cursor-pointer rounded border border-rose-200 bg-rose-50 px-1.5 py-0.25 text-[10px] font-bold text-rose-700 hover:bg-rose-100"
                  >
                    🗑
                  </button>
                )}
              </>
            ) : (
              <span className="font-semibold text-stone-700">
                {t.author.tagging.studio.variationInitial}
              </span>
            )}
          </div>

          {activeNode?.blackWinrate !== undefined && (
            <span className="font-mono text-[11px] text-stone-600">
              {fmt(t.author.tagging.studio.winrateBlack, {
                pct: activeNode.blackWinrate.toFixed(1),
              })}
              {activeNode.blackScoreLead !== undefined && (
                <>
                  {' · '}
                  {activeNode.blackScoreLead >= 0
                    ? fmt(t.author.tagging.studio.scoreBlackLead, {
                        pts: activeNode.blackScoreLead.toFixed(1),
                      })
                    : fmt(t.author.tagging.studio.scoreWhiteLead, {
                        pts: Math.abs(activeNode.blackScoreLead).toFixed(1),
                      })}
                </>
              )}
            </span>
          )}
        </div>

        {/* Next branch A / B / C buttons (matching board markers!) */}
        {resolved.children.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {resolved.children.map((child, idx) => {
              const letter = BRANCH_LETTERS[idx] ?? String(idx + 1);
              const gtp = moveToGtp(nodeToGameMove(child), boardSize);
              const style =
                child.outcome === 'right'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                  : child.outcome === 'wrong'
                    ? 'border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100'
                    : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100';
              return (
                <button
                  key={`${activeKey}-c-${idx}`}
                  type="button"
                  onClick={() => onSelectPath([...activePath, idx])}
                  className={`cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold transition ${style}`}
                >
                  {letter}: {gtp}
                </button>
              );
            })}
          </div>
        )}

        {/* MultiGo Grouped Move Annotations Palette (Auto-maps to Right ✓ vs Wrong ✕!) */}
        {onAnnotatePath && activeNode && activePath.length > 0 && (
          <div className="space-y-1.5 rounded-lg border border-stone-200 bg-stone-50/80 p-2">
            {/* Positive / Correct Group */}
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] font-extrabold text-emerald-800">
                {locale === 'zh'
                  ? '✓ 正解组:'
                  : locale === 'de'
                    ? '✓ Richtig:'
                    : '✓ Correct:'}
              </span>
              {POSITIVE_ANNOTATIONS.map((def) => {
                const isSelected = activeNode.annotation === def.id;
                return (
                  <button
                    key={def.id}
                    type="button"
                    onClick={() =>
                      onAnnotatePath(
                        [...activePath],
                        isSelected ? undefined : def.id
                      )
                    }
                    className={`cursor-pointer rounded-md px-1.5 py-0.5 text-[10px] font-bold transition ${
                      isSelected
                        ? 'bg-emerald-600 text-white shadow-2xs'
                        : 'border border-emerald-200 bg-white text-emerald-900 hover:bg-emerald-50'
                    }`}
                  >
                    {def.symbol} {getAnnotationLabel(def, locale)}
                  </button>
                );
              })}
            </div>
            {/* Negative / Wrong Group */}
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] font-extrabold text-rose-800">
                {locale === 'zh'
                  ? '✕ 错解组:'
                  : locale === 'de'
                    ? '✕ Falsch:'
                    : '✕ Wrong:'}
              </span>
              {NEGATIVE_ANNOTATIONS.map((def) => {
                const isSelected = activeNode.annotation === def.id;
                return (
                  <button
                    key={def.id}
                    type="button"
                    onClick={() =>
                      onAnnotatePath(
                        [...activePath],
                        isSelected ? undefined : def.id
                      )
                    }
                    className={`cursor-pointer rounded-md px-1.5 py-0.5 text-[10px] font-bold transition ${
                      isSelected
                        ? 'bg-rose-600 text-white shadow-2xs'
                        : 'border border-rose-200 bg-white text-rose-900 hover:bg-rose-50'
                    }`}
                  >
                    {def.symbol} {getAnnotationLabel(def, locale)}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Inline editable node comment (in Author Studio) OR read-only comment display */}
        {onUpdateComment && activeNode && activePath.length > 0 ? (
          <input
            type="text"
            value={activeNode.comment ?? ''}
            onChange={(e) => onUpdateComment([...activePath], e.target.value)}
            placeholder={t.author.tagging.studio.treeNotePlaceholder}
            className="w-full rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-[11px] text-stone-800 outline-none focus:border-amber-500"
          />
        ) : (
          activeNode?.comment && (
            <p className="rounded-lg bg-stone-50 px-2.5 py-1.5 text-[11px] text-stone-700">
              {activeNode.comment}
            </p>
          )
        )}
      </div>
    </div>
  );
}
