import { auth } from '../config/firebase';
import type { BoardSize, GameMove, StoneColor } from '../lib/goEngine';
import {
  estimateUnfinishedBoard,
  type GoRuleset,
  type MonteCarloEstimate,
} from '../lib/goScoring';

export interface CpuScoreResponse {
  deadStones: string[];
  ownership: number[][];
  scoreLead?: number;
  blackWinrate?: number;
  visits: number;
  elapsedMs: number;
  model?: string;
}

export interface PrecisionEstimateResult {
  source: 'cloud' | 'local';
  estimate: MonteCarloEstimate;
}

function getScoreApiBaseUrl(): string {
  const raw = (import.meta.env.VITE_SCORE_API_URL as string | undefined) ?? '';
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Returns true when the lightweight Cloud Run CPU scoring service URL is configured.
 */
export function isCpuScoringConfigured(): boolean {
  return getScoreApiBaseUrl().length > 0;
}

/**
 * Calls the lightweight Cloud Run CPU scoring service (/score) with an automatic timeout.
 * Returns null if unconfigured, offline, timed out, or malformed — callers fall back seamlessly
 * to the local browser goScoring.ts estimator.
 */
export async function requestCpuScore(params: {
  boardSize: BoardSize;
  board: readonly (readonly (StoneColor | null)[])[];
  toPlay: StoneColor;
  ruleset: GoRuleset;
  komi: number;
  handicap?: number;
  moves?: readonly GameMove[];
  maxVisits?: number;
  forEndGameJudgment?: boolean;
  timeoutMs?: number;
}): Promise<CpuScoreResponse | null> {
  const baseUrl = getScoreApiBaseUrl();
  if (!baseUrl) return null;

  const controller = new AbortController();
  const timeoutMs = params.timeoutMs ?? 12000;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const serializedMoves = params.moves?.map((m) =>
      m.type === 'pass'
        ? { color: m.color, x: -1, y: -1, isPass: true }
        : { color: m.color, x: m.x, y: m.y, isPass: false }
    );

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const user = auth?.currentUser;
    if (user) {
      const token = await user.getIdToken();
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(`${baseUrl}/score`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        boardSize: params.boardSize,
        board: params.board,
        toPlay: params.toPlay,
        ruleset: params.ruleset,
        komi: params.komi,
        handicap: params.handicap ?? 0,
        moves: serializedMoves,
        maxVisits: params.maxVisits ?? 24,
        ...(params.forEndGameJudgment ? { forEndGameJudgment: true } : {}),
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as Partial<CpuScoreResponse>;

    if (
      !Array.isArray(data.deadStones) ||
      !Array.isArray(data.ownership) ||
      data.ownership.length !== params.boardSize
    ) {
      return null;
    }

    const scoreLead =
      typeof data.scoreLead === 'number' && Number.isFinite(data.scoreLead)
        ? data.scoreLead
        : undefined;
    const blackWinrate =
      typeof data.blackWinrate === 'number' && Number.isFinite(data.blackWinrate)
        ? data.blackWinrate
        : undefined;

    return {
      deadStones: data.deadStones.filter((k): k is string => typeof k === 'string'),
      ownership: data.ownership,
      ...(scoreLead !== undefined ? { scoreLead } : {}),
      ...(blackWinrate !== undefined ? { blackWinrate } : {}),
      visits: typeof data.visits === 'number' ? data.visits : 24,
      elapsedMs: typeof data.elapsedMs === 'number' ? data.elapsedMs : 0,
      model: data.model,
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Primary entry point for high-precision scoring:
 * 1) Uses the Cloud Run CPU scoring engine when configured & reachable (~0.5-1s warm).
 * 2) Automatically falls back to the local browser Monte Carlo engine if offline/unconfigured.
 */
export async function estimateBoardWithCpuFallback(params: {
  boardSize: BoardSize;
  board: readonly (readonly (StoneColor | null)[])[];
  toPlay: StoneColor;
  ruleset: GoRuleset;
  komi: number;
  handicap?: number;
  moves?: readonly GameMove[];
  maxVisits?: number;
  forEndGameJudgment?: boolean;
  timeoutMs?: number;
}): Promise<PrecisionEstimateResult> {
  const cpu = await requestCpuScore(params);
  if (cpu) {
    return {
      source: 'cloud',
      estimate: {
        ownership: cpu.ownership,
        suggestedDeadStones: cpu.deadStones,
        iterations: cpu.visits,
        ...(cpu.scoreLead !== undefined ? { scoreLead: cpu.scoreLead } : {}),
        ...(cpu.blackWinrate !== undefined ? { blackWinrate: cpu.blackWinrate } : {}),
      },
    };
  }

  return {
    source: 'local',
    estimate: estimateUnfinishedBoard(params.board, params.toPlay),
  };
}
