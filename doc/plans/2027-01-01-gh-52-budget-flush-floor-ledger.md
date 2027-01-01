# Ledger - loop engine
**Spec:** `doc/specs/2027-01-01-gh-52-budget-flush-floor.md`
base: ba6da28c5b73e6512ae044f2e44aaeb803c82b31
verification: bun test src/
checks: commands
iterations: 4
allowance: 10
returned: 6 | home | 76e6dc7c64508d483d6973000c424b97869245b8

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 300 bun test src/context-metrics.test.ts; 31 pass, 0 fail; text, string, image, mixed, empty and metadata cases match the visible estimate; charsOf is unchanged |
| 2 | done | 1 | timeout -k 30 300 bun test src/reload-rearm.integration.test.ts -t "share the model-visible gap"; 1 pass, 0 fail; gate, /pruner status and flush metrics agree on 1,000 then 2,000 visible tokens; footer shows no context metrics |
| 3 | done | 0 | timeout -k 30 300 bun test src/budget.test.ts src/reload-rearm.integration.test.ts src/idle-cleanup.integration.test.ts; 196 pass, 0 fail; a zero floor fails 4 tests, budget-over-rearmed labeling fails 1 |
| 4 | done | 0 | timeout -k 30 300 bun test src/reload-rearm.integration.test.ts -t "turn_end boundary"; 8 pass, 0 fail; 19,999 holds and 20,000 flushes, 0 gate samples below the ceiling, 1 when both gates run or the sample fails |
| 5 | done | 0 | timeout -k 30 300 bun test src/reload-rearm.integration.test.ts src/config.test.ts; 161 pass, 0 fail; delta flushes under 20,000 tokens, chains still wait until 8, the gap default stays null |
| 6 | done | 1 | timeout -k 30 300 bun test src/commands.test.ts; 44 pass, 0 fail; both settings descriptions and the three docs state the 20,000 floor and the visible estimate; no footer-suffix claim remains |

## Decisions

row 0 done | seeded 6 rows, closed 0 on baseline | take row 1 first, its visible estimate unblocks rows 2-4; row 3 must also move old fixtures that use the budget threshold as a lever to budgetTurnDelta
row 1 done | The frontier gap now counts only text chars and 6,400 chars per image, rounded per tool result; charsOf and largestChainSharePct still size JSON. | computeContextMetrics returns the visible frontierGapTokens the floor can compare with 20,000; the row 2 test now passes, but row 2 still needs the budget gate to read the gap.
row 2 done | The budget gate now reads the same visible gap as the frontier-gap gate, /pruner status and flush metrics, through one shared sample per turn_end. | getGateMetrics in index.ts holds that turn's sample or its failure; any further turn_end gate should call it instead of computeMetricsSnapshot.
row 3 done | shouldBudgetFlush now needs the usage ceiling and 20,000 pending tokens; old fixtures moved to delta or two large results. Debt: the autoBudgetThreshold comment in src/types.ts omits the floor. | Row 6 can import MIN_BUDGET_FRONTIER_GAP from src/budget.ts for the settings text; tests can reuse budgetSizedTurn, DELTA_LEVER and startUsageGrowth in src/reload-rearm.integration.test.ts.
row 4 done | The shared sample and the floor make all eight boundary, failure and sample-count cases pass without further edits. | nothing new to build on
row 5 done | Delta flushes still fire below 20,000 tokens, the frontier-gap default stays null, and warm chains still compress at eight; flooring delta on purpose fails 19 tests. | nothing new to build on
row 6 done | Settings text, README, configuration, PRUNING and CHANGELOG state the 20,000-token floor and visible estimate; footer-suffix claims are gone. Debt: /pruner help omits the floor. | nothing new to build on
amended | 1 item(s) | Paid eval pass criterion
