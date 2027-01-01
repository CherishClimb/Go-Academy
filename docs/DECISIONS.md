# Architecture & Engineering Decision Log (ADR)

> **Purpose:** Permanent institutional memory for **Fun with Go Academy**. Every AI agent (Claude, Codex, Antigravity) MUST read this before changing solver, storage, import/export, or curriculum code so resolved mistakes are never repeated.

---

### ADR-001 · Zero "AI" / "KataGo" Wording in Student-Facing UI
- **Decision:** Never show "AI", "KataGo", or engine jargon on any student-facing screen. Keep internal analytics/auto-solve tools strictly scoped to active `teacher` / `admin` views.
- **Reason:** Pedagogical trust and clean Academy UX (`EN | DE | 中文`).

### ADR-002 · Problem Pool 3-Section Isolation & Independent Classical Book Packs
- **Decision:** Problem Pool (`problemPool`) is strictly organized into 3 sections: `⚔️ 实战精选` (`real_game`), `✨ 学院原创` (`original`), and `📚 经典死活名谱` (`classical`). Classical/external books MUST stay grouped as independent book packs via `collectionId` + `collectionIndex`, never scattered into original puzzles.
- **Reason:** Teachers need clean separation between real-game extracts, proprietary Academy originals, and classical collections (Guanzipu, Gokyo Shumyo, etc.).

### ADR-003 · Permanent Stable IDs Across All Export / Import Formats
- **Decision:** Once a book (`collectionId`) and problem (`id`) are ingested, that exact ID MUST be preserved unchanged across `_progress.json`, `_tsumego.json`, Studio Pool import, and Pool direct JSON import. Never re-index filtered solved subsets into `0001/0002`, and never re-derive `collectionId` from formatted `source` strings like `"Title (Author)"`.
- **Reason:** Re-indexing shifted `book-*-0002` from Problem B to Problem C across formats, silently corrupting Lectures referencing `0002` (caught in Codex Audit #2).

### ADR-004 · Single Canonical Storage Representation for `moves` vs `movesJson`
- **Decision:** Firestore has a hard 20-level nesting cap. Trees ≤ 8 plies store in `moves` (and MUST explicitly delete `movesJson` via `deleteField()`); trees > 8 plies store in `movesJson` (and MUST explicitly delete `moves` via `deleteField()`). Clearing all branches MUST explicitly clear `moves`, `movesJson`, `rightMoves: []`, and `wrongMoves: []`.
- **Reason:** Writing `movesJson` with `{ merge: true }` without deleting an older `moves` field caused the stale 2-ply tree to permanently shadow the new 10-ply tree (caught in Codex Audit #2).

### ADR-005 · Canonical `moves` Tree as Source of Truth & Reversible Rank Mapping
- **Decision:** The full `VariationMoveNode[]` tree is the single source of truth for editing, round-trip import/export, and publishing (preserving 3rd-ply+ branches, comments, `pass`, `unknown`, `unlistedMoves`). Never fabricate synthetic `winrate`/`scoreLead` values for unmeasured or manual moves. Rank mapping to Fun with Tsumego MUST be reversible (`beginner` ↔ `20k`, NOT `15k`).
- **Reason:** Rebuilding from flattened candidates dropped deep branches and silently converted `beginner → 15k → 15k-9k` (caught in Codex Audit #2).

### ADR-006 · KataGo Tsumego Pipeline: Empirical Simplicity Over Stacked Heuristics
- **Decision:**
  1. **Dynamic komi** and **far-corner ko-threat gadget** MUST be opt-in toggles (**default OFF**); fixed komi (`7.5` or SGF `KM[...]`) and default `localPadding = ±3` are the baseline.
  2. **Single-color Tsumego Frame** MUST only auto-apply when one color clearly encloses the open perimeter; two-color open-perimeter problems (38% of 《官子谱》) MUST skip single-color framing by default unless manually overridden.
  3. **No fabricated scores, no silent truncation, no shallow PV overwrite, and no labeling unverified moves as `wrong` or `right`.** Stage-2 updates `(pv, winrate, scoreLead, visits)` atomically ONLY when `sub_visits >= root_visits`.
  4. **Never mix `select.select()` with buffered Python `readline()`** on KataGo stdout pipes.
  5. **Original SGF answers** are treated as default reference when present; KataGo flags discrepancies for human verification rather than silently auto-overwriting.
- **Reason:** Proven by Codex Audit #1 (fake-engine counterexamples) + Claude Empirical Audit (`guanzipu_kata1000v.json` + local `b18` benchmarks: single-color wall hit rate 62.2% vs two-color 27.9%; disabling dynamic komi improved policy hits +10/-2; `±3` reduced clipped follow-ups from 59 → 10).

### ADR-007 · Versioned Client Checkpoints & Safe Destructive Actions
- **Decision:** Browser auto-checkpoints stored across IndexedDB + `localStorage` fallback MUST carry a monotonic `savedAt` version and always restore the newest version; flush on tab switch / unmount / batch intervals. Every delete/clear action (Clear Collection, Delete Puzzle, Delete Book Pack) MUST require confirmation and warn about referencing Lectures.
- **Reason:** IDB write failure with `localStorage` fallback previously restored the older IDB record while displaying "Saved" (caught in Codex Audit #2).

### ADR-008 · One Tree, One Way to Edit It
- **Decision:** All answer edits (Studio, pool preview) go through `src/lib/solvedTree.ts`, and `rightMoves` / `wrongMoves` are always derived from the resulting `moves` tree. For saving, `moves: undefined` means "the caller knows nothing about the tree" (the stored one stays) and `moves: []` means "cleared on purpose" (every stored answer is removed). Moves searched too little are `unknown`: shown as 待确认, and in neither answer list. An automatic note that contradicts a changed outcome is removed; a teacher's own words stay.
- **Reason:** Each view used to edit its own copy of the answers, so branches and answer lists drifted apart, and a cleared tree came back from the older answer lists.

### ADR-009 · Book IDs Are Assigned Once; an ID Never Changes Its Position
- **Decision:** New book problems get `book-<collectionId>-0001` (`src/lib/problemIdentity.ts`), based on their number in the original book. An imported ID is kept unless the collection ID is deliberately changed, which makes a different book. A batch import is checked completely before its first write and refuses an ID that is already stored with other starting stones.
- **Reason:** Extends ADR-003. A silently replaced position would change lectures that reference that ID. To correct a position, delete the old problem first.
- **Refined 2027-01-01:** A number is never given out twice. The highest one counts the numbers inside existing IDs as well, and a book whose problems were all removed keeps it. Starting again at 1 needs "Replace" or "Clear".

### ADR-010 · Actions on a Whole Book Read the Whole Book
- **Decision:** Whole-book actions in the pool query by `collectionId` (`fetchBookPuzzles`) and show the real count before writing. They never use the list on screen, which may be filtered or cut off. Problems whose title names no volume keep their level when leveling by volume. Pool loads carry a request token, so an older response never replaces a newer one.
- **Reason:** With a level filter active, "level the whole book" ranked only the visible part, and by the wrong positions.

### ADR-011 · Saving One Pool Problem Is a Checked, Partial Update
- **Decision:** In the pool preview, saving answers writes only the answer fields and saving tags writes only the changed tags (`answerUpdate` / `tagUpdate` in `src/lib/poolPayload.ts`). Both run in a transaction. If the stored answers differ from the version the teacher opened, nothing is written; the teacher loads the newest version and keeps the moves just played. Batch imports read every document again inside the transaction that writes it. The side to move is part of a position's identity (extends ADR-009). Answers without a tree never change a problem that already has one, except in an explicit pack import or approval, where they become the tree. If an old document holds two different trees that both fit its answers, a teacher chooses.
- **Refined 2027-01-01:** Every write to an existing problem checks the position first, also `savePuzzleToPool` and tag saves. A tag that two people changed differently is a conflict. A save returns exactly the version it committed, so undo can never cover something saved a moment later. Whoever writes a tree writes the answer lists derived from it. An import compares each document with what it saw when it was checked; anything created, changed or deleted meanwhile stays as it is and is reported as not saved. Exception: whole-book levelling (`batchUpdatePoolLevels`) has no position check, because the level follows from the place in the book, which the ID fixes.
- **Reason:** Whole-document saves silently undid another teacher's work, and two imports running at the same time could mix two problems under one ID.

### ADR-012 · "Solved" Means a Confirmed Right Answer, Everywhere
- **Decision:** A problem counts as solved only if one first move is `right`. Engine moves are judged only with the service's `verified` flag or enough visits; missing figures mean `unknown`. Students meet one rule on every page (`judgeStudentMove` in `src/lib/warmupAdapter.ts`): an `unknown` move, or an unlisted move when `unlistedMoves` is `uncovered`, shows a notice, places no stone and records nothing. The original book is compared only when it states an answer. SGF is an export for other programs; JSON is the format to import again.
- **Refined 2027-01-01:** Every puzzle passes `prepareForStudents` before a student sees it, whether it comes from the pool, an uploaded set or a stored class session.
  1. A missing outcome is filled only from the answer lists or from marked moves below it (`resolveOutcomes`); otherwise it is `unknown`, never right.
  2. A line ends where the student would have no confirmed correct move. A confirmed first move therefore solves the problem even if the book line goes on unconfirmed.
  3. Passing is never required of a student, because the board has no button for it.
  4. A problem without a confirmed answer, or with two contradicting trees, is not graded at all.
  5. The tree decides over older answer lists, as it does for the teacher.
- **Comparison with the book:** only 2 of the 1475 answers in the Guanzipu files are stated; the others are simply the first line. The comparison stays (ADR-006, point 5), but such an answer is marked `assumed` and the screen says so.
- **Reason:** Unconfirmed moves were shown as solved, exported as the answer, or graded as right or wrong for students.

---

### ADR-013 · Pure Homework vs Permanent Idempotent Learning Footprint & Non-Auto-Switching Live Banner
- **Decision:** Student class navigation is strictly 4 single-purpose tabs (`📝 作业 | ⚔️ 对弈 | 👣 学习足迹 | 📺 实时课堂`, with legacy `?tab=workbook` → `homework` and role-aware `?tab=fourth` → `footprint`/`admin`; teachers have a 5th `⚙️ 学员与设置` tab). Offline students default to `📝 作业` (ONLY weekly play progress + IGS homework). When `isLive` flips `false → true`, show a real-time jump banner without ever auto-switching the active tab. Permanent per-session summaries archive idempotently to `classes/{classId}/lessonSummaries/{summaryId}` (`publishedAt` immutable on update in `firestore.rules`) with self-contained puzzle snapshots (`movesJson` for > 6 plies to stay within Firestore's 20-level cap, preserving `resolveOutcomes` & `otherMoves`) and reviewed game SGFs so editing or deleting source templates never breaks history.
- **Reason:** Overloading homework with lesson notes caused confusion and fragile template coupling; forced tab jumps disrupted active student tasks.

### ADR-014 · SGF Auto-Solve Human Verification (`humanVerified`) & Batch AI Skip Protection
- **Decision:** In the SGF Auto-Solve Studio (`SgfAutoSolveView` / `src/lib/autoSolveReview.ts`), problems with at least one confirmed non-pass right move (ADR-012) may be marked `humanVerified: true`. Batch KataGo runs automatically skip all `humanVerified` items (single-item re-run requires confirmation and clears the badge on success), and losing the last confirmed right move clears `humanVerified` automatically. `humanVerified` round-trips across checkpoints, `_progress.json`, `_tsumego.json` (`academy.humanVerified`), and Pool imports.
- **Reason:** Prevents wasting GPU/CPU compute or overwriting teacher-reviewed answers during subsequent batch passes.

#### Page review and answer changes
- The rendered page is the selection boundary (50 rows after filtering). Navigation, search and filter changes clear the selection and Shift anchor.
- A teacher can approve the page's explicit, complete book matches in one action. Compare every confirmed solution with the current `moves` tree, including colors and continuations.
- The first-move comparison remains a reading aid. Assumed, unresolved, truncated and pass-dependent lines need individual review.
- Changing a move or judgment invalidates the badge even if another right move remains. Notes, levels and tags alone preserve it.

### ADR-015 · Game Writes: Rule Budget, Simultaneous Taps, Stored State, Stable Paging
- **Decision:**
  1. Every allowed change of a game must pass `firestore.rules` with at least 200 of the 1000 expressions to spare. `e2e/game-rules.spec.ts` checks this for each role; a new kind of change needs a case there, allowed and refused. Look up the teacher once and pass the result on.
  2. All changes to a game go through `gameTransaction`, which repeats a write that the rules refused because somebody else wrote first.
  3. The stored pass count decides whether play goes on, not the count replayed from the moves (`src/lib/gameState.ts`). A game that already has a result can be scored again but not resumed. `judgedSummary` is shown only while it matches `result`.
  4. The stored `scoring` is the only score of a game in the scoring phase. Every screen shows it, players agree to it, and it becomes the result. It is computed again only when dead stones or the estimate setting change, which cancels earlier agreement.
  5. Pages of games are ordered by time and ID, and the cursor names both. Games pushed out of the live window stay on screen (`src/lib/classGamePages.ts`).
  6. Browser tests never reach production: local `demo-` project only, Cloud Run addresses blanked.
- **Reason:** Class teachers were refused ordinary actions because the rules had grown past the limit, while admin accounts hid the fault. The other points were reproduced with the 65-game corpus (`docs/tasks/2027-01-01-game-corpus-and-e2e-matrix.md`).
