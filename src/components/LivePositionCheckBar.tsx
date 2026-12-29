import { useEffect, useMemo, useRef, useState } from 'react';
import type { BoardStone } from './AuthorGoBoard';
import type { BoardSize, GameMove, StoneColor } from '../lib/goEngine';
import type { GoRuleset } from '../lib/goScoring';
import {
  checkPositionWhatIf,
  isCpuWhatIfConfigured,
  isGpuWhatIfConfigured,
  type LivePositionBestMove,
  type LivePositionCheckResult,
} from '../services/positionCheckService';

interface LivePositionCheckBarProps {
  boardSize: BoardSize;
  stones: readonly BoardStone[];
  toPlay: StoneColor;
  ruleset?: GoRuleset;
  komi?: number;
  handicap?: number;
  /** Optional full move history up to current board (improves ko/history accuracy when available). */
  moves?: readonly GameMove[];
  result: LivePositionCheckResult | null;
  /** Optional GTP coordinate of the currently playing branch (highlights active A/B/C pill). */
  activeBranchGtp?: string | null;
  onResult: (res: LivePositionCheckResult | null) => void;
  onPlayBranch: (move: LivePositionBestMove, label: string) => void;
}

export function LivePositionCheckBar({
  boardSize,
  stones,
  toPlay,
  ruleset = 'chinese',
  komi = 7.5,
  handicap = 0,
  moves,
  result,
  activeBranchGtp = null,
  onResult,
  onPlayBranch,
}: LivePositionCheckBarProps) {
  const [busyMode, setBusyMode] = useState<'cpu' | 'gpu' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const hasCpu = isCpuWhatIfConfigured();
  const hasGpu = isGpuWhatIfConfigured();

  // Fingerprint of the current board position; abort any stale in-flight request when board changes!
  const positionKey = useMemo(() => {
    const stoneSig = stones
      .map((s) => `${s.x},${s.y},${s.color}`)
      .sort()
      .join(';');
    return `${boardSize}|${toPlay}|${ruleset}|${komi}|${handicap}|${moves?.length ?? -1}|${stoneSig}`;
  }, [boardSize, stones, toPlay, ruleset, komi, handicap, moves?.length]);

  useEffect(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusyMode(null);
    setError(null);
    return () => {
      reqIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [positionKey]);

  if (!hasCpu && !hasGpu) return null;

  const runCheck = async (mode: 'cpu' | 'gpu') => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = ++reqIdRef.current;

    setBusyMode(mode);
    setError(null);
    try {
      const res = await checkPositionWhatIf({
        boardSize,
        stones,
        toPlay,
        ruleset,
        komi,
        handicap,
        moves,
        mode,
        signal: controller.signal,
      });
      if (reqId !== reqIdRef.current) return;
      onResult(res);
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === reqIdRef.current) {
        setBusyMode(null);
      }
    }
  };

  return (
    <div className="space-y-1.5 rounded-xl border border-sky-200 bg-sky-50/60 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-bold text-sky-950">
            🧪 自由试摆即时问 AI
          </span>
          <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-bold text-stone-700 border border-sky-200">
            {toPlay === 'B' ? '● 轮黑走' : '○ 轮白走'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {hasCpu && (
            <button
              type="button"
              disabled={busyMode !== null}
              title="走免费 Cloud Run CPU，不消耗 GPU 额度（~0.5-1.5秒），日常研究首选"
              onClick={() => void runCheck('cpu')}
              className="cursor-pointer rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-bold text-white shadow-2xs hover:bg-sky-700 disabled:opacity-50"
            >
              {busyMode === 'cpu'
                ? '⏳ CPU 评估中…'
                : '⚡ 快速问 AI（免费 CPU）'}
            </button>
          )}
          {hasGpu && (
            <button
              type="button"
              disabled={busyMode !== null}
              title="走 GPU 180v 深度精算（会消耗极少量 GPU 额度），复杂战斗/对杀专用"
              onClick={() => void runCheck('gpu')}
              className="cursor-pointer rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-900 hover:bg-indigo-50 disabled:opacity-50"
            >
              {busyMode === 'gpu' ? '⏳ GPU 精算中…' : '🔥 深度精算（GPU）'}
            </button>
          )}
          {result && (
            <button
              type="button"
              onClick={() => onResult(null)}
              className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-0.5 text-[11px] text-stone-500 hover:bg-stone-100"
            >
              清除
            </button>
          )}
        </div>
      </div>

      {error && (
        <p className="text-[11px] font-semibold text-rose-700">⚠ {error}</p>
      )}

      {result && (
        <div className="space-y-1.5 border-t border-sky-200/70 pt-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-bold text-stone-800">
              ● 黑胜率{' '}
              <span className="font-mono text-indigo-700">
                {result.blackWinrate.toFixed(1)}%
              </span>{' '}
              · 局面{' '}
              <span className="font-mono">
                {result.blackScoreLead > 0
                  ? `黑+${result.blackScoreLead.toFixed(1)}`
                  : `白+${Math.abs(result.blackScoreLead).toFixed(1)}`}
                目
              </span>
            </span>
            <span className="font-mono text-[10px] text-stone-500">
              {result.engine === 'gpu' ? 'GPU' : '免费 CPU'} · {result.visits}v ·{' '}
              {(result.elapsedMs / 1000).toFixed(1)}s
            </span>
          </div>

          {result.bestMoves.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-stone-600">
                选点变化（点下方或棋盘 A/B/C 后直接拖进度条看后续）：
              </span>
              {result.bestMoves.slice(0, 3).map((mv, idx) => {
                const letter = String.fromCharCode(65 + idx);
                const isActive = activeBranchGtp === mv.gtp;
                return (
                  <button
                    key={mv.gtp}
                    type="button"
                    onClick={() => onPlayBranch(mv, `${letter} (${mv.gtp})`)}
                    className={`cursor-pointer rounded-full px-2.5 py-0.5 font-mono text-[11px] font-bold transition ${
                      isActive
                        ? 'bg-emerald-600 text-white shadow-2xs ring-2 ring-emerald-300'
                        : 'border border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                    }`}
                  >
                    {letter}: {mv.gtp} ({mv.winrate.toFixed(1)}% ·{' '}
                    {mv.scoreLead > 0 ? '+' : ''}
                    {mv.scoreLead.toFixed(1)}目 · {mv.pv.length}步) ▶
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-[11px] text-stone-500">
              当前局面已近终局，AI 建议停一手（PASS），无推荐落点分支。
            </p>
          )}
        </div>
      )}
    </div>
  );
}
