# ROADMAP.md — Fun with Go Academy

## Phase 1: Foundation, Branding & Access Control
- [x] Rebrand main platform text/metadata to **Fun with Go** and rename `Learning Go` nav link to **Go Course**.
- [x] Create `/academy` entry page with Firebase Auth (Register / Log In via Email/Password & Google Sign-In).
- [x] Gate all Academy routes (`/academy/*`, `/curriculum`, `/author`, `/class/*`) to **registered users only** (active status required; `teacher`/`admin` role for `/author`).
- [x] Define lightweight Firestore collections for scale (5–30 teachers, unlimited classes):
  - `users/{uid}` (`email`, `displayName`, `role`, `status`, `rank`, `createdAt`, `updatedAt` — no `classIds[]`)
  - `classes/{classId}` (`name`, `teacherId`, `tier`, `studentIds[]`, `zoomLink`, `igsHomeworkNote`, optional `joinCode`, `archived`, `createdAt`, `updatedAt` — `studentIds[]` is the single source of truth; transfers use atomic `writeBatch`)

## Phase 2: Curriculum Skeleton & Original Puzzle Pipeline
- [x] Create `public/curriculum/curriculum.json` (5 tiers x 5 pillars starter skeleton).
- [x] Build `/curriculum` view displaying the 5x5 matrix and linking nodes to matching problem packs.
- [x] Build `/author` draft board exporting `drafts.json` for external Colab KataGo solver (`puzzles_solved.json` -> `my-originals/`).

## Phase 3: Seamless Class & After-School Loop
- [ ] Build **Teacher Class Hub** (`/academy/class/:classId`): quick links to the 3-min Warm-up preset, external **Zoom link**, **Internet Go School** homework pointer, and recent student SGF queue.
- [ ] Build lightweight **Interactive Teaching Board** (Firestore `onSnapshot`, teacher lock/unlock, variations, markers).
- [ ] Build **After-School Play** (`9x9` / `13x13` / `19x19`) with auto-save SGF to `games/{gameId}` and "Request Teacher Review" flag.

## Phase 4: Student Progression & Polish
- [ ] Add simple **Growth Dashboard** per student (tier badges, pillar progress, Study Vault recovery, saved SGF library).
- [ ] Harden `firestore.rules` for role-based access (registered students only, class-scoped isolation, teachers manage their own classes).
- [ ] Run end-to-end verification and `npm run build`.
