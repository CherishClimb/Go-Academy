# Task Mini-Spec: Student Experience, Information Architecture & Live/Play E2E Verification

- **Date:** 2026-12-31
- **Status:** Planned (Next Milestone — after `docs/HANDOFF_TSUMEGO_OVERHAUL.md`)
- **Workflow:** Follows `docs/AI_ENGINEERING_WORKFLOW.md` & `docs/DECISIONS.md`

---

## 1. Goal (Directly Addressing User's Top 3 Pain Points)
Transform the student & class experience (`/academy/class/:classId`, `/academy`, `/game/:gameId`, Live Classroom) from cluttered and uncertain into **calm, unmistakable, minimal-copy, and E2E-verified**:

1. **Fix misleading navigation & landing state:**
   - Stop landing students on an empty `当前未在上课` coffee-cup screen that duplicates all other tabs underneath `📺 实时课堂`.
   - Separate class navigation into 4 crisp, single-purpose tabs (zero overlap, zero duplicate wording):
     - **`📝 作业` (Pure Homework — default landing tab when class is NOT live):** ONLY the 2 homework parts — ① After-School Play (target + quick play CTA) & ② IGS Homework link/note. Nothing else!
     - **`⚔️ 对弈` (Play):** Clean lobby for in-class & after-class games (including Beginner 9×9 Capture Go `吃子棋` with teacher-configured target X, plus 9×9 / 13×13 / 19×19).
     - **`👣 学习足迹` (Footprint & Growth):** Permanent chronological archive of ALL published **Class Summaries / Lesson Recaps / Reviewed Mistakes & Class Games**, paired cleanly with teacher-set Rank + Effort & Mastery bars.
     - **`📺 实时课堂` (Live Classroom):** Pure live interactive board when `isLive === true`. When the teacher clicks `开始上课`, show a prominent top live banner (`🔴 老师已开课 · 进入课堂`) across all tabs so students jump in with 1 click; when NOT live, keep it quiet and minimal.
2. **Cut verbose wording everywhere (60–70% copy reduction):**
   - Replace multi-sentence explanatory paragraphs across Student Home, Class tabs, Game Room, and Warm-up with crisp scannable titles, icons, and 1 short line (`EN | DE | 中文`, zero "AI"/"KataGo" wording).
3. **End-to-End Real-Browser Verification of Live Class + In-Class Play + After-Class Play:**
   - Build and run a concrete **2-session E2E verification suite** (Teacher + Student A + Student B) proving that:
     - Live online class (`开始上课` → board sync, variations, zoom/crop, empty board, teacher-selected SGF, live poll/warmup, `下课` → summary lands in Student's `👣 学习足迹`) works reliably with zero stale state or leakage.
     - In-class playing session (9×9 Capture Go target-X win + standard 9/13/19 play → auto-save → 1-click load onto teacher's live board) works smoothly.
     - After-class playing session (invite → accept → move sync → disconnect/refresh recovery → pass/resume/end-game scoring → resign → SGF save & replay without `两次停着后已结束` crash) works smoothly.

---

## 2. Single Source of Truth (SSOT)
- **Live Class State:** `classes/{classId}/classroom/live` (`isLive` ONLY toggled by explicit Teacher `开始上课` / `下课`).
- **Pure Homework Config:** `classes/{classId}` (`igsHomeworkNote`, `igsUrl`, `weeklyPlayTarget`, `captureGoTarget`) + student's own `games` query (`blackUid == uid || whiteUid == uid`).
- **Class Summaries / Footprint Archive:** Permanent per-session summary records under `classes/{classId}/lessonSummaries/{summaryId}` (or canonical `publishedRecaps` collection — confirm exact schema in Milestone Spec) so old class summaries NEVER get overwritten by next week's homework and always stay in `👣 学习足迹`.
- **Curriculum Structure:** Master Curriculum Tree (`5 Tiers × 5 Pillars` → Master Lectures) strictly decoupled from Class Releases so editing templates never breaks student footprints.

---

## 3. Non-Goals (Out of Scope for This Milestone)
- No built-in video/audio calling or chat (Zoom remains live video).
- No custom spaced-repetition homework engine (IGS remains homework practice).
- No gamification titles or student-editable ranks (teacher-only rank + Effort/Mastery bars).
- Do not modify `Fun_with_Tsumego` files.

---

## 4. Adversarial Counterexamples That MUST Be Verified Before Shipping
1. **Not-Live Landing:** Student opens `/academy/class/:classId` while `isLive === false` → lands cleanly on `📝 作业` (NOT empty `当前未在上课`); teacher clicks `开始上课` → live banner appears in real time without page refresh → student enters `📺 实时课堂` and sees synced board.
2. **Homework vs Footprint Persistence:** Teacher publishes Lesson #1 summary, then next week updates Homework and publishes Lesson #2 summary → `📝 作业` shows ONLY current homework (Play + IGS), while `👣 学习足迹` permanently retains BOTH Lesson #1 and Lesson #2 summaries in chronological order.
3. **In-Class & After-Class 9×9 Capture Go (`吃子棋`):** Teacher sets capture target `X = 3` → Black captures 3 White stones → game ends immediately with exact winner & SGF saved → teacher opens that game on Live Classroom stage without triggering any scoring/pass error.
4. **Game Recovery & Replay:** Two students play a 9×9/13×13/19×19 game → pass, pass, **resume** (`allowResumeAfterPasses`) → play more moves → finish & score → refresh mid-game → open saved SGF in `ClassReviewPage` with ZERO `两次停着后已结束` crash (closing M1/M4/M8 open audit items if still pending).
5. **Cross-Student & Class Isolation:** Student from Class A cannot read Class B's live stage, summaries, or games; switching accounts clears all cached class/game state.

---

## 5. Verification Evidence & Status (2027-01-01)
- **Status:** Implemented, E2E-verified, pushed, and deployed.
- **Commits on `origin/main`:** `ea643ae` (`autosolve` human verification, original-book-first, pinned Go boards) · `c3c3dc1` (`student-ux` Homework/Footprint split, copy slimming, rules hardening, Emulator E2E suite)
- **Unit & Adversarial Tests:** `node --experimental-strip-types --test tests/*.test.ts` → **150 / 150 passed** (including `tests/studentExperience.test.ts` & `tests/autoSolveReview.test.ts`).
- **Production Build:** `npm run build` (`tsc -b && vite build`) → **0 errors**.
- **Independent Read-Only Audit (Workflow Rule 4):** Audited `firestore.rules`, `lessonSummaryService.ts`, `studentClassState.ts`, `ClassPage.tsx`, `ClassHomeworkPanel.tsx`, `StudentFootprintPanel.tsx`, `FootprintPuzzleReviewer.tsx`, `ProtectedRoute.tsx`, `AuthContext.tsx`, and `autoSolveReview.ts`. 0 P0 issues; all 6 P1 & 6 P2 findings consolidated in one pass with regression tests.
- **5-Scenario Real-Browser E2E (`Playwright` + local Firebase Auth & Firestore Emulators via `firebase emulators:exec --only auth,firestore --project demo-fwga "node e2e/run-e2e.mjs"`):** **4 / 4 test suites (all 5 acceptance scenarios) passed in 1.2m**, zero `pageerror`s.
- **Deploy Status:** Deployed to `fun-with-go-academy` (`firestore.rules` released + Firebase Hosting live at `https://fun-with-go-academy.web.app`, 33 files).
