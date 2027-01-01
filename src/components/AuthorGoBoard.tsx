import { memo, useEffect, useId, useMemo, useState, type MouseEvent } from 'react';
import type { StoneColor } from '../types/curriculum';
import type { FocusBox } from '../types/puzzle';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export type BoardTool = 'B' | 'W' | 'erase' | 'right' | 'wrong' | 'play' | 'box';

export interface BoardStone {
  x: number;
  y: number;
  color: StoneColor;
}

export interface BoardPoint {
  x: number;
  y: number;
}

export interface BoardBranchMarker {
  x: number;
  y: number;
  label: string;
  outcome?: 'right' | 'wrong' | 'unknown';
}

export type BoardAnnotationKind =
  | 'triangle'
  | 'square'
  | 'circle'
  | 'cross'
  | 'label';

export interface BoardAnnotation {
  x: number;
  y: number;
  kind: BoardAnnotationKind;
  text?: string;
}

export interface BoardMoveNumber {
  x: number;
  y: number;
  num: number;
}

export interface BoardStudentPick {
  x: number;
  y: number;
  count: number;
  names: string[];
  isCorrect: boolean | null;
}

export interface ViewportBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export function computeCropBounds(
  boardSize: number,
  points: readonly BoardPoint[],
  padding = 2
): ViewportBounds {
  if (boardSize <= 9 || points.length === 0) {
    return { minX: 0, maxX: boardSize - 1, minY: 0, maxY: boardSize - 1 };
  }

  let minX = boardSize - 1;
  let maxX = 0;
  let minY = boardSize - 1;
  let maxY = 0;

  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  minX = Math.max(0, minX - padding);
  maxX = Math.min(boardSize - 1, maxX + padding);
  minY = Math.max(0, minY - padding);
  maxY = Math.min(boardSize - 1, maxY + padding);

  if (minX <= 2) minX = 0;
  if (maxX >= boardSize - 3) maxX = boardSize - 1;
  if (minY <= 2) minY = 0;
  if (maxY >= boardSize - 3) maxY = boardSize - 1;

  const minSpan = Math.min(boardSize - 1, 7);
  while (maxX - minX < minSpan) {
    if (minX > 0) minX -= 1;
    else if (maxX < boardSize - 1) maxX += 1;
    else break;
  }
  while (maxY - minY < minSpan) {
    if (minY > 0) minY -= 1;
    else if (maxY < boardSize - 1) maxY += 1;
    else break;
  }

  return { minX, maxX, minY, maxY };
}

export function toGtpCoord(x: number, y: number, boardSize: number): string {
  const col = GTP_COLS[x] ?? '?';
  const row = boardSize - y;
  return `${col}${row}`;
}

function getStarPoints(size: number): Set<string> {
  const pts = new Set<string>();
  if (size === 9) {
    for (const [x, y] of [
      [2, 2],
      [6, 2],
      [4, 4],
      [2, 6],
      [6, 6],
    ]) {
      pts.add(`${x},${y}`);
    }
  } else if (size === 13) {
    for (const [x, y] of [
      [3, 3],
      [9, 3],
      [6, 6],
      [3, 9],
      [9, 9],
    ]) {
      pts.add(`${x},${y}`);
    }
  } else if (size === 19) {
    for (const x of [3, 9, 15]) {
      for (const y of [3, 9, 15]) {
        pts.add(`${x},${y}`);
      }
    }
  }
  return pts;
}

interface AuthorGoBoardProps {
  boardSize: number;
  stones: readonly BoardStone[];
  rightMoves?: readonly BoardPoint[];
  wrongMoves?: readonly BoardPoint[];
  /** Next-move branch letters (A, B, C...) rendered on empty intersections. */
  branchMarkers?: readonly BoardBranchMarker[];
  /** Synced teacher demonstration markers (△, □, ○, ✕, A/B/C, 1/2/3) rendered on stones or empty points. */
  annotations?: readonly BoardAnnotation[];
  /** Optional move numbers rendered centered on stones (e.g. 1, 2, 3... or SGF move #). */
  moveNumbers?: readonly BoardMoveNumber[];
  /** Classic single last-move indicator (hollow circle on the latest stone played). */
  lastMove?: BoardPoint | null;
  cropBounds?: ViewportBounds | null;
  /** Optional teacher-selected local AI search box rendered as a dashed overlay. */
  focusBox?: FocusBox | null;
  /** First corner clicked while selecting a focusBox (renders live hover preview). */
  focusAnchor?: BoardPoint | null;
  /** Optional per-intersection territory owner overlay ('B' | 'W' | null) for scoring / estimate. */
  territoryMap?: readonly (readonly (StoneColor | null)[])[] | null;
  /** Optional continuous ownership heatmap [-1, +1] (+1 = Black, -1 = White) for pro/teacher thickness study. */
  ownershipMap?: readonly (readonly number[])[] | null;
  /** Optional subtle sky-blue ring marking Pass-1 Top-1 recommendation on any move. */
  bestHintPoint?: BoardPoint | null;
  /** Optional dead stone keys ("x,y") dimmed with an × marker during scoring. */
  deadStones?: readonly string[];
  /** Optional live classroom student pick badges rendered on empty intersections. */
  studentPicks?: readonly BoardStudentPick[];
  /** Whether to show student initial/name on single-student pick bubbles (default true). */
  showPickNames?: boolean;
  interactive?: boolean;
  /** Optional anti-misclick mode (default false): 1st click previews a ghost stone, 2nd click confirms placement. */
  confirmBeforePlace?: boolean;
  activeTool?: BoardTool;
  /** Used for hover ghost preview color when activeTool === 'play'. */
  playColor?: StoneColor;
  onPointAction?: (x: number, y: number, button: 'left' | 'right') => void;
  ariaLabel?: string;
}

export const AuthorGoBoard = memo(function AuthorGoBoard({
  boardSize,
  stones,
  rightMoves = [],
  wrongMoves = [],
  branchMarkers = [],
  annotations = [],
  moveNumbers = [],
  lastMove = null,
  cropBounds = null,
  focusBox = null,
  focusAnchor = null,
  territoryMap = null,
  ownershipMap = null,
  bestHintPoint = null,
  deadStones = [],
  studentPicks = [],
  showPickNames = true,
  interactive = false,
  confirmBeforePlace = false,
  activeTool = 'B',
  playColor = 'B',
  onPointAction,
  ariaLabel,
}: AuthorGoBoardProps) {
  const gradId = useId();
  const blackGradId = `${gradId}-b`;
  const whiteGradId = `${gradId}-w`;
  const [hoverPoint, setHoverPoint] = useState<BoardPoint | null>(null);
  const [pendingPoint, setPendingPoint] = useState<BoardPoint | null>(null);

  // Key pending-tap reset to actual board position signature (not array identity) so unrelated game snapshots never wipe a child's first tap (Codex Hot Spot #3).
  const stonesPositionSig = useMemo(
    () =>
      stones
        .map((s) => `${s.x},${s.y},${s.color}`)
        .sort()
        .join(';'),
    [stones]
  );

  useEffect(() => {
    setPendingPoint(null);
  }, [stonesPositionSig, playColor, confirmBeforePlace, interactive]);

  const bounds = useMemo<ViewportBounds>(() => {
    if (!cropBounds) {
      return { minX: 0, maxX: boardSize - 1, minY: 0, maxY: boardSize - 1 };
    }
    return {
      minX: Math.max(0, Math.min(boardSize - 1, cropBounds.minX)),
      maxX: Math.max(0, Math.min(boardSize - 1, cropBounds.maxX)),
      minY: Math.max(0, Math.min(boardSize - 1, cropBounds.minY)),
      maxY: Math.max(0, Math.min(boardSize - 1, cropBounds.maxY)),
    };
  }, [boardSize, cropBounds]);

  const stoneMap = useMemo(() => {
    const map = new Map<string, StoneColor>();
    for (const s of stones) map.set(`${s.x},${s.y}`, s.color);
    return map;
  }, [stones]);

  const rightSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of rightMoves) set.add(`${m.x},${m.y}`);
    return set;
  }, [rightMoves]);

  const wrongSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of wrongMoves) set.add(`${m.x},${m.y}`);
    return set;
  }, [wrongMoves]);

  const branchMarkerMap = useMemo(() => {
    const map = new Map<string, BoardBranchMarker>();
    for (const m of branchMarkers) map.set(`${m.x},${m.y}`, m);
    return map;
  }, [branchMarkers]);

  const annotationMap = useMemo(() => {
    const map = new Map<string, BoardAnnotation>();
    for (const a of annotations) map.set(`${a.x},${a.y}`, a);
    return map;
  }, [annotations]);

  const moveNumberMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of moveNumbers) map.set(`${m.x},${m.y}`, m.num);
    return map;
  }, [moveNumbers]);

  const deadSet = useMemo(() => new Set(deadStones), [deadStones]);

  const studentPickMap = useMemo(() => {
    const map = new Map<string, BoardStudentPick>();
    for (const p of studentPicks) map.set(`${p.x},${p.y}`, p);
    return map;
  }, [studentPicks]);

  const starPoints = useMemo(() => getStarPoints(boardSize), [boardSize]);

  const cols = bounds.maxX - bounds.minX + 1;
  const rows = bounds.maxY - bounds.minY + 1;
  const cell = 30;
  const coordPad = 24;
  const edgePad = 14;
  const width = coordPad + edgePad + (cols - 1) * cell + edgePad;
  const height = coordPad + edgePad + (rows - 1) * cell + edgePad;

  const toSvgX = (x: number) => coordPad + edgePad + (x - bounds.minX) * cell;
  const toSvgY = (y: number) => coordPad + edgePad + (y - bounds.minY) * cell;

  const leftLineEnd =
    bounds.minX === 0 ? toSvgX(0) : toSvgX(bounds.minX) - cell * 0.45;
  const rightLineEnd =
    bounds.maxX === boardSize - 1
      ? toSvgX(bounds.maxX)
      : toSvgX(bounds.maxX) + cell * 0.45;
  const topLineEnd =
    bounds.minY === 0 ? toSvgY(0) : toSvgY(bounds.minY) - cell * 0.45;
  const bottomLineEnd =
    bounds.maxY === boardSize - 1
      ? toSvgY(bounds.maxY)
      : toSvgY(bounds.maxY) + cell * 0.45;

  function handleContextMenu(e: MouseEvent, x: number, y: number) {
    if (!interactive || !onPointAction) return;
    e.preventDefault();
    onPointAction(x, y, 'right');
  }

  const ghostColor: StoneColor | null =
    activeTool === 'B'
      ? 'B'
      : activeTool === 'W'
        ? 'W'
        : activeTool === 'play'
          ? playColor
          : null;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-auto w-full select-none rounded-lg shadow-inner"
      role="img"
      aria-label={ariaLabel ?? `${boardSize}×${boardSize} Go board`}
      onMouseLeave={() => setHoverPoint(null)}
    >
      <defs>
        <radialGradient id={blackGradId} cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#525252" />
          <stop offset="45%" stopColor="#1c1917" />
          <stop offset="100%" stopColor="#09090b" />
        </radialGradient>
        <radialGradient id={whiteGradId} cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="75%" stopColor="#f5f5f4" />
          <stop offset="100%" stopColor="#d6d3d1" />
        </radialGradient>
      </defs>

      <rect x={0} y={0} width={width} height={height} rx={8} fill="#e2be7d" />

      {/* Column coordinates */}
      {Array.from({ length: cols }, (_, idx) => {
        const x = bounds.minX + idx;
        return (
          <text
            key={`col-${x}`}
            x={toSvgX(x)}
            y={15}
            textAnchor="middle"
            fontSize={10}
            fontWeight={600}
            fill="#5c472f"
          >
            {GTP_COLS[x] ?? ''}
          </text>
        );
      })}

      {/* Row coordinates */}
      {Array.from({ length: rows }, (_, idx) => {
        const y = bounds.minY + idx;
        return (
          <text
            key={`row-${y}`}
            x={13}
            y={toSvgY(y) + 3.5}
            textAnchor="middle"
            fontSize={10}
            fontWeight={600}
            fill="#5c472f"
          >
            {boardSize - y}
          </text>
        );
      })}

      {/* Grid lines */}
      <g stroke="#4a3824" strokeWidth={1}>
        {Array.from({ length: rows }, (_, idx) => {
          const y = bounds.minY + idx;
          const sy = toSvgY(y);
          return (
            <line
              key={`h-${y}`}
              x1={leftLineEnd}
              y1={sy}
              x2={rightLineEnd}
              y2={sy}
              strokeWidth={y === 0 || y === boardSize - 1 ? 1.5 : 0.95}
            />
          );
        })}
        {Array.from({ length: cols }, (_, idx) => {
          const x = bounds.minX + idx;
          const sx = toSvgX(x);
          return (
            <line
              key={`v-${x}`}
              x1={sx}
              y1={topLineEnd}
              x2={sx}
              y2={bottomLineEnd}
              strokeWidth={x === 0 || x === boardSize - 1 ? 1.5 : 0.95}
            />
          );
        })}
      </g>

      {/* Star points */}
      {Array.from(starPoints).map((pt) => {
        const [sx, sy] = pt.split(',').map(Number);
        if (
          sx < bounds.minX ||
          sx > bounds.maxX ||
          sy < bounds.minY ||
          sy > bounds.maxY
        ) {
          return null;
        }
        return (
          <circle
            key={pt}
            cx={toSvgX(sx)}
            cy={toSvgY(sy)}
            r={3.2}
            fill="#4a3824"
          />
        );
      })}

      {/* Intersections, stones, last-move circle, and answer hints */}
      {Array.from({ length: rows }, (_, rIdx) => {
        const y = bounds.minY + rIdx;
        return Array.from({ length: cols }, (_, cIdx) => {
          const x = bounds.minX + cIdx;
          const cx = toSvgX(x);
          const cy = toSvgY(y);
          const key = `${x},${y}`;
          const stoneColor = stoneMap.get(key);
          const isDeadStone = Boolean(stoneColor) && deadSet.has(key);
          const territoryOwner = territoryMap?.[y]?.[x] ?? null;
          const ownVal = ownershipMap?.[y]?.[x] ?? null;
          const isBestHint =
            bestHintPoint !== null &&
            bestHintPoint.x === x &&
            bestHintPoint.y === y;
          const isRight = rightSet.has(key);
          const isWrong = wrongSet.has(key);
          const branchMarker = branchMarkerMap.get(key);
          const annotation = annotationMap.get(key);
          const moveNumber = moveNumberMap.get(key);
          const studentPick = studentPickMap.get(key);
          const isLastMove =
            lastMove !== null && lastMove.x === x && lastMove.y === y;
          const isHover =
            interactive &&
            hoverPoint !== null &&
            hoverPoint.x === x &&
            hoverPoint.y === y;

          const isPendingConfirm =
            interactive &&
            confirmBeforePlace &&
            !stoneColor &&
            pendingPoint !== null &&
            pendingPoint.x === x &&
            pendingPoint.y === y;

          const handleLeftClick = () => {
            if (!interactive || !onPointAction) return;
            if (confirmBeforePlace && !stoneColor && activeTool === 'play') {
              if (pendingPoint && pendingPoint.x === x && pendingPoint.y === y) {
                setPendingPoint(null);
                onPointAction(x, y, 'left');
              } else {
                setPendingPoint({ x, y });
              }
              return;
            }
            setPendingPoint(null);
            onPointAction(x, y, 'left');
          };

          return (
            <g
              key={key}
              data-point={key}
              onClick={interactive && onPointAction ? handleLeftClick : undefined}
              onContextMenu={(e) => handleContextMenu(e, x, y)}
              onMouseEnter={
                interactive ? () => setHoverPoint({ x, y }) : undefined
              }
              className={interactive ? 'cursor-pointer' : undefined}
            >
              <rect
                x={cx - cell / 2}
                y={cy - cell / 2}
                width={cell}
                height={cell}
                fill="transparent"
              />

              {/* Two-tap confirmation ghost preview (only when confirmBeforePlace is toggled ON) */}
              {isPendingConfirm && ghostColor && (
                <>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.48}
                    fill="none"
                    stroke="#059669"
                    strokeWidth={2.2}
                    strokeDasharray="4 2"
                  />
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.43}
                    fill={ghostColor === 'B' ? '#1c1917' : '#ffffff'}
                    opacity={0.78}
                    stroke={ghostColor === 'B' ? '#059669' : '#1c1917'}
                    strokeWidth={1.2}
                  />
                </>
              )}

              {/* Hover ghost preview */}
              {isHover && !isPendingConfirm && !stoneColor && ghostColor && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={cell * 0.45}
                  fill={ghostColor === 'B' ? '#1c1917' : '#ffffff'}
                  opacity={0.42}
                  stroke="#1c1917"
                  strokeWidth={0.8}
                />
              )}
              {isHover &&
                !stoneColor &&
                (activeTool === 'right' || activeTool === 'wrong') && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.36}
                    fill={
                      activeTool === 'right'
                        ? 'rgba(5,150,105,0.22)'
                        : 'rgba(225,29,72,0.2)'
                    }
                    stroke={activeTool === 'right' ? '#059669' : '#e11d48'}
                    strokeWidth={1.6}
                    strokeDasharray="3 2"
                  />
                )}

              {/* Placed stone */}
              {stoneColor && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={cell * 0.46}
                  fill={
                    stoneColor === 'B'
                      ? `url(#${blackGradId})`
                      : `url(#${whiteGradId})`
                  }
                  opacity={isDeadStone ? 0.38 : 1}
                  stroke={stoneColor === 'B' ? '#09090b' : '#78716c'}
                  strokeWidth={0.9}
                />
              )}

              {/* Dead stone cross marker */}
              {isDeadStone && (
                <g stroke="#dc2626" strokeWidth={2.2} strokeLinecap="round">
                  <line x1={cx - 5} y1={cy - 5} x2={cx + 5} y2={cy + 5} />
                  <line x1={cx + 5} y1={cy - 5} x2={cx - 5} y2={cy + 5} />
                </g>
              )}

              {/* Territory ownership shading square (scoring / live estimate) */}
              {territoryOwner && (!stoneColor || isDeadStone) && (
                <rect
                  x={cx - 5.5}
                  y={cy - 5.5}
                  width={11}
                  height={11}
                  rx={1.5}
                  fill={territoryOwner === 'B' ? '#1c1917' : '#ffffff'}
                  stroke={territoryOwner === 'B' ? '#09090b' : '#57534e'}
                  strokeWidth={1.1}
                  opacity={0.85}
                />
              )}

              {/* Continuous thickness/territory ownership heatmap (pro/teacher study only!) */}
              {ownVal !== null && Math.abs(ownVal) >= 0.22 && (() => {
                const strength = Math.min(1, Math.abs(ownVal));
                const isBlackOwn = ownVal > 0;
                const stoneContradicts =
                  (stoneColor === 'B' && ownVal <= -0.35) ||
                  (stoneColor === 'W' && ownVal >= 0.35);
                if (!stoneColor) {
                  const box = cell * (0.48 + strength * 0.36);
                  return (
                    <rect
                      x={cx - box / 2}
                      y={cy - box / 2}
                      width={box}
                      height={box}
                      rx={3}
                      fill={isBlackOwn ? '#18181b' : '#ffffff'}
                      stroke={isBlackOwn ? '#09090b' : '#78716c'}
                      strokeWidth={0.7}
                      opacity={0.14 + strength * 0.48}
                      pointerEvents="none"
                    />
                  );
                }
                if (stoneContradicts) {
                  return (
                    <rect
                      x={cx - 5}
                      y={cy - 5}
                      width={10}
                      height={10}
                      rx={1.5}
                      fill={isBlackOwn ? '#18181b' : '#ffffff'}
                      stroke={isBlackOwn ? '#fde047' : '#ef4444'}
                      strokeWidth={1.3}
                      opacity={0.88}
                      pointerEvents="none"
                    />
                  );
                }
                return null;
              })()}

              {/* Subtle sky-blue hint marker for Pass-1 Top-1 on any move (clickable to play branch!) */}
              {isBestHint && !stoneColor && !branchMarker && !isRight && !isWrong && (
                <g pointerEvents="none">
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.4}
                    fill="rgba(14, 165, 233, 0.22)"
                    stroke="#0284c7"
                    strokeWidth={2}
                    strokeDasharray="3 2"
                  />
                  <text
                    x={cx}
                    y={cy + 4}
                    textAnchor="middle"
                    fontSize={11.5}
                    fontWeight={800}
                    fill="#0369a1"
                  >
                    ★
                  </text>
                </g>
              )}

              {/* Classic single last-move indicator (clean hollow circle, suppressed if a branch letter, teacher marker, or move number sits on this stone) */}
              {isLastMove && stoneColor && !branchMarker && !annotation && moveNumber === undefined && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={cell * 0.24}
                  fill="none"
                  stroke={stoneColor === 'B' ? '#f5f5f4' : '#1c1917'}
                  strokeWidth={2}
                />
              )}

              {/* Move numbers on stones (suppressed if an explicit teacher annotation or branch marker sits on this stone) */}
              {stoneColor && moveNumber !== undefined && !annotation && !branchMarker && (() => {
                const text = String(moveNumber);
                const fontSize = text.length >= 3 ? 9.5 : text.length === 2 ? 11 : 12.5;
                const yOffset = text.length >= 3 ? 3.2 : 4;
                const fill = isLastMove
                  ? stoneColor === 'B'
                    ? '#fde047'
                    : '#dc2626'
                  : stoneColor === 'B'
                    ? '#ffffff'
                    : '#1c1917';
                return (
                  <g pointerEvents="none">
                    {isLastMove && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={cell * 0.44}
                        fill="none"
                        stroke={stoneColor === 'B' ? '#fde047' : '#dc2626'}
                        strokeWidth={1.6}
                      />
                    )}
                    <text
                      x={cx}
                      y={cy + yOffset}
                      textAnchor="middle"
                      fontSize={fontSize}
                      fontWeight={800}
                      fill={fill}
                    >
                      {text}
                    </text>
                  </g>
                );
              })()}

              {/* Synced teacher demonstration annotations (△, □, ○, ✕, A/B/C, 1/2/3) */}
              {annotation && (() => {
                const ink =
                  annotation.kind === 'cross'
                    ? stoneColor === 'B'
                      ? '#fca5a5'
                      : '#dc2626'
                    : stoneColor === 'B'
                      ? '#ffffff'
                      : '#1c1917';
                return (
                  <g pointerEvents="none">
                    {!stoneColor && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={cell * 0.36}
                        fill="#e2be7d"
                      />
                    )}
                    {annotation.kind === 'triangle' && (
                      <polygon
                        points={`${cx},${cy - cell * 0.28} ${cx + cell * 0.25},${cy + cell * 0.18} ${cx - cell * 0.25},${cy + cell * 0.18}`}
                        fill="none"
                        stroke={ink}
                        strokeWidth={2.2}
                        strokeLinejoin="round"
                      />
                    )}
                    {annotation.kind === 'square' && (
                      <rect
                        x={cx - cell * 0.22}
                        y={cy - cell * 0.22}
                        width={cell * 0.44}
                        height={cell * 0.44}
                        rx={1.5}
                        fill="none"
                        stroke={ink}
                        strokeWidth={2.2}
                      />
                    )}
                    {annotation.kind === 'circle' && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={cell * 0.25}
                        fill="none"
                        stroke={ink}
                        strokeWidth={2.2}
                      />
                    )}
                    {annotation.kind === 'cross' && (
                      <g stroke={ink} strokeWidth={2.4} strokeLinecap="round">
                        <line
                          x1={cx - cell * 0.21}
                          y1={cy - cell * 0.21}
                          x2={cx + cell * 0.21}
                          y2={cy + cell * 0.21}
                        />
                        <line
                          x1={cx + cell * 0.21}
                          y1={cy - cell * 0.21}
                          x2={cx - cell * 0.21}
                          y2={cy + cell * 0.21}
                        />
                      </g>
                    )}
                    {annotation.kind === 'label' && annotation.text && (
                      <text
                        x={cx}
                        y={cy + 4.5}
                        textAnchor="middle"
                        fontSize={annotation.text.length > 1 ? 11.5 : 13.5}
                        fontWeight={800}
                        fill={ink}
                      >
                        {annotation.text}
                      </text>
                    )}
                  </g>
                );
              })()}

              {/* Right / Wrong candidate move markers (shown at initial position) */}
              {!stoneColor && isRight && (
                <g>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.38}
                    fill="rgba(16, 185, 129, 0.24)"
                    stroke="#059669"
                    strokeWidth={2}
                  />
                  <text
                    x={cx}
                    y={cy + 4}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={800}
                    fill="#065f46"
                  >
                    ✓
                  </text>
                </g>
              )}

              {!stoneColor && isWrong && (
                <g>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.38}
                    fill="rgba(225, 29, 72, 0.2)"
                    stroke="#e11d48"
                    strokeWidth={2}
                  />
                  <text
                    x={cx}
                    y={cy + 4}
                    textAnchor="middle"
                    fontSize={11.5}
                    fontWeight={800}
                    fill="#9f1239"
                  >
                    ✕
                  </text>
                </g>
              )}

              {/* Next-move variation branch letters (A, B, C...) OR clean red/green dot+ring (no letter) on original played key move */}
              {!isRight && !isWrong && branchMarker && (
                branchMarker.label ? (
                  <g pointerEvents="none">
                    <circle
                      cx={cx}
                      cy={cy}
                      r={cell * 0.4}
                      fill={
                        branchMarker.outcome === 'right'
                          ? stoneColor
                            ? '#059669'
                            : 'rgba(16, 185, 129, 0.28)'
                          : branchMarker.outcome === 'wrong'
                            ? stoneColor
                              ? '#e11d48'
                              : 'rgba(225, 29, 72, 0.25)'
                            : stoneColor
                              ? '#57534e'
                              : '#e2be7d'
                      }
                      stroke={
                        branchMarker.outcome === 'right'
                          ? '#047857'
                          : branchMarker.outcome === 'wrong'
                            ? '#be123c'
                            : '#57534e'
                      }
                      strokeWidth={2}
                    />
                    <text
                      x={cx}
                      y={cy + 4}
                      textAnchor="middle"
                      fontSize={12}
                      fontWeight={800}
                      fill={
                        stoneColor
                          ? '#ffffff'
                          : branchMarker.outcome === 'right'
                            ? '#065f46'
                            : branchMarker.outcome === 'wrong'
                              ? '#9f1239'
                              : '#1c1917'
                      }
                    >
                      {branchMarker.label}
                    </text>
                  </g>
                ) : (
                  <g pointerEvents="none">
                    <circle
                      cx={cx}
                      cy={cy}
                      r={cell * 0.28}
                      fill={
                        branchMarker.outcome === 'right'
                          ? '#10b981'
                          : '#ef4444'
                      }
                      stroke="#ffffff"
                      strokeWidth={1.8}
                    />
                  </g>
                )
              )}

              {/* Live classroom student pick badge (count or student short name + ✓/✕ color) */}
              {!stoneColor && studentPick && (
                <g>
                  <title>
                    {showPickNames
                      ? studentPick.names.join(', ')
                      : `${studentPick.count}`}
                    {studentPick.isCorrect === true
                      ? ' ✓'
                      : studentPick.isCorrect === false
                        ? ' ✕'
                        : ''}
                  </title>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={cell * 0.43}
                    fill={
                      studentPick.isCorrect === true
                        ? '#059669'
                        : studentPick.isCorrect === false
                          ? '#e11d48'
                          : '#4f46e5'
                    }
                    stroke="#ffffff"
                    strokeWidth={1.8}
                  />
                  <text
                    x={cx}
                    y={cy + 3.5}
                    textAnchor="middle"
                    fontSize={
                      studentPick.count > 1 || !showPickNames
                        ? 11
                        : (studentPick.names[0]?.length ?? 0) > 2
                          ? 8.5
                          : 10
                    }
                    fontWeight={800}
                    fill="#ffffff"
                  >
                    {studentPick.count > 1 || !showPickNames
                      ? String(studentPick.count)
                      : (studentPick.names[0] ?? '1').slice(0, 2)}
                  </text>
                </g>
              )}

              {isHover && stoneColor && activeTool === 'erase' && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={cell * 0.48}
                  fill="none"
                  stroke="#ef4444"
                  strokeWidth={2}
                />
              )}
            </g>
          );
        });
      })}

      {/* Teacher-selected AI Focus Box (or live 2-click preview) */}
      {(() => {
        const activeBox: FocusBox | null =
          activeTool === 'box' && focusAnchor && hoverPoint
            ? {
                minX: Math.min(focusAnchor.x, hoverPoint.x),
                maxX: Math.max(focusAnchor.x, hoverPoint.x),
                minY: Math.min(focusAnchor.y, hoverPoint.y),
                maxY: Math.max(focusAnchor.y, hoverPoint.y),
              }
            : focusBox;
        if (!activeBox) return null;
        const clampedMinX = Math.max(bounds.minX, activeBox.minX);
        const clampedMaxX = Math.min(bounds.maxX, activeBox.maxX);
        const clampedMinY = Math.max(bounds.minY, activeBox.minY);
        const clampedMaxY = Math.min(bounds.maxY, activeBox.maxY);
        if (clampedMinX > clampedMaxX || clampedMinY > clampedMaxY) return null;
        const rx = toSvgX(clampedMinX) - cell * 0.48;
        const ry = toSvgY(clampedMinY) - cell * 0.48;
        const rw = (clampedMaxX - clampedMinX) * cell + cell * 0.96;
        const rh = (clampedMaxY - clampedMinY) * cell + cell * 0.96;
        return (
          <g pointerEvents="none">
            <rect
              x={rx}
              y={ry}
              width={rw}
              height={rh}
              rx={5}
              fill="rgba(79, 70, 229, 0.08)"
              stroke="#4f46e5"
              strokeWidth={2}
              strokeDasharray="6 4"
            />
          </g>
        );
      })()}
    </svg>
  );
});
