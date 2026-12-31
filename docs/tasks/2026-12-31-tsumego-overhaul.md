# Task: Tsumego solver & problem bank overhaul (Phases 1–4)
- **Date / Owner Model:** 2026-12-31 · Claude
- **Plan:** `docs/HANDOFF_TSUMEGO_OVERHAUL.md`
- **Goal:** Answers produced in the Studio are honest (nothing unverified is shown as right/wrong), survive every export/import/save path unchanged, and can be reviewed and corrected directly in the Problem Pool.
- **Single Source of Truth:**
  - Solver ranking / Stage 2: `solver_core.py` (byte-identical in both Cloud Run folders). The frontend never re-sorts.
  - Answers of a problem: the `moves` tree. `candidates`, `rightMoves`, `wrongMoves` are derived views (`src/lib/solvedTree.ts`).
  - Problem identity: `collectionId` + `collectionIndex` + `id`, fixed at first ingest (`src/lib/problemIdentity.ts`).
  - Stored tree: exactly one of `moves` / `movesJson` (`src/lib/poolPayload.ts`).
  - Browser checkpoint: the copy with the highest `savedAt` (`src/lib/checkpointStore.ts`).
- **Non-Goals:** Firestore rules, auth, billing, new dependencies, student-facing practice flow, the companion app, deployment.
- **Adversarial Counterexamples to Test:**
  1. A burst of engine lines in one pipe read must not hang; a deeper root line is never overwritten by a shallower Stage-2 line.
  2. A unsolved, B/C solved → export and re-import both JSON formats → B and C keep their IDs.
  3. 2-ply → 10-ply → 2-ply → empty: reading back always returns the latest tree.
  4. Third-ply fork, `unknown`, pass, `uncovered`, `beginner` survive native JSON, Studio and Pool.
  5. IndexedDB holds v1, its next write fails, `localStorage` holds v2 → v2 is restored.
  6. Setup spread over several SGF nodes; JSON entries without stones; same ID with a different position.
- **Verification Evidence:** see below.

## Verification Evidence (2026-12-31)

| Check | Result |
|---|---|
| `node --experimental-strip-types --test tests/*.test.ts` | 106/106 |
| `pytest` (solver, both services, orchestrator) | 55/55 |
| `npm run build` | 0 errors |
| Pool preview, answer editing and book leveling in Edge, with in-memory data instead of Firestore | 30/30 |
| Studio settings, paging, batch run and restore in Edge, with a fake solver | 15/15 |
| Pipe reading on Linux (WSL) | old reader timed out after 1/40 turns; new reader 40/40 in 0.06 s |
| Guanzipu SGF files parsed | 1476/1476 (2 repaired with a warning) |
| `guanzipu_kata1000v.json` importable | 1474/1474 |

### Benchmarks against the book answers (Guanzipu, b18 network, laptop)

Raw network, no search, 300 problems:

| Setup | Top 1 | Top 5 | Compared with new defaults |
|---|---|---|---|
| New defaults | 45 % | 85 % | |
| Old settings | 35 % | 81 % | better on 17, worse on 47 (p < 0.01) |
| No frame at all | 43 % | 83 % | better on 13, worse on 18 (p = 0.47) |

Search with 200 visits, Stage 2 off, 24 problems:

| Setup | Book move first | Compared with new defaults |
|---|---|---|
| New defaults | 46 % | |
| Old settings | 29 % | better on 1, worse on 5 (p = 0.22) |

The new defaults beat the old settings on raw network output. The search sample points the same way but is too small to prove it. The frame itself shows no significant gain over no frame.

### Open

- The plan's 100-problem, 1000-visit ablation has not been run; it needs a GPU. Until then the defaults rest on the numbers above.
- Not tested: live Firestore, the built Docker images, and Cloud Run.
- `AI_ENGINEERING_WORKFLOW.md` asks for one independent review by another model before production; still to be done.
- The pool list loads at most 3,000 documents (unchanged), so a larger pool is cut off without a notice. Whole-book actions are not affected.
- `guanzipu_kata1000v.json` names the wrong book in `source` and in its ID prefix. The import warns; correct the name and collection ID in the Studio first.
