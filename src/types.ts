import type { NestedToolCalls } from "@earendil-works/pi-ai";

/**
 * Shared types for the context-prune extension.
 *
 * Design decisions (Phase 1):
 *
 * SUMMARIZATION BATCH (Ph1 step 2):
 *   One batch = one completed assistant turn with tool calls, captured from
 *   the `turn_end` event when event.toolResults.length > 0.
 *   event.message = AssistantMessage (contains ToolCall content blocks with ids)
 *   event.toolResults = ToolResultMessage[] (one per tool call in this turn)
 *
 * STATE MODEL (Ph1 step 3):
 *   - Runtime state: Map<occurrenceKey, ToolCallRecord> rebuilt on session_start
 *   - Session metadata: pi.appendEntry("context-prune-index", IndexEntryData)
 *     stored once per summarized batch; NOT in LLM context
 *   - User config: .pi/settings.json → "contextPrune" key (JSON merge safe,
 *     Pi preserves unknown keys when rewriting settings files)
 *
 * CONFIG FORMAT (Ph1 step 4):
 *   { "contextPrune": { "enabled": false, "summarizerModel": "default", "showPruneStatusLine": true } }
 *   summarizerModel: "default" = use current active model (ctx.model)
 *                   "provider/model-id" = explicit model via ctx.modelRegistry.find()
 *
 * SUMMARY MESSAGE FORMAT (Ph1 step 5):
 *   customType: "context-prune-summary"
 *   content: markdown with one bullet per tool call + short-id footer
 *   details: SummaryMessageDetails (toolCallRefs, toolNames, turnIndex, timestamp)
 *   The content itself includes short alias IDs in plain text so the model can
 *   reference them in future context_tree_query calls without needing details.
 *
 * API CONSTRAINTS (Ph1 step 6):
 *   - Pruning MUST happen in the `context` event via { messages: filtered },
 *     never by mutating session history (pi.appendEntry / session file untouched)
 *   - Summary injection uses pi.sendMessage(..., { deliverAs: "steer" }) from
 *     inside the turn_end handler so it lands before the next LLM call
 *   - Original full tool outputs are preserved in IndexEntryData (session custom
 *     entries) and accessible via context_tree_query at any time
 *   - v1 prunes only ToolResultMessage entries; the AssistantMessage tool-call
 *     blocks (which carry the toolCallIds) are intentionally kept so the model
 *     can still reference them when calling context_tree_query
 *   - "default" summarizer = ctx.model (current active model + its credentials),
 *     NOT a hidden side-channel. It makes an explicit LLM call from turn_end.
 */

import type { FallbackController } from "./summarizer-fallback.js";

// ── Constants ──────────────────────────────────────────────────────────────

/** customType for summary custom_message entries (appear in LLM context) */
export const CUSTOM_TYPE_SUMMARY = "context-prune-summary";

/** customType for index persistence entries (NOT in LLM context) */
export const CUSTOM_TYPE_INDEX = "context-prune-index";

/** customType for stats persistence entries (NOT in LLM context) */
export const CUSTOM_TYPE_STATS = "context-prune-stats";

/** customType for prune-frontier persistence entries (NOT in LLM context) */
export const CUSTOM_TYPE_FRONTIER = "context-prune-frontier";

/**
 * customType for content-hash dedup alias entries (NOT in LLM context).
 *
 * One entry per duplicate tool call detected by the pre-flush dedup pass.
 * The new toolCallId is registered as an alias of an already-indexed
 * original toolCallId. The original's record (in CUSTOM_TYPE_INDEX) is
 * the source of truth for the result text. See
 * src/content-hash.ts and src/indexer.ts for the dedup machinery.
 */
export const CUSTOM_TYPE_DEDUP_ALIAS = "context-prune-dedup-alias";

/**
 * customType for chain-compression entries (NOT in LLM context).
 *
 * One entry per closed chain that has been range-dropped from LLM context.
 * Rebuilt on `session_start` to repopulate the chain registry.
 * Written by `chain-compressor.compressEligible` at the tail of `flushPending` and via `/pruner compact`.
 */
export const CUSTOM_TYPE_CHAIN = "context-prune-chain";

/**
 * Written via pi.appendEntry(CUSTOM_TYPE_DIAGNOSTIC, data) when a prune-time
 * invariant degrades. NOT in LLM context: zero tokens, zero cache-prefix
 * change. Deduplication is a runtime concern of the diagnostic sink
 * (src/diagnostics.ts), which takes a caller-supplied dedup key and never
 * persists it - the persisted entry carries only `kind` plus a freeform `detail`.
 */
export const CUSTOM_TYPE_DIAGNOSTIC = "context-prune-diagnostic";

/**
 * Per-flush-attempt observability record. Written once per non-concurrent
 * flushPending invocation, regardless of outcome (including "empty" and
 * "error"). Append-only log: never in LLM context, never reconstructed.
 */
export const CUSTOM_TYPE_FLUSH_METRICS = "context-prune-flush-metrics";

export type DiagnosticKind = "unresolved-range" | "range-id-mismatch" | "orphan-sweep" | "backfill-empty" | "idle-cleanup-failed";

export interface DiagnosticEntryData {
  kind: DiagnosticKind;
  detail: string;
}

/** The registered name of the recovery tool (src/query-tool.ts). Shared so the
 * grace checks in pruner.ts / chain-compressor.ts cannot drift from registration. */
export const QUERY_TOOL_NAME = "context_tree_query";

/** pi.events channel for cross-extension cost contributions (an aggregator like pi-subagents folds these into one total). */
export const EXTERNAL_COST_CHANNEL = "cost:external";

/** Stable producer id for this extension's cost contributions. */
export const EXTERNAL_COST_SOURCE = "pi-condense";

/**
 * Wait between a run settling and its final flush's first summarizer request.
 * An orchestrator closes a finished child within about a second (pi drains
 * terminal input for up to 1 s before it emits `session_shutdown`), so a session
 * that ends right after its reply cancels the flush before it costs anything.
 */
export const SETTLED_FLUSH_DELAY_MS = 1500;

/** Footer status widget ID */
export const STATUS_WIDGET_ID = "context-prune";

/**
 * Widget ID for the live /pruner now progress panel shown above the editor.
 */
export const PROGRESS_WIDGET_ID = "context-prune-progress";
// ── Config ─────────────────────────────────────────────────────────────────

/**
 * When summarization (and context pruning) is triggered.
 * - "agent-message" : batches up turns and flushes once the run has settled after the agent's
 *                     final reply, SETTLED_FLUSH_DELAY_MS later and off the run's critical path;
 *                     a prompt submitted first waits for that flush instead (default).
 * - "on-demand"     : only when the user runs /pruner now
 */
export type PruneOn = "on-demand" | "agent-message";

/**
 * Granularity of pruning batches.
 * - "turn"          : one summary per assistant turn (default; current behavior)
 * - "agent-message" : one summary per full user → final-agent-message span
 *                     (merges all turns between two consecutive user messages)
 */
export type BatchingMode = "turn" | "agent-message";

/** Thinking/reasoning level requested for summarizer LLM calls. */
export type SummarizerThinking = "default" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** Choices for the summarizer thinking setting (used by commands and settings overlay) */
export const SUMMARIZER_THINKING_LEVELS: { value: SummarizerThinking; label: string }[] = [
  { value: "default", label: "Default" },
  { value: "off", label: "Off" },
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
];

/** Cycling presets for the `purgeErrors.cooldownTurns` setting. */
export const PURGE_COOLDOWN_PRESETS: { value: string; label: string }[] = [
  { value: "1", label: "1" },
  { value: "2", label: "2 (default)" },
  { value: "3", label: "3" },
  { value: "5", label: "5" },
  { value: "10", label: "10" },
];

/** Cycling presets for the `purgeErrors.minArgChars` setting. */
export const PURGE_MIN_ARG_PRESETS: { value: string; label: string }[] = [
  { value: "100", label: "100" },
  { value: "500", label: "500 (default)" },
  { value: "1000", label: "1000" },
  { value: "5000", label: "5000" },
];

/** Choices for the batching-mode setting (used by commands and settings overlay) */
export const BATCHING_MODES: { value: BatchingMode; label: string }[] = [
  { value: "turn", label: "Per turn" },
  { value: "agent-message", label: "Per agent message" },
];

/**
 * Cycling preset values for the `chainCompression.rollingWindow` setting.
 * Stored as strings because SettingsList cycles string values; converted to
 * number when applied.
 */
export const ROLLING_WINDOW_PRESETS: { value: string; label: string }[] = [
  { value: "1", label: "1" },
  { value: "2", label: "2" },
  { value: "3", label: "3 (default)" },
  { value: "5", label: "5" },
  { value: "10", label: "10" },
];

/**
 * Cycling preset values for the `chainCompression.minBatchChains` setting.
 * Stored as strings because SettingsList cycles string values; converted to
 * number when applied.
 */
export const MIN_BATCH_CHAINS_PRESETS: { value: string; label: string }[] = [
  { value: "1", label: "1" },
  { value: "3", label: "3" },
  { value: "5", label: "5 (default)" },
  { value: "10", label: "10" },
  { value: "20", label: "20" },
];

/**
 * Cycling preset values for the `minBatchChars` setting in the SettingsList.
 * Stored as strings because SettingsList cycles string values; converted to
 * number when applied. `"0"` is the disabled sentinel.
 */
export const MIN_BATCH_CHARS_PRESETS: { value: string; label: string }[] = [
  { value: "0", label: "0 (disabled)" },
  { value: "500", label: "500" },
  { value: "1000", label: "1000" },
  { value: "2000", label: "2000 (default)" },
  { value: "5000", label: "5000" },
];

/**
 * Cycling presets for the `recoveryGraceTurns` setting in the SettingsList.
 * Stored as strings; converted to number when applied. "0" disables the grace
 * (recovery output stubs immediately, pre-feature behavior).
 */
export const RECOVERY_GRACE_PRESETS: { value: string; label: string }[] = [
  { value: "0", label: "0 (disabled)" },
  { value: "1", label: "1" },
  { value: "3", label: "3 (default)" },
  { value: "5", label: "5" },
  { value: "8", label: "8" },
];

/**
 * Cycling presets for `summarizerIdleTimeoutMs` (stored as strings; the
 * settings UI cycles string values). "0" is the disabling sentinel.
 */
export const SUMMARIZER_IDLE_TIMEOUT_PRESETS: { value: string; label: string }[] = [
  { value: "0", label: "0 (disabled)" },
  { value: "10000", label: "10s" },
  { value: "20000", label: "20s" },
  { value: "45000", label: "45s (default)" },
  { value: "90000", label: "90s" },
];

/**
 * Cycling presets for `summarizerMaxTimeoutMs` (stored as strings). "0" is
 * the disabling sentinel - no total-duration ceiling.
 */
export const SUMMARIZER_MAX_TIMEOUT_PRESETS: { value: string; label: string }[] = [
  { value: "0", label: "0 (disabled)" },
  { value: "120000", label: "120s" },
  { value: "180000", label: "180s (default)" },
  { value: "300000", label: "300s" },
  { value: "600000", label: "600s" },
];

/**
 * Cycling presets for the `autoBudgetThreshold` setting (stored as strings;
 * the settings UI cycles string values). "0" is the disabled sentinel → null.
 * Other values are 0–1 fractions of the context window (e.g. "0.8" = flush at
 * 80% of the window, or at MAX_BUDGET_WINDOW tokens, whichever comes first).
 */
export const AUTO_BUDGET_PRESETS: { value: string; label: string }[] = [
  { value: "0", label: "Off (default)" },
  { value: "0.6", label: "60%" },
  { value: "0.7", label: "70%" },
  { value: "0.8", label: "80%" },
  { value: "0.9", label: "90%" },
];

/** Choices for the prune-on setting (used by commands and settings overlay) */
export const PRUNE_ON_MODES: { value: PruneOn; label: string }[] = [
  { value: "agent-message", label: "On agent message" },
  { value: "on-demand", label: "On demand" },
];

/** Extension config stored under the `contextPrune` key in `<agent-dir>/settings.json` (agent-dir honors `PI_CODING_AGENT_DIR`). */
export interface ContextPruneConfig {
  /** Whether to prune raw tool outputs from future LLM context */
  enabled: boolean;
  /** Whether to show the prune footer status line and queued turn messages */
  showPruneStatusLine: boolean;
  /**
   * Which model to use for summarization.
   * "default" = current active Pi model (ctx.model)
   * "provider/model-id" = explicit model (e.g. "anthropic/claude-haiku-3-5")
   */
  summarizerModel: string;
  /** Thinking/reasoning level to request for summarizer calls. */
  summarizerThinking: SummarizerThinking;
  /** When to trigger summarization and pruning */
  pruneOn: PruneOn;
  /**
   * Granularity of each pruning batch.
   * - "turn"          : one summary per assistant turn (default)
   * - "agent-message" : one summary per user → final-agent-message span
   *                     (all turns between two user messages are merged)
   */
  batchingMode: BatchingMode;
  /**
   * Suppress the UI notification emitted when a batch is skipped — for either
   * reason: (a) the summary would have been larger than the raw tool-result
   * text (oversized), or (b) the batch was below `minBatchChars` and never
   * sent to the summarizer (trivial). The frontier still advances in both
   * cases; only the notification is silenced. Useful for sessions dominated
   * by small tool calls where one or both fire on nearly every turn.
   */
  quietOversizedSkips: boolean;
  /**
   * Pre-flush guard. If the total raw `resultText` character count across all
   * tool calls in a batch is below this threshold, the batch is skipped: no
   * summarizer LLM call is made, no index entry is written, no summary
   * message is injected, and the prune frontier advances past the batch so
   * the same tool calls are not reconsidered on the next flush.
   *
   * Rationale: a short summary like "Tool X did Y" can already be 50–150
   * chars per call. For very small batches (e.g. a 200-byte file read) the
   * summary is near-identical in size or even larger than the raw input, so
   * calling the LLM is wasted cost. The existing post-call `skipped-oversized`
   * mechanism catches this AFTER the LLM round-trip; `minBatchChars` catches
   * the obvious cases BEFORE it, at zero LLM cost.
   *
   * Set to `0` to disable the pre-flush guard entirely (every batch is sent
   * to the summarizer; oversized skipping still applies after the fact).
   *
   * Default: 1000.
   */
  minBatchChars: number;
  /**
   * User-turn-groups a `context_tree_query` (recovery) output stays verbatim in
   * context after recovery, before it reverts to the normal stub. Bounds the
   * retrieve->re-stub->re-query loop without permanent retention. 0 disables
   * (recovery output stubs immediately). Enforced at render time in pruner.ts
   * (Phase 1) and chain-compressor.ts (eligibility), not at capture.
   */
  recoveryGraceTurns: number;
  /**
   * Idle (inactivity) timeout for a single summarizer stream call, in ms.
   * Reset on every received stream event; armed before the first event so it
   * also bounds time-to-first-token. If no event arrives within this window
   * the call is aborted and classified transient (feeds the outage-fallback
   * retry). 0 disables the idle timer. Default 45000.
   */
  summarizerIdleTimeoutMs: number;
  /**
   * Total-duration ceiling for a single summarizer stream call, in ms. Armed
   * once at call start, never reset - a hard upper bound catching a stream
   * that keeps dribbling events but never completes. Same transient/warning
   * handling as the idle timeout. 0 disables the ceiling. Default 180000.
   */
  summarizerMaxTimeoutMs: number;
  /**
   * Tool names whose outputs must NEVER be pruned or summarized. Tool calls
   * with matching `toolName` are filtered out of the pruning capture path so
   * their original `ToolResultMessage` stays verbatim in future LLM context.
   *
   * Use for tools whose raw output the agent must keep reading verbatim
   * across turns — for example `todowrite` / `todoread` carrying plan state,
   * or any tool returning a structured handle the agent expects to find
   * unchanged later.
   *
   * Default is `[]` (empty) so behavior is preserved for existing configs and
   * we do not assume which skill-provided tools (e.g. todo*) the user has
   * loaded. Users opt in via `/pruner protected-tools` or the settings file.
   *
   * Matched names are compared by exact tool name; missing / typoed names
   * are silently ignored (they simply never match any captured tool call).
   */
  protectedTools: string[];
  /**
   * Glob patterns matched against a tool call's `args.path`. Matching calls are
   * protected with identical semantics to protectedTools. Default protects
   * skill files and their sibling reference docs under any `skills/` dir,
   * plus `gauntlet-overrides.md` and `gauntlet.md` files.
   * Kill switch: set to [] in settings.json (`contextPrune.protectedPaths`).
   */
  protectedPaths: string[];
  /** Chain-level range compression for old closed chains beyond the rolling window. */
  chainCompression: ChainCompressionConfig;
  /** Replace failed toolCall argument bodies with compact stubs after a cooldown window. */
  purgeErrors: ErrorPurgeConfig;
  /**
   * Pre-flush content-hash dedup pass. When `true`, each captured tool call
   * is hashed by `(toolName, normalize(resultText))` and compared against
   * records already in the indexer. Matches are registered as aliases of the
   * original via `CUSTOM_TYPE_DEDUP_ALIAS` and removed from the batch BEFORE
   * any summarizer LLM call. The duplicate's `ToolResultMessage` is then
   * stub-replaced by `pruneMessages` using the original's short ref, and
   * `context_tree_query` resolves the duplicate's id back to the original
   * record via the alias map.
   *
   * Normalization is conservative: line-ending normalization (`\r\n` → `\n`),
   * per-line trailing whitespace stripping, plus a final `trim()`. Internal
   * whitespace, tabs, and capitalization are preserved so hashes only match
   * for exact-content duplicates.
   *
   * V1 deliberately dedupes only against records ALREADY in the indexer
   * (i.e. from earlier flushes). Intra-flush dedup is not yet implemented to
   * avoid the case where a "canonical" batch is skipped as oversized or
   * trivial, leaving dangling aliases.
   *
   * Default: `true` — low-risk free win. Set to `false` if you want to keep
   * redundant raw outputs verbatim (e.g. debugging two reads of the same
   * file).
   */
  dedupByContentHash: boolean;
  /**
   * Token-budget auto-flush trigger. A fraction in (0, 1] (a 0–1 share of the
   * context window, NOT a 0–100 percentage; e.g. 0.8 = flush at 80% of the
   * window, capped at 300k tokens - see below). When set, a flush of all
   * pending batches is forced at the end of
   * any tool-using turn once context usage reaches `threshold * contextWindow`
   * tokens OR 300,000 tokens (MAX_BUDGET_WINDOW in src/budget.ts), whichever
   * comes first — regardless of `pruneOn`. The ceiling keeps the setting
   * reachable on huge-window models, where 0.9 of 1M would mean 900k tokens; it
   * never binds on a model advertising 300k or less. An ADDITIONAL trigger on
   * top of `pruneOn`, not a replacement.
   *
   * null (default) = disabled, preserving pre-feature behavior. Out-of-range
   * values (<= 0 or > 1) normalize to null.
   */
  autoBudgetThreshold: number | null;
  /** Min chars (resultText.length) for a single tool result to spill to a sidecar file. */
  spillThreshold: number;
  /** Head-preview size in bytes kept inline as resultPreview on a spilled record. */
  spillPreviewBytes: number;
  /**
   * Per-turn usage-fraction increase (0–1) that forces a flush, independent of
   * autoBudgetThreshold. The fraction is measured against the effective window
   * `min(contextWindow, MAX_BUDGET_WINDOW)` (300_000), so the required growth is
   * `delta * min(contextWindow, MAX_BUDGET_WINDOW)` tokens - e.g. 0.1 means +30k
   * tokens in one turn on any model at or above 300k, and +20k on a 200k model.
   * null (default) = disabled. Out-of-range (<= 0 or > 1) normalizes to null.
   */
  budgetTurnDelta: number | null;
  /**
   * Opt-in flush trigger: when the un-pruned tail past the frontier
   * (frontierGapTokens) reaches this many tokens, flush at turn_end.
   * null (default) disables. Config-file-only — no settings overlay row.
   */
  frontierGapThresholdTokens: number | null;
  /**
   * Request-validity guard: keep only the newest N image blocks in each
   * outgoing request and replace older ones with a text note, so a long
   * session never exceeds a provider's per-request image limit. Applies even
   * when `enabled` is false. null (default) uses the built-in limit for the
   * model's API (`anthropic-messages`: 100; other APIs: no cap).
   * Config-file-only.
   */
  maxImagesPerRequest: number | null;
}

/**
 * Detected (pre-decision) shape emitted by chain-detector.
 * Distinct from ChainCompressionEntry (the persisted post-decision shape).
 *
 * NOTE: AgentMessage has no `.id` field, so chains are identified by
 * `timestamp` (for user/final-assistant boundaries) and `toolCallId` sets
 * (for middle tool-using turns). The chain-compressor promotes ChainRange
 * into a ChainCompressionEntry by adding blockId, toolRefs, and compressedAt.
 */
export interface ChainRange {
  /**
   * Start anchor timestamp — a user message or an eligible (non-pruner)
   * custom message. Field name kept for persisted-entry compatibility.
   */
  startUserTimestamp: number;
  /**
   * All toolCallIds in the chain's middle (deduplicated). Collected from both
   * AssistantMessage ToolCall blocks AND matching ToolResultMessages.
   * Identifies the chain's middle tool calls for detection, recovery-grace
   * filtering and diagnostics. NOT used for the load-bearing indexer lookups
   * (summary bodies, tool refs) - those maps are occurrence-keyed, so use
   * the sibling `middleOccurrenceKeys` instead. Drops themselves are decided
   * positionally by `resolveRange` in chain-range-prune.ts, not by these ids.
   */
  middleToolCallIds: string[];
  /**
   * Occurrence keys (`id@resultTimestamp`) for the chain's middle tool
   * results, collected from the ToolResultMessages themselves. Used for
   * indexer summary-body / toolRef lookups, which are occurrence-keyed.
   * Optional so hand-built ChainRange fixtures need not set it.
   */
  middleOccurrenceKeys?: string[];
  /**
   * Subset of middleToolCallIds whose tool name ∈ protectedTools (detection-time
   * fact). The detector always emits it ([] when no protected tool ran); optional
   * so hand-built ChainRange fixtures need not set it.
   */
  protectedToolCallIds?: string[];
  /** Timestamp of the final text-only assistant message, or null if truncated/open. */
  finalAssistantTimestamp: number | null;
}

/**
 * Persisted per chain that has been range-dropped from LLM context.
 * Written via pi.appendEntry(CUSTOM_TYPE_CHAIN, entry).
 * Rebuilt into the chain registry on session_start.
 */
export interface ChainCompressionEntry {
  /** Stable block ID, monotonic per session: "b1", "b2", ... */
  blockId: string;
  /**
   * Start anchor timestamp — a user message or an eligible (non-pruner)
   * custom message. Field name kept for persisted-entry compatibility.
   * Keep raw; synthetic inserted after.
   */
  startUserTimestamp: number;
  /**
   * All toolCallIds in the chain's middle. **Diagnostic only** since the
   * positional-range change: drops are decided by index range (see
   * resolveRange in chain-range-prune.ts). Retained as a cross-check - a
   * mismatch against the ids actually dropped emits `range-id-mismatch`.
   */
  droppedToolCallIds: string[];
  /**
   * Occurrence keys for the same calls as droppedToolCallIds. Load-bearing at
   * render time: summaryBodies are occurrence-keyed, so the synthetic chain
   * body is looked up by these. Absent on pre-upgrade entries, which fall back
   * to droppedToolCallIds against their own bare-keyed summaryBodies.
   */
  droppedOccurrenceKeys?: string[];
  /**
   * User-protected bare tool-call ids, plus exact occurrence keys for results
   * without per-batch summary coverage retained by idle cleanup. Their extracted
   * ToolResultMessage text is relocated into the synthetic <compressed-chain>
   * body at render time instead of being dropped. Absent/empty means no relocation.
   */
  protectedToolCallIds?: string[];
  /**
   * Occurrence keys of results without per-batch summary coverage that were
   * already a recovery stub (capture spill, dedup alias) when idle cleanup
   * compressed the chain. The stub the render gives them is relocated into the
   * <compressed-chain> body like protected output; their raw text is not restored.
   */
  stubbedToolCallIds?: string[];
  /**
   * Timestamp of the final text-only assistant in the chain.
   * Kept in context but with thinking blocks stripped.
   * Null when the chain was truncated (no text-only close found).
   */
  finalAssistantTimestamp: number | null;
  /** Short t<N> refs for the tool calls in this chain, surfaced in the synthetic message's `tools="..."` attribute. */
  toolRefs: string[];
  /** Epoch ms when the compression decision was recorded. */
  compressedAt: number;
  /**
   * Cohesive LLM range summary fusing the chain's per-batch summaries
   * (set when `chainCompression.fuseRangeSummary` is on and the span has >= 2
   * per-batch summaries to fuse). When present, the renderer uses this as the
   * synthetic `<compressed-chain>` body instead of the per-batch concatenation.
   * Absent on fusion failure / single-batch spans → renderer falls back to concat.
   */
  rangeSummaryText?: string;
  /**
   * "deterministic" = zero-LLM synthetic body built by the uncovered-chain
   * backfill path (rangeSummaryText holds the stub). Absent = LLM-fused or
   * per-batch semantics, unchanged.
   */
  bodySource?: "deterministic";
  /** Idle cleanup keeps stored summary bytes literal, including nested block refs, across reload. */
  literalSummary?: boolean;
}

export interface ChainCompressionConfig {
  enabled: boolean;
  /** Number of most-recently-closed chains to keep raw (not compressed). Default 3. */
  rollingWindow: number;
  /** Minimum waiting eligible closed chains beyond rollingWindow before warm compression runs. Default 5. */
  minBatchChains?: number;
  /** Compress closed chains on the first human prompt after this many idle minutes. Default 60. */
  idleCleanupMinutes: number;
  /** Strip thinking blocks from the kept final text-only assistant. Default true. */
  stripFinalAssistantThinking: boolean;
  /**
   * Fuse a compressed chain's per-batch summaries into one cohesive LLM range
   * summary (one extra summarizer call per multi-batch span at compression
   * time). Off → the synthetic message keeps the per-batch concatenation.
   * Default true.
   */
  fuseRangeSummary: boolean;
}

export interface ErrorPurgeConfig {
  enabled: boolean;
  /** Wait this many turns after the error before purging the toolCall argument body. Default 2. */
  cooldownTurns: number;
  /** Only purge arg bodies larger than this many chars. Default 500. */
  minArgChars: number;
}

export const DEFAULT_CONFIG: ContextPruneConfig = {
  enabled: false,
  showPruneStatusLine: true,
  summarizerModel: "default",
  summarizerThinking: "default",
  pruneOn: "agent-message",
  batchingMode: "turn",
  quietOversizedSkips: false,
  minBatchChars: 2000,
  recoveryGraceTurns: 3,
  summarizerIdleTimeoutMs: 45000,
  summarizerMaxTimeoutMs: 180000,
  protectedTools: [],
  protectedPaths: ["**/skills/**/*.md", "**/gauntlet-overrides.md", "**/gauntlet.md"],
  chainCompression: {
    enabled: true,
    rollingWindow: 3,
    minBatchChains: 5,
    idleCleanupMinutes: 60,
    stripFinalAssistantThinking: true,
    fuseRangeSummary: true,
  },
  purgeErrors: {
    enabled: true,
    cooldownTurns: 2,
    minArgChars: 500,
  },
  dedupByContentHash: true,
  autoBudgetThreshold: null,
  spillThreshold: 65536,
  spillPreviewBytes: 2048,
  budgetTurnDelta: null,
  frontierGapThresholdTokens: null,
  maxImagesPerRequest: null,
};

// ── Captured batch ─────────────────────────────────────────────────────────

/** A single tool call + its result as captured from turn_end */
export interface CapturedToolCall {
  nestedCalls?: NestedToolCalls;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  resultText: string;
  isError: boolean;
  /**
   * Timestamp of the ToolResultMessage this call was paired with. The
   * occurrence discriminant (see src/occurrence-key.ts): provider ids repeat
   * within a session, this does not. Optional so pre-upgrade persisted
   * entries stay readable; absent => the record is legacy bare-id keyed.
   */
  resultTimestamp?: number;
  spillPath?: string;
  spillBytes?: number;
  resultPreview?: string;
  contentHash?: string;
}

/**
 * One complete batch from a single turn_end event.
 * Represents one assistant turn that contained tool calls.
 */
export interface CapturedBatch {
  turnIndex: number;
  timestamp: number;
  /** Any non-tool-call text from the assistant message (may be empty) */
  assistantText: string;
  toolCalls: CapturedToolCall[];
  /**
   * Grouping key assigned by `captureUnindexedBatchesFromSession`.
   * Increments for each user message seen while walking the branch.
   * Batches from the live `turn_end` path do NOT have this field set
   * (they are always emitted one-per-turn regardless of batchingMode).
   * Used by `groupBatchesByMode` to merge turns within the same
   * user → agent-message span when batchingMode === "agent-message".
   */
  userTurnGroup?: number;
}

// ── Index record ───────────────────────────────────────────────────────────

/**
 * A single tool call record stored in the runtime index.
 * Contains the full original tool output for context_tree_query recovery.
 */
export interface ToolCallRecord {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Full original result text. Empty ("") for spilled records — body lives in the sidecar file at spillPath. */
  resultText: string;
  isError: boolean;
  turnIndex: number;
  timestamp: number;
  /** See CapturedToolCall.resultTimestamp. */
  resultTimestamp?: number;
  /** Absolute path to the sidecar blob holding the full body (set only when the result was spilled). */
  spillPath?: string;
  /** Full byte length of the spilled body. */
  spillBytes?: number;
  /** Head preview kept inline when spilled (resultText is "" in that case). */
  resultPreview?: string;
  /** Dedup hash of the FULL body, persisted so reconstruct/addBatch skip rehashing the empty resultText. */
  contentHash?: string;
}

// ── Session persistence types ──────────────────────────────────────────────

/**
 * Data stored via pi.appendEntry(CUSTOM_TYPE_INDEX, data).
 * One entry per summarized batch; reconstructed into the runtime index on session_start.
 */
export interface IndexEntryData {
  toolCalls: ToolCallRecord[];
  /** Entry written by backfillChainRecords: records must NOT seed contentHashToOriginal. */
  backfilled?: true;
  /** Refs allocated at backfill time; durable carrier for alias reconstruction. */
  refs?: SummaryToolCallRef[];
}

/**
 * Data stored via pi.appendEntry(CUSTOM_TYPE_DEDUP_ALIAS, data).
 *
 * Each entry maps a duplicate toolCallId to the original (already-indexed)
 * toolCallId whose (toolName, normalized resultText) hash it matched.
 *
 *  - pruneMessages stub-replaces the duplicate's ToolResultMessage using the
 *    original's short ref (via the indexer's toolCallIdToAlias map).
 *  - context_tree_query resolves the duplicate's id back to the original
 *    record via the indexer's dedup alias map.
 *
 * `hash` is optional and stored only for debugging; reconstruction works
 * without it because the original record is re-hashed when its
 * CUSTOM_TYPE_INDEX entry is replayed.
 */
export interface DedupAliasEntryData {
  newToolCallId: string;
  originalToolCallId: string;
  /** Occurrence timestamps for each side; absent on pre-upgrade entries. */
  newResultTimestamp?: number;
  originalResultTimestamp?: number;
  hash?: string;
}

/**
 * Short alias used in the summary message text plus the real toolCallId it
 * maps back to for future recovery through context_tree_query.
 */
export interface SummaryToolCallRef {
  shortId: string;
  toolCallId: string;
  /** ToolResultMessage timestamp; with toolCallId this forms the occurrence key. */
  resultTimestamp?: number;
}

/**
 * Details stored in the custom summary message's `details` field.
 * Machine-readable metadata so renderers and extensions can inspect summaries.
 */
export interface SummaryMessageDetails {
  toolCallRefs: SummaryToolCallRef[];
  toolNames: string[];
  turnIndex: number;
  timestamp: number;
}

/** Snapshot of what the pruner cannot (yet) reclaim. All token values are Math.round(JSON-chars / 4). */
export interface ContextMetricsSnapshot {
  /** Est. tokens of thinking blocks retained in the trailing open segment. */
  openCycleThinkingTokens: number;
  /** max(largest closed chain, open segment) chars / total branch chars, 0-100. */
  largestChainSharePct: number;
  /** Est. tokens of summarization-eligible unsummarized toolResults after the frontier. */
  frontierGapTokens: number;
}

export type FlushTrigger = "budget" | "delta" | "frontier-gap" | "settled" | "next-prompt" | "manual" | "rearmed";

/** Payload of CUSTOM_TYPE_FLUSH_METRICS. */
export interface FlushMetricsEntry {
  ts: number;
  trigger: FlushTrigger;
  /** Batches after rescan+trim, before processing. */
  capturedBatches: number;
  processedBatches: number;
  /** Tool calls this flush newly made stub-eligible: dedup aliases on processed batches plus calls of batches actually indexed. 0 when nothing was indexed or aliased (all-trivial/oversized, or failure before any batch was processed). */
  stubCount: number;
  outcome: "summarized" | "skipped-oversized" | "skipped-deduped" | "skipped-trivial" | "empty" | "error";
  /** Computed at flush ENTRY (pre-flush pressure). */
  metrics: ContextMetricsSnapshot;
}

// ── Summarizer stats ────────────────────────────────────────────────────────

/**
 * Cumulative token/cost stats for summarizer LLM calls and chain compression.
 * Persisted via pi.appendEntry(CUSTOM_TYPE_STATS, ...) so stats survive
 * restarts and branch navigation.
 */
export interface SummarizerStats {
  /** Cumulative input tokens across all summarizer calls */
  totalInputTokens: number;
  /** Cumulative output tokens across all summarizer calls */
  totalOutputTokens: number;
  /** Cumulative cost in USD across all summarizer calls */
  totalCost: number;
  /** Number of summarizer LLM calls made */
  callCount: number;
  /** Cumulative number of chains range-compressed across all flushes */
  chainsCompressed: number;
  /** Cumulative number of chains given a fused LLM range summary */
  rangesSummarized: number;
}

/**
 * Cumulative-per-source cost contribution emitted on EXTERNAL_COST_CHANNEL.
 * "Cumulative" = for the CURRENT session, not all-time. Idempotent: an
 * aggregator keys by `source` and overwrites, so a re-emit never double-counts.
 */
export interface ExternalCostUpdate {
  source: string;
  totalCost: number;
  inputTokens?: number;
  outputTokens?: number;
}

/** Transient before/after context-size measurement from the last prune (chars). */
export interface LiveReclaim {
  beforeChars: number;
  afterChars: number;
}

/** Outcome of the most recent completed prune attempt. */
export type PruneFrontierOutcome =
  | "summarized"
  | "skipped-oversized"
  | "skipped-trivial"
  | "skipped-deduped";

/**
 * Snapshot of the last successfully completed prune attempt boundary.
 *
 * This advances both when pruning succeeds and when a summary is rejected for
 * being larger than the raw tool-result text it would replace. Operational
 * failures do not advance the frontier.
 */
export interface PruneFrontier {
  /** Last tool call included in the completed prune attempt */
  lastAttemptedToolCallId: string;
  /** Name of the last tool call included in the completed prune attempt */
  lastAttemptedToolName: string;
  /** Assistant turn index containing the last attempted tool call */
  lastAttemptedTurnIndex: number;
  /** Timestamp captured when that last attempted tool call batch was recorded */
  lastAttemptedTimestamp: number;
  /** Number of batches included in the completed prune attempt */
  attemptedBatchCount: number;
  /** Number of tool calls included in the completed prune attempt */
  attemptedToolCallCount: number;
  /** Character count of the raw tool-result text that was eligible for pruning */
  rawCharCount: number;
  /** Character count of the rendered summary text that was produced */
  summaryCharCount: number;
  /** Whether the attempt actually pruned or was skipped for being oversized */
  outcome: PruneFrontierOutcome;
}

/**
 * Progress callback invoked by `flushPending` when processing batches sequentially.
 * Only fired when the caller passes `onProgress` in `FlushOptions` (i.e. `/pruner now`).
 */
export type ProgressCallback = (
  index: number,
  total: number,
  batch: CapturedBatch,
  stage: "start" | "done" | "skipped",
) => void;

/** Live text-progress callback for a batch currently being summarized. */
export type BatchTextProgressCallback = (
  index: number,
  total: number,
  batch: CapturedBatch,
  receivedChars: number,
) => void;

/** Options accepted by `flushPending`. */
export interface FlushOptions {
  /** Delivery path: "runtime" uses sendMessage/steer (default); "session" writes directly to session. */
  delivery?: "runtime" | "session";
  /**
   * When provided, batches are processed sequentially (one LLM call each) instead of
   * in parallel, and this callback is invoked before/after each batch. Used by
   * `/pruner now` to drive the multi-row progress overlay.
   */
  onProgress?: ProgressCallback;
  /**
   * When provided, receives the number of summary characters streamed so far for
   * the currently-running batch. Used by `/pruner now` to show live progress.
   */
  onBatchTextProgress?: BatchTextProgressCallback;
  /**
   * Pre-captured batches from a prior `capturePendingBatches()` call.
   * When set, `flushPending` skips the internal capture step and uses these directly.
   * Avoids double-capture when the caller needs to know the batch count before
   * opening the progress overlay.
   */
  previewedBatches?: CapturedBatch[];
  /**
   * Abort signal — when fired the in-flight summarization is cancelled and
   * `flushPending` returns `{ ok: false, reason: "aborted" }` without advancing
   * the frontier. All pending batches are restored so the next flush can retry.
   */
  signal?: AbortSignal;
  /** Which trigger initiated this flush. Defaults to "manual" when absent. */
  trigger?: FlushTrigger;
}

/** Options for a single summarizeBatch() call. */
export interface SummarizeBatchOptions {
  /** Receives the number of summary text characters streamed so far. */
  onTextProgress?: (receivedChars: number) => void;
  /**
   * Abort signal — when fired the in-flight stream call is cancelled and the
   * batch is treated as aborted (not a summarizer failure).
   */
  signal?: AbortSignal;
  /**
   * Session-scoped outage-fallback controller. When present AND a distinct
   * fallback model exists, runSummarization routes/retries via the controller
   * (see src/summarizer-fallback.ts). Absent => today's single-attempt behavior.
   */
  controller?: FallbackController;
}

/** Options for summarizeBatches() when callers want live per-batch text progress. */
export interface SummarizeBatchesOptions {
  /** Receives streamed summary text character counts for each batch. */
  onBatchTextProgress?: BatchTextProgressCallback;
  /**
   * Abort signal forwarded to every individual summarizeBatch() call.
   * When fired, all in-flight stream calls are cancelled.
   */
  signal?: AbortSignal;
  /**
   * Session-scoped outage-fallback controller. When present AND a distinct
   * fallback model exists, runSummarization routes/retries via the controller
   * (see src/summarizer-fallback.ts). Absent => today's single-attempt behavior.
   */
  controller?: FallbackController;
}

/**
 * Result of a summarization call — the summary text plus LLM usage data.
 */
export interface SummarizeResult {
  summaryText: string;
  /** Usage data from the LLM response (tokens + cost) */
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  };
}
