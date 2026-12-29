# Fun with Go Academy — 20 → 200 → 500+ Scale & Operations Playbook

This architecture is designed so the academy can grow from **20 students (1–2 classes)** to **200–500+ students (10+ simultaneous live classes)** through **configuration changes only — zero schema migrations and zero disruption to existing users**.

---

## 1. Built-In Structural Guarantees (Already Active)

- **Simultaneous Live Class Isolation:** Every class owns isolated singleton documents (`classes/{classId}/classroom/live`, `livePolls/active`, `warmups/active`) and class-scoped `results/{uid}` / `picks/{uid}` subcollections. Running 10+ classes at the exact same minute has zero cross-class write contention.
- **Bounded Realtime Listeners:**
  - `ClassPage.tsx` loads ONLY the class's enrolled `studentIds` (8–15 docs) instead of subscribing to all 500 academy students.
  - `subscribeToClassGames` bounds live listeners to the latest `SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT` (60) games via composite index `(classId, updatedAt DESC)` with automatic fallback while indexes build.
  - `HomePage.tsx` queries ONLY the student's own finished games (`blackUid == uid` / `whiteUid == uid`) instead of reading classmates' games.
  - Ending class (`isLive: false`) disconnects all classroom realtime listeners automatically.
- **Schema Evolution Safety:** New documents carry additive `schemaVersion: 1`, and defensive mappers (`mapGameDoc`, `mapClassDoc`, `mapUserDoc`, `mapProgressDoc`) safely supply defaults for legacy documents so old records never break after upgrades.
- **Firestore Size & Batch Ceilings:**
  - `academyProgress/main` automatically caps `reviewSchedule` at `500` entries (preserving active mistakes first) to stay well below Firestore's 1 MiB document limit over multi-year student history.
  - `saveOriginalGamesBatch` chunks by BOTH doc count (`<= 100`) AND payload bytes (`<= 4 MiB`, safely under Firestore's 10 MiB batch limit).
- **Centralized Tuning Knobs:** All client-side limits live in [`src/config/scaleConfig.ts`](../src/config/scaleConfig.ts).

---

## 2. Scaling Milestones (Pure Config — Zero Code Rewrites)

### Stage 1: Pilot (1–80 students, 1–3 simultaneous classes)
- **Firebase:** Spark Free Tier (or Blaze with €10/mo budget alert).
- **Cloud Run CPU Scorer (`katago-score-cpu`, `europe-west4`):** `--min-instances=0 --max-instances=3 --cpu=2 --memory=2Gi` (fits Cloud Run free tier).
- **Cloud Run GPU Review (`katago-review-gpu`, `europe-west1`):** `--min-instances=0 --max-instances=2` (L4 GPU, scales to zero when idle; batch analysis restricted to `admin` role).

### Stage 2: Growing Academy (80–250 students, 4–6 simultaneous classes)
1. **Switch Firebase to Blaze (pay-as-you-go)** with a billing budget alert (typical cost at 200 students: ~€3–€12/month).
2. **Enable Daily Automated Firestore Backups & PITR (1 command in Cloud Shell):**
   ```bash
   gcloud firestore databases update --database="(default)" --enable-pitr --project=fun-with-go-academy
   gcloud firestore backups schedules create \
     --database="(default)" \
     --recurrence=daily \
     --retention=14d \
     --project=fun-with-go-academy
   ```
3. **Bump CPU Scorer concurrency ceiling** (handles 6 classes finishing games simultaneously with <1s latency):
   ```bash
   gcloud run services update katago-score-cpu \
     --region=europe-west4 \
     --max-instances=6 \
     --project=fun-with-go-academy
   ```

### Stage 3: Full Scale (250–500+ students, 8–15 simultaneous classes)
1. **Bump CPU Scorer to `max-instances=12`** (still scales to zero overnight = near-zero idle cost):
   ```bash
   gcloud run services update katago-score-cpu \
     --region=europe-west4 \
     --max-instances=12 \
     --project=fun-with-go-academy
   ```
2. **Optional Warm Instance during Peak Teaching Hours** (only if you want 0ms cold start on Saturday mornings):
   - Set `--min-instances=1` on `katago-score-cpu` during teaching hours, or keep `--min-instances=0` (~2–3s first request warmup).
3. **Optional `scaleConfig.ts` Tuning:** Adjust `CLASS_GAMES_LIVE_LIMIT` or `MAX_CONCURRENT_GPU_JOBS` in [`src/config/scaleConfig.ts`](../src/config/scaleConfig.ts) as needed.
4. **Firebase App Check:** Enable reCAPTCHA Enterprise / App Check in Firebase Console before opening public sign-ups beyond offline-enrolled academy families.

---

## 3. Safe Rollback & Backup Restore
- **Hosting rollback:** Firebase Console → Hosting → Release History → **Rollback** to any prior release in 1 click.
- **Firestore rules/indexes:** Versioned in Git (`firestore.rules`, `firestore.indexes.json`); redeploy any commit with `npx firebase-tools deploy --only firestore:rules,firestore:indexes`.
- **Database restore (after enabling PITR/backups):** `gcloud firestore databases restore --source-backup=<BACKUP_NAME> --destination-database=<TARGET_DB>`.
