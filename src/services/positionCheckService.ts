import { auth } from '../config/firebase';
import type { BoardStone } from '../components/AuthorGoBoard';
import type { BoardSize, GameMove, StoneColor } from '../lib/goEngine';
import type { GoRuleset } from '../lib/goScoring';
import type { FocusBox } from '../types/puzzle';

export interface LivePositionBestMove {
  gtp: string;
  x: number;
  y: number;
  winrate: number;
  scoreLead: number;
  prior?: number;
  /** Number of MCTS search visits that verified this candidate move. */
  visits?: number;
  /** False when the move was searched too little to be judged. */
  verified?: boolean;
  /** Rank in the engine's own ordering; null when it was only searched on request. */
  order?: number | null;
  /** True for moves asked for through `extraVerifyMoves`. */
  requested?: boolean;
  /** True when the line ended early because it used the artificial ko threat. */
  pvTruncatedByKo?: boolean;
  pv: string[];
  /** Additional opponent defense continuations after this move (from expandTree). */
  extraPvs?: string[][];
  /** True when KataGo ran a dedicated follow-up refutation search on this wrong move. */
  deepRefuted?: boolean;
}

export interface LivePositionCheckResult {
  blackWinrate: number;
  blackScoreLead: number;
  toPlay: StoneColor;
  bestMoves: LivePositionBestMove[];
  ownershipMap: string | null;
  visits: number;
  elapsedMs: number;
  engine: 'cpu' | 'gpu';
  /** True when the Cloud Run backend enforced KataGo `avoidMoves` strictly inside `focusBox`. */
  localRestricted?: boolean;
  /** True when the backend expanded dual-defense + deep wrong-move refutations. */
  treeExpanded?: boolean;
  /** True when a liberty-safe Tsumego Frame was placed outside the local box to make the outer wall alive. */
  tsumegoFrameApplied?: boolean;
  wallColor?: StoneColor | null;
  /** Why no frame was placed although one was requested. */
  frameSkippedReason?:
    | 'game_record'
    | 'board_too_small'
    | 'empty_position'
    | 'not_enough_space'
    | 'two_color_perimeter'
    | 'liberty_check_failed'
    | null;
  koThreatApplied?: boolean;
  ruleset?: string;
  /** Komi actually used; differs from the requested one only with `useDynamicKomi`. */
  effectiveKomi?: number;
  probeScoreLead?: number | null;
  /** Requested moves that could not be searched. */
  failedVerifyMoves?: string[];
}

function getCpuBaseUrl(): string {
  return (((import.meta.env.VITE_SCORE_API_URL as string | undefined) ?? '').trim()).replace(/\/+$/, '');
}

function getGpuBaseUrl(): string {
  return (((import.meta.env.VITE_ANALYSIS_API_URL as string | undefined) ?? '').trim()).replace(/\/+$/, '');
}

export function isCpuWhatIfConfigured(): boolean {
  return getCpuBaseUrl().length > 0;
}

export function isGpuWhatIfConfigured(): boolean {
  return getGpuBaseUrl().length > 0;
}

/**
 * Stateless interactive "What-If" single-position check (0 Firestore writes, 0 storage!).
 * - mode === 'cpu': uses free-tier Cloud Run CPU b10c128 (~1-2s, ~9D strength, 36 visits).
 * - mode === 'gpu': uses Cloud Run L4 GPU b18c384nbt (~0.3s warm, pro-9D+, 180 visits, requires staff auth).
 */
export async function checkPositionWhatIf(params: {
  boardSize: BoardSize;
  stones: readonly BoardStone[];
  toPlay: StoneColor;
  ruleset?: GoRuleset;
  komi?: number;
  handicap?: number;
  moves?: readonly GameMove[];
  mode: 'cpu' | 'gpu';
  maxVisits?: number;
  /** Optional local search region (prevents KataGo from tenuki-ing on 13x13 / 19x19 tsumego). */
  focusBox?: FocusBox;
  /** Number of plies both players are kept inside `focusBox` (default 12). */
  localDepth?: number;
  /** When true, runs Stage-2 follow-up searches for dual opponent defense & deep wrong-move refutations. */
  expandTree?: boolean;
  /** Number of tempting wrong moves to deeply refute when `expandTree` is true (default 3). */
  wrongRefutationCount?: number;
  /** When true, wraps the empty outside board with a liberty-safe Tsumego Frame so the outer wall is alive. */
  useTsumegoFrame?: boolean;
  /** Outer enclosing wall color for the Tsumego Frame ('auto' detects automatically). */
  wallColor?: 'auto' | 'B' | 'W';
  /** Shift komi so that the framed board starts out balanced (default off). */
  useDynamicKomi?: boolean;
  /** Add an outside ko threat, owned by the opponent or by the side to move (default off). */
  includeKoThreat?: boolean;
  koThreatSide?: 'opp' | 'self';
  /** GTP moves to evaluate as thoroughly as the best one, e.g. the book's own answer (max 4). */
  extraVerifyMoves?: readonly string[];
  signal?: AbortSignal;
}): Promise<LivePositionCheckResult> {
  const isGpu = params.mode === 'gpu';
  const baseUrl = isGpu ? getGpuBaseUrl() : getCpuBaseUrl();
  if (!baseUrl) {
    throw new Error(
      isGpu
        ? 'GPU deep analysis service (VITE_ANALYSIS_API_URL) is not configured.'
        : 'CPU fast analysis service (VITE_SCORE_API_URL) is not configured yet.'
    );
  }

  // Both CPU and GPU /analyze_position require authenticated staff Firebase ID token
  const user = auth?.currentUser;
  if (!user) throw new Error('Please sign in first.');
  const token = await user.getIdToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  const controller = new AbortController();
  const timeoutMs = params.expandTree
    ? isGpu
      ? 120000
      : 60000
    : isGpu
      ? 95000
      : 28000;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) {
      window.clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const serializedMoves = params.moves?.map((m) =>
      m.type === 'pass'
        ? { color: m.color, x: -1, y: -1, isPass: true }
        : { color: m.color, x: m.x, y: m.y, isPass: false }
    );

    const res = await fetch(`${baseUrl}/analyze_position`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        boardSize: params.boardSize,
        stones: params.stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
        toPlay: params.toPlay,
        ruleset: params.ruleset ?? 'chinese',
        komi: params.komi ?? 7.5,
        handicap: params.handicap ?? 0,
        moves: serializedMoves,
        maxVisits:
          params.maxVisits ?? (isGpu ? 180 : 36),
        ...(params.focusBox
          ? {
              focusBox: params.focusBox,
              localDepth: params.localDepth ?? 12,
            }
          : {}),
        ...(params.expandTree
          ? {
              expandTree: true,
              wrongRefutationCount: params.wrongRefutationCount ?? 3,
            }
          : {}),
        ...(params.useTsumegoFrame
          ? {
              useTsumegoFrame: true,
              wallColor: params.wallColor ?? 'auto',
              ...(params.includeKoThreat
                ? { includeKoThreat: true, koThreatSide: params.koThreatSide ?? 'opp' }
                : {}),
            }
          : {}),
        ...(params.useDynamicKomi ? { useDynamicKomi: true } : {}),
        ...(params.extraVerifyMoves?.length
          ? { extraVerifyMoves: params.extraVerifyMoves.slice(0, 4) }
          : {}),
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 180) || res.statusText}`);
    }

    const data = (await res.json()) as LivePositionCheckResult;
    return data;
  } finally {
    window.clearTimeout(timer);
    if (params.signal) {
      params.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
