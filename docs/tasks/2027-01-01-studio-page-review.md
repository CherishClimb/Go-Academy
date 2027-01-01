# Studio review by page

- Base: `bb0bfd7`. Release scope: Hosting only. No engine, Firestore, or file-format changes.
- Goal: let a teacher check exactly one visible page and approve complete, explicitly marked SGF solutions in one click.
- Source: render and select the same filtered page. Compare original branches against the edited answer tree.
- Counterexamples: 121 rows, equal first moves with different replies, assumed first line, missing alternative, truncated preview, and an edited continuation with another right root.
- Local evidence: 155/155 Node tests, production build successful. Offline headless Chrome with the actual Studio and 121 progress entries: 50 selected on page 1, navigation cleared selection, 49 exact matches on page 2, 21 selected on page 3. Only the divergent problem remained unreviewed.
- Review limit: inferred book answers, incomplete previews and passes stay manual. See ADR-014.
- Release reference: the Git commit adding this file. Hosting release is verified separately against its published assets.
