# AGENTS.md — Mandatory Engineering Rules for Fun with Go Academy

This file applies to **Codex, Claude, Antigravity, and all AI coding agents** operating in this repository.

Before starting ANY task, you MUST read and strictly follow:
1. `AGENT.md` — Project rules, approval protocol, transparency, and copyright separation
2. `docs/AI_ENGINEERING_WORKFLOW.md` — Mandatory **Light AI Engineering Workflow** (Mini-Spec before coding, Single Source of Truth, benchmark-gated algorithm changes, adversarial tests, 1-round cross-model review for high-risk changes, and decision archiving)
3. `docs/DECISIONS.md` — Permanent Architecture Decision Log (ADR-001+)

## Hard Guardrails
- **Spec before code:** Name the Single Source of Truth and 3–5 adversarial counterexamples before modifying files.
- **No blind heuristics:** Never stack KataGo/ranking/framing patches from a single screenshot; benchmark before/after on a fixed sample (`audit/tsumego_bench.py`).
- **Adversarial tests required:** Test failure paths, round-trips, overwrite transitions, and malformed inputs — never stop at happy-path tests.
- **Always verify builds:** Run `node --experimental-strip-types --test tests/*.test.ts`, Python syntax/pytest (when touching `cloudrun-katago*`), and `npm run build` before finishing.
- **Archive decisions:** Record durable architectural decisions in `docs/DECISIONS.md` and task records in `docs/tasks/`.
