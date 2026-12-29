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
  pv: string[];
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
  const timeoutMs = isGpu ? 45000 : 22000;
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
