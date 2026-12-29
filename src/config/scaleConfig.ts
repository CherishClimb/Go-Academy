/**
 * Centralized Scale & Capacity Configuration (20 -> 200 -> 500+ students).
 * Adjust these numbers as the academy grows without touching business logic or database schemas.
 * See `docs/SCALE_PLAYBOOK.md` for corresponding Firebase & Cloud Run scaling thresholds.
 */
export const SCALE_CONFIG = {
  /** Current additive schema version stamped on newly created core documents (backwards-compatible). */
  SCHEMA_VERSION: 1,

  /** Max recent games kept in the live per-class realtime listener (older games remain fetchable on demand). */
  CLASS_GAMES_LIVE_LIMIT: 60,

  /** Default page size for Problem Pool queries. */
  PROBLEM_POOL_PAGE_LIMIT: 200,

  /** Cap on spaced-repetition schedule entries inside `academyProgress/main` to stay well below Firestore's 1 MiB doc limit. */
  MAX_REVIEW_SCHEDULE_ITEMS: 500,

  /** Max docs per Firestore batch in SGF library imports. */
  SGF_BATCH_MAX_DOCS: 100,

  /** Max payload bytes per Firestore batch in SGF library imports (4 MiB safety margin under Firestore's 10 MiB limit). */
  SGF_BATCH_MAX_BYTES: 4 * 1024 * 1024,

  /** Max concurrent GPU auto-review jobs per admin tab (match Cloud Run `--max-instances`). */
  MAX_CONCURRENT_GPU_JOBS: 2,

  /** Chunk size for Firestore `in` queries (Firestore supports up to 30; keep 20 for comfortable safety margin). */
  FIRESTORE_IN_CHUNK_SIZE: 20,
} as const;
