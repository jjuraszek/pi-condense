# Ledger - loop engine
**Spec:** `doc/specs/2026-12-08-gh-46-non-tag-purge-placeholder.md`
base: 690103f53c054788e06c02b98a3ea34208124925
verification: bun test src/
checks: commands
iterations: 1
allowance: 10
returned: seed | home | ff767ab976bbc1b08dcf067727a597ce746cdd40

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | open | 0 | timeout -k 30 60 bun test src/error-purge.transport.test.ts; 1 passed, 2 failed; summarized and aged errored code arguments still contain XML tags instead of non-tag placeholders |
| 2 | open | 0 | |
| 3 | open | 0 | |
| 4 | open | 0 | |
| 5 | open | 0 | |
| 6 | open | 0 | |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | row 1
