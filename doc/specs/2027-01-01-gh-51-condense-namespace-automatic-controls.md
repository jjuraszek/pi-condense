# Rename settings namespace to condense and trim pi-condense to automatic-only controls

**Date:** 2027-01-01
**Ticket:** #51
**Goal:** Migrate pi-condense configuration to the top-level `condense` namespace with a read-only `contextPrune` fallback and TUI-only warnings, remove manual controls, skip-notification toggles, batching-mode selection, and internal tuning knobs while preserving their runtime behavior, and update `eval/` to use automatic pre-probe flushing and fixed defaults.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** doc/specs/2026-12-11-gh-48-batch-warm-chain-compression.md, warm and idle controls
**Predecessor:** doc/specs/2026-06-02-oversized-output-spill.md, spill settings and notifications
**Predecessor:** doc/specs/2026-05-31-remove-prune-on-modes.md, trigger selection
**Predecessor:** doc/specs/2026-11-17-gh-39-idle-pause-cold-cleanup.md, idle controls and eval
**Predecessor:** doc/specs/2026-07-09-summarizer-call-timeout.md, operator overrides
**Predecessor:** doc/specs/2026-07-06-recovery-grace-window.md, grace setting
**Predecessor:** doc/specs/2026-10-28-gh-22-behavioral-evals-baseline.md, seeded flush and comparison key

## Problem

Today `pi-condense` persists settings under the legacy top-level `contextPrune` key in `<agent-dir>/settings.json`, spreads raw fields into normalized config, and exposes manual trigger commands (`/pruner now`, `/pruner compact`, `/pruner tree`), a skip-notification toggle (`quietOversizedSkips`), selectable turn-vs-agent-message batching (`batchingMode`), and 13 internal tuning knobs. Ticket #51 (Phases 1 and 2 after the requester split that moved mid-run trigger fixes into #52) migrates configuration to top-level `condense`, trims the user surface to 10 retained settings and automatic-only controls, fixes batching to `agent-message` grouping, and hardcodes the 13 internal defaults.

The user prompt adds three binding constraints on top of the ticket body:
1. Removing `/pruner now`, `batchingMode`, and `idleCleanupMinutes` must not break `eval/`; the eval harness, fixtures, replay scripts, and tests must be updated accordingly, excluding obsolete test cases designed only for removed features.
2. The legacy-namespace deprecation warning notifies interactive UI sessions only - specifically terminal TUI sessions (`ctx.mode === "tui"`), staying silent in RPC, print, json, and headless SDK runs.
3. The active namespace (`condense`, or `contextPrune` during fallback) accepts only the 10 valid retained settings keys; extra or redundant keys are ignored on load without error, stripped from normalized config, and reported in a single TUI-only warning listing them.

### Checked claims and verified ground truth

- **Framing:** Framing: kept - checked config persistence (`src/config.ts:28-48,184-226`), defaults (`src/types.ts:598-631`), command/rearm hooks (`src/commands.ts:530-740,920-1155`, `index.ts:145-266,685-930,950-1158`), Pi SDK UI modes and bindings (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:227-245`, `agent-session.d.ts:425,833,991`, `agent-session.js:1117-1154,1715-1845,2848-2874`, `extensions/runner.js:82,405-425,630-660`), eval harness and replay loaders (`eval/session.ts:1-200`, `eval/config.ts:1-60`, `eval/lifecycle.test.ts:1-160`, `eval/replay/idle.ts:120-220`, `eval/replay/run.ts:1-100`, `eval/idle-evidence.ts:1-70`), and idle scenario grouping (`eval/scenarios-idle/plan-progress-continue.ts:1-50`, `eval/scenarios-idle.test.ts:1-100`, `src/batch-capture.ts:220-273`).
- **Config spread leakage (held):** `src/config.ts:39-48` spreads `{ ...DEFAULT_CONFIG, ...raw }` and nested objects; `saveConfig` (`src/config.ts:184-226`) writes `{ ...current, contextPrune: config }` with fail-closed `SettingsReadError`. Removed keys would leak through load/save unless explicitly allowlisted.
- **Pi UI modes vs `hasUI` (held):** `ExtensionMode` is `"tui" | "rpc" | "json" | "print"`. `hasUI` returns `uiContext !== noOpUIContext` and is true in both TUI and RPC modes. Terminal-only warnings must gate on `ctx.mode === "tui"`, not `ctx.hasUI`.
- **Automatic rearm and idle clock on SDK prompt (held):** `session.prompt(text)` runs input handlers (`source: "interactive"` by default) before `before_agent_start`. In `index.ts:1123-1156`, when `ctx.hasUI !== false`, `before_agent_start` runs `flushPending(ctx, { delivery: "session", trigger: "rearmed" })` before `idleCleanupDue`. Because summary flush appends `custom_message` / `custom` entries (not assistant messages), `lastCacheRefreshMs` (`src/idle-pause.ts`) continues to see the seeded last assistant timestamp (`0` min vs `240` min), straddling the fixed 60-minute threshold.
- **Post-probe `agent_settled` timer and `session.dispose()` (held):** `index.ts:1080-1122` schedules a `setTimeout(..., SETTLED_FLUSH_DELAY_MS)` on `agent_settled` when `ctx.hasUI !== false`, canceled by `session_shutdown` (`index.ts:1156-1158`). `session.dispose()` (`agent-session.js:1117-1154`) invalidates `_extensionRunner` without emitting `session_shutdown`; `session.extensionRunner` is public (`agent-session.d.ts:991`), so `eval/session.ts` can emit `session_shutdown` and call `session.dispose()` immediately after `session.prompt(probe)` before running the judge.
- **Workflow idle twin under permanent `agent-message` batching (verified consequence):** In `eval/scenarios-idle/plan-progress-continue.ts`, Chain 3 has one user turn containing a 4,173-char `read` turn followed by a 218-char `plan_tracker`/`phase_tracker` turn. Under `turn` batching, batch sizes are `[4391, 218, 4173, 218]` (`[[true], [false], [true, false]]`). Under permanent `agent-message` grouping (`src/batch-capture.ts:255-273`), Chain 3 merges into one 4,391-char batch (`[4391, 218, 4391]`, `[[true], [false], [true]]`), so the latest tracker calls are summarized rather than remaining below `minBatchChars`.
- **Scenario audit (held):** Inspected all 7 `eval/scenarios/*.ts` and 4 `eval/scenarios-idle/*.ts`. None were designed for any removed feature; all 11 test retained summarization, recovery, or idle-cleanup behavior. `repeated-attempts-among-unrelated.ts` has 1 user turn with 5 assistant tool turns that merge into 1 batch under `agent-message` grouping.
- **Baselines and SDK version (held):** Committed `eval/baseline/*.md` reports record the old `settingsHash` (containing removed keys) and `@earendil-works/pi-coding-agent` `1.5.0` vs `1.12.0` installed. `eval/scenarios-idle.test.ts:86-93` asserts every committed baseline matches `settingsHash()`.
- **Implicit dependencies checked:**
  - `PI_CONDENSE_SESSION_DIR` and `PI_CONDENSE_REPLAY_DIR` (for private-session summarizer replay per `eval/README.md:115-125`): checked environment and local directories - not found.
  - Paid provider execution / quota for `npm run eval`: checked model availability via `pi --list-models` against `eval/config.ts:3-7` without sending paid requests - not checkable: model listing does not prove live quota.
- **Prior PRs:** `gh pr list --state all --search '#51' -R jjuraszek/pi-condense` returned `[]`; no prior delivery exists.

## Acceptance criteria

Ticket #51, Acceptance Criteria, rows verbatim:

- [ ] `loadConfig` (`src/config.ts`) reads configuration from the top-level `condense` key in `<agent-dir>/settings.json` when present.
  in-scope
- [ ] When `condense` is absent and `contextPrune` is present, `loadConfig` falls back to `contextPrune`, applies the same validation and defaults, and surfaces a deprecation warning directing the operator to rename the key to `condense`.
  in-scope
- [ ] When both `condense` and `contextPrune` are present in `settings.json`, `condense` takes precedence and `contextPrune` is ignored without merging stale values.
  in-scope
- [ ] `saveConfig` (`src/config.ts`) writes configuration under `condense` without creating or modifying `contextPrune`; after a first save from a legacy-only `settings.json`, `condense` holds the saved settings, the existing `contextPrune` block is untouched, and the next load reads `condense` without emitting the deprecation warning.
  in-scope
- [ ] `README.md` and `doc/configuration.md` document `condense` as the configuration namespace and note `contextPrune` as a deprecated read-only fallback.
  in-scope
- [ ] Manual trigger mode (`pruneOn` / `"on-demand"`), `/pruner now`, `/pruner compact`, and `/pruner tree` (including `src/tree-browser.ts`) are removed; automatic pruning runs whenever `enabled` is true, retaining reload rearm (`probeRearm` / `rearmedPending`) so recovered unflushed work still triggers after a reload or re-enable.
  in-scope
- [ ] `batchingMode` is removed and batch capture (`src/batch-capture.ts`) always groups batches by `agent-message` (replacing today's `turn` default).
  in-scope
- [ ] `quietOversizedSkips` is removed and trivial, deduplicated, and oversized skips do not emit info notifications.
  in-scope
- [ ] The following internal tuning knobs are removed from the settings schema, `/pruner` subcommands, and settings overlay while keeping their underlying mechanisms active with their current default values: `dedupByContentHash` (`true`), `minBatchChars` (`2000`), `recoveryGraceTurns` (`3`), `spillThreshold` (`65536`), `spillPreviewBytes` (`2048`), `summarizerIdleTimeoutMs` (`45000`), `summarizerMaxTimeoutMs` (`180000`), `purgeErrors` (`enabled: true`, `cooldownTurns: 2`, `minArgChars: 500`), and `chainCompression` (`enabled: true`, `rollingWindow: 3`, `minBatchChains: 5`, `idleCleanupMinutes: 60`, `stripFinalAssistantThinking: true`, `fuseRangeSummary: true`).
  in-scope
- [ ] Removed settings keys left in an operator's `settings.json` (under either `condense` or deprecated `contextPrune`) are ignored on load without error, stripped from normalized config rather than spread back, and do not corrupt other settings on save.
  in-scope
- [ ] User-facing configuration retains `enabled`, `showPruneStatusLine`, `summarizerModel`, `summarizerThinking`, `protectedTools`, `protectedPaths`, `frontierGapThresholdTokens`, `autoBudgetThreshold`, `budgetTurnDelta`, and `maxImagesPerRequest` through their existing access channels (overlay vs file-only), and `/pruner` exposes only `on`, `off`, `status`, `stats`, `model`, `help`, and the settings overlay for the retained overlay controls.
  in-scope
- [ ] `README.md` and `doc/configuration.md` document only the retained commands and settings.
  in-scope

## Legs

### Leg: jjuraszek/pi-condense
branch: gh-51-condense-namespace-automatic-controls
contract:
- create: git worktree add <home> -b <branch>
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: npm test; npm run test:eval; bun x tsc --noEmit --target es2022 --module nodenext --moduleResolution nodenext --strict --skipLibCheck --allowJs --esModuleInterop --resolveJsonModule --lib es2022 --types node index.ts
Rules: AGENTS.md
Rules: README.md
Rules: PRUNING.md
Rules: eval/README.md
Rules: .agents/skills/release/SKILL.md
Rules: CHANGELOG.md
Rules: .pi/gauntlet.md
Rules: AGENTS.core.md
scope: AC 1, AC 2, AC 3, AC 4, AC 5, AC 6, AC 7, AC 8, AC 9, AC 10, AC 11, AC 12
design: Owns `src/types.ts`, `src/config.ts`, `src/batch-capture.ts`, `src/commands.ts`, `src/tree-browser.ts` (removed), `index.ts`, `eval/`, `README.md`, `doc/configuration.md`, `PRUNING.md`, `eval/README.md`, and `CHANGELOG.md`; delivers the `condense` settings namespace migration with read-only `contextPrune` fallback and TUI-only warnings, automatic-only controls with 10 retained settings and hardcoded `INTERNAL_DEFAULTS`, and updated eval harness, replay scripts, tests, and baselines.

## Design

### 1. Settings schema, fixed internal defaults, and namespace migration

In `src/types.ts`:
- Reduce `ContextPruneConfig` and `DEFAULT_CONFIG` to the 10 retained user-facing settings with their current defaults:
  - `enabled: false`
  - `showPruneStatusLine: true`
  - `summarizerModel: "default"`
  - `summarizerThinking: "default"`
  - `protectedTools: []`
  - `protectedPaths: ["**/skills/**/*.md", "**/gauntlet-overrides.md", "**/gauntlet.md"]`
  - `frontierGapThresholdTokens: null`
  - `autoBudgetThreshold: null`
  - `budgetTurnDelta: null`
  - `maxImagesPerRequest: null`
- Define a plain non-persisted `INTERNAL_DEFAULTS` `as const` object in `src/types.ts` carrying the 13 fixed runtime values:
  - `dedupByContentHash: true`
  - `minBatchChars: 2000`
  - `recoveryGraceTurns: 3`
  - `spillThreshold: 65536`
  - `spillPreviewBytes: 2048`
  - `summarizerIdleTimeoutMs: 45000`
  - `summarizerMaxTimeoutMs: 180000`
  - `purgeErrors: { enabled: true, cooldownTurns: 2, minArgChars: 500 }`
  - `chainCompression: { enabled: true, rollingWindow: 3, minBatchChains: 5, idleCleanupMinutes: 60, stripFinalAssistantThinking: true, fuseRangeSummary: true }`
- Keep `ChainCompressionConfig` and `ErrorPurgeConfig` exported as internal parameter types in `src/types.ts` (not persisted settings). Pure internal modules (`src/chain-compressor.ts`, `src/pruner.ts`, `src/spill.ts`, `src/idle-pause.ts`, `src/error-purge.ts`) keep their existing parameter interfaces so unit tests can still pass explicit values directly. For `src/summarizer.ts`, add one typed optional internal timeout input (e.g., `timeouts?: { idleTimeoutMs?: number; maxTimeoutMs?: number }`) shared by the batch and range paths (`summarizeBatch`, `summarizeRange`, `summarizeBatches`, `runSummarization`, `runOnce`), defaulting to `INTERNAL_DEFAULTS.summarizerIdleTimeoutMs` (`45000`) and `INTERNAL_DEFAULTS.summarizerMaxTimeoutMs` (`180000`) for both production and replay calls; short timeout overrides in `src/summarizer-wiring.test.ts` and `eval/replay/run.test.ts` pass this internal input instead of mutating config or `PIPELINE_SETTINGS`. `index.ts`, `eval/replay/idle.ts`, and `eval/replay/run.ts` import `INTERNAL_DEFAULTS`.

In `src/config.ts`:
- Set `SETTINGS_KEY = "condense"` and `LEGACY_SETTINGS_KEY = "contextPrune"`.
- Define `VALID_CONFIG_KEYS` as the exact 10-key allowlist matching `ContextPruneConfig`.
- Implement zero-argument async `loadConfigWithNotices(): Promise<{ config: ContextPruneConfig; readNamespace: "condense" | "contextPrune" | null; unknownKeys: string[] }>` using existing `settingsPath()` resolution (`PI_CODING_AGENT_DIR`):
  - Parse `settings.json` fail-soft (missing or malformed JSON returns `{ config: normalize({}), readNamespace: null, unknownKeys: [] }`).
  - Resolve namespace by own-property presence (`Object.hasOwn(parsed, SETTINGS_KEY)`), never by merging or nullish fallback:
    - If `"condense"` is present as an own property: read `parsed.condense` (`readNamespace: "condense"`), ignoring `parsed.contextPrune` completely.
    - Else if `"contextPrune"` is present as an own property: read `parsed.contextPrune` (`readNamespace: "contextPrune"`; callers derive legacy deprecation from `readNamespace === "contextPrune"`).
    - Else: return defaults with `readNamespace: null` and `unknownKeys: []`.
  - In `normalize(raw)`: construct the 10-key `ContextPruneConfig` explicitly field-by-field with zero `{ ...raw }` spread, validating every retained key with fallback to `DEFAULT_CONFIG`:
    - `enabled`: boolean, else `DEFAULT_CONFIG.enabled` (`false`).
    - `showPruneStatusLine`: boolean, else `DEFAULT_CONFIG.showPruneStatusLine` (`true`).
    - `summarizerModel`: string, else `DEFAULT_CONFIG.summarizerModel` (`"default"`).
    - `summarizerThinking`: valid `SUMMARIZER_THINKING_LEVELS` value, else `DEFAULT_CONFIG.summarizerThinking` (`"default"`).
    - `protectedTools` and `protectedPaths`: arrays of strings (`Array.isArray(v) && v.every((x) => typeof x === "string")`), always returning cloned arrays so callers cannot mutate defaults or shared instances; invalid input falls back to cloned `DEFAULT_CONFIG` arrays.
    - `frontierGapThresholdTokens`: preserve explicit `null`; accept finite number `> 0` (floored via `Math.floor`); else `DEFAULT_CONFIG.frontierGapThresholdTokens` (`null`).
    - `autoBudgetThreshold` and `budgetTurnDelta`: preserve explicit `null`; accept finite number `> 0 && <= 1`; else `DEFAULT_CONFIG` (`null`).
    - `maxImagesPerRequest`: preserve explicit `null`; accept finite number `>= 1` (floored via `Math.floor`); else `DEFAULT_CONFIG.maxImagesPerRequest` (`null`).
  - When the selected raw block is a plain object (non-null, non-array), collect every own key not in `VALID_CONFIG_KEYS` into sorted `unknownKeys: string[]`.
- Retain zero-argument async `loadConfig(): Promise<ContextPruneConfig>` delegating to `(await loadConfigWithNotices()).config` using existing `settingsPath()` resolution so non-extension callers (`eval/replay/idle.ts`, unit tests) remain silent and unchanged in signature.
- Retain `saveConfig(config: ContextPruneConfig, read: typeof readFile = readFile): Promise<void>` (preserving the injected `read` seam used by the `EACCES` fail-closed regression test, `SettingsReadError`, and atomic write behavior), writing only `{ ...current, [SETTINGS_KEY]: normalize(config) }` so only the 10 allowlisted fields are written under `condense`, any existing `contextPrune` block is left untouched, and unrelated top-level settings are preserved.

In `index.ts` (notice delivery):
- Call `await loadConfigWithNotices()` at the existing single `session_start` load site (there is no separate config-reload hook, so applicable warnings emit once per TUI `session_start` load: startup, new, resume, fork, reload).
- Deliver at most one warning of each applicable kind per TUI load via `safeNotify(ctx, message, "warning")` strictly when `ctx.mode === "tui"`:
  - If `readNamespace === "contextPrune"`: emit one deprecation warning directing the operator to rename `contextPrune` to `condense` in `settings.json` (e.g., `pi-condense: "contextPrune" in settings.json is deprecated; rename it to "condense".`).
  - If `unknownKeys.length > 0`: emit one single combined warning listing the active namespace (`readNamespace`) and all sorted ignored keys (e.g., `pi-condense: ignoring unknown settings under "${readNamespace}": ${unknownKeys.join(", ")}`).
- Never emit either warning when `ctx.mode !== "tui"` (`"rpc"`, `"print"`, `"json"`; headless SDK defaults `ctx.mode` to `"print"`), never write to `stderr`/`console`, and never warn about an untouched top-level `contextPrune` key when `condense` is present.

### 2. Automatic-only runtime, batch capture, and `/pruner` commands

- **Automatic-only runtime (`index.ts`):** Remove `pruneOn` / `flushesAutomatically()` checks; automatic pruning runs whenever `config.enabled` is true. Keep `probeRearm` / `rearmedPending` at `session_start`, branch navigation, and `/pruner on` from disabled, as well as `before_agent_start` rearm flush (preserving the `ctx.hasUI !== false` headless guard) and `before_agent_start` idle cleanup using `INTERNAL_DEFAULTS.chainCompression.idleCleanupMinutes` (`60`). Remove `quietOversizedSkips` checks: trivial, deduplicated, and oversized skips never emit info notifications (diagnostics and metrics remain intact).
- **Permanent `agent-message` grouping (`src/batch-capture.ts`, `index.ts`):** Remove `batchingMode` and `"turn"` branching from `groupBatchesByMode` (or simplify to `groupBatchesByAgentMessage`) so post-rescan grouping at `index.ts:199-224` always merges consecutive unindexed batches sharing a `userTurnGroup` (leaving unkeyed batches separate). Keep raw per-assistant capture intact for `eval/replay/extract.ts`, where positions align with individual assistant and tool-result entries.
- **Commands and settings overlay (`src/commands.ts`, remove `src/tree-browser.ts`):**
  - Delete `src/tree-browser.ts` and all references to it.
  - Keep bare `/pruner` as the subcommand picker (`ctx.ui.select`) and `/pruner settings` as its overlay entry point (not a new control).
  - Retain only `/pruner` (picker), `/pruner settings` (overlay entry point), `/pruner on`, `/pruner off`, `/pruner status`, `/pruner stats`, `/pruner model`, and `/pruner help`, aligning help text and completions. Remove all 11 retired subcommands: `now`, `compact`, `tree`, `prune-on`, `batching`, `thinking`, `protected-tools`, `protected-paths`, `min-batch-chars`, `recovery-grace`, and `dedup`.
  - Retain the 5 editable overlay controls (`enabled`, `showPruneStatusLine`, `summarizerModel`, `summarizerThinking`, `autoBudgetThreshold`) and the 2 read-only overlay display rows (`protectedTools`, `protectedPaths`), updating the read-only descriptions to direct edits to `condense` in `settings.json` (selecting a read-only row does not call `saveConfig`); keep `frontierGapThresholdTokens`, `budgetTurnDelta`, and `maxImagesPerRequest` file-only.
  - Update `/pruner status` to display only retained configuration fields and live summarizer/context stats (removing trigger mode, batching mode, dedup, timeouts, and internal tuning lines).

### 3. Eval harness, idle fixtures, and replay scripts

- **`eval/config.ts`:** Update `PIPELINE_SETTINGS` to contain only the 10 retained user-facing `condense` settings (`enabled: true`, `showPruneStatusLine: true`, `summarizerModel: ""`, `summarizerThinking: "default"`, `protectedTools: []`, `protectedPaths: ["**/skills/**/*.md", "**/gauntlet-overrides.md"]`, `autoBudgetThreshold: null`, `budgetTurnDelta: null`, `frontierGapThresholdTokens: null`, `maxImagesPerRequest: null`). Remove `IDLE_PIPELINE_SETTINGS` (idle twins use the exact same `PIPELINE_SETTINGS` and production's fixed 60-minute idle threshold; `eval/run.ts` and `eval/idle-evidence.ts` hash `PIPELINE_SETTINGS` directly).
- **`eval/session.ts`:**
  - Write `{ condense: { ...settings, enabled: true, summarizerModel } }` (or `enabled: false` for negative-control tests) to the isolated temp `settings.json` instead of `contextPrune`.
  - Pass a minimal no-op `uiContext` object literal (`notify`, `setWidget`, `setStatus`, `setWorkingMessage`, `setEditorText`, etc. as no-ops - distinct from Pi's `noOpUIContext` so `ctx.hasUI` is `true`, while the SDK's default `mode` remains `"print"`) to `session.bindExtensions({ uiContext, onError })`.
  - Remove `await session.prompt("/pruner now")`. Call `await session.prompt(options.scenario.probe)` directly so `before_agent_start` runs rearm flush (`flushPending`) and, on paused idle twins (`seedAgeMinutes: 240 > 60`), `idleCleanupDue` -> `compactChains({ idle: true })` automatically before the first subject request.
  - Move pre-probe flush/summarizer validation (`extensionFailed`, `flushMetrics`, `summaries`, `refMap`, `flushed`, `classifySummarizer`, and idle arm checks) into the `sessionRuntime` proxy directly before forwarding the first `"subject"` LLM call, recording `flush` duration there and starting `probeStart` on pass. Run the gate once: on failure (`error:no-flush`, `error:summarizer-fallback`, `error:idle-arm`), latch that first `JobError` before aborting the runtime dispatch (so no provider call is forwarded) and refuse any later subject dispatch while latched. Immediately after `session.prompt(probe)` settles, surface the latched `JobError` before checking subject proof (`requireProof(first, "error:subject")`) or calling `score()`, and leave `probe` duration at `0` if no subject call started (`probeStart` unset).
  - Emit `{ type: "session_shutdown", reason: "quit" }` on `session.extensionRunner` (if present) before calling `session.dispose()` on both success (immediately after `session.prompt(probe)` completes and before `score()`) and failure (`finally`) paths so no post-probe `agent_settled` timer can fire during judge scoring or cleanup.
- **`eval/scenarios-idle/plan-progress-continue.ts`, `eval/scenarios-idle.test.ts`, & `eval/lifecycle.test.ts`:** Keep the existing 3-chain history. Update `plan-progress-continue.ts` (`tests` description and `unsummarizedIds`) and `eval/scenarios-idle.test.ts` to match permanent `agent-message` grouping: batch sizes `[4391, 218, 4391]`, summarized flags `[[true], [false], [true]]`, `unsummarizedIds` containing only Chain 2's below-threshold trackers (`call_plan_middle`, `call_phase_middle`), and fresh seed-clock checks against fixed `INTERNAL_DEFAULTS.chainCompression.idleCleanupMinutes` (`60`). In `eval/lifecycle.test.ts`, generalize the idle-suite discriminator and matching settings assertion (currently checking only `skill-gate-reply`) to cover both idle scenario families (`skill-gate-reply` and `plan-progress-continue`), exercise both through the real SDK path, and assert the exact gate failure reasons (`error:no-flush`, `error:summarizer-fallback`, `error:idle-arm`) with zero subject and judge calls in SDK negative controls.
- **`eval/replay/idle.ts`, `eval/replay/run.ts`, & eval test migrations:**
  - In `eval/replay/idle.ts`, remove `pruneOn` gating and the obsolete `config.chainCompression.enabled` check, default minutes to `INTERNAL_DEFAULTS.chainCompression.idleCleanupMinutes` (`60`) while preserving the replay-only `--minutes` CLI flag, and use `INTERNAL_DEFAULTS.spillPreviewBytes` (`2048`).
  - In `eval/replay/run.ts`, replace `PIPELINE_SETTINGS.minBatchChars` with `INTERNAL_DEFAULTS.minBatchChars` (`2000`) and rely on `src/summarizer.ts`'s defaulted internal timeout input. Keep raw extraction in `eval/replay/extract.ts` out of scope and document in `eval/README.md` that the `current` arm uses the production summarizer on ungrouped per-assistant replay inputs rather than the exact production `agent-message`-grouped batch stream.
  - Migrate `eval/replay/run.test.ts` (size corpus from `INTERNAL_DEFAULTS.minBatchChars`, move short timeout overrides off `PIPELINE_SETTINGS` onto the internal timeout input, and retain planned-call and timeout assertions), `eval/scenarios.test.ts` (update full `PIPELINE_SETTINGS` shape assertion and replace `spillThreshold`/`minBatchChars` reads), `eval/report.test.ts` (drop `chainCompression.idleCleanupMinutes === 180` assertion), and `eval/idle-evidence.test.ts` (align with unified `PIPELINE_SETTINGS`).

### 4. Exhaustive moving parts

- **Remove:**
  - `src/tree-browser.ts`
  - Retired types/constants (`PruneOn`, `BatchingMode`, `PRUNE_ON_MODES`, `BATCHING_MODES`) and removed persisted fields (`pruneOn`, `batchingMode`, `quietOversizedSkips`, `minBatchChars`, `dedupByContentHash`, `recoveryGraceTurns`, `spillThreshold`, `spillPreviewBytes`, `summarizerIdleTimeoutMs`, `summarizerMaxTimeoutMs`, `purgeErrors`, `chainCompression`) from `ContextPruneConfig` and `DEFAULT_CONFIG` in `src/types.ts` (keeping `ErrorPurgeConfig` and `ChainCompressionConfig` exported as internal parameter types, not persisted settings)
  - Raw-object spreads (`{ ...DEFAULT_CONFIG, ...raw }`), legacy write target (`contextPrune`), `toPruneOn`, and removed-field normalizers in `src/config.ts`
  - `batchingMode` parameter and `"turn"` branch in `src/batch-capture.ts`
  - All 11 retired `/pruner` subcommands (`now`, `compact`, `tree`, `prune-on`, `batching`, `thinking`, `protected-tools`, `protected-paths`, `min-batch-chars`, `recovery-grace`, `dedup`), removed settings overlay items/handlers, unused purge and rolling-window presets, and removed status/help/completion entries in `src/commands.ts`
  - Dead automatic/manual command paths in `index.ts` and `src/types.ts`: `flushesAutomatically()`, `batchingMode` threading, `quietOversizedSkips` gating, `FlushOptions.onProgress`, `previewedBatches`, `ProgressCallback`, the sequential per-batch progress branch and progress widget, the `"manual"` default trigger, non-idle (`idle = false`) manual compaction branches in `compactChains` (`makeFuseRange`, `lowerFloor`), and the four unused `registerCommands` parameters
  - `session.prompt("/pruner now")` and `contextPrune` writes in `eval/session.ts`; removed keys and `IDLE_PIPELINE_SETTINGS` in `eval/config.ts`; removed config reads (`pruneOn`, `chainCompression.enabled`, `spillPreviewBytes`, `minBatchChars`, `summarizerIdleTimeoutMs`) in `eval/replay/idle.ts`, `eval/replay/run.ts`, `eval/run.ts`, `eval/idle-evidence.ts`, and eval tests; obsolete test cases testing removed settings/commands across `src/*.test.ts` and `eval/*.test.ts`
- **Add:**
  - `INTERNAL_DEFAULTS` (`as const`) in `src/types.ts` (retaining `ChainCompressionConfig` and `ErrorPurgeConfig` as internal parameter types)
  - Typed optional internal timeout input shared by batch and range paths in `src/summarizer.ts` (defaulted from `INTERNAL_DEFAULTS` for production and replay), with short-timeout overrides migrated in `src/summarizer-wiring.test.ts` and `eval/replay/run.test.ts`
  - `SETTINGS_KEY = "condense"`, `LEGACY_SETTINGS_KEY = "contextPrune"`, `VALID_CONFIG_KEYS`, explicit 10-key `normalize()` with validation and array cloning, and zero-argument async `loadConfigWithNotices()` returning `{ config, readNamespace, unknownKeys }` in `src/config.ts`
  - `ctx.mode === "tui"` delivery of deprecation (`readNamespace === "contextPrune"`) and single combined unknown-keys warnings at `session_start` in `index.ts`, plus `INTERNAL_DEFAULTS` reads
  - Minimal no-op `uiContext` binding, latching pre-subject flush gate with post-prompt rethrow and `probe = 0` when unstarted, and `session_shutdown` (`reason: "quit"`) + `session.dispose()` on success and failure in `eval/session.ts`
  - `INTERNAL_DEFAULTS` imports and fixed-default migrations in `eval/replay/idle.ts`, `eval/replay/run.ts`, `eval/replay/run.test.ts`, `eval/scenarios.test.ts`, `eval/report.test.ts`, and `eval/idle-evidence.test.ts`
  - Updated `plan-progress-continue` expectations (`[[true], [false], [true]]`), generalized idle-suite routing and SDK coverage for both idle twin families plus negative-control assertions in `eval/lifecycle.test.ts`, fixture-backed offline idle due-return verification in `eval/replay/idle.test.ts`, reviewed refreshes of `eval/baseline/claude-haiku-5-5.md` and `eval/baseline/gpt-6-luna.md`, unit/integration tests for namespace migration and warnings, and doc updates

### 5. Paid and external verification actions

The following paid LLM eval runs are authorized for implementation and verification:
1. **Standard baseline recapture:** `npm run eval -- --baseline` - runs the 7 scenarios in `eval/scenarios/` against `anthropic/claude-haiku-5-5` and `github-copilot/gpt-6-luna` (with `SUBJECT_MODEL` and `JUDGE_MODEL`), regenerating `eval/baseline/claude-haiku-5-5.md` and `eval/baseline/gpt-6-luna.md` for the updated `settingsHash`, permanent `agent-message` grouping, and Pi SDK `1.12.0`.
2. **Targeted idle-twin comparison:** `npm run eval -- --idle --summarizer anthropic/claude-haiku-5-5 --change "idle cleanup twins"` - runs the 4 scenarios in `eval/scenarios-idle/` against `anthropic/claude-haiku-5-5`, `SUBJECT_MODEL`, and `JUDGE_MODEL` to verify idle cleanup behavior under the fixed 60-minute threshold and `agent-message` grouping.

**Execution order and acceptance gate:**
- Commit a clean candidate first (preflight refuses a dirty tree; baseline hash assertions in `eval/scenarios-idle.test.ts` align once the reviewed baselines are committed).
- Run both named paid eval commands above.
- Preserve prior and new per-case pass counts (prior committed baseline at `6c292b4`, Pi SDK `1.5.0`: Haiku 15/21, Luna 18/21) and explain why the measurement changed (permanent `agent-message` grouping merging 5 batches into 1 in `repeated-attempts-among-unrelated`, trimmed 10-key `PIPELINE_SETTINGS`, automatic pre-probe flush, and Pi SDK `1.5.0` -> `1.12.0`).
- Stop for user review on any per-case pass-count drop or any non-passing idle pair (`INCONCLUSIVE`, `REGRESSION CANDIDATE`, or execution error) instead of accepting replacement baselines.
- After review, commit the updated baseline artifacts and update `eval/README.md` and the commit body's `eval: run -` record with the comparison.

**Missing private-session replay inputs:** `PI_CONDENSE_SESSION_DIR` and `PI_CONDENSE_REPLAY_DIR` are absent in this environment; skipping the `AGENTS.md`-required private-session summarizer comparison requires explicit user approval at the gate and is not counted as run.

Approving this spec authorizes both named paid actions for the whole flow across seed, rows, repairs, and finish without per-step permission prompts (subject to the stop-for-review gate above). Offline verification runs locally with zero paid calls via `npm test`, `npm run test:eval` (including fixture-backed offline idle verification in `eval/replay/idle.test.ts` requiring a synthetic due return under isolated enabled `condense` settings with `returnsChecked > 0` and zero violations), and the `bun x tsc --noEmit ...` typecheck.

## Errors and edge cases

- **Corrupted or unreadable `settings.json`:** `loadConfigWithNotices()` fails soft to `DEFAULT_CONFIG` with no notices; `saveConfig()` fails closed by throwing `SettingsReadError` and never overwrites malformed JSON.
- **Empty or non-object `condense` alongside `contextPrune`:** `Object.hasOwn(parsed, "condense")` takes precedence even when `parsed.condense` is `{}`, `null`, a primitive, or an array; `contextPrune` is never read or merged, `readNamespace` is `"condense"` (no deprecation warning), and `normalize()` returns `DEFAULT_CONFIG` safely.
- **Mixed-namespace subagent child overrides:** When a parent `settings.json` defines `condense` and a child settings override supplies `contextPrune` (for example via `pi-cohort`'s settings overlay), `condense` takes precedence and the child's `contextPrune` override is silently ignored without warning because child sessions do not run in TUI mode.
- **Untouched legacy key after save:** Saving from a legacy-only file writes `condense` with the 10 allowlisted fields and leaves `contextPrune` verbatim; the next load sees `condense`, emits zero deprecation warnings, and emits zero unknown-key warnings about top-level `contextPrune`.
- **Extra or removed keys inside active block:** Both removed #51 keys (e.g., `batchingMode`, `chainCompression`, `pruneOn`, `minBatchChars`) and arbitrary unrecognized keys inside the active block (`condense`, or `contextPrune` during fallback) are ignored without error, stripped from normalized config, never written back on `saveConfig()`, and reported in one single sorted warning only when `ctx.mode === "tui"`.
- **Non-TUI warning suppression:** When `ctx.mode` is `"rpc"`, `"print"` (the headless SDK default), or `"json"`, both the legacy-namespace deprecation warning and the unknown-keys warning are suppressed, even when `ctx.hasUI === true` (`"rpc"`).
- **Explicit `null` preservation:** `frontierGapThresholdTokens`, `autoBudgetThreshold`, `budgetTurnDelta`, and `maxImagesPerRequest` retain explicit `null` as disabled after normalization.
- **Eval negative-control and fallback failure before subject call:** When `{ enabled: false }`, summarizer outage, or an idle-arm failure occurs during `before_agent_start`, the `sessionRuntime` pre-subject gate latches the first `JobError` (`error:no-flush` / `error:summarizer-fallback` / `error:idle-arm`), aborts the dispatch without calling the provider, refuses any later subject dispatch while latched, leaves `probe` duration at `0`, and rethrows the latched error immediately after `session.prompt(probe)` settles (before subject-proof checks or `score()`), spending zero subject and judge calls.
- **Post-probe settled flush cancellation:** Emitting `{ type: "session_shutdown", reason: "quit" }` and calling `session.dispose()` on both success (immediately after `session.prompt(probe)`) and failure (`finally`) paths prevents `SETTLED_FLUSH_DELAY_MS` from firing during `score()` or error cleanup even when the subject called `context_tree_query`.

## Tests

- AC 1 (`condense` key read when present) - `src/config.test.ts`
- AC 2 (`contextPrune` fallback applies validation/defaults and warns once per TUI `session_start` load in `ctx.mode === "tui"` only; silent in `rpc`/`print`/`json`) - `src/config.test.ts`, `src/reload-rearm.integration.test.ts`
- AC 3 (`condense` precedence over `contextPrune` without merging, including empty and non-object `condense`) - `src/config.test.ts`
- AC 4 (`saveConfig` writes `condense` only, leaves `contextPrune` untouched, next load silent) - `src/config.test.ts`
- AC 5 & AC 12 (`README.md` and `doc/configuration.md` document `condense`, fallback, and only retained commands/settings) - `src/commands.test.ts`
- AC 6 (manual mode, `/pruner now|compact|tree`, `src/tree-browser.ts` removed; automatic-only pruning and `probeRearm`/`rearmedPending` retained across reload and `/pruner on`) - `src/commands.test.ts`, `src/reload-rearm.integration.test.ts`, `src/idle-cleanup.integration.test.ts`, `eval/lifecycle.test.ts`
- AC 7 (`batchingMode` removed; `src/batch-capture.ts` always groups by `agent-message`; `plan-progress-continue` yields `[[true], [false], [true]]`) - `src/batch-capture.test.ts`, `eval/scenarios-idle.test.ts`
- AC 8 (`quietOversizedSkips` removed; trivial, deduplicated, and oversized skips emit no info notifications) - `src/reload-rearm.integration.test.ts`
- AC 9 (all 13 internal tuning knobs removed from settings schema, subcommands, and overlay while mechanisms remain active at `INTERNAL_DEFAULTS`, including shared internal summarizer timeout input) - `src/config.test.ts`, `src/commands.test.ts`, `src/summarizer-wiring.test.ts`, `src/chain-compressor.test.ts`, `src/pruner.test.ts`, `src/idle-cleanup.integration.test.ts`
- AC 10 & single unknown-keys warning (removed/extra keys ignored without error, stripped from normalized config, not saved back, single sorted warning in `ctx.mode === "tui"` only; validation and array cloning for all 10 keys) - `src/config.test.ts`, `src/reload-rearm.integration.test.ts`
- AC 11 (10 retained settings via existing overlay vs file-only channels; bare `/pruner` picker, `/pruner settings` overlay with 5 editable controls + 2 read-only protection displays pointing to `condense` in `settings.json` where selecting a read-only row does not save; `/pruner` exposes only `on`, `off`, `status`, `stats`, `model`, `help`, and overlay) - `src/commands.test.ts`
- Fail-soft load and fail-closed `SettingsReadError` save (including injected-`read` `EACCES` regression test) on malformed or unreadable JSON - `src/config.test.ts`
- Eval pre-probe flush gate latches and surfaces exact reasons (`error:no-flush`, `error:summarizer-fallback`, `error:idle-arm`) with `probe = 0` and zero subject and judge calls, routes and exercises both idle twin families (`skill-gate-reply` and `plan-progress-continue`) via SDK `uiContext`, and cancels post-probe `settledFlush` via `session_shutdown` (`reason: "quit"`) on success and failure - `eval/lifecycle.test.ts`
- Eval offline idle verification (synthetic due return under isolated enabled `condense` settings with `returnsChecked > 0` and zero violations, `60` min default, `--minutes` CLI override), replay corpus/timeout migration (`INTERNAL_DEFAULTS.minBatchChars` and internal timeout seam retaining planned-call and timeout assertions), and committed baseline `settingsHash` / fixture alignment - `eval/replay/idle.test.ts`, `eval/replay/run.test.ts`, `eval/scenarios.test.ts`, `eval/scenarios-idle.test.ts`, `eval/report.test.ts`, `eval/idle-evidence.test.ts`

## Documentation impact

Materiality bar: `documentation-impact.md`.

- Feature / user-facing docs introduced: none
- Materially amended existing docs: `README.md`, `doc/configuration.md`, `CHANGELOG.md`
- Derived / memory docs invalidated: `PRUNING.md`, `eval/README.md`

Candidate screening from recon (`Docs touched:`):
- `README.md`: admitted (Operations / tunable parameters; AC 5 and AC 12; migrate the subagent child-override example to `condense` and document the mixed-namespace caveat).
- `doc/configuration.md`: admitted (Operations / tunable parameters; canonical configuration reference; AC 5 and AC 12).
- `CHANGELOG.md`: admitted (`## [Unreleased]` entry recording the `#51` breaking namespace and surface changes, including the mixed-namespace child-override migration note).
- `PRUNING.md`: admitted under Class 3 (currently documents removed `/pruner now`, `/pruner compact`, `/pruner tree`, `pruneOn`, `batchingMode`, `quietOversizedSkips`, and configurable internal knobs).
- `eval/README.md`: admitted under Class 3 (refresh stale manual-flush wording, seven-case comparison boundary paragraph, baseline revision / SDK `1.5.0` -> `1.12.0` / prior vs. new pass counts and cost table, `IDLE_PIPELINE_SETTINGS` 180-minute threshold and `plan-progress-continue` Chain 3 description, offline idle replay prune-mode wording, and note that private replay's `current` arm runs the production summarizer on ungrouped per-assistant inputs rather than the exact production `agent-message`-grouped batch stream).
- `AGENTS.md`: dropped (verified zero references to removed commands or settings).

## Out of scope

- Mid-run trigger changes tracked in #52: content-only `frontierGapTokens` and the `20_000`-token pending-output floor on `autoBudgetThreshold`.
- Changes explicitly dropped during the #51 split: deferred warm chain compression after `turn_end`, changing `frontierGapThresholdTokens` default from `null` to `60_000`, removing `budgetTurnDelta`, and excluding `inGraceRecoveryToolCallIds` from `frontierGapTokens`.
- Auto-migrating or deleting the legacy `contextPrune` block in `settings.json` on load or save.
- Sibling follow-up outside this leg: updating `pi-cohort`'s outdated `contextPrune` child-override example (`skills/pi-cohort/reference/config-fields.md`).
- Private-session summarizer replay (`PI_CONDENSE_SESSION_DIR` / `PI_CONDENSE_REPLAY_DIR` are absent in this environment; skipping the required private-session comparison requires explicit user approval at the gate and is not counted as run).
- Changing `eval/replay/extract.ts`'s raw per-assistant turn extraction (divergence documented in `eval/README.md`).
