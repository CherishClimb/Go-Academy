# Phase 3 verification

Executed locally with Node v24.19.0. All final commands exited with code 0.
Outputs below are the captured command output, including timings and build warning.
No dependencies were installed; no rules were deployed or emulator tests run.

## `node --test tests/goEngine.test.ts tests/sgf.test.ts`

```text
✔ captures a corner stone without mutating its input (5.4094ms)
✔ captures an edge stone (0.4394ms)
✔ captures an entire multi-stone group (0.431ms)
✔ counts distinct liberties and retains a group with one remaining liberty (2.1113ms)
✔ rejects suicide, wrong turns, occupied points and invalid coordinates (1.7537ms)
✔ capture is allowed into a surrounded point; immediate ko recapture is rejected (0.4793ms)
✔ ko recapture is legal after intervening moves (0.3639ms)
✔ pass lifts immediate ko and moves reset the consecutive pass count (0.4711ms)
✔ two consecutive passes end normal play (0.3995ms)
✔ standard handicap placements on all supported board sizes (3.0391ms)
✔ free setup placement replaces color and removal creates AE (0.6894ms)
✔ setup child can remove a played stone without changing the parent (0.7219ms)
✔ branches, deduplicates identical sibling moves and navigates independently (1.2337ms)
✔ attaches/removes markers and updates comments immutably (1.2467ms)
✔ rejects cyclic and unanchored overlay nodes (0.444ms)
✔ round-trips handicap, metadata, branches, markers, and escaped comments (11.9626ms)
✔ round-trips arbitrary setup stones, removals and unknown properties (1.2865ms)
✔ exports a finished game with pass entries and names (0.8682ms)
✔ accepts whitespace, rectangular point lists, legacy pass and soft line breaks (0.4642ms)
✔ preserves empty nodes and nested branches (0.893ms)
✔ reports malformed syntax, conflicting properties and unsupported inputs (1.6691ms)
✔ parser enforces resource limits instead of overflowing on nested input (4.7748ms)
✔ long linear teaching sequences export without recursive stack growth (21.3149ms)
ℹ tests 23
ℹ suites 0
ℹ pass 23
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 328.9088
```

Exit code: 0

## `npm run typecheck`

```text

> fun-with-go-academy@0.1.0 typecheck
> tsc -b --noEmit

```

Exit code: 0

## `npm run build`

```text

> fun-with-go-academy@0.1.0 build
> tsc -b && vite build

vite v8.4.5 building client environment for production...
transforming...
✓ 60 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                           0.62 kB │ gzip:   0.38 kB
dist/assets/index-BulgHdkg.css           29.22 kB │ gzip:   6.07 kB
dist/assets/classService-BjH1FXtQ.js      2.64 kB │ gzip:   1.05 kB
dist/assets/CurriculumPage-BO0gPg6a.js   10.85 kB │ gzip:   3.05 kB
dist/assets/ClassPage-DFGFJn4n.js        11.24 kB │ gzip:   2.89 kB
dist/assets/AuthorPage-BD1GXoS1.js       14.88 kB │ gzip:   4.34 kB
dist/assets/AcademyPage-BGobzdBC.js      20.07 kB │ gzip:   4.37 kB
dist/assets/AdminPage-1ho6hEpo.js        21.53 kB │ gzip:   4.42 kB
dist/assets/index-BzeNNenT.js           900.14 kB │ gzip: 276.82 kB

[plugin builtin:vite-reporter] 
(!) Some chunks are larger than 500 kB after minification. Consider:
- Using dynamic import() to code-split the application
- Use build.rolldownOptions.output.codeSplitting to improve chunking: https://rolldown.rs/reference/OutputOptions.codeSplitting
- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.
✓ built in 972ms
```

Exit code: 0

## Corrected during verification

The first typecheck attempt failed with the following output. The validated board size
was subsequently assigned to an explicitly typed constant before closure capture.
All final commands above ran after that fix.

```text

> fun-with-go-academy@0.1.0 typecheck
> tsc -b --noEmit

src/lib/sgf.ts(180,20): error TS2345: Argument of type 'number' is not assignable to parameter of type 'BoardSize'.
```

See [architecture and enforcement limits](PHASE3_ARCHITECTURE.md) for rule and SGF nuances.

