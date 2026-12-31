# Light AI Engineering Workflow — Mandatory Rules for All Agents

> **Applies to:** Every AI agent working on **Fun with Go Academy** (Claude, Codex, Antigravity, or any future model).  
> **Philosophy:** Keep the process lightweight (5 minutes of discipline per task), eliminate patch-on-patch regressions, and guarantee consistency across models and sessions.

---

## Rule 0 — Read Before Writing
Before starting any non-trivial task, read:
1. `AGENT.md` (core project principles & boundaries)
2. `docs/DECISIONS.md` (locked architectural decisions — **do NOT reverse or repeat solved mistakes without explicit user approval**)
3. Any active `docs/HANDOFF_*.md` relevant to the task

---

## Rule 1 — Mini-Spec First (Before Editing Code)
For any feature, bugfix touching ≥ 2 files, schema/storage change, or solver/algorithm change, write a short **Mini-Spec** (10–20 lines, either in `docs/tasks/YYYY-MM-DD-<slug>.md` or in the plan reply before coding):
1. **Goal:** What user-visible problem is solved (1–2 sentences).
2. **Single Source of Truth (SSOT):** Which data structure / module owns the canonical value (never duplicate sorting, thresholds, or dual storage fields without atomic cleanup).
3. **Non-Goals:** What is explicitly NOT touched in this task.
4. **3–5 Adversarial Counterexamples:** Specific failure / edge cases that MUST be proven via automated tests (e.g., timeout, partial batch failure, round-trip import/export, overwriting shallow↔deep trees, malformed input, permission denial).

**Hard Stop:** Do NOT start writing implementation code until the SSOT and counterexamples are named.

---

## Rule 2 — No Blind Heuristics on Algorithms / AI / KataGo
For any change to KataGo solving, Tsumego Frame, komi, ranking, grading, or difficulty estimation:
1. **Never stack a new heuristic from a single screenshot.**
2. **Baseline + Ablation Required:** Measure before vs. after on a fixed multi-problem benchmark (e.g. `audit/tsumego_bench.py`, ≥ 20 problems for sanity, ≥ 100 problems for defaults).
3. **Delete What Doesn't Pay Rent:** If a mechanism shows no measurable gain (or hurts accuracy on any major subset), remove it or hide it behind an explicit default-OFF toggle — never layer another compensating patch on top.
4. **No Fabricated Numbers:** Never emit synthetic scores/winrates (e.g. fake `-8.0`, `95%`, `99%`) or label unverified moves as `right` / `wrong`. Unknown = `unknown`.

---

## Rule 3 — Mandatory Adversarial Test Gate
"Happy-path tests pass" is **NOT** sufficient to declare work done. Every task MUST pass:
1. **Automated Unit & Adversarial Tests:**
   - Frontend/shared TS: `node --experimental-strip-types --test tests/*.test.ts`
   - Backend Python: `python -m py_compile ...` + `pytest` (whenever backend files change)
   - Every P0/P1 bugfix MUST include a regression test reproducing the exact counterexample that failed before the fix.
2. **Production Build:** `npm run build` (`tsc -b && vite build`) with zero errors.
3. **No Silent Destructive Actions:** Any delete/clear/overwrite action on user data or Firestore MUST check references, show exact scope/count, and require explicit confirmation.

---

## Rule 4 — Cross-Model Independent Review Gate (High-Risk Changes)
For high-risk changes touching:
- **Firestore schema / rules / batch writes / deletes**
- **Auth / privacy / permissions**
- **Import / export / round-trip serialization**
- **KataGo solver / ranking / Tsumego Frame**

Follow the **1-Round Asymmetric Review** loop before declaring production-ready:
1. **Author Model** implements, passes all local tests & build, and commits to a clean state (do not silently stack unverified hotfixes).
2. **Reviewer Model** (different model family — e.g. Codex for state-machine/data-integrity adversarial QA, Claude for domain/empirical verification) performs a **read-only audit** with reproducible counterexamples.
3. **Single Consolidation Pass:** Merge all confirmed P0/P1 findings into one clean fix pass, add tests for every counterexample, then deploy once.

---

## Rule 5 — Lightweight Archive & Handoff Discipline
At the end of every meaningful task or milestone:
1. **Update `docs/DECISIONS.md`** (5–8 lines) whenever an architectural rule, data contract, or rejected approach is established — so the next agent never re-introduces a rejected pattern.
2. **Archive Completed Task / Handoff Notes:** Keep concise task records under `docs/tasks/` (or `docs/HANDOFF_*.md` when switching models) stating:
   - Exact commit hash & deployed status (Firebase Hosting / Cloud Run GPU / CPU)
   - Tests run and exact pass/fail counts
   - Known limitations or deferred items
3. **Never Leave Uncommitted Mystery State:** Commit clean, scoped commits before handing off to another model or ending a major milestone.

---

## Mini-Spec Template (`docs/tasks/YYYY-MM-DD-<slug>.md`)

```markdown
# Task: <Short Title>
- **Date / Owner Model:** YYYY-MM-DD · <Claude / Codex / Antigravity>
- **Goal:** <1-2 sentences>
- **Single Source of Truth:** <canonical schema / function / module>
- **Non-Goals:** <explicitly out of scope>
- **Adversarial Counterexamples to Test:**
  1. <failure / edge case 1>
  2. <failure / edge case 2>
  3. <failure / edge case 3>
- **Verification Evidence:**
  - Tests: `<exact command & result>`
  - Build: `<exact command & result>`
  - Commit / Deploy: `<hash + Hosting / Cloud Run status>`
```
