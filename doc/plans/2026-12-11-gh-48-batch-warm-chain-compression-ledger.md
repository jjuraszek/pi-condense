# Ledger - loop engine
**Spec:** `doc/specs/2026-12-11-gh-48-batch-warm-chain-compression.md`
base: 101f8912fc25a57d11fab85a4d9652e77630aaa1
verification: bun test src/
checks: commands
iterations: 5
allowance: 10
returned: 6 | home | 72a8f288f25b112773b1dda110583d7c361a7457

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 bun test src/config.test.ts -t "idleCleanupMinutes default 60"; 1 pass, 0 fail; idle-pause 20 pass, 0 fail |
| 2 | done | 1 | timeout -k 30 60 bun test src/chain-compressor.test.ts -t "selectEligible warm batch gate"; 7 pass, 0 fail; 31 expect calls |
| 3 | done | 0 | timeout -k 30 60 bun test src/config.test.ts -t "minBatchChains normalization"; 1 pass, 0 fail; 11 expect calls |
| 4 | done | 0 | timeout -k 30 60 bun test src/reload-rearm.integration.test.ts -t "warm chain batching provider independence"; 1 pass, 0 fail; identical gating across Anthropic and OpenAI |
| 5 | done | 1 | timeout -k 30 60 bun test src/idle-cleanup.integration.test.ts -t "idle cleanup 60m default bypasses warm gate"; 9 pass, 0 fail; full file 65 pass, 0 fail |
| 6 | done | 1 | timeout -k 30 60 bun test src/reload-rearm.integration.test.ts -t "warm chain batching compatibility with existing pruning mechanisms"; 10 pass, 0 fail; full file 94 pass, 0 fail |
| 7 | open | 0 | timeout -k 30 60 bun test src/commands.test.ts -t "warm batch gate and 60m idle default UI and docs"; 0 pass, 1 fail; Expected settings overlay to contain default 5 |

## Decisions
row 0 done | seeded 5 rows, closed 0 on baseline | row 1
row 1 done | Lowered DEFAULT_CONFIG.chainCompression.idleCleanupMinutes to 60 and verified strict 60m and declared-lifetime idle boundaries | DEFAULT_CONFIG.chainCompression.idleCleanupMinutes = 60 in src/types.ts and 60m boundary cases in src/idle-pause.test.ts
row 3 done | Added optional ChainCompressionConfig.minBatchChains defaulting to 5, MIN_BATCH_CHAINS_PRESETS, and positive-integer normalization in loadConfig | Import MIN_BATCH_CHAINS_PRESETS and DEFAULT_CONFIG.chainCompression.minBatchChains from src/types.ts for gating and settings UI
row 2 done | Added warm batch gating, writable-chain counting, structural skip cache, and partial-write accounting in chain-compressor.ts and index.ts | Reuse selectEligible minBatchChains/isCountable, isFullyProtectedChain, structuralSkips, onEntryCommitted, and bootExtension minBatchChains: null in src/reload-rearm.integration.test.ts
row 4 done | Verified warm chain gating has no provider-specific checks and produces identical compression across Anthropic and non-Anthropic models | Reuse warm chain batching provider independence fixture in src/reload-rearm.integration.test.ts
row 5 done | Verified idle cleanup past 60m and manual /pruner compact bypass minBatchChains, updated legacy 60m fixtures, and added boot minBatchChains option | Reuse boot(..., { minBatchChains: null }) and controlled-clock idle/compact bypass fixtures in src/idle-cleanup.integration.test.ts
row 6 done | Verified settled, auto-budget, delta, frontier-gap, and manual flushes shorten tool results while chains wait, plus supersede two-floor, protected reads, grace, partial-write, and abort behavior | Reuse warm chain batching compatibility fixtures in src/reload-rearm.integration.test.ts
