# Task: 65-Game Corpus & E2E Scenario Matrix

- **Date / Owner Model:** 2027-01-01 · Claude
- **Goal:** Prove in-class and after-class play across all end states and past `CLASS_GAMES_LIVE_LIMIT = 60`, and leave clean local SGF files for testing the analysis pipeline later.
- **Single Source of Truth:**
  - Limits: `src/config/scaleConfig.ts`
  - Rules, scoring, SGF: `src/lib/goEngine.ts`, `src/lib/goScoring.ts`, `src/lib/sgf.ts`. The corpus calls these; it contains no rules or scores of its own.
  - Corpus: `e2e/seed-game-corpus.mjs` → `audit/e2e_sgf_corpus/` (gitignored)
  - Fixtures: `e2e/helpers/emulator.ts`, local emulator only
- **Non-Goals:** no production writes, no deploy, no GPU run, no change to `Fun_with_Tsumego`, no invented winrates or scores. (First version of this spec also excluded `firestore.rules`. Finding 1 cannot be fixed elsewhere, so the file is changed here, with the same permissions, and not deployed.)
- **Adversarial Counterexamples to Test:**
  1. All 65 games pass strict `parseSgf` and a move-by-move replay.
  2. Paging past 60 games gives no duplicate and no missing game, also when two games share one `updatedAt` at the page boundary and when a new game arrives after older pages were loaded.
  3. "Close all finished" changes only `finished` games.
  4. Legacy documents (no `ruleset`, `captureTarget`, `schemaVersion`) render, page, score and export.
  5. `audit/e2e_sgf_corpus/` never appears in `git status`.
  6. One pass, then teacher scoring, then "resume": play must continue.
  7. A teacher verdict that differs from the automatic one is the one students see.
  8. Every game change allowed by the rules stays below Firestore's limit of 1000 expressions, and every neighbouring change that must be refused is refused.

## Files

| File | Purpose |
|---|---|
| `e2e/seed-game-corpus.mjs` | Builds 65 legal games from fixed seeds, checks them, writes the SGF files, seeds the emulator. Refuses any target that is not a `demo-` project on this computer. |
| `e2e/game-scenarios.spec.ts` | 12 browser scenarios with up to three signed-in windows. |
| `e2e/game-rules.spec.ts` | 55 allowed and 49 refused game changes against the real `firestore.rules`. |
| `tests/gameCorpus.test.ts`, `tests/classGames.test.ts` | Corpus round trip; paging, resume, verdict. |

Corpus: 25 in class (8 active, 4 scoring, 13 finished), 40 after class (4 scheduled, 3 open, 6 active, 4 scoring, 21 finished, 2 cancelled). 56 have an SGF file; scheduled, open and cancelled games have none. The moves are synthetic but legal, and results come from `goScoring.ts`. They test the software, not playing strength.

```
node e2e/seed-game-corpus.mjs            # writes audit/e2e_sgf_corpus/
npx firebase-tools emulators:exec --only auth,firestore --project demo-fwga "node e2e/run-e2e.mjs"
```

The Firestore emulator needs Java 21 or newer. Java 8, the default on this computer, is too old.

## Findings

Findings 1 to 10 were reproduced before the fix; 11 to 13 were found by reading the code.

| # | Level | Finding | Fix | Test |
|---|---|---|---|---|
| 1 | P0 | A class teacher who is not an admin could not close finished games, decide an early-ended game, cancel a game, or edit and start a pairing. The rules needed more than 1000 expressions, and Firestore then refuses the write. Admin accounts need fewer, so only two actions failed for them. | The teacher is looked up once, only rules for the current status are examined, and fixed fields are validated at creation only. Permissions are unchanged. | `game-rules.spec.ts`, 200 expressions to spare |
| 2 | P0 | The score could change when the first player agreed. The program estimated open borders again, in a slightly different way. In 18 of 46 corpus positions the score changed, and sometimes the winner (`after-12`: B+11.5 became W+4.5). The game room, the in-class board and the record could show three different scores. | The stored score is the only one: it is shown, agreed to and recorded (`openScoring`, `storedScore`). Agreeing computes nothing. | unit + scenario |
| 3 | P1 | Two players tapping at the same moment (for example "agree"): one was refused with a technical error. The rules refuse an outdated version as "permission-denied", which the Firebase SDK does not retry. | `gameTransaction` tries again, up to three times. "Agree" applies only to the score the player saw. | one-pass scenario |
| 4 | P1 | One pass, teacher opens scoring, "resume": every later move failed with "Stored game state disagrees with move history". | `positionForNextMove` | unit + scenario |
| 5 | P1 | A pending game reopened for scoring could be "resumed" into a state where no move was accepted. | `canResumePlay`; button hidden | unit + scenario |
| 6 | P1 | After a teacher changed the verdict, students still saw the automatic winner. | `automaticVerdict` | unit + scenario |
| 7 | P1 | Paging lost a game when two shared one `updatedAt` at the page boundary. | Cursor of time and ID | unit + scenario |
| 8 | P1 | After older pages were loaded, each new game pushed one off the screen. A game cancelled later stayed visible. | `keepPushedOut`, `visibleClassGames` | unit + scenario |
| 9 | P1 | One tap on the small ✕ cancelled a running game for good, without a question. | Confirmation in three languages | 25-board scenario |
| 10 | P2 | "Load earlier games" was missing when the newest 60 contained no finished game. | Button no longer depends on the finished list | scenario |
| 11 | P2 | "Close all finished" hid failures, which also hid finding 1. | Shows how many failed | none |
| 12 | P2 | The browser suite used the production Cloud Run addresses from `.env.local`. | Addresses are blanked in `run-e2e.mjs`; the scenarios block every request that leaves the computer | every scenario |
| 13 | P3 | The GPU limit of 2 was written a second time in `StudentSgfLibraryPage`. | Uses `SCALE_CONFIG` | none |

**Open, not fixed.** An unfinished in-class game older than the newest 60 appears neither in the monitor nor in the class list. It is still in the SGF library once it has a move.

## Results

| Check | Result | Time |
|---|---|---|
| Unit tests (`tests/*.test.ts`) | 173 passed, 0 failed | 67 s |
| Python tests | 66 passed, 0 failed | 10 s |
| `npm run build` | 0 errors | 21 s |
| Browser suite, fresh emulators | 17 passed, 0 failed | 8 min 38 s |

Browser suite: 12 scenarios in `game-scenarios.spec.ts`, 4 tests in `student-experience.spec.ts`, 1 in `game-rules.spec.ts`. The computer was short of memory, so the times are upper values.

- 25 boards at once: the first board appeared after 2.2 to 6.5 s. This is the development server; the production build was not measured.
- Review page: 23 to 114 ms per move, also in the 358-move game.
- Both ZIP exports (the class's own games and the 8 imported files) were unpacked and every SGF replayed.
- `git status` does not list `audit/e2e_sgf_corpus/`.
- With the fix for finding 6 removed on purpose, its scenario failed, so the test does detect it.

Not covered: real phones and other browsers, more than three signed-in people at once, and the speed of production Firestore.

## Part C: GPU smoke batch (not run)

No game has been sent to the GPU service. Run these 8 games before any batch of 50 or more.

| File | Why |
|---|---|
| `in_class/in-01-capture3-black.sgf` | Capture Go, `B+C`, 7 moves, komi 0 |
| `after_class/after-21-handicap4-13x13.sgf` | `HA[4]`, White starts, 167 moves |
| `after_class/after-22-ko-fight.sgf` | Ko taken and taken back, 81 moves |
| `after_class/after-24-pass-resume.sgf` | Pass, pass, resume, play, finish, 81 moves |
| `after_class/after-25-short.sgf` | Only 6 moves |
| `after_class/after-26-long-19x19.sgf` | 358 moves: time limit |
| `after_class/after-27-japanese-13x13.sgf` | Japanese rules, komi 6.5, 169 moves |
| `after_class/after-31-early-pending.sgf` | Ended early, `RE[?]`, 38 moves |

None of the 8 has 0 moves. The service refuses such a file ("SGF contains no moves to analyze"), but the GPU instance still starts.

**Checklist (admin account)**

1. Open `/sgf-library`, choose a category other than "student", and import the 8 files. Expect "8 games added".
2. Analyse `after-25-short` alone first. This shows that sign-in, service and storage work, at the lowest cost.
3. Select the other 7, start the batch, and check the number in the confirmation.
4. While it runs, no more than 2 rows may be "running" (`MAX_CONCURRENT_GPU_JOBS`). Note the time per game.
5. Check every result:
   - [ ] `B+C`: no error. The engine plays normal Go and does not know the capture goal, so its "mistakes" are not meaningful here. Do not show them to students.
   - [ ] Pass, pass, resume: the analysis covers the moves after the two passes, and move numbers match the board.
   - [ ] 6 moves: finishes without an error; few or no key moments are fine.
   - [ ] Handicap: four black stones at the start, White moves first.
   - [ ] 358 moves: finishes within the 240 s limit for one request, or shows a clear error on its row.
   - [ ] `RE[?]`: no winner is invented.
6. Press "cancel queue" once while games are waiting: running ones finish, waiting ones do not start.
7. Reload the page: finished analyses are still there.
8. Continue with more games only if all points pass. Estimate the cost from the times in step 4. Otherwise record the file name and the message here.

Afterwards delete the 8 imported games from the library. They are test data.

## Before this goes live

- Deployed on 2027-01-02 from commit `30f333f`: first `firestore.rules`, then Hosting. The live files match the build and signed-out reads are refused (403). Closing a game as a class teacher who is not an admin was not tried in production.
- Games that are in the scoring phase during the deployment keep the score stored for them.
- Order: rules first, then Hosting. The new rules accept everything the current website writes.
