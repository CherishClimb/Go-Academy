import {
  doc,
  getDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import { SCALE_CONFIG } from '../config/scaleConfig';
import type {
  RankedWarmupEntry,
  WarmupPrizeId,
  WarmupSessionKind,
} from '../lib/warmupAdapter';

export interface AwardRecord {
  id: string;
  sessionId?: string;
  classId?: string;
  title: string;
  prizes: WarmupPrizeId[];
  pointsEarned: number;
  accuracyPct?: number;
  solvedCount?: number;
  awardedBy: string;
  awardedAtMs: number;
}

export interface ReviewScheduleItem {
  nextDueMs: number;
  intervalDays: number;
}

export interface AcademyProgressStats {
  recapsCompleted: number;
  practiceSolved: number;
  rushBestScore: number;
  vaultMasteredCount: number;
}

export interface AcademyProgressDoc {
  totalPoints: number;
  /** Live classroom stars awarded directly by the teacher (e.g., 1-move poll / participation). */
  classroomStars: number;
  badgeCounts: Partial<Record<WarmupPrizeId, number>>;
  recentAwards: AwardRecord[];
  awardedSessionIds: string[];
  vaultPuzzleIds: string[];
  masteredPuzzleIds: string[];
  /** Lightweight Spaced Repetition schedule keyed by puzzleId. */
  reviewSchedule: Record<string, ReviewScheduleItem>;
  stats: AcademyProgressStats;
  updatedAt: Timestamp | null;
}

const MAX_RECENT_AWARDS = 30;
const MAX_AWARDED_SESSIONS = 100;

const STALE_MASTERED_PRUNE_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * Keeps `reviewSchedule` strictly bounded below Firestore's 1 MiB document ceiling over multi-year usage:
 * 1) Always retains active vault mistakes first.
 * 2) When over MAX_REVIEW_SCHEDULE_ITEMS (500), prioritizes pruning long-mastered entries (>180 days past due or longest interval)
 *    without touching lifetime stats counters.
 */
function pruneReviewSchedule(
  schedule: Record<string, ReviewScheduleItem>,
  vaultSet: ReadonlySet<string>,
  nowMs = Date.now()
): Record<string, ReviewScheduleItem> {
  const entries = Object.entries(schedule);
  if (entries.length <= SCALE_CONFIG.MAX_REVIEW_SCHEDULE_ITEMS) {
    return schedule;
  }
  entries.sort(([idA, a], [idB, b]) => {
    const aVault = vaultSet.has(idA) ? 0 : 1;
    const bVault = vaultSet.has(idB) ? 0 : 1;
    if (aVault !== bVault) return aVault - bVault;
    const aStale = !vaultSet.has(idA) && nowMs - a.nextDueMs > STALE_MASTERED_PRUNE_MS ? 1 : 0;
    const bStale = !vaultSet.has(idB) && nowMs - b.nextDueMs > STALE_MASTERED_PRUNE_MS ? 1 : 0;
    if (aStale !== bStale) return aStale - bStale;
    return a.nextDueMs - b.nextDueMs;
  });
  return Object.fromEntries(
    entries.slice(0, SCALE_CONFIG.MAX_REVIEW_SCHEDULE_ITEMS)
  );
}

export const PRIZE_POINTS: Record<WarmupPrizeId, number> = {
  gold: 30,
  silver: 20,
  bronze: 15,
  sharpshooter: 20,
  on_fire: 10,
  lightning: 10,
  term_champion: 60,
  speed_star: 30,
  flawless_master: 40,
  challenge_finisher: 20,
};

export function emptyProgress(): AcademyProgressDoc {
  return {
    totalPoints: 0,
    classroomStars: 0,
    badgeCounts: {},
    recentAwards: [],
    awardedSessionIds: [],
    vaultPuzzleIds: [],
    masteredPuzzleIds: [],
    reviewSchedule: {},
    stats: {
      recapsCompleted: 0,
      practiceSolved: 0,
      rushBestScore: 0,
      vaultMasteredCount: 0,
    },
    updatedAt: null,
  };
}

export function computeRecapPoints(
  entry: RankedWarmupEntry,
  sessionKind: WarmupSessionKind = 'recap'
): number {
  const multiplier = sessionKind === 'challenge' ? 2 : 1;
  const base = 10 * multiplier;
  const solvedBonus = Math.max(0, entry.solvedCount) * 2 * multiplier;
  const prizeBonus = entry.prizes.reduce(
    (sum, p) => sum + (PRIZE_POINTS[p] ?? 0),
    0
  );
  return base + solvedBonus + prizeBonus;
}

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

function mapProgressDoc(data?: Record<string, unknown>): AcademyProgressDoc {
  if (!data) return emptyProgress();
  const rawStats = (data.stats as Record<string, unknown> | undefined) ?? {};
  const rawBadges =
    (data.badgeCounts as Record<string, unknown> | undefined) ?? {};
  const badgeCounts: Partial<Record<WarmupPrizeId, number>> = {};
  for (const key of Object.keys(PRIZE_POINTS) as WarmupPrizeId[]) {
    const val = Number(rawBadges[key]);
    if (Number.isFinite(val) && val > 0) badgeCounts[key] = Math.floor(val);
  }

  const rawSchedule =
    (data.reviewSchedule as Record<string, unknown> | undefined) ?? {};
  const reviewSchedule: Record<string, ReviewScheduleItem> = {};
  for (const [pid, rawVal] of Object.entries(rawSchedule)) {
    if (rawVal && typeof rawVal === 'object') {
      const item = rawVal as Record<string, unknown>;
      const nextDueMs = Number(item.nextDueMs);
      const intervalDays = Number(item.intervalDays);
      if (Number.isFinite(nextDueMs) && Number.isFinite(intervalDays)) {
        reviewSchedule[pid] = {
          nextDueMs,
          intervalDays: Math.max(1, Math.floor(intervalDays)),
        };
      }
    }
  }

  return {
    totalPoints: Math.max(0, Math.floor(Number(data.totalPoints) || 0)),
    classroomStars: Math.max(0, Math.floor(Number(data.classroomStars) || 0)),
    badgeCounts,
    recentAwards: Array.isArray(data.recentAwards)
      ? (data.recentAwards as AwardRecord[])
      : [],
    awardedSessionIds: Array.isArray(data.awardedSessionIds)
      ? data.awardedSessionIds.filter((v): v is string => typeof v === 'string')
      : [],
    vaultPuzzleIds: Array.isArray(data.vaultPuzzleIds)
      ? data.vaultPuzzleIds.filter((v): v is string => typeof v === 'string')
      : [],
    masteredPuzzleIds: Array.isArray(data.masteredPuzzleIds)
      ? data.masteredPuzzleIds.filter((v): v is string => typeof v === 'string')
      : [],
    reviewSchedule,
    stats: {
      recapsCompleted: Math.max(
        0,
        Math.floor(Number(rawStats.recapsCompleted) || 0)
      ),
      practiceSolved: Math.max(
        0,
        Math.floor(Number(rawStats.practiceSolved) || 0)
      ),
      rushBestScore: Math.max(
        0,
        Math.floor(Number(rawStats.rushBestScore) || 0)
      ),
      vaultMasteredCount: Math.max(
        0,
        Math.floor(Number(rawStats.vaultMasteredCount) || 0)
      ),
    },
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

function progressDocRef(uid: string) {
  return doc(requireDb(), 'users', uid, 'academyProgress', 'main');
}

export async function getStudentProgress(
  uid: string
): Promise<AcademyProgressDoc> {
  const snap = await getDoc(progressDocRef(uid));
  return snap.exists()
    ? mapProgressDoc(snap.data() as Record<string, unknown>)
    : emptyProgress();
}

export function subscribeToStudentProgress(
  uid: string,
  onData: (progress: AcademyProgressDoc) => void,
  onError: (err: Error) => void
): Unsubscribe {
  return onSnapshot(
    progressDocRef(uid),
    (snap) => {
      onData(
        snap.exists()
          ? mapProgressDoc(snap.data() as Record<string, unknown>)
          : emptyProgress()
      );
    },
    (err) => onError(err)
  );
}

/**
 * Teacher 2-minute Recap action:
 * Awards points & virtual medals to every participating student in the recap
 * and automatically adds each student's missed puzzles into their Study Vault.
 * Idempotent per sessionId so clicking twice never double-awards.
 */
export async function awardClassRecapSession(params: {
  classId: string;
  sessionId: string;
  sessionKind?: WarmupSessionKind;
  title: string;
  rankedEntries: readonly RankedWarmupEntry[];
  actorUid: string;
}): Promise<{ awardedCount: number; skippedCount: number }> {
  const {
    classId,
    sessionId,
    sessionKind = 'recap',
    title,
    rankedEntries,
    actorUid,
  } = params;
  if (rankedEntries.length === 0) {
    return { awardedCount: 0, skippedCount: 0 };
  }

  const firestore = requireDb();
  let awardedCount = 0;
  let skippedCount = 0;
  const nowMs = Date.now();

  // Per-student atomic transaction prevents losing concurrent student practice writes or stars (Codex P0-01)
  await Promise.all(
    rankedEntries.map(async (entry) => {
      const ref = progressDocRef(entry.studentUid);
      const awarded = await runTransaction(firestore, async (tx) => {
        const snap = await tx.get(ref);
        const prev = snap.exists()
          ? mapProgressDoc(snap.data() as Record<string, unknown>)
          : emptyProgress();

        if (prev.awardedSessionIds.includes(sessionId)) {
          return false;
        }

        const earned = computeRecapPoints(entry, sessionKind);
        const nextBadges = { ...prev.badgeCounts };
        for (const prize of entry.prizes) {
          nextBadges[prize] = (nextBadges[prize] ?? 0) + 1;
        }

        const vaultSet = new Set(prev.vaultPuzzleIds);
        const masteredSet = new Set(prev.masteredPuzzleIds);
        for (const pid of entry.missedPuzzleIds) {
          vaultSet.add(pid);
          masteredSet.delete(pid);
        }

        const awardRecord: AwardRecord = {
          id: `${sessionId}-${entry.studentUid}`,
          sessionId,
          classId,
          title,
          prizes: [...entry.prizes],
          pointsEarned: earned,
          accuracyPct: entry.accuracyPct,
          solvedCount: entry.solvedCount,
          awardedBy: actorUid,
          awardedAtMs: nowMs,
        };

        tx.set(ref, {
          schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
          totalPoints: prev.totalPoints + earned,
          classroomStars: prev.classroomStars,
          badgeCounts: nextBadges,
          recentAwards: [awardRecord, ...prev.recentAwards].slice(
            0,
            MAX_RECENT_AWARDS
          ),
          awardedSessionIds: [sessionId, ...prev.awardedSessionIds].slice(
            0,
            MAX_AWARDED_SESSIONS
          ),
          vaultPuzzleIds: Array.from(vaultSet),
          masteredPuzzleIds: Array.from(masteredSet),
          reviewSchedule: pruneReviewSchedule(prev.reviewSchedule, vaultSet, nowMs),
          stats: {
            ...prev.stats,
            recapsCompleted: prev.stats.recapsCompleted + 1,
          },
          updatedAt: serverTimestamp(),
        });
        return true;
      });
      if (awarded) awardedCount += 1;
      else skippedCount += 1;
    })
  );

  return { awardedCount, skippedCount };
}

const SRS_STEPS_DAYS = [1, 3, 7, 14, 30] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

function nextSrsInterval(currentDays: number): number {
  for (const step of SRS_STEPS_DAYS) {
    if (step > currentDays) return step;
  }
  return SRS_STEPS_DAYS[SRS_STEPS_DAYS.length - 1];
}

/**
 * Returns puzzle IDs from `candidateIds` that are due for spaced-repetition review today:
 * prioritized by (1) Study Vault misses, (2) overdue scheduled reviews, (3) newly assigned unpracticed puzzles.
 */
export function getDueReviewPuzzleIds(
  progress: AcademyProgressDoc,
  candidateIds: readonly string[],
  nowMs = Date.now()
): string[] {
  const vaultSet = new Set(progress.vaultPuzzleIds);
  const masteredSet = new Set(progress.masteredPuzzleIds);

  const dueVault: string[] = [];
  const dueScheduled: string[] = [];
  const unpracticed: string[] = [];

  for (const id of candidateIds) {
    if (vaultSet.has(id)) {
      dueVault.push(id);
      continue;
    }
    const sched = progress.reviewSchedule[id];
    if (sched) {
      if (sched.nextDueMs <= nowMs) {
        dueScheduled.push(id);
      }
    } else if (!masteredSet.has(id)) {
      unpracticed.push(id);
    }
  }

  return [...dueVault, ...dueScheduled, ...unpracticed];
}

/**
 * Teacher live classroom reward: awards +1 Classroom Star & +5 growth points
 * directly to a student's growth profile.
 */
export async function awardClassroomStar(params: {
  studentUid: string;
  classId: string;
  title: string;
  actorUid: string;
}): Promise<{ classroomStars: number; totalPoints: number }> {
  const { studentUid, classId, title, actorUid } = params;
  const firestore = requireDb();
  const ref = progressDocRef(studentUid);
  const nowMs = Date.now();

  return runTransaction(firestore, async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists()
      ? mapProgressDoc(snap.data() as Record<string, unknown>)
      : emptyProgress();
    const nextStars = prev.classroomStars + 1;
    const nextPoints = prev.totalPoints + 5;

    const awardRecord: AwardRecord = {
      id: `star-${nowMs}-${studentUid}`,
      classId,
      title: title.trim() || 'Classroom Star',
      prizes: [],
      pointsEarned: 5,
      awardedBy: actorUid,
      awardedAtMs: nowMs,
    };

    tx.set(ref, {
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      totalPoints: nextPoints,
      classroomStars: nextStars,
      badgeCounts: prev.badgeCounts,
      recentAwards: [awardRecord, ...prev.recentAwards].slice(
        0,
        MAX_RECENT_AWARDS
      ),
      awardedSessionIds: prev.awardedSessionIds,
      vaultPuzzleIds: prev.vaultPuzzleIds,
      masteredPuzzleIds: prev.masteredPuzzleIds,
      reviewSchedule: prev.reviewSchedule,
      stats: prev.stats,
      updatedAt: serverTimestamp(),
    });

    return { classroomStars: nextStars, totalPoints: nextPoints };
  });
}

/**
 * Records a single Practice or Study Vault puzzle outcome for a student atomically.
 * - Clean first try -> +3 pts + mastered (highest reward; mistakes are NEVER rewarded more than clean solves!)
 * - Clearing an older mistake from Vault on a later day -> +2 pts + mastered
 * - Miss / assisted solve -> adds puzzleId to vaultPuzzleIds[] & resets SRS interval to 1 day (0 pts)
 */
export async function recordWorkbookPuzzleOutcome(params: {
  uid: string;
  puzzleId: string;
  solvedClean: boolean;
  fromVault?: boolean;
}): Promise<{ pointsAdded: number; clearedFromVault: boolean }> {
  const { uid, puzzleId, solvedClean, fromVault = false } = params;
  const firestore = requireDb();
  const ref = progressDocRef(uid);
  const nowMs = Date.now();

  return runTransaction(firestore, async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists()
      ? mapProgressDoc(snap.data() as Record<string, unknown>)
      : emptyProgress();

    const vaultSet = new Set(prev.vaultPuzzleIds);
    const masteredSet = new Set(prev.masteredPuzzleIds);
    const nextSchedule = { ...prev.reviewSchedule };
    let pointsAdded = 0;
    let clearedFromVault = false;
    let nextPracticeSolved = prev.stats.practiceSolved;
    let nextVaultMastered = prev.stats.vaultMasteredCount;

    if (solvedClean) {
      nextPracticeSolved += 1;
      const wasInVault = vaultSet.has(puzzleId);
      const sched = nextSchedule[puzzleId];
      // Prevent same-session fail -> retry -> immediate mastery farming (Claude P0-3)
      const dueForMastery = !sched || sched.nextDueMs <= nowMs;
      if (wasInVault) {
        if (dueForMastery || fromVault) {
          vaultSet.delete(puzzleId);
          masteredSet.add(puzzleId);
          clearedFromVault = true;
          nextVaultMastered += 1;
          pointsAdded += 2;
        }
      } else if (!masteredSet.has(puzzleId)) {
        masteredSet.add(puzzleId);
        pointsAdded += 3;
      }
      if (dueForMastery || !wasInVault) {
        const prevInterval = sched?.intervalDays ?? 0;
        const nextInterval = nextSrsInterval(prevInterval);
        nextSchedule[puzzleId] = {
          intervalDays: nextInterval,
          nextDueMs: nowMs + nextInterval * DAY_MS,
        };
      }
    } else {
      vaultSet.add(puzzleId);
      masteredSet.delete(puzzleId);
      nextSchedule[puzzleId] = {
        intervalDays: 1,
        nextDueMs: nowMs + DAY_MS,
      };
    }

    tx.set(ref, {
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      totalPoints: prev.totalPoints + pointsAdded,
      classroomStars: prev.classroomStars,
      badgeCounts: prev.badgeCounts,
      recentAwards: prev.recentAwards,
      awardedSessionIds: prev.awardedSessionIds,
      vaultPuzzleIds: Array.from(vaultSet),
      masteredPuzzleIds: Array.from(masteredSet),
      reviewSchedule: pruneReviewSchedule(nextSchedule, vaultSet),
      stats: {
        ...prev.stats,
        practiceSolved: nextPracticeSolved,
        vaultMasteredCount: nextVaultMastered,
      },
      updatedAt: serverTimestamp(),
    });

    return { pointsAdded, clearedFromVault };
  });
}

/**
 * Records a self-practice Rush session from Student Workbook atomically:
 * updates rushBestScore, practiceSolved, adds missed puzzles to Study Vault,
 * and awards light self-practice points (+2 per clean solve).
 */
export async function recordWorkbookRushSession(params: {
  uid: string;
  solvedCount: number;
  cleanFirstTryCount: number;
  missedPuzzleIds: readonly string[];
}): Promise<{ pointsAdded: number }> {
  const { uid, solvedCount, cleanFirstTryCount, missedPuzzleIds } = params;
  const firestore = requireDb();
  const ref = progressDocRef(uid);

  return runTransaction(firestore, async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists()
      ? mapProgressDoc(snap.data() as Record<string, unknown>)
      : emptyProgress();

    const vaultSet = new Set(prev.vaultPuzzleIds);
    const masteredSet = new Set(prev.masteredPuzzleIds);
    for (const pid of missedPuzzleIds) {
      vaultSet.add(pid);
      masteredSet.delete(pid);
    }

    const pointsAdded = Math.max(0, cleanFirstTryCount) * 2;

    tx.set(ref, {
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      totalPoints: prev.totalPoints + pointsAdded,
      classroomStars: prev.classroomStars,
      badgeCounts: prev.badgeCounts,
      recentAwards: prev.recentAwards,
      awardedSessionIds: prev.awardedSessionIds,
      vaultPuzzleIds: Array.from(vaultSet),
      masteredPuzzleIds: Array.from(masteredSet),
      reviewSchedule: pruneReviewSchedule(prev.reviewSchedule, vaultSet),
      stats: {
        ...prev.stats,
        practiceSolved: prev.stats.practiceSolved + Math.max(0, solvedCount),
        rushBestScore: Math.max(prev.stats.rushBestScore, solvedCount),
      },
      updatedAt: serverTimestamp(),
    });

    return { pointsAdded };
  });
}

/**
 * Adds one or more puzzleIds directly into the user's personal Study Vault atomically (for SRS re-drilling).
 */
export async function addPuzzlesToStudyVault(
  uid: string,
  puzzleIds: readonly string[]
): Promise<number> {
  if (puzzleIds.length === 0) return 0;
  const firestore = requireDb();
  const ref = progressDocRef(uid);
  const nowMs = Date.now();

  return runTransaction(firestore, async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists()
      ? mapProgressDoc(snap.data() as Record<string, unknown>)
      : emptyProgress();
    const vaultSet = new Set(prev.vaultPuzzleIds);
    const masteredSet = new Set(prev.masteredPuzzleIds);
    const nextSchedule = { ...prev.reviewSchedule };
    let added = 0;

    for (const pid of puzzleIds) {
      if (!pid) continue;
      if (!vaultSet.has(pid)) added += 1;
      vaultSet.add(pid);
      masteredSet.delete(pid);
      nextSchedule[pid] = {
        intervalDays: 1,
        nextDueMs: nowMs,
      };
    }

    tx.set(ref, {
      schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
      totalPoints: prev.totalPoints,
      classroomStars: prev.classroomStars,
      badgeCounts: prev.badgeCounts,
      recentAwards: prev.recentAwards,
      awardedSessionIds: prev.awardedSessionIds,
      vaultPuzzleIds: Array.from(vaultSet),
      masteredPuzzleIds: Array.from(masteredSet),
      reviewSchedule: pruneReviewSchedule(nextSchedule, vaultSet, nowMs),
      stats: prev.stats,
      updatedAt: serverTimestamp(),
    });

    return added;
  });
}

/**
 * Fetches Study Vault miss frequencies across all enrolled students in a class
 * (1 small read per student) so teachers can auto-build a Term Grand Challenge
 * prioritized by the class's historically most-missed problems.
 */
export async function fetchClassHistoricalVaultCounts(
  studentUids: readonly string[]
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (studentUids.length === 0) return counts;
  const snaps = await Promise.all(
    studentUids.map((uid) => getDoc(progressDocRef(uid)).catch(() => null))
  );
  for (const snap of snaps) {
    if (!snap || !snap.exists()) continue;
    const prog = mapProgressDoc(snap.data() as Record<string, unknown>);
    for (const pid of prog.vaultPuzzleIds) {
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
  }
  return counts;
}
