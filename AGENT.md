# AGENT.md — Development Rules for Fun with Go Academy

## 1. Decision & Approval Protocol
- **Ask before major decisions:** Never silently pick architecture, schema changes, auth flows, billing logic, or third-party dependencies. Stop and ask for approval with:
  1. The decision needed (1 sentence)
  2. 2–3 concrete options with brief trade-offs
  3. Your clear recommendation and why
- Proceed autonomously only on low-risk implementation details already approved in `SCOPE.md` or `ROADMAP.md`.

## 2. Honesty & Transparency
- **Never hide problems.** Surface failing tests, TypeScript errors, edge cases, Firestore rule limitations, or incomplete work immediately with exact error output and file paths.
- Never claim a build, test, or migration passed unless you actually ran it and saw it succeed.
- Flag technical debt or fragile assumptions directly instead of patching around them silently.

## 3. Token & Execution Efficiency
- Keep replies concise, structured, and action-oriented. Avoid repeating unchanged code or long summaries.
- Make minimal, targeted edits—touch only files required for the current step.
- Do not refactor unrelated working code (`Fun_with_Tsumego` Rush, Daily, Study Vault, PK, or `manifest.json`) unless asked.

## 4. Architecture Principles
- **Lightweight first:** Only build Go-specific functionality. Do NOT build video/audio conferencing, screen sharing, or heavy LMS features (Zoom and Internet Go School handle those).
- **Clean scalability:** Design data models for **5–30 teachers**, **unlimited classes**, and clean **student-group/cohort** isolation from day one.
- **Data & copyright separation:** Keep proprietary puzzles (`my-originals/`, `commercialUse: true`) strictly separated from non-commercial CC packs (`gogameguru-cc/`, `commercialUse: false`) via `manifest.json`.
