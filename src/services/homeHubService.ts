import {
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import type { BoardPoint, BoardStone } from '../components/AuthorGoBoard';

export type MiniGameModeId = 'liberties' | 'capture';
export type MiniGameDifficulty = 'easy' | 'normal';

export interface CustomGoTerm {
  id: string;
  name: string;
  pronunciation?: string;
  summary: string;
  tip?: string;
  boardSize?: 7;
  stones?: BoardStone[];
  highlightMove?: BoardPoint | null;
}

export interface CustomGoStory {
  id: string;
  title: string;
  era?: string;
  body: string;
  takeaway?: string;
}

export interface HomeHubConfigDoc {
  /** Ordered list of verified problemPool puzzle IDs chosen by teachers for Daily Puzzle rotation. */
  dailyPuzzleIds: string[];
  /** Optional pinned puzzleId from dailyPuzzleIds to display today regardless of calendar rotation. */
  pinnedPuzzleId: string | null;
  dailyPuzzleEnabled: boolean;
  /** Admin-controlled: whether handicap pairing/selection is enabled across the academy (default OFF). */
  handicapEnabled: boolean;
  miniGameEnabled: boolean;
  miniGameModes: MiniGameModeId[];
  miniGameDifficulty: MiniGameDifficulty;
  customTerms: CustomGoTerm[];
  customStories: CustomGoStory[];
  updatedBy: string;
  updatedAt: Timestamp | null;
}

export const DEFAULT_HOME_HUB_CONFIG: HomeHubConfigDoc = {
  dailyPuzzleIds: [],
  pinnedPuzzleId: null,
  dailyPuzzleEnabled: false,
  handicapEnabled: false,
  miniGameEnabled: true,
  miniGameModes: ['liberties', 'capture'],
  miniGameDifficulty: 'easy',
  customTerms: [],
  customStories: [],
  updatedBy: '',
  updatedAt: null,
};

function requireDb() {
  if (!db) {
    throw new Error('Firebase is not configured.');
  }
  return db;
}

const HOME_HUB_REF = () => doc(requireDb(), 'academyConfig', 'homeHub');

function mapConfig(data?: Record<string, unknown>): HomeHubConfigDoc {
  if (!data) return DEFAULT_HOME_HUB_CONFIG;
  const modesRaw: MiniGameModeId[] = Array.isArray(data.miniGameModes)
    ? data.miniGameModes.filter(
        (m): m is MiniGameModeId => m === 'liberties' || m === 'capture'
      )
    : ['liberties', 'capture'];
  return {
    dailyPuzzleIds: Array.isArray(data.dailyPuzzleIds)
      ? data.dailyPuzzleIds.filter((v): v is string => typeof v === 'string')
      : [],
    pinnedPuzzleId:
      typeof data.pinnedPuzzleId === 'string' && data.pinnedPuzzleId.trim()
        ? data.pinnedPuzzleId.trim()
        : null,
    dailyPuzzleEnabled:
      typeof data.dailyPuzzleEnabled === 'boolean'
        ? data.dailyPuzzleEnabled
        : false,
    handicapEnabled:
      typeof data.handicapEnabled === 'boolean' ? data.handicapEnabled : false,
    miniGameEnabled:
      typeof data.miniGameEnabled === 'boolean' ? data.miniGameEnabled : true,
    miniGameModes: modesRaw.length > 0 ? modesRaw : ['liberties', 'capture'],
    miniGameDifficulty:
      data.miniGameDifficulty === 'normal' ? 'normal' : 'easy',
    customTerms: Array.isArray(data.customTerms)
      ? (data.customTerms as CustomGoTerm[])
      : [],
    customStories: Array.isArray(data.customStories)
      ? (data.customStories as CustomGoStory[])
      : [],
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

/**
 * Subscribe to the single Spark-safe `academyConfig/homeHub` document (1 read).
 */
export function subscribeToHomeHubConfig(
  onData: (config: HomeHubConfigDoc) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!db) {
    onData(DEFAULT_HOME_HUB_CONFIG);
    return () => {};
  }
  return onSnapshot(
    HOME_HUB_REF(),
    (snap) => {
      onData(
        snap.exists()
          ? mapConfig(snap.data() as Record<string, unknown>)
          : DEFAULT_HOME_HUB_CONFIG
      );
    },
    (err) => {
      onError?.(err);
      onData(DEFAULT_HOME_HUB_CONFIG);
    }
  );
}

export async function saveHomeHubConfig(
  patch: Partial<Omit<HomeHubConfigDoc, 'updatedAt' | 'updatedBy'>>,
  actorUid: string
): Promise<void> {
  await setDoc(
    HOME_HUB_REF(),
    {
      ...patch,
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}
