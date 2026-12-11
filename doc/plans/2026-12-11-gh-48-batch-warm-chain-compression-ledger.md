# Ledger - loop engine
**Spec:** `doc/specs/2026-12-11-gh-48-batch-warm-chain-compression.md`
base: 101f8912fc25a57d11fab85a4d9652e77630aaa1
verification: bun test src/
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | 34157d5eaec777cbd4bd923235182cd7160768b6

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 bun test src/config.test.ts -t "idleCleanupMinutes default 60"; 1 pass, 0 fail; idle-pause 20 pass, 0 fail |
| 2 | open | 0 | timeout -k 30 60 bun test src/chain-compressor.test.ts -t "selectEligible warm batch gate"; 0 pass, 1 fail; Expected [] for 4 chains, Received 1 chain |
| 3 | done | 0 | timeout -k 30 60 bun test src/config.test.ts -t "minBatchChains normalization"; 1 pass, 0 fail; 11 expect calls |
| 4 | open | 0 | |
| 5 | open | 0 | timeout -k 30 60 bun test src/idle-cleanup.integration.test.ts -t "idle cleanup 60m default bypasses warm gate"; 0 pass, 1 fail; Expected length 2, Received length 0 |
| 6 | open | 0 | |
| 7 | open | 0 | timeout -k 30 60 bun test src/commands.test.ts -t "warm batch gate and 60m idle default UI and docs"; 0 pass, 1 fail; Expected settings overlay to contain default 5 |

## Decisions
row 0 done | seeded 5 rows, closed 0 on baseline | row 1
row 1 done | Lowered DEFAULT_CONFIG.chainCompression.idleCleanupMinutes to 60 and verified strict 60m and declared-lifetime idle boundaries | DEFAULT_CONFIG.chainCompression.idleCleanupMinutes = 60 in src/types.ts and 60m boundary cases in src/idle-pause.test.ts
row 3 done | Added optional ChainCompressionConfig.minBatchChains defaulting to 5, MIN_BATCH_CHAINS_PRESETS, and positive-integer normalization in loadConfig | Import MIN_BATCH_CHAINS_PRESETS and DEFAULT_CONFIG.chainCompression.minBatchChains from src/types.ts for gating and settings UI
