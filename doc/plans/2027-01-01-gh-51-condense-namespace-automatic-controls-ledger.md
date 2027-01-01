# Ledger - loop engine
**Spec:** `doc/specs/2027-01-01-gh-51-condense-namespace-automatic-controls.md`
base: 82a19929c03b3c254f4a45714fb0921b293611da
verification: npm test
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | 47a25892a8eac6eb4f6d78d11132668c47509569

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 120 bun test src/config.test.ts -t "condense namespace load"; 1 passed; 0 failed |
| 2 | done | 0 | timeout -k 30 180 bun test src/config.test.ts src/reload-rearm.integration.test.ts -t "legacy contextPrune fallback"; 6 passed; 0 failed |
| 3 | done | 0 | timeout -k 30 120 bun test src/config.test.ts -t "condense precedence over contextPrune"; 5 passed; 0 failed |
| 4 | open | 0 | timeout -k 30 120 bun test src/config.test.ts -t "condense-only save"; 0 passed; 1 failed; save writes contextPrune and no condense block |
| 5 | open | 0 | timeout -k 30 120 bun test src/commands.test.ts -t "namespace documentation"; 0 passed; 2 failed; neither doc names condense |
| 6 | open | 0 | timeout -k 30 180 bun test src/commands.test.ts src/reload-rearm.integration.test.ts -t "automatic-only"; 0 passed; 7 failed; manual commands, tree browser and on-demand mode still exist |
| 7 | open | 0 | timeout -k 30 180 bun test src/batch-capture.test.ts -t "agent-message grouping"; 0 passed; 1 failed; batches of one user turn stay separate without an explicit mode |
| 8 | open | 0 | timeout -k 30 180 bun test src/reload-rearm.integration.test.ts -t "skip notifications"; 0 passed; 3 failed; trivial, oversized and deduplicated skips each notify |
| 9 | open | 0 | timeout -k 30 180 bun test src/config.test.ts src/commands.test.ts -t "internal tuning knobs"; 0 passed; 5 failed; knobs are still settings, subcommands and overlay rows |
| 10 | open | 0 | timeout -k 30 180 bun test src/config.test.ts src/reload-rearm.integration.test.ts -t "settings allowlist"; 4 passed; 21 failed; unknown keys are not stripped or reported |
| 11 | open | 0 | timeout -k 30 120 bun test src/commands.test.ts -t "retained /pruner surface"; 0 passed; 4 failed; retired subcommands and overlay rows are still exposed |
| 12 | open | 0 | timeout -k 30 120 bun test src/commands.test.ts -t "retained surface documentation"; 0 passed; 3 failed; both docs still name retired commands and settings |

## Decisions

row 0 done | seeded 12 rows, closed 0 on baseline | take row 1 first: the namespace load in src/config.ts also unlocks rows 2, 3, 4 and 10
row 1 done | Settings now load from and save to the condense key; eval/lifecycle.test.ts already failed 16 tests before this change. | SETTINGS_KEY, LEGACY_SETTINGS_KEY and loadConfigWithNotices() in src/config.ts; row 4 still needs the ten-key normalize() and config type.
row 2 done | A contextPrune-only file still loads with the same validation, and terminal sessions get one warning to rename the key. | Add the unknown-keys warning for row 10 beside the ctx.mode === "tui" check in index.ts session_start, using unknownKeys.
row 3 done | The settings key is chosen by presence, so even an empty or malformed condense block hides contextPrune completely. | nothing new to build on
