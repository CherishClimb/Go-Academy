# SCOPE.md — Fun with Go Academy

## Product Identity
- **Main Platform:** `Fun with Go` (open exploration, Rush, Daily, PK challenges)
- **Course Entry (`Go Course` nav):** `Fun with Go Academy` (private portal for **registered students & approved teachers only**)

## Core Goals
Deliver a seamless, lightweight learning loop for kids and teachers:
1. **Warm-up (3 min):** Rank-range filtered Rush/PK challenge on previously learned topics.
2. **Homework Review (10 min):** Load the top missed concepts/problems from **Internet Go School** onto the shared interactive board.
3. **Core Class (40 min):**
   - Beginners: 20 min supervised play + 20 min lecture/review.
   - Intermediate/Advanced: 40 min new concept or student game review.
4. **After-Class Homework:** Direct handoff link/assignment pointer to **Internet Go School** (spaced repetition).
5. **After-School Play & Review:** Registered students in the same school play `9x9`, `13x13`, or `19x19` games inside the platform; SGFs auto-save to Firestore for 1-click teacher review in class.

## In Scope (MVP & Near-Term)
- **Auth & Access Control:** Firebase Auth (Email/Password + Google Sign-In) with role checks (`student`, `teacher`, `admin`). Academy routes require a registered account; casual public `Fun with Go` modes remain separate.
- **Scale Target:** 5–30 teachers, unlimited classes, clean `classes/{classId}` student grouping.
- **Curriculum Tree (`public/curriculum/curriculum.json`):** 5 tiers (Beginner 30k–16k to Dan 1d–3d) x 5 pillars (`opening`, `middle`, `endgame`, `tsumego`, `semeai`).
- **Interactive Teaching Board:** Real-time Firestore-synced board for Zoom screen-share/companion classes (stone placement, markers, variations, teacher lock/unlock).
- **Author Mode (`/author`):** Minimal board editor exporting `drafts.json` for external Google Colab KataGo verification & solving.
- **After-School Play:** School-internal game invites, real-time move sync, automatic SGF export on completion, "Request Teacher Review" flag.

## Explicitly Out of Scope (Do NOT Build)
- **No built-in video/audio calls or chat rooms** (live video runs on **Zoom**).
- **No custom spaced-repetition / after-class homework engine in Phase 1** (handled via cooperation with **Internet Go School**).
- **No heavy LMS bloat** (no attendance payroll, complex invoicing, automated grading essays, or multi-tenant marketplace for hundreds of schools).
