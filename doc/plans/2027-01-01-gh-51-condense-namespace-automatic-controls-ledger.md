# Ledger - loop engine
**Spec:** `doc/specs/2027-01-01-gh-51-condense-namespace-automatic-controls.md`
base: 82a19929c03b3c254f4a45714fb0921b293611da
verification: npm test
checks: commands
iterations: 3
allowance: 10
returned: 4 | home | 0508d5f22e14fe10481f29f6401eda5f3af58ea9

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 120 bun test src/config.test.ts -t "condense namespace load"; 1 passed; 0 failed |
| 2 | done | 0 | timeout -k 30 180 bun test src/config.test.ts src/reload-rearm.integration.test.ts -t "legacy contextPrune fallback"; 6 passed; 0 failed |
| 3 | done | 0 | timeout -k 30 120 bun test src/config.test.ts -t "condense precedence over contextPrune"; 5 passed; 0 failed |
| 4 | done | 1 | timeout -k 30 120 bun test src/config.test.ts -t "condense-only save"; 1 passed; 0 failed |
| 5 | open | 0 | timeout -k 30 120 bun test src/commands.test.ts -t "namespace documentation"; 0 passed; 2 failed; neither doc names condense |
| 6 | done | 0 | timeout -k 30 180 bun test src/commands.test.ts src/reload-rearm.integration.test.ts -t "automatic-only"; 7 passed; 0 failed |
| 7 | done | 0 | timeout -k 30 180 bun test src/batch-capture.test.ts -t "agent-message grouping"; 1 passed; 0 failed |
| 8 | done | 0 | timeout -k 30 180 bun test src/reload-rearm.integration.test.ts -t "skip notifications"; 3 passed; 0 failed |
| 9 | done | 0 | timeout -k 30 180 bun test src/config.test.ts src/commands.test.ts -t "internal tuning knobs"; 5 passed; 0 failed |
| 10 | done | 0 | timeout -k 30 180 bun test src/config.test.ts src/reload-rearm.integration.test.ts -t "settings allowlist"; 25 passed; 0 failed |
| 11 | done | 0 | timeout -k 30 120 bun test src/commands.test.ts -t "retained /pruner surface"; 4 passed; 0 failed |
| 12 | open | 0 | timeout -k 30 120 bun test src/commands.test.ts -t "retained surface documentation"; 0 passed; 3 failed; both docs still name retired commands and settings |

## Decisions

row 0 done | seeded 12 rows, closed 0 on baseline | take row 1 first: the namespace load in src/config.ts also unlocks rows 2, 3, 4 and 10
row 1 done | Settings now load from and save to the condense key; eval/lifecycle.test.ts already failed 16 tests before this change. | SETTINGS_KEY, LEGACY_SETTINGS_KEY and loadConfigWithNotices() in src/config.ts; row 4 still needs the ten-key normalize() and config type.
row 2 done | A contextPrune-only file still loads with the same validation, and terminal sessions get one warning to rename the key. | Add the unknown-keys warning for row 10 beside the ctx.mode === "tui" check in index.ts session_start, using unknownKeys.
row 3 done | The settings key is chosen by presence, so even an empty or malformed condense block hides contextPrune completely. | nothing new to build on
row 4 done | Saving writes only the ten condense settings and never touches contextPrune; README.md and PRUNING.md still describe removed settings. | normalize() in src/config.ts is the one allowlist; overrideInternalDefaults() in src/test-support.ts lets tests lower fixed thresholds.
row 6 done | Manual commands, the tree browser and on-demand mode are gone, and the eval harness now flushes through the probe prompt. | eval/session.ts checks the flush before the first model call; one eval hash test fails until the spec's paid baseline recapture.
row 7 done | Batches from one user turn are always merged into a single summary, with no mode setting. | groupBatchesByAgentMessage() in src/batch-capture.ts takes only the batches.
row 8 done | Small, oversized and duplicate batches are skipped silently and recorded only in the flush metrics. | nothing new to build on
row 9 done | The thirteen tuning values are fixed constants and no longer appear as settings, commands or overlay rows. | INTERNAL_DEFAULTS in src/types.ts; summarizer timeouts can be overridden through the timeouts option.
row 10 done | Unknown keys are dropped on load and save, and a terminal session names them in one warning. | nothing new to build on
row 11 done | The pruner command keeps seven subcommands, the picker, five editable settings and two read-only rows. | SUBCOMMANDS and HELP_TEXT in src/commands.ts list exactly what rows 5 and 12 must document.
