# Ledger - loop engine
**Spec:** `doc/specs/2026-12-08-gh-46-non-tag-purge-placeholder.md`
base: 690103f53c054788e06c02b98a3ea34208124925
verification: bun test src/
checks: commands
iterations: 3
allowance: 10
returned: 3 | home | f657e27036089e64c5104c206fd6c9cf6cc348ff

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 bun test src/error-purge.transport.test.ts; 3 passed, 0 failed; codemode accepts summarized and aged errored code placeholders |
| 2 | done | 0 | timeout -k 30 60 bun test src/pruner.test.ts; 71 passed, 0 failed; stubs and placeholders render together and repeated renders have byte-identical prefixes |
| 3 | done | 1 | timeout -k 30 60 bun test src/error-purge.test.ts src/reload-rearm.integration.test.ts; 134 passed, 0 failed; guard blocks whole new and legacy placeholders even with pruning disabled |
| 4 | open | 0 | |
| 5 | open | 0 | |
| 6 | open | 0 | |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | row 1
row 1 done | Long argument strings now render as bracketed prose without embedding a recovery ref or changing the argument shape. | Use the two formatters in src/error-purge.ts as the source of the emitted placeholder text.
row 2 done | Confirmed that the paired result carries the ref on the first render and that repeating the render leaves prefix bytes unchanged. | Use the summarized argument handoff tests in src/pruner.test.ts to check stub timing and prefix stability.
row 3 done | The guard blocks whole bracketed and legacy placeholders in nested arguments, even with pruning off, and allows embedded examples. | Use collectMarkerLeaves in src/error-purge.ts to identify each matched path and its optional legacy ref.
