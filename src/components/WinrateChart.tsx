import type { MouseEvent } from 'react';
import { useI18n } from '../context/LanguageContext';
import type { GameKeyMoment } from '../services/gameAnalysisService';

export interface WinrateChartProps {
  /** Per-move Black winrate (0..100), indexed by move number 0..N */
  blackWinrates: readonly number[];
  /** Optional per-move Black score lead, indexed by move number 0..N */
  blackScoreLeads?: readonly number[];
  currentMove: number;
  moments?: readonly GameKeyMoment[];
  onSelectMove: (moveNum: number) => void;
  compact?: boolean;
}

function formatScore(val: number): string {
  const rounded = Math.round(val * 10) / 10;
  return rounded > 0 ? `+${rounded.toFixed(1)}` : rounded.toFixed(1);
}

/**
 * Interactive SVG Winrate & Score-Lead Chart (Teacher / Admin / Personal Dojo ONLY).
 * Clicking anywhere on the curve jumps directly to that move!
 */
export function WinrateChart({
  blackWinrates,
  blackScoreLeads,
  currentMove,
  moments = [],
  onSelectMove,
  compact = false,
}: WinrateChartProps) {
  const { locale } = useI18n();
  if (blackWinrates.length < 2) return null;

  const maxMove = blackWinrates.length - 1;
  const clamped = Math.max(0, Math.min(maxMove, currentMove));
  const curWr = blackWinrates[clamped] ?? 50;
  const prevWr = clamped > 0 ? (blackWinrates[clamped - 1] ?? curWr) : curWr;
  const deltaWr = Math.round((curWr - prevWr) * 10) / 10;

  const curSc = blackScoreLeads?.[clamped];
  const prevSc =
    clamped > 0 && blackScoreLeads ? blackScoreLeads[clamped - 1] : curSc;
  const deltaSc =
    curSc !== undefined && prevSc !== undefined
      ? Math.round((curSc - prevSc) * 10) / 10
      : undefined;

  const W = 600;
  const H = compact ? 76 : 106;
  const padX = 8;
  const padY = 8;
  const plotW = W - padX * 2;
  const plotH = H - padY * 2;

  const xFor = (m: number) => padX + (m / Math.max(1, maxMove)) * plotW;
  const yFor = (wr: number) =>
    padY + (1 - Math.max(0, Math.min(100, wr)) / 100) * plotH;

  const linePoints = blackWinrates
    .map((wr, idx) => `${xFor(idx).toFixed(1)},${yFor(wr).toFixed(1)}`)
    .join(' ');

  const areaPath = `M ${xFor(0).toFixed(1)},${(padY + plotH).toFixed(1)} L ${blackWinrates
    .map((wr, idx) => `${xFor(idx).toFixed(1)},${yFor(wr).toFixed(1)}`)
    .join(' L ')} L ${xFor(maxMove).toFixed(1)},${(padY + plotH).toFixed(1)} Z`;

  const handleSvgClick = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = (e.clientX - rect.left) / rect.width;
    const svgX = relX * W;
    const frac = Math.max(0, Math.min(1, (svgX - padX) / plotW));
    const targetMove = Math.round(frac * maxMove);
    onSelectMove(targetMove);
  };

  const titleLabel =
    locale === 'en'
      ? 'Winrate Curve (Black %)'
      : locale === 'de'
        ? 'Gewinnchance-Kurve (Schwarz %)'
        : '胜率变化曲线（黑胜率）';

  const clickHint =
    locale === 'en'
      ? 'Click curve to jump'
      : locale === 'de'
        ? 'Klicken zum Springen'
        : '点击曲线跳至任意手';

  const blackLabel = locale === 'en' ? 'B' : locale === 'de' ? 'S' : '黑';
  const whiteLabel = locale === 'en' ? 'W' : locale === 'de' ? 'W' : '白';
  const ptsUnit = locale === 'en' ? 'pts' : locale === 'de' ? 'Pkt.' : '目';

  return (
    <div className="rounded-xl border border-stone-200 bg-stone-50/90 px-3 py-2">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-extrabold text-stone-800">📈 {titleLabel}</span>
          <span className="rounded bg-stone-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
            #{clamped} · {blackLabel} {curWr.toFixed(1)}% / {whiteLabel}{' '}
            {(100 - curWr).toFixed(1)}%
          </span>
          {clamped > 0 && Math.abs(deltaWr) >= 0.1 && (
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                deltaWr > 0
                  ? 'bg-emerald-100 text-emerald-900'
                  : 'bg-rose-100 text-rose-800'
              }`}
            >
              {blackLabel} {deltaWr > 0 ? `+${deltaWr.toFixed(1)}%` : `${deltaWr.toFixed(1)}%`}
            </span>
          )}
          {curSc !== undefined && (
            <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold text-stone-700 ring-1 ring-stone-200">
              {blackLabel} {formatScore(curSc)} {ptsUnit}
              {deltaSc !== undefined && Math.abs(deltaSc) >= 0.2
                ? ` (${deltaSc > 0 ? `+${deltaSc.toFixed(1)}` : deltaSc.toFixed(1)})`
                : ''}
            </span>
          )}
        </div>
        <span className="text-[10px] text-stone-400">{clickHint}</span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        onClick={handleSvgClick}
        className="w-full cursor-pointer select-none overflow-visible rounded-lg bg-white ring-1 ring-stone-200/80"
        style={{ height: `${H}px` }}
      >
        {/* White advantage upper tint */}
        <rect
          x={padX}
          y={padY}
          width={plotW}
          height={plotH / 2}
          fill="#fafaf9"
        />
        {/* 50% equilibrium dashed line */}
        <line
          x1={padX}
          y1={yFor(50)}
          x2={padX + plotW}
          y2={yFor(50)}
          stroke="#d6d3d1"
          strokeDasharray="4 4"
          strokeWidth="1"
        />
        {/* Black winrate filled area */}
        <path d={areaPath} fill="#1c1917" fillOpacity="0.12" />
        {/* Main winrate polyline */}
        <polyline
          fill="none"
          stroke="#1c1917"
          strokeWidth="2"
          strokeLinejoin="round"
          points={linePoints}
        />

        {/* Key moment markers along curve */}
        {moments.map((m) => {
          const idx = Math.max(0, Math.min(maxMove, m.moveNumber));
          const cx = xFor(idx);
          const cy = yFor(blackWinrates[idx] ?? 50);
          const isCur = idx === clamped;
          return (
            <circle
              key={m.moveNumber}
              cx={cx}
              cy={cy}
              r={isCur ? 5 : 3.5}
              fill={m.kind === 'brilliant' ? '#10b981' : '#f43f5e'}
              stroke="#ffffff"
              strokeWidth="1.5"
            />
          );
        })}

        {/* Current move vertical cursor + dot */}
        <line
          x1={xFor(clamped)}
          y1={padY}
          x2={xFor(clamped)}
          y2={padY + plotH}
          stroke="#d97706"
          strokeWidth="1.5"
          strokeDasharray="2 2"
        />
        <circle
          cx={xFor(clamped)}
          cy={yFor(curWr)}
          r="4.5"
          fill="#d97706"
          stroke="#ffffff"
          strokeWidth="1.5"
        />
      </svg>
    </div>
  );
}
