import { useMemo, useState } from 'react';
import type { GameAnalysisDoc, SideAccuracyStats } from '../services/gameAnalysisService';
import { toOriginalAnalysisId, type OriginalGameDoc } from '../services/originalGameService';
import type { MistakeCategory } from '../types/curriculum';

const ALIAS_STORAGE_KEY = 'fwg_dojo_player_aliases_v1';

function loadAliases(): string {
  try {
    return window.localStorage.getItem(ALIAS_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function parseGameTimestampMs(g: OriginalGameDoc): number {
  if (g.date) {
    // Normalize Fox/SGF dates like "2026.12.28" or "2026/12/28" -> "2026-12-28"
    const normalized = g.date.trim().replace(/[./]/g, '-');
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return g.updatedAt?.toMillis() ?? 0;
}

interface MatchedGameSample {
  game: OriginalGameDoc;
  mySide: SideAccuracyStats;
  oppSide: SideAccuracyStats | null;
  mistakeTypes: MistakeCategory[];
  timeMs: number;
}

const MISTAKE_TYPE_META: Record<
  MistakeCategory,
  { icon: string; label: string; color: string }
> = {
  local_fight: {
    icon: '⚔️',
    label: '局部战斗/手筋',
    color: 'border-amber-200 bg-amber-50 text-amber-900',
  },
  direction: {
    icon: '🧭',
    label: '大场/全局方向',
    color: 'border-sky-200 bg-sky-50 text-sky-900',
  },
  life_death: {
    icon: '💀',
    label: '死活/对杀漏算',
    color: 'border-rose-200 bg-rose-50 text-rose-900',
  },
  endgame: {
    icon: '🧮',
    label: '官子定型',
    color: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  },
};

/** Move-weighted summary so a 1-move resignation never weighs as much as a 60-move endgame! */
function summarizeSlice(slice: readonly MatchedGameSample[]) {
  let myMoves = 0;
  let myLossWeighted = 0;
  let myTop1Weighted = 0;
  let myBlundersSum = 0;

  let oppMoves = 0;
  let oppLossWeighted = 0;

  const stageMoves = { opening: 0, middlegame: 0, endgame: 0 };
  const stageLossWeighted = { opening: 0, middlegame: 0, endgame: 0 };

  for (const s of slice) {
    myMoves += s.mySide.moves;
    myLossWeighted += s.mySide.avgCappedLoss * s.mySide.moves;
    myTop1Weighted += s.mySide.top1Pct * s.mySide.moves;
    myBlundersSum += s.mySide.blunders;

    if (s.oppSide && s.oppSide.moves > 0) {
      oppMoves += s.oppSide.moves;
      oppLossWeighted += s.oppSide.avgCappedLoss * s.oppSide.moves;
    }

    for (const st of ['opening', 'middlegame', 'endgame'] as const) {
      const info = s.mySide.byStage?.[st];
      if (info && info.moves > 0 && typeof info.avgCappedLoss === 'number') {
        stageMoves[st] += info.moves;
        stageLossWeighted[st] += info.avgCappedLoss * info.moves;
      }
    }
  }

  return {
    count: slice.length,
    avgLoss: myMoves > 0 ? myLossWeighted / myMoves : null,
    oppLoss: oppMoves > 0 ? oppLossWeighted / oppMoves : null,
    blunders: slice.length > 0 ? myBlundersSum / slice.length : null,
    top1: myMoves > 0 ? myTop1Weighted / myMoves : null,
    opening:
      stageMoves.opening > 0
        ? stageLossWeighted.opening / stageMoves.opening
        : null,
    middlegame:
      stageMoves.middlegame > 0
        ? stageLossWeighted.middlegame / stageMoves.middlegame
        : null,
    endgame:
      stageMoves.endgame > 0
        ? stageLossWeighted.endgame / stageMoves.endgame
        : null,
  };
}

function combineBothSides(
  b: SideAccuracyStats,
  w: SideAccuracyStats
): SideAccuracyStats {
  const totalMoves = b.moves + w.moves;
  const combineStage = (st: 'opening' | 'middlegame' | 'endgame') => {
    const bm = b.byStage?.[st]?.moves ?? 0;
    const wm = w.byStage?.[st]?.moves ?? 0;
    const bl = b.byStage?.[st]?.avgCappedLoss ?? 0;
    const wl = w.byStage?.[st]?.avgCappedLoss ?? 0;
    const m = bm + wm;
    return {
      moves: m,
      avgCappedLoss: m > 0 ? (bl * bm + wl * wm) / m : null,
    };
  };
  return {
    moves: totalMoves,
    top1Pct:
      totalMoves > 0
        ? (b.top1Pct * b.moves + w.top1Pct * w.moves) / totalMoves
        : 0,
    avgCappedLoss:
      totalMoves > 0
        ? (b.avgCappedLoss * b.moves + w.avgCappedLoss * w.moves) / totalMoves
        : 0,
    blunders: (b.blunders + w.blunders) / 2,
    byStage: {
      opening: combineStage('opening'),
      middlegame: combineStage('middlegame'),
      endgame: combineStage('endgame'),
    },
  };
}

interface ProgressionStatsCardProps {
  teacherGames: readonly OriginalGameDoc[];
  analyses: ReadonlyMap<string, GameAnalysisDoc>;
}

export function ProgressionStatsCard({
  teacherGames,
  analyses,
}: ProgressionStatsCardProps) {
  const [aliasInput, setAliasInput] = useState<string>(() => loadAliases());
  const [editingAliases, setEditingAliases] = useState(false);

  // Split ONLY on commas so names with spaces like "Wei Ming" stay intact!
  const aliases = useMemo(
    () =>
      aliasInput
        .split(/[,，]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    [aliasInput]
  );

  const saveAliases = (val: string) => {
    setAliasInput(val);
    try {
      window.localStorage.setItem(ALIAS_STORAGE_KEY, val);
    } catch {
      // ignore storage quota errors
    }
  };

  const { samples, ambiguousCount } = useMemo(() => {
    const list: MatchedGameSample[] = [];
    let ambiguous = 0;

    for (const g of teacherGames) {
      const a = analyses.get(toOriginalAnalysisId(g.gameKey));
      if (!a?.gameStats) continue;

      const bName = (g.blackName || '').toLowerCase();
      const wName = (g.whiteName || '').toLowerCase();

      if (aliases.length === 0) {
        // Without player ID set, average BOTH sides neutrally so we never misattribute opponent moves as "mine"
        const combined = combineBothSides(a.gameStats.black, a.gameStats.white);
        if (combined.moves < 5) continue;
        const mistakeTypes = (a.moments ?? [])
          .filter((m) => m.kind === 'mistake' && m.puzzle.mistakeType)
          .map((m) => m.puzzle.mistakeType!);
        list.push({
          game: g,
          mySide: combined,
          oppSide: null,
          mistakeTypes,
          timeMs: parseGameTimestampMs(g),
        });
        continue;
      }

      const matchB = aliases.some((al) => bName.includes(al));
      const matchW = aliases.some((al) => wName.includes(al));
      if (matchB && matchW) {
        ambiguous += 1;
        continue;
      }
      if (!matchB && !matchW) continue;

      const isBlack = matchB;
      const mySide = isBlack ? a.gameStats.black : a.gameStats.white;
      const oppSide = isBlack ? a.gameStats.white : a.gameStats.black;
      if (!mySide || mySide.moves < 5) continue;

      const myColor = isBlack ? 'B' : 'W';
      const mistakeTypes = (a.moments ?? [])
        .filter(
          (m) =>
            m.kind === 'mistake' &&
            m.puzzle.toPlay === myColor &&
            m.puzzle.mistakeType
        )
        .map((m) => m.puzzle.mistakeType!);

      list.push({
        game: g,
        mySide,
        oppSide,
        mistakeTypes,
        timeMs: parseGameTimestampMs(g),
      });
    }

    list.sort((a, b) => a.timeMs - b.timeMs);
    return { samples: list, ambiguousCount: ambiguous };
  }, [teacherGames, analyses, aliases]);

  const gamesWithStatsTotal = useMemo(
    () =>
      teacherGames.filter((g) =>
        Boolean(analyses.get(toOriginalAnalysisId(g.gameKey))?.gameStats)
      ).length,
    [teacherGames, analyses]
  );

  const overall = useMemo(() => summarizeSlice(samples), [samples]);

  // Strictly non-overlapping recent vs earlier comparison!
  const { recentSlice, earlierSlice } = useMemo(() => {
    const n = samples.length;
    if (n < 6) return { recentSlice: null, earlierSlice: null };
    if (n >= 20) {
      return {
        earlierSlice: summarizeSlice(samples.slice(-20, -10)),
        recentSlice: summarizeSlice(samples.slice(-10)),
      };
    }
    const half = Math.floor(n / 2);
    return {
      earlierSlice: summarizeSlice(samples.slice(0, half)),
      recentSlice: summarizeSlice(samples.slice(half)),
    };
  }, [samples]);

  const mistakeCounts = useMemo(() => {
    const counts: Record<MistakeCategory, number> = {
      local_fight: 0,
      direction: 0,
      life_death: 0,
      endgame: 0,
    };
    for (const s of samples) {
      for (const mt of s.mistakeTypes) counts[mt] += 1;
    }
    return counts;
  }, [samples]);

  const totalMistakeTypes = Object.values(mistakeCounts).reduce(
    (a, b) => a + b,
    0
  );

  const biggestLeakStage = useMemo(() => {
    const entries = [
      { key: 'opening', label: '布局阶段', val: overall.opening },
      { key: 'middlegame', label: '中盘阶段', val: overall.middlegame },
      { key: 'endgame', label: '官子阶段', val: overall.endgame },
    ].filter(
      (e): e is { key: string; label: string; val: number } => e.val !== null
    );
    if (entries.length === 0) return null;
    return entries.sort((a, b) => b.val - a.val)[0];
  }, [overall]);

  const lossDelta =
    recentSlice?.avgLoss !== null &&
    recentSlice?.avgLoss !== undefined &&
    earlierSlice?.avgLoss !== null &&
    earlierSlice?.avgLoss !== undefined
      ? recentSlice.avgLoss - earlierSlice.avgLoss
      : null;

  return (
    <section className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50/60 via-white to-amber-50/40 p-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-extrabold text-stone-900">
            📈 5D → 6D 涨棋体检进度（抗对手干扰 · 剔除死水区）
          </h2>
          <p className="text-[11px] text-stone-500">
            基于全部老师棋谱（已含体检数据：{gamesWithStatsTotal} 盘
            {aliases.length > 0
              ? ` · 已精准匹配你的对局：${samples.length} 盘${ambiguousCount > 0 ? `（跳过双向同名 ${ambiguousCount} 盘）` : ''}`
              : ' · 未设棋手 ID 时按黑白综合均值展示'}
            ），按有效手数加权、单手封顶 5 目。
          </p>
        </div>

        <button
          type="button"
          onClick={() => setEditingAliases((v) => !v)}
          className="cursor-pointer rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-800 hover:bg-indigo-50"
        >
          🪪{' '}
          {aliases.length > 0
            ? `我的棋手 ID: ${aliasInput}`
            : '设置我的棋手 ID（仅统计我方）'}
        </button>
      </div>

      {editingAliases && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-indigo-200 bg-white p-2.5 text-xs">
          <span className="font-semibold text-stone-700">
            常用网名/棋手 ID（英文或中文逗号分隔）：
          </span>
          <input
            type="text"
            value={aliasInput}
            onChange={(e) => saveAliases(e.target.value)}
            placeholder="例如：Zebraping1, Stuttgart1"
            className="min-w-[200px] flex-1 rounded-lg border border-stone-300 px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            onClick={() => setEditingAliases(false)}
            className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-bold text-white"
          >
            确定
          </button>
        </div>
      )}

      {samples.length === 0 ? (
        <p className="mt-2.5 rounded-xl border border-dashed border-indigo-200 bg-white/70 px-3 py-2 text-xs text-stone-600">
          {gamesWithStatsTotal === 0
            ? '更新 Cloud Run 复盘服务后，新跑（或重跑）的老师棋谱会自动生成「分阶段常态均损 + 大勺率」体检数据，这里将自动汇总你的涨棋曲线！'
            : '当前老师棋谱里没有匹配到你填写的棋手 ID，请点击右上角调整你的网名（或清空查看全盘综合均值）。'}
        </p>
      ) : (
        <div className="mt-3 space-y-2.5">
          {/* Row 1: Core Progression KPIs */}
          <div className="grid gap-2 sm:grid-cols-4">
            <div className="rounded-xl border border-stone-200 bg-white p-2.5">
              <p className="text-[11px] font-semibold text-stone-500">
                常态均损（封顶5目）
              </p>
              <div className="mt-0.5 flex items-baseline gap-1.5">
                <span className="font-mono text-lg font-extrabold text-stone-900">
                  {overall.avgLoss?.toFixed(2) ?? '--'}
                </span>
                <span className="text-[11px] text-stone-500">目/手</span>
                {lossDelta !== null && Math.abs(lossDelta) >= 0.02 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                      lossDelta < 0
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-rose-100 text-rose-800'
                    }`}
                    title={`近期 ${recentSlice?.count} 盘 vs 更早 ${earlierSlice?.count} 盘`}
                  >
                    {lossDelta < 0 ? '↓' : '↑'}
                    {Math.abs(lossDelta).toFixed(2)}
                  </span>
                )}
              </div>
              {overall.oppLoss !== null ? (
                <p className="text-[10px] text-stone-400">
                  同期对手均值：{overall.oppLoss.toFixed(2)} 目/手
                </p>
              ) : (
                <p className="text-[10px] text-amber-600">
                  设置棋手 ID 后可对比你 vs 对手
                </p>
              )}
            </div>

            <div className="rounded-xl border border-stone-200 bg-white p-2.5">
              <p className="text-[11px] font-semibold text-stone-500">
                大勺率（≥5目/手）
              </p>
              <div className="mt-0.5 flex items-baseline gap-1">
                <span className="font-mono text-lg font-extrabold text-rose-700">
                  {overall.blunders?.toFixed(1) ?? '--'}
                </span>
                <span className="text-[11px] text-stone-500">次/盘</span>
              </div>
              <p className="text-[10px] text-stone-400">
                目标 6D：&lt; 1.2 次/盘
              </p>
            </div>

            <div className="rounded-xl border border-stone-200 bg-white p-2.5">
              <p className="text-[11px] font-semibold text-stone-500">
                一选吻合度（40v）
              </p>
              <div className="mt-0.5 flex items-baseline gap-1">
                <span className="font-mono text-lg font-extrabold text-indigo-700">
                  {overall.top1?.toFixed(1) ?? '--'}%
                </span>
              </div>
              <p className="text-[10px] text-stone-400">
                统计 {samples.length} 盘有效胜负手
              </p>
            </div>

            <div className="rounded-xl border border-stone-200 bg-white p-2.5">
              <p className="text-[11px] font-semibold text-stone-500">
                当前最大丢分阶段
              </p>
              <p className="mt-1 text-xs font-extrabold text-amber-900">
                {biggestLeakStage ? biggestLeakStage.label : '样本积累中'}
              </p>
              {biggestLeakStage && (
                <p className="font-mono text-[11px] font-bold text-amber-700">
                  均损 {biggestLeakStage.val.toFixed(2)} 目/手
                </p>
              )}
            </div>
          </div>

          {/* Row 2: 3-Stage Breakdown + Mistake Type Chips */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200/80 bg-white px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-bold text-stone-600">分阶段均损：</span>
              <span>
                布局{' '}
                <strong className="font-mono text-stone-900">
                  {overall.opening !== null ? overall.opening.toFixed(2) : '--'}
                </strong>
              </span>
              <span>
                中盘{' '}
                <strong className="font-mono text-stone-900">
                  {overall.middlegame !== null
                    ? overall.middlegame.toFixed(2)
                    : '--'}
                </strong>
              </span>
              <span>
                官子{' '}
                <strong className="font-mono text-stone-900">
                  {overall.endgame !== null ? overall.endgame.toFixed(2) : '--'}
                </strong>
              </span>
            </div>

            {totalMistakeTypes > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-bold text-stone-500">
                  失误类型分布：
                </span>
                {(Object.keys(MISTAKE_TYPE_META) as MistakeCategory[]).map(
                  (mt) =>
                    mistakeCounts[mt] > 0 && (
                      <span
                        key={mt}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${MISTAKE_TYPE_META[mt].color}`}
                      >
                        {MISTAKE_TYPE_META[mt].icon}{' '}
                        {MISTAKE_TYPE_META[mt].label} {mistakeCounts[mt]}
                      </span>
                    )
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
