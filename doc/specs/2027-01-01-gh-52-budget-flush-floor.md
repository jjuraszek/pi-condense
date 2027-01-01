# Mid-run budget flush floor and model-visible pending-output estimation

**Ticket:** #52
**Goal:** Require at least 20,000 estimated model-visible pending tokens before `autoBudgetThreshold` triggers a mid-run flush, and count only model-visible tool-result content in `frontierGapTokens`.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** doc/specs/2026-08-12-single-chain-observability-trigger-repair.md, frontier gap measurement only
**Predecessor:** doc/specs/2026-08-13-budget-window-cap.md, budget level eligibility only
**Predecessor:** doc/specs/2026-09-15-gh-16-mid-run-flush-frontier-numbering.md, Testing AC7 sizing convention only

## Problem

Two defects undermine mid-run flushing when `autoBudgetThreshold` or `frontierGapThresholdTokens` is enabled:

1. **No pending-output floor on `autoBudgetThreshold`:** Once session context usage reaches `Math.min(300_000, autoBudgetThreshold * usage.contextWindow)`, `shouldBudgetFlush` returns `true` on every eligible turn regardless of how little pending tool output has accumulated, triggering repeated small mid-run flushes.
2. **Metadata inflation in `frontierGapTokens`:** `tokensOf` in `src/context-metrics.ts` delegates to `charsOf` (`JSON.stringify(msg)`), which counts non-LLM metadata (`details.diff`, `details.results`/`artifacts`, `details.truncation`, `nestedCalls`, envelope keys) alongside model-visible content. This inflates `frontierGapTokens` across mid-run trigger gates, `/pruner status`, and `context-prune-flush-metrics`.

### Checked claims, lookups, and context

- **Base branch alignment (corrected from local HEAD):** Local worktree `HEAD` (`26e8397`) was two commits behind `origin/main` (`eca304f`, `Release 2.19.2`, whose parent is `7cd8b79`, PR #53 for #51: `condense` namespace and automatic-only controls). Because `eca304f` touches only `CHANGELOG.md` and `package.json`, all source lookups verified against inspected `#51` revision `7cd8b79` match `eca304f`; rebasing onto live `origin/main` before making code edits is tracked under `## Integration`.
- **Eval baseline alignment (corrected from local HEAD):** `git show 7cd8b79:eval/baseline/claude-haiku-5-5.md` shows `Versions: {"@earendil-works/pi-coding-agent":"1.12.0","@earendil-works/pi-ai":"1.12.0"}`, matching installed Pi `1.12.0` once rebased onto live `origin/main`.
- **Single-caller gap estimator (held):** `git grep -n "tokensOf" 7cd8b79 -- src/ index.ts` confirms `tokensOf` (`src/context-metrics.ts:19`) has one caller at `src/context-metrics.ts:161` (`frontierGapTokens += tokensOf(m)`). `charsOf` (`src/context-metrics.ts:8,77`; `src/pruner.ts:2,17,21`) remains separate for `largestChainSharePct` and pruning reclaim accounting.
- **Trigger flow and metrics surfaces at `#51` revision `7cd8b79` (held):** `src/budget.ts` defines `MAX_BUDGET_WINDOW = 300_000`, `shouldBudgetFlush` (18-25), `usageFraction` (33-36), `shouldDeltaFlush` (44-54), and `shouldFrontierGapFlush` (57-63, failing closed on `undefined`). `index.ts` defines `computeMetricsSnapshot` (123-141, projecting persisted branch messages and returning `undefined` on error), separate `flushPending` entryMetrics sampling (253), `turn_end` gate evaluation (884-920, preserving trigger precedence `rearmed` > `budget` > `delta` > `frontier-gap`), and `/pruner status` (1161).
- **UI and docs surfaces at `#51` revision `7cd8b79` (held):** `src/commands.ts` keeps context metrics off the footer (`pruneStatusText`, 48-69) and renders `autoBudgetThresholdDescription` in `/pruner settings` (145-152, 286). Stale footer-suffix claims remain in `doc/configuration.md` (93, 177-180, 200). `src/types.ts` (201-212, 566), `README.md` (113, 127-133, 207-208), and `PRUNING.md` (714, 758, 882-908, 1083, 1094) describe ceiling-only budget triggers or JSON-based gap estimation.
- **Prior delivery (held):** No prior PR delivered any #52 row. PR #53 (`7cd8b79`, verified on `main`) explicitly leaves #52 out of scope in `doc/specs/2027-01-01-gh-51-condense-namespace-automatic-controls.md`; PR #49 (`b0db862`, verified on `main`) delivered #48 warm chain batching and idle timing, which remain unchanged.
- **Frozen eval configuration (held):** `eval/config.ts:18-20` at `7cd8b79` sets `autoBudgetThreshold`, `budgetTurnDelta`, and `frontierGapThresholdTokens` to `null`. The paid behavioral eval checks collateral behavioral and prompt-cache behavior rather than direct threshold execution; unit and integration tests cover the thresholds directly.
- **Unverified background (not checked):** The reporter's 35-day, 501-session local telemetry aggregates in #52 have no raw dataset in the repository and serve strictly as motivating context, not runtime requirements or targets. Paid eval provider credentials were not preflight-tested during recon and are verified when the eval runs.

Framing: kept - checked existing budget and frontier-gap triggers (`src/budget.ts`, `index.ts:884-920`), single-caller gap estimator (`src/context-metrics.ts:19,161`), and inspected `#51` revision `7cd8b79` (with `origin/main` at `eca304f` adding only release metadata).

## Acceptance criteria

Ticket #52, Acceptance criteria, rows verbatim:

- [ ] Pending-output estimation (`frontierGapTokens` in `src/context-metrics.ts`) measures model-visible tool-result content only: for each qualifying unsummarized, unprotected `toolResult` past the positional frontier, count `block.text.length` for `text` blocks and `1600 * 4` chars per `image` block (using `content.length` if `content` is a string and `0` for any non-text/non-image block), rounded per message as `Math.round(chars / 4)`. Adding non-LLM metadata (`details`, `usage`, `durationMs`, `timestamp`, or unprotected `nestedCalls`) to a tool result with identical content and unchanged protection eligibility leaves `frontierGapTokens` unchanged; protected-tool and protected-nested-call exclusion still exclude protected results; and `charsOf` behavior remains unchanged for branch metrics (`largestChainSharePct`) and pruning accounting.
  in-scope
- [ ] Mid-run trigger gates (`autoBudgetThreshold`, `frontierGapThresholdTokens`), `/pruner status`, and flush metrics (`context-prune-flush-metrics`) all use and report the same model-visible `frontierGapTokens` definition; context metrics remain off the footer status line.
  in-scope
- [ ] The opt-in `autoBudgetThreshold` trigger (`src/budget.ts`, `index.ts`) remains default `null` and gates mid-run budget eligibility on both `usage.tokens >= Math.min(300_000, autoBudgetThreshold * usage.contextWindow)` and `frontierGapTokens >= 20_000`. When pruning is enabled with a newly pushed batch or rearm, pending work, and no active flush, passing that gate starts a flush while preserving the existing recorded trigger label (`"rearmed"` when the live pending queue is empty, `"budget"` otherwise). If `computeMetricsSnapshot(ctx)` returns `undefined`, `shouldBudgetFlush` fails closed (`false`), matching `shouldFrontierGapFlush`. At `turn_end`, gate evaluation computes the metrics snapshot lazily - only when `usage.tokens` meets or exceeds the budget ceiling (`>=`) or `frontierGapThresholdTokens != null` - and makes at most one snapshot attempt per `turn_end` across both gates (reusing either the snapshot or failure, without constraining the separate flush-entry diagnostics sample).
  in-scope
- [ ] Boundary, failure, and snapshot-attempt checks for `autoBudgetThreshold`:
  - With `budgetTurnDelta: null` and `frontierGapThresholdTokens: null`, on a 1M-window session with pruning enabled, `autoBudgetThreshold: 0.4`, `301_000` tokens used, a newly pushed pending batch, and no active flush, `turn_end` does not trigger a `budget` flush at `frontierGapTokens: 19_999` and triggers at `20_000`.
  - With `budgetTurnDelta: null` and `frontierGapThresholdTokens: null`, on a 200k-window session with pruning enabled, `autoBudgetThreshold: 0.4` (`80_000` ceiling), a newly pushed pending batch with `frontierGapTokens: 20_000`, and no active flush, `turn_end` does not trigger at `79_999` tokens used (making zero gate-evaluation snapshot attempts) and triggers at `80_000`.
  - When the budget ceiling is met but `computeMetricsSnapshot(ctx)` returns `undefined`, `shouldBudgetFlush` returns `false` and `turn_end` does not start a budget flush.
  - When both `autoBudgetThreshold` (ceiling met) and `frontierGapThresholdTokens` are enabled, `turn_end` makes exactly one gate-evaluation snapshot attempt across both gates (excluding the separate flush-entry diagnostics sample).
  in-scope
- [ ] `budgetTurnDelta`, `frontierGapThresholdTokens` default (`null`), and warm chain compression timing remain unchanged; the `20_000`-token `autoBudgetThreshold` floor does not gate `budgetTurnDelta`.
  in-scope
- [ ] `README.md`, `doc/configuration.md`, `PRUNING.md`, and `/pruner settings` (`autoBudgetThresholdDescription` in `src/commands.ts`) document the `20_000`-token pending-output floor on `autoBudgetThreshold` and model-visible `frontierGapTokens` estimation; stale footer-suffix mentions in `doc/configuration.md` are removed so it matches the actual `/pruner status` and flush-metrics surfaces.
  in-scope

## Legs

### Leg: jjuraszek/pi-condense
branch: budget-flush-floor
contract:
- create: git worktree add <home> -b <branch>
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: bun test src/; npm run eval -- --change "budget flush floor and model-visible frontierGapTokens"
Rules: AGENTS.md
Rules: README.md
Rules: PRUNING.md
Rules: eval/README.md
Rules: .agents/skills/release/SKILL.md
Rules: CHANGELOG.md
Rules: .pi/gauntlet.md
Rules: AGENTS.core.md
scope: AC 1, AC 2, AC 3, AC 4, AC 5, AC 6
design: Owns all production, test, and documentation paths (`src/context-metrics.ts`, `src/budget.ts`, `index.ts`, `src/commands.ts`, `src/types.ts`, `src/context-metrics.test.ts`, `src/budget.test.ts`, `src/reload-rearm.integration.test.ts`, `src/idle-cleanup.integration.test.ts`, `src/commands.test.ts`, `README.md`, `doc/configuration.md`, `PRUNING.md`, `CHANGELOG.md`).

## Design

Design assumes the `#51` `condense` namespace layout and `1.12.0` eval baselines (inspected at revision `7cd8b79`); rebasing the branch onto live `origin/main` is preparation tracked under `## Integration`.

### 1. Model-visible pending-output estimation (`src/context-metrics.ts`)

`computeContextMetrics` remains the single owner of `frontierGapTokens` across mid-run triggers, `/pruner status`, and `context-prune-flush-metrics`. Replace the body of `tokensOf(msg)` (which has only one caller, `frontierGapTokens += tokensOf(m)`) to count model-visible content only:

- Read `const content = (msg as { content?: unknown }).content`.
- If `typeof content === "string"`, set `chars = content.length`.
- Else if `Array.isArray(content)`, iterate each block:
  - For `{ type: "text", text }` where `typeof text === "string"`, add `text.length`.
  - For `{ type: "image" }`, add `IMAGE_TOKEN_ESTIMATE * 4` (`1600 * 4 = 6400`).
  - For every other block shape, add `0`.
- Otherwise set `chars = 0`.
- Return `Math.round(chars / 4)`.

Positional frontier matching, occurrence-key matching, and protection exclusion (`isProtected(m.toolName, args, m.nestedCalls)`) run unchanged before `tokensOf(m)` is called. Non-content top-level fields (`details`, `usage`, `durationMs`, `timestamp`, unprotected top-level `nestedCalls`, envelope keys) add `0` tokens when protection eligibility is unchanged; keep `nestedCalls` top-level, separate from `details`, in both metadata-invariance and protected-result fixtures. `charsOf(msg)` and its callers (`largestChainSharePct` and `src/pruner.ts` reclaim sizing) stay completely unchanged.

### 2. Gated budget predicate (`src/budget.ts`)

Export `MIN_BUDGET_FRONTIER_GAP = 20_000` beside `MAX_BUDGET_WINDOW = 300_000`. Update `shouldBudgetFlush` to accept a lazy snapshot getter:

```ts
export function shouldBudgetFlush(
  usage: ContextUsage | undefined,
  threshold: number | null,
  getSnapshot: () => ContextMetricsSnapshot | undefined,
): boolean {
  if (threshold == null || threshold <= 0 || threshold > 1) return false;
  if (!usage || usage.tokens == null || !(usage.contextWindow > 0)) return false;
  if (usage.tokens < Math.min(MAX_BUDGET_WINDOW, threshold * usage.contextWindow)) return false;
  return shouldFrontierGapFlush(getSnapshot(), MIN_BUDGET_FRONTIER_GAP);
}
```

Checking the ceiling before calling `getSnapshot()` guarantees that `shouldBudgetFlush` performs zero snapshot work when the threshold, usage, or ceiling check fails, and delegating to `shouldFrontierGapFlush(getSnapshot(), MIN_BUDGET_FRONTIER_GAP)` guarantees fail-closed (`false`) behavior on `undefined` and exact `>= 20_000` boundary matching. `usageFraction`, `shouldDeltaFlush`, and `shouldFrontierGapFlush` stay unchanged; the `20_000`-token floor never gates `shouldDeltaFlush`.

### 3. Single-attempt turn-end coordination (`index.ts`)

Inside `turn_end`, replace the standalone inline `computeMetricsSnapshot(ctx)` call with a local memoized closure shared by both gates:

```ts
let metricsAttempted = false;
let gateMetrics: ContextMetricsSnapshot | undefined;
const getGateMetrics = (): ContextMetricsSnapshot | undefined => {
  if (!metricsAttempted) {
    metricsAttempted = true;
    gateMetrics = computeMetricsSnapshot(ctx);
  }
  return gateMetrics;
};
const budgetHit = shouldBudgetFlush(usage, currentConfig.value.autoBudgetThreshold, getGateMetrics);
const deltaHit = shouldDeltaFlush(usage, previousFraction, currentConfig.value.budgetTurnDelta);
const gapThreshold = currentConfig.value.frontierGapThresholdTokens;
const gapHit = gapThreshold != null && shouldFrontierGapFlush(getGateMetrics(), gapThreshold);
```

This guarantees:
- Zero gate-evaluation snapshot attempts when `usage.tokens` is below the budget ceiling (or `autoBudgetThreshold` is disabled/invalid) and `frontierGapThresholdTokens == null`.
- At most one gate-evaluation snapshot attempt per `turn_end` when both gates evaluate, reusing either the snapshot or an `undefined` failure (because `metricsAttempted` prevents retrying on `undefined`).
- Existing `previousFraction` updates, flush eligibility guards (`(n > 0 || rearmedPending) && !isFlushing`), trigger precedence (`n === 0 ? "rearmed" : budgetHit ? "budget" : deltaHit ? "delta" : "frontier-gap"`), independent `flushPending` entryMetrics sampling, `/pruner status` callback, warm chain compression timing, and footer omission (no context metrics on the status line) all remain unchanged.

### 4. Settings UI, type comments, and documentation

- `src/commands.ts` (`autoBudgetThresholdDescription`): update both enabled and disabled description strings so `/pruner settings` explicitly documents the `20,000`-token pending-output floor on `autoBudgetThreshold` and model-visible `frontierGapTokens` estimation (visible text, `1,600` tokens per image, excluding tool-result metadata).
- `src/types.ts`: update the `autoBudgetThreshold` doc comment to match the `20_000`-token floor and update the `ContextMetricsSnapshot` doc comment to distinguish model-visible `frontierGapTokens` estimation from JSON-based sizing (`charsOf` / branch metrics), while keeping defaults (`autoBudgetThreshold: null`, `frontierGapThresholdTokens: null`, `budgetTurnDelta: null`) unchanged.
- `README.md`, `doc/configuration.md`, `PRUNING.md`: document the `20_000`-token pending-output floor on `autoBudgetThreshold` (including the 200k-window trade-off: only the `autoBudgetThreshold` trigger waits for the `20,000`-token floor; `budgetTurnDelta` and `frontierGapThresholdTokens` can still flush earlier, and otherwise pending work can flush when a UI run settles via `agent_settled` or at the next prompt via `before_agent_start` if it has not flushed, including in no-UI sessions), document model-visible `frontierGapTokens` estimation (visible text + `1,600` tokens per image, excluding tool-result metadata), retain the valid JSON `charsOf` reclaim sizing definition in `PRUNING.md` while removing only its claim that `frontierGapTokens` / the frontier-gap trigger uses that same JSON estimate, and remove all stale footer-suffix claims in `doc/configuration.md` so it matches `/pruner status` and `context-prune-flush-metrics`.
- `CHANGELOG.md`: add an `## [Unreleased]` entry for `#52` covering the `20,000`-token pending-output floor on `autoBudgetThreshold` and model-visible `frontierGapTokens` estimation so the release flow can promote it.

### 5. Existing test fixtures and snapshot seam

Update existing tests affected by the new sizing and floor without diluting what each test verifies:
- `src/context-metrics.test.ts`: update JSON-serialization-based `frontierGapTokens` assertions to model-visible content expectations while keeping `largestChainSharePct`, positional frontier, occurrence-key, and top-level `nestedCalls` protection checks intact (keeping `nestedCalls` top-level, separate from `details`, in both metadata-invariance and protected-result fixtures).
- `src/reload-rearm.integration.test.ts` and `src/idle-cleanup.integration.test.ts`:
  - Switch cases whose subject is not budget eligibility, precedence, or `"budget"` labeling (such as supersede floor cadence, session-wide live turn index, skip notifications, reload rearm mechanics, warm chain batching, no-UI, and final flush tests that previously used `autoBudgetThreshold` as a generic mid-run lever on a single small result) to `budgetTurnDelta` as the mid-run flush lever, preserving their original tool-result shapes and behavior assertions.
  - Keep `autoBudgetThreshold` in cases that specifically assert budget eligibility, precedence, or `"budget"` labeling; give those fixtures two distinct persisted, qualifying sub-spill results (each strictly under the `65,536`-character spill threshold) totaling at least `20,000` tokens, and update only incidental counts rather than precedence or label assertions.
- Exact integration boundary payloads: because `tokensOf` rounds per message (`Math.round(chars / 4)`), total character count alone does not determine the sum (for example `39,998 + 39,998` produces `20,000`, not `19,999`). Use two distinct persisted, qualifying text results of `40,000` + `39,996` characters for exact `19,999` `frontierGapTokens` (`10,000 + 9,999`) and `40,000` + `40,000` characters for exact `20,000` `frontierGapTokens` (`10,000 + 10,000`), keeping every result strictly under the `65,536`-character spill threshold.
- Snapshot-attempt test seam: spy on the exported `computeContextMetrics` function (`src/context-metrics.ts`) in a fixture whose `getBranch()` read and projection succeed, and throw from that spy to exercise the caught-error (`undefined`) failure path. Assert `0` calls below the ceiling when `frontierGapThresholdTokens == null`, and `1` shared gate call when both gates are eligible (including on failure). When a case proceeds to flush, account separately for `flushPending`'s additional entry-diagnostics call (`1` gate call + `1` entry call) without treating the entry call as part of the gate limit.

### Moving parts

- Remove: `charsOf(msg)` call inside `tokensOf(msg)` (`src/context-metrics.ts`).
- Remove: 2-argument ceiling-only signature of `shouldBudgetFlush` (`src/budget.ts`) and its 2-argument call sites (`index.ts`, `src/budget.test.ts`).
- Remove: standalone inline `computeMetricsSnapshot(ctx)` call inside `gapHit` (`index.ts`).
- Remove: stale footer-suffix mentions in `doc/configuration.md`, ceiling-only wording in `src/commands.ts` (`autoBudgetThresholdDescription`), `src/types.ts` (`autoBudgetThreshold` comment), `README.md`, and `PRUNING.md`, the blanket JSON-sizing claim on `ContextMetricsSnapshot` (`src/types.ts`), and only the claim in `PRUNING.md` that `frontierGapTokens` uses the same JSON estimate as `charsOf` reclaim sizing (retaining the valid `charsOf` reclaim definition).
- Add: model-visible content counting loop in `tokensOf(msg)` (`src/context-metrics.ts`).
- Add: exported `MIN_BUDGET_FRONTIER_GAP = 20_000` and `getSnapshot: () => ContextMetricsSnapshot | undefined` third parameter on `shouldBudgetFlush` (`src/budget.ts`).
- Add: local memoized `getGateMetrics` closure (`metricsAttempted` + `gateMetrics`) in `turn_end` (`index.ts`).
- Add: updated `20_000`-token floor and model-visible `frontierGapTokens` copy in `src/commands.ts` (both enabled and disabled `autoBudgetThresholdDescription` strings), `src/types.ts` (`autoBudgetThreshold` and `ContextMetricsSnapshot` comments), `README.md`, `doc/configuration.md`, `PRUNING.md`, and `CHANGELOG.md` (`## [Unreleased]` entry for `#52`).
- Add: unit and integration tests for model-visible estimation, ceiling/floor boundaries (`40,000 + 39,996` vs `40,000 + 40,000`), fail-closed snapshot errors, single-attempt laziness via `computeContextMetrics` spy, preserved trigger precedence/delta/warm timing, and both settings descriptions in `src/context-metrics.test.ts`, `src/budget.test.ts`, `src/reload-rearm.integration.test.ts`, `src/idle-cleanup.integration.test.ts`, and `src/commands.test.ts`.

### Paid and external verification actions

- **Paid behavioral eval:** runner `npm run eval -- --change "budget flush floor and model-visible frontierGapTokens"` executed in the home worktree after rebasing onto live `origin/main`, using the repository's frozen `eval/config.ts` and default models configured in `eval/README.md`. Pass criteria: no errored jobs against the `1.12.0` baselines, no `REGRESSION CANDIDATE` on `anthropic/claude-haiku-5-5`, and on `github-copilot/gpt-6-luna` the user explicitly accepted `failed-fix-not-disproof` (`2/3 -> 1/3` across three 0-error runs: 17/21, 14/21, 16/21 vs 15/21 baseline; retained reports `pi-condense-eval-4qbyeX`, `pi-condense-eval-kLwKNV`, `pi-condense-eval-Whwf5B`) as baseline-present subject phrasing noise on an untouched summarizer/pruner/prompt path while frozen `eval/config.ts` disables all three mid-run triggers (`null`). For the collateral prompt-cache check, compare retained subject `cacheRead` and `cacheWrite` tokens per summarizer against the matching `1.12.0` baseline (21/21 measured jobs: Haiku `cacheRead` 15,424 -> 13,944, `cacheWrite` 90,458 -> 88,185; Luna Run 1 `cacheRead` 12,742 -> 11,483, `cacheWrite` 85,860 -> 83,776; Run 2 `cacheRead` 12,742 -> 12,462, `cacheWrite` 85,860 -> 85,522; Run 3 `cacheRead` 12,742 -> 15,011, `cacheWrite` 85,860 -> 89,754) and report missing measurements as inconclusive. Because frozen `eval/config.ts` keeps `autoBudgetThreshold`, `budgetTurnDelta`, and `frontierGapThresholdTokens` disabled (`null`), this run verifies collateral behavioral and prompt-cache behavior while unit and integration tests prove fewer small-tail budget flushes; verifying a provider prompt-cache gain from enabling the floor requires a separately approved matched comparison with `autoBudgetThreshold` enabled. Approving this spec authorizes running this named paid behavioral eval for the whole flow across seed, rows, repairs, and finish without per-step permission prompts.

## Integration

- Rebase the `budget-flush-floor` branch onto live `origin/main` before editing production, test, or documentation files so edits apply cleanly on top of the `#51` `condense` namespace layout and `1.12.0` eval baselines.

## Errors and edge cases

- **Empty, null, or malformed `msg.content` and mixed block arrays:** `tokensOf(msg)` returns `0` when `content` is `undefined`, `null`, empty string, or empty array. Inside a block array, each unsupported block (anything other than `{ type: "text", text: string }` or `{ type: "image" }`, including a `{ type: "text" }` block whose `text` property is not a string) contributes `0` without discarding supported sibling blocks - for example, a 4-character text block plus an unknown block still counts as `1` token.
- **Large metadata with tiny visible content:** Tool results carrying large `details` (`diff`, `patch`, `results`, `artifacts`, `truncation`), `usage`, `durationMs`, `timestamp`, or unprotected top-level `nestedCalls` contribute `0` extra tokens to `frontierGapTokens`, while top-level `m.nestedCalls` continues to run through `isProtected(m.toolName, args, m.nestedCalls)` unchanged.
- **Per-message rounding:** Rounding happens once per qualifying tool result (`Math.round(chars / 4)`) before summing into `frontierGapTokens`.
- **Invalid or missing budget inputs:** When `autoBudgetThreshold` is `null`, `<= 0`, or `> 1`, or when `usage` is `undefined`, `usage.tokens` is `null`, or `usage.contextWindow <= 0`, `shouldBudgetFlush` returns `false` without invoking `getSnapshot`.
- **Sub-ceiling turns:** When `usage.tokens < Math.min(300_000, autoBudgetThreshold * usage.contextWindow)`, `shouldBudgetFlush` returns `false` without invoking `getSnapshot`; when `frontierGapThresholdTokens == null`, `turn_end` makes zero gate-evaluation snapshot attempts.
- **Exact floor boundaries on 1M and 200k windows:** At `301_000 / 1_000_000` (`autoBudgetThreshold: 0.4`, capped at `300_000`) and at `80_000 / 200_000` (`autoBudgetThreshold: 0.4`), `frontierGapTokens: 19_999` returns `false` and `20_000` returns `true`. At `79_999 / 200_000` with `frontierGapTokens: 20_000`, `shouldBudgetFlush` returns `false` with zero snapshot attempts.
- **Snapshot error or `undefined` return:** If `computeMetricsSnapshot(ctx)` throws internally and returns `undefined`, `shouldBudgetFlush` returns `false` and `turn_end` starts no budget flush. When `frontierGapThresholdTokens != null` is also active on that turn, `getGateMetrics()` returns the cached `undefined` without calling `computeMetricsSnapshot(ctx)` a second time.
- **Separate flush-entry and status sampling:** The `turn_end` single-attempt rule governs gate evaluation only; `flushPending` entryMetrics and `/pruner status` continue sampling `computeMetricsSnapshot(ctx)` independently.
- **Preserved triggers and labels:** `rearmed` retains precedence over `budget` when the live pending queue is empty (`n === 0`); `budgetTurnDelta` fires without checking the `20_000`-token floor; `frontierGapThresholdTokens` remains opt-in (`null`); warm chain compression timing remains unchanged.

## Tests

- Model-visible `tokensOf` counts text, image (`1600 * 4` chars), and string content, ignores `details`/top-level metadata/unknown blocks/non-string text without discarding supported sibling blocks, rounds per message, preserves top-level `nestedCalls` protection, and leaves `charsOf` / `largestChainSharePct` unchanged - `src/context-metrics.test.ts`
- Mid-run triggers, `/pruner status`, and `context-prune-flush-metrics` report the same model-visible `frontierGapTokens`, while context metrics stay off the footer - `src/context-metrics.test.ts`, `src/reload-rearm.integration.test.ts`, `src/idle-cleanup.integration.test.ts`
- `shouldBudgetFlush` requires both ceiling (`Math.min(300_000, threshold * window)`) and `frontierGapTokens >= 20_000`, fails closed on `undefined`, skips `getSnapshot` below ceiling or on invalid inputs, and passes 19,999 vs 20,000 boundary checks on 1M and 200k windows - `src/budget.test.ts`
- `turn_end` runs `0` `computeContextMetrics` gate calls at `79,999 / 200k` when `frontierGapThresholdTokens == null`, runs `1` shared gate call when both gates apply (including when the spy throws to return `undefined`, accounting separately for `flushPending`'s entry call when a flush starts), triggers at `80,000 / 200k` and `301,000 / 1M` with `40,000 + 40,000` chars (`20,000` tokens) and not `40,000 + 39,996` chars (`19,999` tokens), and preserves `"rearmed"` vs `"budget"` labels - `src/reload-rearm.integration.test.ts`
- `budgetTurnDelta` fires when `frontierGapTokens < 20_000`, `frontierGapThresholdTokens` default stays `null`, and warm chain compression timing stays unchanged - `src/budget.test.ts`, `src/idle-cleanup.integration.test.ts`
- `/pruner settings` (both enabled and disabled `autoBudgetThresholdDescription` strings) documents the `20,000`-token pending-output floor, visible text, `1,600` tokens per image, and excluded metadata - `src/commands.test.ts`
- Collateral behavioral check (0 errored jobs, Haiku 0 `REGRESSION CANDIDATE`, Luna `failed-fix-not-disproof` phrasing noise accepted at `verify/step-6`) and collateral `cacheRead`/`cacheWrite` comparison per summarizer against `1.12.0` baselines (missing measurements reported as inconclusive) - `npm run eval -- --change "budget flush floor and model-visible frontierGapTokens"`

## Documentation impact

Evaluated against `documentation-impact.md`:
- Feature / user-facing docs introduced: none
- Materially amended existing docs: `README.md` (Operations / tunable parameters, Major definitions), `doc/configuration.md` (Operations / tunable parameters, Major definitions), `PRUNING.md` (Operations / tunable parameters, Major definitions), `CHANGELOG.md` (`## [Unreleased]` entry for `#52` - Operations / tunable parameters, Major definitions)
- Derived / memory docs invalidated: `doc/configuration.md` (remove stale footer-suffix claims)

## Out of scope

- Adding a configurable setting for the `20_000`-token budget pending-output floor or scaling the floor proportionally to `contextWindow`.
- Applying the `20_000`-token floor to `budgetTurnDelta` or changing `budgetTurnDelta`, `autoBudgetThreshold`, or `frontierGapThresholdTokens` defaults from `null`.
- Changing `charsOf` (`JSON.stringify`) behavior for `largestChainSharePct` or `src/pruner.ts` reclaim accounting.
- Excluding `inGraceRecoveryToolCallIds` from `frontierGapTokens` or changing warm chain compression batching or idle cleanup timing.
- Modifying frozen `eval/config.ts` settings (or running an unapproved gate-enabled paid eval comparison).
- Re-implementing `#51` (`condense` namespace and automatic-only controls), which already landed in PR #53 (`7cd8b79`) on `main`.
