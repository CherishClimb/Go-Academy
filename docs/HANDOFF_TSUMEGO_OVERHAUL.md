# Handoff & Overhaul Plan — Fun with Go Academy (Tsumego Solver & Problem Bank)

> **Date:** 2026-12-31  
> **Base Commit:** `38a588c` (`main`, synced with `origin/main`)  
> **Prepared for:** Claude (implementation)  
> **Inputs Merged:** Codex Audit #1 (KataGo pipeline), Codex Audit #2 (Problem Bank UI & Import/Export), Claude Empirical Audit (`guanzipu_kata1000v.json` + local `b18` benchmarks + `audit/tsumego_bench.py`), and User's new Problem Pool UX requirements.

---

## 1. Current Repository & Deployment State

- **Workspace:** `c:\Users\viven\Desktop\Fun with Go Academy` (React 19 + Vite 8 + TypeScript + Tailwind v4 + Firebase Auth/Firestore/Hosting + Cloud Run FastAPI/KataGo)
- **Companion App (Read-Only Reference):** `c:\Users\viven\Desktop\Fun_with_Tsumeg` (specifically `src/utils/puzzlePacks.ts`, `src/utils/puzzleValidator.ts`, `src/utils/sgfParser.ts`, `src/components/PackImporterModal.tsx`)
- **Local Benchmark Script (gitignored):** `audit/tsumego_bench.py` (created during Claude's audit; ready for 100-problem ablation testing)
- **Firebase Hosting:** Live at `https://fun-with-go-academy.web.app` (currently deployed at `4cabe15`)
- **Cloud Run Services (NOT YET redeployed for `bd25825..38a588c` — deploy once after Phase 1 refactor):**
  - GPU: `katago-review-gpu` (`europe-west1`, NVIDIA L4, `b18c384nbt`) → `cd ~/Go-Academy && git pull && cd cloudrun-katago && bash deploy.sh`
  - CPU: `katago-score-cpu` (`europe-west4`, 2 vCPU, `b10c128`) → `cd ~/Go-Academy/cloudrun-katago-score && bash deploy.sh`
- **Data Warning:** User's existing `Downloads/guanzipu_kata1000v.json` has `source` accidentally set to `"Lee Chang-ho's Selected Life and Death Go Problems"` on all 1,474 entries — remind user to fix or re-export before importing into Fun with Tsumego or Firestore!

### Non-Negotiable Product Invariants
1. **Zero "AI" / "KataGo" wording in student-facing UI** (Tab 3 `SgfAutoSolveView` is Admin-only).
2. **Trilingual UI:** `EN | DE | 中文` (`src/i18n/en.ts`, `de.ts`, `zh.ts`).
3. **Problem Pool 3 Sections:** `⚔️ 实战精选` (`real_game`) · `✨ 学院原创` (`original`) · `📚 经典死活名谱` (`classical` — independent book packs, never scattered).
4. **Windows PowerShell 5.1 dev environment** (`;` instead of `&&`), Node tests run via `node --experimental-strip-types --test tests/*.test.ts`.

---

## 2. Prioritized Implementation Plan (4 Phases)

### Phase 1 — Backend KataGo Solver Cleanup & Real Bug Fixes
**Files:** `cloudrun-katago/analyzer.py`, `cloudrun-katago/tsumego_frame.py`, `cloudrun-katago/main.py`, `cloudrun-katago-score/scorer.py`, `cloudrun-katago-score/tsumego_frame.py`, `cloudrun-katago-score/main.py` (extract shared core helper or keep strictly synchronized + add Python unit tests in `cloudrun-katago/tests/test_solver.py`).

1. **P0 · Fix `select` + buffered `readline()` pipe timeout/deadlock (`analyzer.py:89–92`, `scorer.py:242–249`)**
   - *Bug:* Mixing `select.select([proc.stdout], ...)` with Python's buffered text `readline()` hangs until timeout when multiple JSON lines arrive in one OS read buffer (affects BOTH Stage-2 concurrent responses AND full-game `/analyze`).
   - *Fix:* Read from a dedicated daemon reader thread pushing lines into a `queue.Queue` (or raw `os.read` line-splitter on binary stdout) with `queue.get(timeout=remaining)`.
2. **P0 · Remove fabricated scores, candidate truncation, shallow PV overwrite, and false `deepRefuted`**
   - *Filter before slicing (`analyzer.py:424–428`, `scorer.py`):* Iterate all `moveInfos`, skip `pass`/invalid/ko points first, then collect candidates — never lose valid moves because `pass` occupied a slot.
   - *Stop dropping valid Stage-1 candidates (`analyzer.py:472–519, 651`):* Do NOT cap `right_list` at 2 and discard remaining moves via `wrong_pool[:target_wrong]`. Preserve all verified Stage-1 candidates; Stage-2 only enriches selected candidates without deleting others.
   - *Delete policy-injected fabricated scores (`analyzer.py:509–513`, `scorer.py`):* Never inject `-8.0` / `-20%` fake numbers. If a move is not searched, do not emit synthetic metrics; if Stage-2 times out, omit or mark `unverified`.
   - *Atomic Stage-2 updates (`analyzer.py:616, 638`):* Update `(pv, winrate, scoreLead, visits)` **atomically together** ONLY when `sub_actual_visits >= root_mv_visits`. Never overwrite an 800v root PV with a 500v Stage-2 PV just because `len(opp1_pv) > len(cand["pv"])`!
   - *Fix `deepRefuted` (`analyzer.py:647`):* Only set `deepRefuted = True` if after Stage-2 the candidate's score is actually worse than top by a meaningful margin (never mark a promoted #1 move `deepRefuted`).
   - *Require verified `opp2_visits` (`analyzer.py:630`):* Only include `extraPvs` when `opp2_visits >= max(12, int(sub_actual_visits * 0.08))` (no 1-visit noise defenses).
   - *Preserve KataGo native `order` & remove broken `0.3`-pt bucketing (`analyzer.py:446–462`):* Preserve `order` from KataGo's `moveInfos`; stop triple-sorting with conflicting thresholds across GPU/CPU/Frontend.
3. **P0 · Make Dynamic Komi & Ko-Threat Gadget Opt-In (Default OFF) + Fix Two-Color Perimeter Framing**
   - *Dynamic Komi (`analyzer.py:288–345`, `scorer.py:503`):* Add `useDynamicKomi: bool = False` (default **OFF**, fixed komi `7.5` or SGF `KM[...]`). When enabled, use ≥ 40 visits (not 16v/8-thread) and ALWAYS return `effectiveKomi` and `probeScoreLead` in the JSON response so the UI never displays unreferenced numbers.
   - *Ko-Threat Gadget (`tsumego_frame.py:234–244`):* Add `includeKoThreat: bool = False` (default **OFF** for general/Guanzipu solving) and optional `koThreatSide: Literal["opp", "self"] = "opp"`. When enabled and a PV hits a ko point, return `pvTruncatedByKo: true` rather than silently truncating to 1 move.
   - *Two-Color Open Perimeter Detection (`tsumego_frame.py:56–90, 259–264`):* Claude's empirical audit showed 38% of Guanzipu (415/1083) have BOTH colors facing the open board — wrapping them in a single-color wall dropped hit rate from 62.2% → 27.9% and increased score imbalance from 14 → 46 pts. Detect whether one color clearly encloses the open perimeter (e.g. ≥ 75% of open-perimeter stones); if two-color open, **skip single-color wall by default** (unless teacher manually forces `wallColor = 'B' | 'W'`) and return `frameSkippedReason: "two_color_perimeter"`.
   - *Rotation Equivalence & Liberty Validation (`tsumego_frame.py:299–313`):* Normalize corner/side orientation before placing frame stones/eye-holes and inverse-transform after, so 90°/180° rotations produce identical frames. Validate every generated stone chain has ≥ 2 liberties; if validation fails, fall back cleanly to unframed search.
   - *Optional Original-Move Verification:* Accept optional `extraVerifyMoves: list[str]` (e.g. original SGF first move GTP) so when comparing against an original book answer, KataGo can evaluate the original move with equal visits rather than dropping it when prior is low.
   - *Fix `ruleset` & `komi` passthrough:* Respect `japanese` / `chinese` and `komi` passed from frontend/SGF.

---

### Phase 2 — SGF Parser, Stable IDs & Lossless `moves`-Tree Model
**Files:** `src/lib/sgfAutoSolve.ts`, `src/lib/packExport.ts`, `src/services/positionCheckService.ts`

1. **P0 · Fix SGF Multi-Setup-Node Truncation, Rules/Komi, and Branch Classification (`sgfAutoSolve.ts`)**
   - *Setup prefix loop (`sgfAutoSolve.ts:707`):* Advance through ALL consecutive move-less setup nodes (`AB`/`AW`/`AE`/`PL`) rather than stopping as soon as `stones.length > 0`.
   - *Preserve `RU` & `KM`, detect `PL` conflicts (`sgfAutoSolve.ts:743–778`):* Parse and carry `ruleset` / `komi` on `ParsedSgfSolveItem`; detect Chinese `"白先"`/`"黑先"` in root comment when `PL` is omitted; if explicit `PL` conflicts with branch-1 color, record `turnConflict: true` and show a clear badge instead of silently overriding.
   - *Fix branch outcome inference (`sgfAutoSolve.ts:528–549`):* Do NOT mark `变化图` as `right`; do NOT let opponent `TE` property or `"黑1错误，白2正着"` flip a failure diagram into `right`.
   - *Book-tree error reporting (`sgfAutoSolve.ts:472`):* Return `{ items, failedChildren: Array<{ index, reason }> }` instead of silently swallowing failed child problems.
   - *Verify `5.sgf` & `360.sgf` edge cases* (inspect why they failed parsing if available in user's local Guanzipu folder, or harden SGF parser against empty/malformed properties).
2. **P0 · Stop Falsely Labeling Unverified Moves as `right` or `wrong` (`sgfAutoSolve.ts:886–929`)**
   - Remove redundant frontend re-sorting (trust backend canonical ordering + `order` / `visits`).
   - Never auto-mark the first legally surviving move as `right` if it fails visit verification (mark `unknown` for teacher review).
   - Never mark unverified / low-visit moves as `wrong` (`✕ 错解`) — mark `unknown` (`待确认`), because labeling an unverified move as "wrong" actively misleads students.
   - When an uploaded SGF already has a verified original answer, surface clearly that comparison checks **首手坐标一致** (`firstMoveMatch`), not full-tree proof.
3. **P0 · Permanent Stable IDs Across All Export/Import Formats (`sgfAutoSolve.ts:1310, 1791, 2149`)**
   - Assign stable `collectionId` and per-problem `id` once on initial ingest.
   - Carry the exact problem `id` and `collectionIndex` through `buildCollectionExport` (both `onlySolved: true` and `false`), `buildFunWithTsumegoExport`, `parseCollectionExportJson`, `parseSolvedJsonForPoolImport`, and `buildDraftFromSolvedCandidates`!
   - Never renumber filtered solved puzzles from `1..K` into new IDs (`0001/0002` shifting from Problem B to Problem C).
   - Never re-derive `collectionId` from `source = "Title (Author)"` when an explicit `collectionId` or ID prefix already exists.
4. **P0 · Lossless `moves`-Tree Round-Trip & Reversible Rank Mapping (`sgfAutoSolve.ts:1473, 1659, 1713`)**
   - Store the full `moves` tree as the source of truth on queue items when importing `_tsumego.json` / `_progress.json` (preserving 3rd-ply+ branches, comments, `pass`, `unknown`, `unlistedMoves`).
   - Leave missing `winrate` / `scoreLead` as `undefined` (NEVER fabricate `95% / +5.0` or `99%`).
   - Fix `mapPuzzleLevelToTsumegoRank('beginner')` → `{ difficulty: 'easy', aiRank: '20k' }` so `beginner → 20k → beginner` round-trips losslessly.
   - Support `第2卷` and `第二卷` in `extractVolumeKey`.
   - Preserve `licenseScope` / `isOriginal` provenance independently from `commercialUse` (update `firestore.rules` if needed or store explicit `licenseScope` field alongside required fields).

---

### Phase 3 — Firestore Storage Safety, Validation & Checkpoint Reliability
**Files:** `src/services/poolService.ts`, `src/components/VariationReviewModal.tsx`, `src/components/SgfAutoSolveView.tsx`, `src/pages/AuthorPage.tsx`, `src/pages/CurriculumPage.tsx`

1. **P0 · Fix `moves` / `movesJson` Dual-Field Shadowing & Preserve Audit Fields (`poolService.ts:89, 174, 216, 244`)**
   - In `buildPoolPayload` AND `syncVariationsToPool`:
     - When storing nested `moves` (≤ 8 plies): explicitly set `movesJson: deleteField()`.
     - When storing serialized `movesJson` (> 8 plies): explicitly set `moves: deleteField()`.
     - When clearing tree (`moves.length === 0`): explicitly set `moves: deleteField()`, `movesJson: deleteField()`, `rightMoves: []`, `wrongMoves: []`.
   - In `saveBatchToPool`: check existing docs (or use `createdAt` only on new docs) so re-importing never overwrites `createdBy` / `createdAt`; preflight single-doc UTF-8 byte size (< 900 KiB); detect **ID collision with different initial stones** and abort/report conflicts instead of silently overwriting a lecture's puzzle!
   - Report per-batch progress & exact failed range if batch #3 of 6 fails.
2. **P0 · Eliminate Malformed JSON Render Crashes & Wrong-Only `ready` Publishing**
   - In `CurriculumPage.tsx:2787`: validate EVERY puzzle with `normalizeDraftPuzzle` before passing to `VariationReviewModal` (zero raw `as AuthorDraftPuzzle[]` casts!).
   - In `VariationReviewModal.tsx:133`: deleting the last branch clears `moves: []`, `rightMoves: []`, `wrongMoves: []` so old answers cannot survive.
   - In `parseSolvedJsonForPoolImport` & `handleImportToPool`: require ≥ 1 `right` move to publish as `status: 'ready'` (skip or keep as `draft` with explicit warning).
   - Deduplicate `parsed.id` on ingest in `SgfAutoSolveView.tsx` so editing 1 item can never mutate duplicate rows.
3. **P0 · Monotonic Versioned Checkpoint & Destructive Action Guards (`SgfAutoSolveView.tsx`, `CurriculumPage.tsx`, `AuthorPage.tsx`)**
   - Stamp `{ savedAt: Date.now(), ... }` on BOTH IndexedDB and `localStorage`; on restore, read both and pick the strictly newer `savedAt`!
   - Flush pending checkpoint immediately on unmount / tab switch / `beforeunload` + every 5 solved items during batch runs; show accurate status (`待保存` / `已暂存` / `保存失败`).
   - Block late async restore from overwriting a fresh upload initiated before restore finished.
   - Parse uploaded SGFs completely BEFORE clearing old book metadata; replace `window.confirm` ("Cancel = Append") with an explicit 3-button prompt (`替换新书` / `追加到末尾` / `取消`).
   - Add explicit confirmation before `清空题集` (showing title, count, and backup reminder) and before deleting a pool puzzle card (listing any lectures currently referencing that puzzle!).
   - In `AuthorPage.tsx:1895`: if `savePuzzleToPool` fails, restore `current.id` to `dirtyReadyIds` so teacher can retry.

---

### Phase 4 — Problem Pool & Studio UX Overhaul (Includes User's New Requirements)
**Files:** `src/pages/CurriculumPage.tsx`, `src/components/SgfAutoSolveView.tsx`, `src/i18n/zh.ts`, `src/i18n/en.ts`, `src/i18n/de.ts`

1. **User Requirement · Problem Pool Preview Modal: `← 上一题` / `下一题 →` + Inline Variation Tree & Answer Editing (`CurriculumPage.tsx:4270+`)**
   - Add Prev/Next navigation buttons (`← 上一题` / `下一题 →`) + `第 X / N 题` counter + `ArrowLeft`/`ArrowRight` keyboard navigation across `visiblePool` inside `previewPuzzle` modal.
   - Add inline teacher tree-editing controls inside `previewPuzzle`:
     - Toggle selected branch outcome (`✓ 正解 ↔ ✕ 错解`)
     - Delete selected branch (using `deleteVariationBranch`)
     - Play new moves directly on the board and save as a new `✓ 正解` or `✕ 错解` branch (merged cleanly by full path via `mergeSequenceIntoTree`)
     - Persist changes directly to Firestore via `savePuzzleToPool` (rebuilding `rightMoves`/`wrongMoves` + atomic `moves`/`movesJson` write) and update local `pool` state immediately!
2. **Pool & Studio Ergonomics**
   - Change default `localPadding` in `SgfAutoSolveView.tsx` from `±1` → `±3` (reduces clipped follow-up moves on Guanzipu from 59 → 10).
   - Add `Japanese / Chinese` rule selector + `动态贴目` (default OFF) + `远程劫材` (default OFF) toggles cleanly inside Settings drawer, and display `effectiveKomi` / `wallColor` / `frameSkippedReason` transparently on solved cards.
   - Rename Pool heading from `自有原创题库池` → `题库池` across `zh.ts` / `en.ts` / `de.ts`.
   - Clarify Pool batch-select buttons: `选本页 (48题)` vs `选全部筛选结果 (N题)`.
   - Fix Pool Classical Book "一键整本定级": fetch full unfiltered book IDs by `collectionId` query (never silently rank only a filtered/truncated subset!) and support volume-based leveling (`上/中/下卷`, `第N卷`).
   - Add stale-request generation token on `fetchPool` so rapid filter clicks never let an older response overwrite a newer one.
   - In `SgfAutoSolveView`: remove duplicate left-bar `🏷 定级` button (keep top-bar `🏷 一键定级` only); paginate left queue (50/page) & do NOT hijack `selectedId` during batch runs; merge manual/adopted variations by full path instead of deleting existing branches on the same first move; label export menu clearly (`整本交换用 JSON` vs `SGF 桌面看谱（Fun with Tsumego 仅读首题）`).

---

## 3. Mandatory Verification & Acceptance Gates (Before Deploying!)

1. **Automated Tests (MUST ALL PASS):**
   - **Python (`pytest cloudrun-katago/tests/`):**
     - Pipe reader test: multi-line buffered stdout does NOT hang `select`.
     - Fake-engine tests: (a) 800v root PV is NOT overwritten by longer 500v Stage-2 PV; (b) policy-injected moves never leak `-8/-20%` on timeout; (c) promoted Stage-2 move does NOT carry `deepRefuted=true`; (d) rotation 180° produces identical normalized frame; (e) two-color open perimeter skips single-color wall by default.
   - **TypeScript (`node --experimental-strip-types --test tests/*.test.ts`):**
     - **Counterexample 1 (Stable IDs):** Book with A unsolved, B/C solved → export both `_progress.json` and `_tsumego.json` → re-import both → B and C keep identical IDs; lecture references never drift.
     - **Counterexample 2 (`moves` ↔ `movesJson`):** Save 2-ply → update to 10-ply → update back to 2-ply → read back always returns latest tree with zero shadowing.
     - **Counterexample 3 (Lossless native JSON):** Puzzle with 3rd-ply fork, `unknown`, `pass`, `unlistedMoves: 'uncovered'`, and `beginner` level round-trips through Studio & Pool without losing branches or flipping `beginner` → `15k-9k`.
     - **Counterexample 4 (Checkpoint version):** IDB holds old `v1`, IDB write fails, `localStorage` writes `v2` → restore picks `v2`.
     - **Counterexample 5 (Multi-setup SGF):** `(;SZ[19]PL[B]AB[aa];AW[bb];B[cc])` preserves BOTH `aa` and `bb`; malformed JSON array without `stones` returns clean validation error instead of crashing.
2. **Real 100-Problem Ablation Benchmark (Before Finalizing Frame Defaults):**
   ```bash
   python audit/tsumego_bench.py search --repo . --sgf-dir <guanzipu-dir> \
     --katago <katago-bin> --model <b18-model> --visits 1000 --limit 100 --out audit/results \
     --configs prod,no_ko,no_komi,no_stage2,no_frame,two_color,pad3,minimal
   ```
3. **Production Build & Deploy:**
   - Frontend: `npm run build` → `npx firebase-tools deploy --only hosting`
   - Backend GPU: `cd ~/Go-Academy && git pull && cd cloudrun-katago && bash deploy.sh`
   - Backend CPU: `cd ~/Go-Academy/cloudrun-katago-score && bash deploy.sh`
