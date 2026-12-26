# Phase 3 core layer

- `goEngine.ts` owns rule-validated play, handicap setup and immutable tree helpers.
  It imports no React, Firebase, or Academy modules; coordinates are zero-based x/y.
  Only 9, 13 and 19 boards are supported. Handicap is 0 or 2–9 (2–5 on 9x9).
  Rules are alternating turns, no suicide, simple ko, and termination after two passes.
  This is not a superko/scoring engine. Setup edits reset ko and pass history.
  Setup edits belong to separate non-move nodes; root edits are also supported.
- `sgf.ts` depends only on the engine. `parseSgf` returns `{ tree, metadata }`;
  `exportTreeToSgf(tree, metadata?)` and `exportGameToSgf(game)` produce UTF-8 FF4.
  AB/AW/AE, PL, moves, passes, markers, comments and branches are supported.
  Compressed point rectangles and legacy `tt` passes are accepted.
  Unknown properties are preserved; known metadata is accepted at the root only.
  The parser checks structure; tree replay/export additionally checks move legality.
  SGF collections, non-UTF-8 declarations and other board sizes are rejected.
  Imports/exports cap nesting at 128 and trees at 2000 nodes. Linear chains are iterative.
  A modified handicap setup must match HA, or be exported with handicap 0.
- `phase3.ts` defines Firestore documents; it contains no runtime application logic.
- `phase3Access.ts` shares actor authentication, class authorization and size checks.
  Actor UIDs must match Firebase Auth; transactions read only the caller's profile
  and parent class. Student directory access and friend/invite systems are absent.
- `boardService.ts` stores one live document per class. Teacher `nodes` are canonical.
  Students can replace only `studentNodes` and the cursor plus audit/version fields.
  Overlay IDs cannot shadow canonical IDs. Client validation checks every anchor,
  cycle, coordinate and replay. Child links are rebuilt from parent links on promotion.
  Clearing also recovers the cursor if it was in a student variation.
  Passing no student to selected_student revokes control to teacher_only/null.
  Tree mutators are synchronous, pure and return the new value; transaction retries
  can invoke them again. Explicit expectedVersion mismatches fail with a conflict.
  A typical student caller merges canonical and overlay nodes locally, uses engine
  helpers, then returns only the new overlay and activeNodeId, retaining teacher nodes.
  Teaching boards preserve SGF node data/PL but not game-header metadata such as KM
  or player names. `sourceGameId` can link back to the class game containing it.
- `gameService.ts` creates class-scoped open games, joins/cancels atomically, replays
  history before a move, and writes SGF on resignation or mutual pass. Either player
  may resign out of turn. Both pass events are saved; no score is inferred.
  `Finished (mutual pass)` is a descriptive result, not a standardized scored RE.
  Participants/class teachers/admins can toggle a finished game's review request;
  only class teachers/admins mark reviewed. All updates increment version.

## Spark budget and enforcement boundaries

- Each subscription uses one document listener, or one classId-only game query.
  Callers must unsubscribe on unmount/class switch; do not keep both lobby and game
  listeners active unnecessarily. Lobby results sort in memory, requiring no composite index.
- A typical mutation reads 3 documents (target, caller profile, class) and writes 1.
  Creation reads 2 and writes 1; optional source-game validation adds 1 read.
  Transaction retries and rule get/exists calls may add billable reads.
  Query initial reads scale with class game count; there is no pagination/archive job yet.
  No polling, per-node writes, background worker, paid service or new package is used.
- Documents have a 750000-byte client limit; games have a 1500-move cap.
  Export/reset large boards and archive old games operationally before growth warrants paging.
- Existing users/classes rules are unchanged. Added rules enforce active class membership,
  teacher-history isolation, immutable game identity, monotonic versions, turn ownership,
  append-only move history, pass counters and strict transition field allowlists.
- Firestore Rules cannot efficiently replay Go or recursively validate arbitrary maps.
  Student overlays are untrusted until client validation/promotion; malformed overlays can
  be cleared by a teacher. A modified client can submit illegal moves or forged SGF despite
  structural rule checks. These are classroom controls, not tournament anti-cheat guarantees.
  An authoritative server and emulator-tested policies are future hardening, not implemented.
- Pure Node tests do not execute Firestore Rules or Firebase transactions; no deployment
  or emulator verification is implied by passing typecheck/build. Validate policies in an
  emulator/project before production rollout; no Firebase configuration is changed here.

## Future extension points (not implemented)

- Multi-school tenancy: migrate class/game paths under a schoolId namespace with rules.
- Puzzle Rush/tournaments: reuse the pure engine and SGF; add mode-specific policy externally.
- Individual teaching-board answers: separate class-scoped submission documents and analytics.

References: [SGF FF4](https://www.red-bean.com/sgf/sgf4.html),
[Go SGF](https://www.red-bean.com/sgf/go.html),
[Firestore list operations](https://firebase.google.com/docs/reference/rules/rules.List).
