# Ledger - loop engine
**Spec:** `doc/specs/2027-01-01-gh-52-budget-flush-floor.md`
base: ba6da28c5b73e6512ae044f2e44aaeb803c82b31
verification: bun test src/
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | 1afce67a204d50d3845e93f03ab22ad56523f61b

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 300 bun test src/context-metrics.test.ts; 31 pass, 0 fail; text, string, image, mixed, empty and metadata cases match the visible estimate; charsOf is unchanged |
| 2 | open | 0 | timeout -k 30 300 bun test src/reload-rearm.integration.test.ts -t "share the model-visible gap"; 0 pass, 1 fail; a 1,000-token result with large details flushes past the 2,000 gate |
| 3 | open | 0 | timeout -k 30 300 bun test src/budget.test.ts src/reload-rearm.integration.test.ts src/idle-cleanup.integration.test.ts; 184 pass, 11 fail; 3 budget.test.ts failures show no 20,000 floor, the other 8 are the row 2 and row 4 tests |
| 4 | open | 0 | timeout -k 30 300 bun test src/reload-rearm.integration.test.ts -t "turn_end boundary"; 1 pass, 7 fail; flushes at 19,999 and on a failed snapshot, and never samples metrics at the gate |
| 5 | open | 0 | timeout -k 30 300 bun test src/reload-rearm.integration.test.ts -t "flush shortens recent tool results while 4-7 chains wait"; 4 pass, 0 fail; guard passes before the floor exists, so the row stays open until the floor lands; null default pinned in src/config.test.ts |
| 6 | open | 0 | timeout -k 30 300 bun test src/commands.test.ts; 38 pass, 6 fail; settings copy and three docs lack the floor, and the footer-suffix claims remain |

## Decisions

row 0 done | seeded 6 rows, closed 0 on baseline | take row 1 first, its visible estimate unblocks rows 2-4; row 3 must also move old fixtures that use the budget threshold as a lever to budgetTurnDelta
row 1 done | The frontier gap now counts only text chars and 6,400 chars per image, rounded per tool result; charsOf and largestChainSharePct still size JSON. | computeContextMetrics returns the visible frontierGapTokens the floor can compare with 20,000; the row 2 test now passes, but row 2 still needs the budget gate to read the gap.
