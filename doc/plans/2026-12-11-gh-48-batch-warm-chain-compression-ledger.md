# Ledger - loop engine
**Spec:** `doc/specs/2026-12-11-gh-48-batch-warm-chain-compression.md`
base: 101f8912fc25a57d11fab85a4d9652e77630aaa1
verification: bun test src/
checks: commands
iterations: 1
allowance: 10
returned: seed | home | 85b116aaa0b4ecf35f320545c91a36671de0d92d

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | open | 0 | timeout -k 30 60 bun test src/config.test.ts -t "idleCleanupMinutes default 60"; 0 pass, 1 fail; Expected 60, Received 180 |
| 2 | open | 0 | timeout -k 30 60 bun test src/chain-compressor.test.ts -t "selectEligible warm batch gate"; 0 pass, 1 fail; Expected [] for 4 chains, Received 1 chain |
| 3 | open | 0 | timeout -k 30 60 bun test src/config.test.ts -t "minBatchChains normalization"; 0 pass, 1 fail; Expected 5, Received undefined |
| 4 | open | 0 | |
| 5 | open | 0 | timeout -k 30 60 bun test src/idle-cleanup.integration.test.ts -t "idle cleanup 60m default bypasses warm gate"; 0 pass, 1 fail; Expected length 2, Received length 0 |
| 6 | open | 0 | |
| 7 | open | 0 | timeout -k 30 60 bun test src/commands.test.ts -t "warm batch gate and 60m idle default UI and docs"; 0 pass, 1 fail; Expected settings overlay to contain default 5 |

## Decisions
row 0 done | seeded 5 rows, closed 0 on baseline | row 1
