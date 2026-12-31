# CLAUDE.md — Mandatory Engineering Rules for Fun with Go Academy

Before reading or editing code for ANY task in this repository, you MUST read and strictly obey:
1. `AGENT.md` — Core product boundaries, honesty rules, and copyright separation
2. `docs/AI_ENGINEERING_WORKFLOW.md` — Mandatory **Light AI Engineering Workflow** (Mini-Spec first, Single Source of Truth, no blind heuristics without benchmarks, adversarial test gate, cross-model review gate, archive discipline)
3. `docs/DECISIONS.md` — Locked Architecture Decision Log (ADR-001 through ADR-007+)

## Non-Negotiable Checklist for Every Task
- [ ] Write a 10-line Mini-Spec (Goal, Single Source of Truth, Non-Goals, 3–5 Adversarial Counterexamples) BEFORE coding.
- [ ] Never fabricate metrics or silently label unverified outputs as `right` / `wrong`.
- [ ] Add automated regression tests reproducing every failure/edge case (`node --experimental-strip-types --test tests/*.test.ts` and `pytest` for Python).
- [ ] Run `npm run build` and confirm 0 errors before declaring done.
- [ ] Update `docs/DECISIONS.md` (and `docs/tasks/` or handoff docs) whenever an architectural decision or boundary is established.
- [ ] Keep student-facing UI 100% free of "AI" / "KataGo" wording; preserve trilingual `EN | DE | 中文` support.
