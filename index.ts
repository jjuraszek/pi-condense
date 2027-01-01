/**
 * context-prune — Pi extension entry point
 *
 * Wires together all modules:
 *   config       — load/save <agent-dir>/settings.json `condense` namespace (honors PI_CODING_AGENT_DIR)
 *   batch-capture — serialize turn_end event into CapturedBatch
 *   summarizer   — call LLM to summarize a CapturedBatch
 *   indexer      — maintain Map<occurrenceKey, ToolCallRecord> + session persistence
 *   pruner       — filter context event messages
 *   query-tool   — register context_tree_query tool
 *   commands     — register /pruner command + message renderer
 *
 * Usage:  pi -e .
 */

import { getPromptCacheTtlMs, type NestedToolCalls } from "@earendil-works/pi-ai";
import type { ExtensionAPI, InputSource, SessionEntry } from "@earendil-works/pi-coding-agent";
import { LEGACY_SETTINGS_KEY, SETTINGS_KEY, loadConfigWithNotices } from "./src/config.js";
import { capImages, imageLimitFor } from "./src/image-cap.js";
import { captureBatch, captureUnindexedBatchesFromSession, deriveLiveTurnIndex, groupBatchesByMode, projectBranchMessages } from "./src/batch-capture.js";
import { summarizeBatch, summarizeBatches, summarizeRange } from "./src/summarizer.js";
import { FallbackController } from "./src/summarizer-fallback.js";
import { ToolCallIndexer } from "./src/indexer.js";
import { pruneMessages } from "./src/pruner.js";
import { purgeMarkerBlockReason } from "./src/error-purge.js";
import { isProtected } from "./src/protected.js";
import { registerQueryTool } from "./src/query-tool.js";
import { registerCommands, setPruneStatusWidget } from "./src/commands.js";
import { formatSummaryToolCallRefs, makeSummaryDetails, substituteInlineRefs } from "./src/summary-refs.js";
import type {
  ChainCompressionEntry,
  ContextPruneConfig,
  CapturedBatch,
  PruneFrontier,
  FlushOptions,
  ContextMetricsSnapshot,
  FlushMetricsEntry,
  FlushTrigger,
} from "./src/types.js";
import {
  DEFAULT_CONFIG,
  CUSTOM_TYPE_SUMMARY,
  CUSTOM_TYPE_STATS,
  CUSTOM_TYPE_FRONTIER,
  CUSTOM_TYPE_FLUSH_METRICS,
  SETTLED_FLUSH_DELAY_MS,
} from "./src/types.js";
import { computeContextMetrics } from "./src/context-metrics.js";
import { StatsAccumulator, emitExternalCost } from "./src/stats.js";
import { PruneFrontierTracker } from "./src/frontier.js";
import { BlockRefIssuer } from "./src/block-refs.js";
import { compressEligible } from "./src/chain-compressor.js";
import { activateClosedChainSuperseded, createSupersedeState, earliestChainStart, earliestResultTimestamp, lowerFloor } from "./src/supersede.js";
import { detectChains } from "./src/chain-detector.js";
import { inGraceRecoveryToolCallIds } from "./src/recovery-grace.js";
import { shouldBudgetFlush, shouldDeltaFlush, shouldFrontierGapFlush, usageFraction } from "./src/budget.js";
import { spillOversizedBatch } from "./src/spill.js";
import { occKey } from "./src/occurrence-key.js";
import { DiagnosticSink } from "./src/diagnostics.js";
import { idleCleanupDue, lastCacheRefreshMs } from "./src/idle-pause.js";

const EMPTY_METRICS_SNAPSHOT: ContextMetricsSnapshot = { openCycleThinkingTokens: 0, largestChainSharePct: 0, frontierGapTokens: 0 };

export default function (pi: ExtensionAPI) {
  // Shared mutable config reference — updated by /pruner commands
  const currentConfig: { value: ContextPruneConfig } = {
    value: { ...DEFAULT_CONFIG },
  };

  const protectionPredicate = (name: string, args: unknown, nested?: NestedToolCalls) => isProtected(name, args, currentConfig.value, nested);

  // Shared indexer — rebuilt from session on every session_start / session_tree
  const indexer = new ToolCallIndexer();

  // Shared stats accumulator — tracks cumulative token/cost stats for summarizer calls
  const statsAccum = new StatsAccumulator();

  // Session-scoped summarizer outage-fallback controller (in-memory; reset on session_start).
  const fallbackController = new FallbackController();

  // Shared prune frontier — tracks the last completed prune attempt boundary
  const frontier = new PruneFrontierTracker();

  // Shared block-ref issuer — issues monotonic b<N> IDs for compressed chains;
  // rebuilt from session on session_start / session_tree
  const blockRefs = new BlockRefIssuer();

  // Session-scoped diagnostic sink — tracks recovery-path anomaly counters
  // (dedup'd across the session's lifetime, not per-render).
  const diagnostics = new DiagnosticSink((type, data) => pi.appendEntry(type, data));

  // Newest-protected-read-wins state (spec 2026-09-07). In-memory only: on
  // session_start / session_tree the cold floor re-activates everything.
  const supersede = createSupersedeState();

  // Branch-scoped structural no-work skip cache for warm chain-compression
  // batch counting (startUserTimestamp -> input fingerprint). Reset on
  // session_start / session_tree.
  const structuralSkips = new Map<number, string>();

  // Pending batches — accumulated until the prune trigger fires
  const pendingBatches: CapturedBatch[] = [];
  let isFlushing = false;
  let previousFraction: number | null = null;
  let inputSource: InputSource | undefined;
  // Set on session_start/session_tree when the branch rescan finds recoverable
  // work but pendingBatches was just zeroed (reload/tree-switch). Lets the
  // turn_end budget gate fire without a freshly pushed batch. Boolean only —
  // no queue reconstruction; flushPending's own rescan is the data path.
  // Cleared on every non-concurrent flushPending invocation.
  let rearmedPending = false;
  // Final flush armed when a run settles: `timer` is set until the delay has
  // passed, `promise` once the flush is running.
  let settledFlush:
    | { abort: AbortController; timer?: ReturnType<typeof setTimeout>; promise?: Promise<void> }
    | undefined;
  // Aborted at session_shutdown. pi delivers events to this runtime until every
  // extension's shutdown handler has returned, so a turn can still start on the
  // outgoing session; pi then invalidates the ctx and may replace the session
  // file. After the abort no flush starts, and one in flight appends nothing.
  const sessionEnd = new AbortController();

  const computeMetricsSnapshot = (ctx: any): ContextMetricsSnapshot | undefined => {
    try {
      // Includes persisted custom_message entries (e.g. this extension's own
      // summary messages) alongside plain "message" entries: both are retained
      // LLM context, so both belong in the largest-chain-share denominator.
      // Shared projection (src/batch-capture.ts projectBranchMessages) so this
      // matches the chain-detection feed sites exactly.
      const branch = projectBranchMessages(ctx.sessionManager.getBranch());
      return computeContextMetrics(
        branch,
        frontier.get(),
        (k: string) => indexer.isSummarized(k),
        protectionPredicate,
      );
    } catch (err) {
      console.error("pi-condense: context metrics computation failed", err);
      return undefined;
    }
  };

  type FlushResult =
    | { ok: true; reason: "flushed" | "skipped-oversized" | "skipped-trivial" | "skipped-deduped"; batchCount: number; toolCallCount: number; rawCharCount: number; summaryCharCount: number; dedupedCount?: number }
    | { ok: false; reason: "empty" | "already-flushing" | "summarizer-failed" | "stale-context" | "failed" | "aborted"; error?: string };

  type SessionAppender = {
    appendCustomEntry(customType: string, data?: unknown): string;
    appendCustomMessageEntry(customType: string, content: string, display: boolean, details?: unknown): string;
  };

  const isStaleContextError = (err: unknown) =>
    err instanceof Error && err.message.includes("This extension ctx is stale");

  const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const safeNotify = (ctx: any, message: string, type: "info" | "warning" | "error" = "info") => {
    try {
      ctx.ui.notify(message, type);
    } catch (err) {
      if (!isStaleContextError(err)) throw err;
    }
  };

  const trimBatchToPendingRange = (batch: CapturedBatch): CapturedBatch | null => {
    const currentFrontier = frontier.get();
    let toolCalls = batch.toolCalls;

    // The indexer tells us what was successfully summarized earlier.
    toolCalls = toolCalls.filter((tc) => !indexer.isSummarized(occKey(tc.toolCallId, tc.resultTimestamp)));
    if (toolCalls.length === 0) return null;

    // The frontier tells us the last attempted boundary even when the attempt did
    // not persist index entries (e.g. skipped-oversized). When the LLM prunes in
    // the middle of a long tool chain, keep later tool calls from the same turn
    // instead of dropping the whole batch on the floor.
    if (!currentFrontier) return { ...batch, toolCalls };
    if (batch.turnIndex < currentFrontier.lastAttemptedTurnIndex) return null;
    if (batch.turnIndex > currentFrontier.lastAttemptedTurnIndex) return { ...batch, toolCalls };

    const originalIndex = toolCalls.findIndex((tc) => tc.toolCallId === currentFrontier.lastAttemptedToolCallId);
    if (originalIndex < 0) return { ...batch, toolCalls };

    const remaining = toolCalls.slice(originalIndex + 1);
    if (remaining.length === 0) return null;
    return { ...batch, toolCalls: remaining };
  };

  const restoreBatches = (batches: CapturedBatch[]) => {
    pendingBatches.unshift(...batches);
  };

  // ── Helper: capture + trim + group pending batches (no LLM work) ──────────
  // Exposed to commands.ts via registerCommands so /pruner now can preview the
  // queue before opening the multi-row progress overlay.
  // `rethrow` is for probeRearm only: it needs to observe a rescan failure so
  // it can console.error and leave rearmedPending false, per spec. Every
  // other caller (turn_end capture path,
  // flushPending, /pruner commands) keeps the existing swallow-and-fall-back
  // behavior so a transient getBranch failure there never blocks the turn.
  const capturePendingBatches = (ctx: any, opts?: { rethrow?: boolean }): CapturedBatch[] => {
    let batches: CapturedBatch[] = [];
    try {
      const branch = ctx.sessionManager.getBranch();
      batches = captureUnindexedBatchesFromSession(branch, indexer, protectionPredicate);
    } catch (err) {
      if (opts?.rethrow) throw err;
      batches = pendingBatches.slice();
    }
    batches = batches
      .map((batch) => trimBatchToPendingRange(batch))
      .filter((batch): batch is CapturedBatch => batch !== null);
    return groupBatchesByMode(batches, currentConfig.value.batchingMode);
  };

  // Arms the one-shot rearm flag when the persisted branch holds un-pruned
  // tool results the in-memory queue does not know about: after a reload, a
  // branch switch, or a stretch with pruning disabled (turn_end captures
  // nothing while disabled). A disabled pruner never arms.
  const probeRearm = (ctx: any): void => {
    rearmedPending = false;
    if (!currentConfig.value.enabled) return;
    try {
      rearmedPending = capturePendingBatches(ctx, { rethrow: true }).length > 0;
    } catch (err) {
      console.error("pi-condense: reload rearm probe failed", err);
    }
  };

  // Summarizes + indexes all pending batches.
  // When options.onProgress is provided batches are processed sequentially
  // (one LLM call each) so the caller can update per-row UI. Otherwise all
  // batches are summarized in parallel (one summarizeBatches call).
  // Runtime delivery is used while the agent/tool loop is active so Pi can place
  // steer messages at protocol-safe boundaries. Session delivery writes straight
  // to the session: its callers run between agent turns or runs, and print-mode Pi
  // may invalidate pi.* while the summarizer LLM call is in flight.
  // Range-summary fuser injected into compressEligible (B). Returns undefined
  // when fuseRangeSummary is off so the compressor keeps the per-batch concat.
  // Each successful fusion folds its usage + bumps the rangesSummarized counter.
  const makeFuseRange = (ctx: any, signal?: AbortSignal): ((text: string) => Promise<string | null>) | undefined => {
    if (!currentConfig.value.chainCompression.fuseRangeSummary) return undefined;
    return async (text: string) => {
      const r = await summarizeRange(text, currentConfig.value, ctx, { controller: fallbackController, signal });
      if (r) {
        statsAccum.add(r.usage);
        statsAccum.addRangesSummarized(1);
      }
      return r?.summaryText ?? null;
    };
  };

  const flushPending = async (ctx: any, options: FlushOptions = {}): Promise<FlushResult> => {
    if (sessionEnd.signal.aborted) return { ok: false, reason: "aborted" };
    if (isFlushing) return { ok: false, reason: "already-flushing" };
    const signal = options.signal ? AbortSignal.any([options.signal, sessionEnd.signal]) : sessionEnd.signal;

    // Clear on every non-concurrent invocation, regardless of outcome — the
    // rearm is a one-shot nudge for the very next eligible gate check.
    rearmedPending = false;

    // Pre-flush pressure snapshot — recorded once at flush entry so the
    // observability entry reflects what triggered this attempt, not what's
    // left after it ran.
    const entryMetrics: ContextMetricsSnapshot = computeMetricsSnapshot(ctx) ?? EMPTY_METRICS_SNAPSHOT;
    const trigger: FlushTrigger = options.trigger ?? "manual";
    const delivery = options.delivery ?? "runtime";

    // One-entry-per-attempt tracking, emitted once from the outer `finally`
    // below. `appendEntry` is assigned only once `sessionManager` is captured
    // (session delivery); until then (empty/aborted/pre-capture-failure exits)
    // the emitter falls back to pi.appendEntry.
    let capturedBatches = 0;
    let processedCount = 0;
    let stubCount = 0;
    let outcome: FlushMetricsEntry["outcome"] = "empty";
    let appendEntry: ((customType: string, data?: unknown) => void) | undefined;

    // Non-fatal by construction: observability must never affect the flush outcome.
    const emitFlushMetricsOnce = () => {
      if (sessionEnd.signal.aborted) return;
      const entry: FlushMetricsEntry = {
        ts: Date.now(),
        trigger,
        capturedBatches,
        processedBatches: processedCount,
        stubCount,
        outcome,
        metrics: entryMetrics,
      };
      const appender: (type: string, data: unknown) => void = appendEntry
        ? delivery === "runtime" ? (type, data) => pi.appendEntry(type, data) : appendEntry
        : (type, data) => pi.appendEntry(type, data);
      try {
        appender(CUSTOM_TYPE_FLUSH_METRICS, entry);
      } catch {
        // non-fatal: observability must never fail the flush
      }
    };

    let batches: CapturedBatch[] = [];
    let sessionManager: SessionAppender | undefined;
    try {
      // Bind the session appender as soon as delivery is known, BEFORE the
      // empty-capture/aborted exits below — so emitFlushMetricsOnce's finally
      // emit routes through sessionManager for those exits too, instead of
      // falling back to the (possibly stale, print-mode) pi.appendEntry.
      if (delivery === "session") {
        try {
          sessionManager = ctx.sessionManager as unknown as SessionAppender;
          appendEntry = (customType: string, data?: unknown) => sessionManager!.appendCustomEntry(customType, data);
        } catch (err) {
          outcome = "error";
          return { ok: false, reason: isStaleContextError(err) ? "stale-context" : "failed", error: errorMessage(err) };
        }
      }

      // Use pre-captured batches if provided (avoids double-capture when the
      // caller previewed the queue before opening the progress overlay).
      batches = options.previewedBatches ?? capturePendingBatches(ctx);
      capturedBatches = batches.length;

      if (batches.length === 0) {
        outcome = "empty";
        return { ok: false, reason: "empty" };
      }

      // Bail out before we drain pendingBatches so they don't need restoring.
      if (signal.aborted) {
        outcome = "error";
        return { ok: false, reason: "aborted" };
      }

      // Draining the queue since we've captured the state via session or slice.
      // We drain BEFORE the await so concurrent calls (though guarded by isFlushing)
      // or rapid turn-ends don't result in double-summarization.
      pendingBatches.length = 0;

      isFlushing = true;

      const appendSummaryMessage = (content: string, details: unknown) =>
        sessionManager!.appendCustomMessageEntry(CUSTOM_TYPE_SUMMARY, content, false, details);

      // Routes alias persistence through whichever delivery is active so the
      // dedup pre-flush pass writes CUSTOM_TYPE_DEDUP_ALIAS entries via the
      // same path the rest of the flush uses.
      const persistAlias: (customType: string, data?: unknown) => void =
        delivery === "runtime"
          ? (type, data) => pi.appendEntry(type, data)
          : appendEntry!;

      // ── Pre-flush content-hash dedup pass ────────────────────────────
      // For each tool call, check the indexer's contentHashToOriginal map.
      // A hit means an identical (toolName, normalized resultText) pair has
      // already been summarized in an earlier flush. Register the duplicate
      // as an alias of the original (so pruneMessages stub-replaces its
      // ToolResultMessage with the original's short ref) and drop it from
      // the batch BEFORE the summarizer / trivial classifier runs.
      //
      // We track per-batch deduped counts so we can:
      //   - count dedup'd tool calls toward `totalToolCallCount` and
      //     `totalRawCharCount` (they were addressed by this flush even
      //     though no LLM call was made for them),
      //   - tag fully-dedup'd batches with a `"deduped"` ResultSlot so the
      //     existing result loop treats them the same way it treats trivial
      //     batches (advance the frontier without writing a summary).
      const dedupedPerBatch: { toolCalls: import("./src/types.js").CapturedToolCall[]; rawChars: number }[] = batches.map(() => ({ toolCalls: [], rawChars: 0 }));
      const dedupEnabled = currentConfig.value.dedupByContentHash;
      if (dedupEnabled) {
        for (let i = 0; i < batches.length; i++) {
          const batch = batches[i];
          const remaining: typeof batch.toolCalls = [];
          for (const tc of batch.toolCalls) {
            const originalId = indexer.lookupByContent(tc.toolName, tc.resultText);
            const key = occKey(tc.toolCallId, tc.resultTimestamp);
            if (originalId && originalId !== key) {
              indexer.registerDuplicate(key, originalId, persistAlias);
              dedupedPerBatch[i].toolCalls.push(tc);
              dedupedPerBatch[i].rawChars += tc.resultText.length;
            } else {
              remaining.push(tc);
            }
          }
          // Shallow-clone the batch so we don't mutate the captured array
          // (pendingBatches consumers retain the original shape on retry).
          batches[i] = { ...batch, toolCalls: remaining };
        }
      }

      // ── Pre-flush trivial filter ─────────────────────────────────
      // Classify each batch by total raw resultText chars BEFORE any LLM call.
      // Batches below minBatchChars are marked trivial: the summarizer is
      // skipped entirely, the frontier still advances, and the original
      // tool-result messages stay verbatim in context. minBatchChars === 0
      // disables the guard (every batch goes to the summarizer).
      //
      // A batch whose entire toolCalls array was just deduped is flagged
      // `isFullyDeduped` so the result loop slots it as "deduped" without
      // confusing it with the trivial path (different outcome + notification).
      const minChars = currentConfig.value.minBatchChars;
      const batchRawChars = batches.map((b) =>
        b.toolCalls.reduce((s, tc) => s + tc.resultText.length, 0),
      );
      const isFullyDeduped = batches.map((b, i) =>
        dedupedPerBatch[i].toolCalls.length > 0 && b.toolCalls.length === 0,
      );
      const isTrivial = batchRawChars.map(
        (c, i) => !isFullyDeduped[i] && minChars > 0 && c < minChars && batches[i].toolCalls.length > 0,
      );
      const nonTrivialIndices: number[] = [];
      for (let i = 0; i < batches.length; i++) {
        if (!isTrivial[i] && !isFullyDeduped[i]) nonTrivialIndices.push(i);
      }

      // Only show "summarizing…" if at least one batch will actually be sent
      // to the LLM. An all-trivial flush is purely bookkeeping.
      if (nonTrivialIndices.length > 0) {
        setPruneStatusWidget(ctx, currentConfig.value, "prune: summarizing…");
      }

      const reportBatchTextProgress = (index: number, total: number, batch: CapturedBatch, receivedChars: number) => {
        options.onBatchTextProgress?.(index, total, batch, receivedChars);
      };

      // Summarize the non-trivial subset. When onProgress is provided
      // (/pruner now overlay) we process sequentially so each row can be
      // checked off as its LLM call completes. Trivial and fully-deduped
      // batches emit a "skipped" progress event immediately, with no
      // spinner / no LLM call. The final `results` array is index-aligned
      // to `batches`, with possible values: SummarizeResult (success),
      // null (LLM failure), "trivial" (pre-flush small-batch skip), or
      // "deduped" (pre-flush dedup ate every tool call in this batch).
      type ResultSlot = import("./src/types.js").SummarizeResult | null | "trivial" | "deduped";
      const results: ResultSlot[] = new Array(batches.length).fill(null);

      if (options.onProgress) {
        for (let i = 0; i < batches.length; i++) {
          if (isFullyDeduped[i]) {
            options.onProgress(i, batches.length, batches[i], "skipped");
            results[i] = "deduped";
            continue;
          }
          if (isTrivial[i]) {
            options.onProgress(i, batches.length, batches[i], "skipped");
            results[i] = "trivial";
            continue;
          }
          options.onProgress(i, batches.length, batches[i], "start");
          const r = await summarizeBatch(batches[i], currentConfig.value, ctx, {
            signal,
            controller: fallbackController,
            onTextProgress: (receivedChars) => {
              reportBatchTextProgress(i, batches.length, batches[i], receivedChars);
            },
          });
          results[i] = r;
          options.onProgress(i, batches.length, batches[i], r ? "done" : "skipped");
        }
      } else {
        // Mark all trivial + fully-deduped slots up front, then call
        // summarizeBatches with only the remaining batches (parallel — one
        // LLM call each).
        for (let i = 0; i < batches.length; i++) {
          if (isFullyDeduped[i]) results[i] = "deduped";
          else if (isTrivial[i]) results[i] = "trivial";
        }
        if (nonTrivialIndices.length > 0) {
          const nonTrivialBatches = nonTrivialIndices.map((i) => batches[i]);
          const ntResults = await summarizeBatches(nonTrivialBatches, currentConfig.value, ctx, {
            onBatchTextProgress: (ntIndex, _ntTotal, batch, receivedChars) => {
              const origIndex = nonTrivialIndices[ntIndex];
              reportBatchTextProgress(origIndex, batches.length, batch, receivedChars);
            },
            signal,
            controller: fallbackController,
          });
          for (let k = 0; k < nonTrivialIndices.length; k++) {
            results[nonTrivialIndices[k]] = ntResults[k];
          }
        }
      }

      // An abort can land as the last summarizer call resolves. No summary, index,
      // frontier or chain entry may be written after it: the session may be
      // shutting down or switching branch. Only the flush-metrics entry follows,
      // and not even that once the session is shutting down.
      if (signal.aborted) throw new Error("flush aborted");

      // Process results in order; stop at first null (individual call failure).
      // Batches before the first failure are persisted; remaining are restored to
      // pendingBatches so they are retried on the next flush.
      const processedBatches: CapturedBatch[] = [];
      let totalRawCharCount = 0;
      let totalSummaryCharCount = 0;
      let totalToolCallCount = 0;
      let totalDedupedCount = 0;
      const oversizedBatches: CapturedBatch[] = [];
      const trivialBatches: CapturedBatch[] = [];
      const dedupedBatches: CapturedBatch[] = [];
      let firstFailureIndex = -1;

      // Every tool call phase 1 will stub on the next render is a floor
      // source for supersession: dedup aliases regardless of batch outcome,
      // plus the batch's own calls when the batch was actually indexed.
      const floorSources: import("./src/types.js").CapturedToolCall[] = [];
      for (let i = 0; i < batches.length; i++) floorSources.push(...dedupedPerBatch[i].toolCalls);

      for (let i = 0; i < batches.length; i++) {
        const result = results[i];
        if (result === null) {
          firstFailureIndex = i;
          break;
        }

        const batch = batches[i];
        const batchRawCharCount = batchRawChars[i];
        const dedupCount = dedupedPerBatch[i].toolCalls.length;
        const dedupRawChars = dedupedPerBatch[i].rawChars;

        // Fully-deduped batches: every tool call matched an existing
        // indexed record. The alias entries are already persisted; we just
        // need to advance the frontier past this turn and count the
        // dedup'd raw chars toward the flush totals so the user sees the
        // savings.
        if (result === "deduped") {
          totalRawCharCount += dedupRawChars;
          totalToolCallCount += dedupCount;
          totalDedupedCount += dedupCount;
          stubCount += dedupCount;
          dedupedBatches.push(batch);
          processedBatches.push(batch);
          continue;
        }

        // Trivial batches: no summary text, no index entry, no stats usage —
        // just bookkeeping so the frontier can advance past this range and
        // the next flush does not reconsider these tool calls.
        if (result === "trivial") {
          // Count dedup'd tool calls (if any) on a partial-dedup batch even
          // though the rest of the batch was below minBatchChars.
          totalRawCharCount += batchRawCharCount + dedupRawChars;
          totalToolCallCount += batch.toolCalls.length + dedupCount;
          totalDedupedCount += dedupCount;
          stubCount += dedupCount;
          trivialBatches.push(batch);
          processedBatches.push(batch);
          continue;
        }

        const summaryRefs = indexer.allocateSummaryRefs(batch);
        const toolNames = batch.toolCalls.map((tc) => tc.toolName);
        const decorated = substituteInlineRefs(result.summaryText, summaryRefs, toolNames);
        const summaryText = decorated + formatSummaryToolCallRefs(summaryRefs);
        const shouldSkipOversized = summaryText.length > batchRawCharCount;

        statsAccum.add(result.usage);
        totalRawCharCount += batchRawCharCount + dedupRawChars;
        totalSummaryCharCount += summaryText.length;
        totalToolCallCount += batch.toolCalls.length + dedupCount;
        totalDedupedCount += dedupCount;

        const batchDetails = makeSummaryDetails(batch, summaryRefs);

        try {
          if (!shouldSkipOversized) {
            // Write one hidden summary message per turn and index its tool calls.
            // `display: false` keeps the summary in future LLM context (convertToLlm
            // ignores `display`) while suppressing the full markdown block from Pi's
            // main window; rebuild keys on customType, not display.
            const batchOccurrenceKeys = batch.toolCalls.map((tc) => occKey(tc.toolCallId, tc.resultTimestamp));
            if (delivery === "runtime") {
              pi.sendMessage(
                { customType: CUSTOM_TYPE_SUMMARY, content: summaryText, display: false, details: batchDetails },
                { deliverAs: "steer" }
              );
              indexer.registerSummaryRefs(summaryRefs);
              indexer.addBatch(batch, (type, data) => pi.appendEntry(type, data));
            } else {
              appendSummaryMessage(summaryText, batchDetails);
              indexer.registerSummaryRefs(summaryRefs);
              indexer.addBatch(batch, appendEntry!);
            }
            // Keep the in-memory summary-body registry current so chain compression
            // can build synthetic chain messages without rescanning session entries.
            indexer.registerSummaryBody(batchOccurrenceKeys, summaryText);
            stubCount += batch.toolCalls.length + dedupCount;
            floorSources.push(...batch.toolCalls);
          } else {
            stubCount += dedupCount;
            oversizedBatches.push(batch);
          }
        } catch (err) {
          // Persistence error mid-loop: stop here, restore this and remaining batches.
          if (isStaleContextError(err)) {
            restoreBatches(batches.slice(i));
            // Advance frontier to what we managed to persist before this point
            break;
          }
          throw err;
        }

        processedBatches.push(batch);
      }

      lowerFloor(supersede, earliestResultTimestamp(floorSources));

      // Restore unprocessed batches (those at and after the first failure)
      if (firstFailureIndex >= 0) {
        restoreBatches(batches.slice(firstFailureIndex));
      }

      if (processedBatches.length === 0) {
        // Nothing was persisted (all calls failed or first call failed)
        setPruneStatusWidget(ctx, currentConfig.value, statsAccum.getLiveReclaim(), diagnostics.counts());
        outcome = "error";
        return { ok: false, reason: "summarizer-failed" };
      }

      // Advance frontier to the last batch we actually processed. A fully
      // deduped batch has `toolCalls === []` (the dedup pass shallow-cloned
      // the batch with only the remaining non-dup calls). In that case, fall
      // back to the matching `dedupedPerBatch[i].toolCalls` so the frontier
      // anchor still points at a real tool call — otherwise we'd dereference
      // `undefined.toolCallId` and the whole flush would throw, silently
      // dropping the dedup-alias write's effect on subsequent flushes.
      const lastBatch = processedBatches[processedBatches.length - 1];
      const lastBatchOrigIndex = batches.indexOf(lastBatch);
      const lastBatchAllTCs =
        lastBatch.toolCalls.length > 0
          ? lastBatch.toolCalls
          : (lastBatchOrigIndex >= 0 ? dedupedPerBatch[lastBatchOrigIndex].toolCalls : []);
      const lastTC = lastBatchAllTCs[lastBatchAllTCs.length - 1];

      // Outcome precedence: any actual summary wins; oversized beats deduped
      // beats trivial. (Trivial and deduped are both zero-LLM-cost; deduped
      // is the more interesting signal because it implies the indexer caught
      // a redundancy, so it wins the tiebreaker.)
      const actuallyFlushedCount =
        processedBatches.length - trivialBatches.length - oversizedBatches.length - dedupedBatches.length;
      const flushOutcome: PruneFrontier["outcome"] =
        actuallyFlushedCount > 0
          ? "summarized"
          : oversizedBatches.length > 0
            ? "skipped-oversized"
            : dedupedBatches.length > 0
              ? "skipped-deduped"
              : "skipped-trivial";

      // Projected session branch (message + custom_message entries) for the chain-compression block below.
      // Only materialized when chain compression is enabled.
      let branchMessages: any[] | undefined;
      if (currentConfig.value.chainCompression.enabled) {
        branchMessages = projectBranchMessages(ctx.sessionManager.getBranch());
      }

      const frontierSnapshot: PruneFrontier = {
        lastAttemptedToolCallId: lastTC.toolCallId,
        lastAttemptedToolName: lastTC.toolName,
        lastAttemptedTurnIndex: lastBatch.turnIndex,
        lastAttemptedTimestamp: lastBatch.timestamp,
        attemptedBatchCount: processedBatches.length,
        attemptedToolCallCount: totalToolCallCount,
        rawCharCount: totalRawCharCount,
        summaryCharCount: totalSummaryCharCount,
        outcome: flushOutcome,
      };

      try {
        if (delivery === "runtime") {
          frontier.advance(frontierSnapshot);
          frontier.persist(pi);
          statsAccum.persist(pi);
        } else {
          frontier.advance(frontierSnapshot);
          appendEntry!(CUSTOM_TYPE_FRONTIER, frontierSnapshot);
          try {
            appendEntry!(CUSTOM_TYPE_STATS, statsAccum.getStats());
          } catch {
            // Ignore stats persistence failures; the prune result and frontier are the contract.
          }
        }
      } catch (err) {
        // Batches were summarized/persisted before the frontier/stats write failed;
        // reflect that in processedBatches rather than reporting 0.
        processedCount = processedBatches.length;
        outcome = "error";
        return { ok: false, reason: isStaleContextError(err) ? "stale-context" : "failed", error: errorMessage(err) };
      }

      setPruneStatusWidget(ctx, currentConfig.value, statsAccum.getLiveReclaim(), diagnostics.counts());
      emitExternalCost(pi, statsAccum);

      // Chain compression — compress closed chains beyond the rolling window.
      // Runs after the per-batch summarization so summaryBodies are up to date.
      // Non-fatal: a failure here does not roll back the successful summarization.
      if (currentConfig.value.chainCompression.enabled) {
        const committedEntries: ChainCompressionEntry[] = [];
        let compressionSucceeded = false;
        try {
          // branchMessages was unwrapped once above, gated on chainCompression.enabled.
          const detectionMessages = branchMessages!;
          const chains = detectChains(detectionMessages, protectionPredicate);
          const inGrace = inGraceRecoveryToolCallIds(branchMessages!, currentConfig.value.recoveryGraceTurns);
          await compressEligible(
            chains,
            currentConfig.value.chainCompression.rollingWindow,
            {
              indexer,
              blockRefs,
              appendEntry: persistAlias,
              now: () => Date.now(),
              fuseRange: makeFuseRange(ctx, signal),
              signal,
              messages: detectionMessages,
              diagnostics,
              structuralSkips,
              onEntryCommitted: (entry) => committedEntries.push(entry),
              backfill: {
                spillThreshold: currentConfig.value.spillThreshold,
                spillPreviewBytes: currentConfig.value.spillPreviewBytes,
                sessionDir: ctx.sessionManager.getSessionDir(),
                sessionId: ctx.sessionManager.getSessionId(),
              },
            },
            inGrace,
            currentConfig.value.chainCompression.minBatchChains ?? DEFAULT_CONFIG.chainCompression.minBatchChains,
          );
          compressionSucceeded = true;
        } catch (err) {
          if (!isStaleContextError(err)) {
            safeNotify(ctx, `pruner: chain compression failed: ${errorMessage(err)}`, "warning");
          }
        } finally {
          if (committedEntries.length > 0) {
            lowerFloor(supersede, earliestChainStart(committedEntries));
            statsAccum.addChainsCompressed(committedEntries.length);
            if (!signal.aborted) {
              try {
                statsAccum.persist(pi);
                emitExternalCost(pi, statsAccum);
                if (compressionSucceeded) {
                  safeNotify(
                    ctx,
                    `pruner: compressed ${committedEntries.length} chain${committedEntries.length === 1 ? "" : "s"} (${committedEntries.map((e) => e.blockId).join(", ")})`,
                    "info",
                  );
                }
              } catch (err) {
                if (!isStaleContextError(err)) {
                  safeNotify(ctx, `pruner: chain compression reporting failed: ${errorMessage(err)}`, "warning");
                }
              }
            }
          }
        }
      }

      // Notify about any batches that were skipped — either oversized or
      // trivial. Neither is an error: the pruner correctly chose not to grow
      // context (oversized) or to skip the LLM call entirely (trivial). Both
      // are silenced by `quietOversizedSkips`, which acts as a single
      // "quiet all non-error skips" toggle.
      if (!currentConfig.value.quietOversizedSkips) {
        for (const batch of oversizedBatches) {
          const batchRaw = batch.toolCalls.reduce((s, tc) => s + tc.resultText.length, 0);
          const slot = results[batches.indexOf(batch)];
          const batchSummaryLen = slot && slot !== "trivial" && slot !== "deduped" ? slot.summaryText.length : 0;
          safeNotify(
            ctx,
            `pruner: skipped pruning turn ${batch.turnIndex} (${batch.toolCalls.length} tool call${batch.toolCalls.length === 1 ? "" : "s"}) — summary was ${batchSummaryLen} chars vs ${batchRaw} raw chars; frontier advanced past this range`,
            "info"
          );
        }
        for (const batch of trivialBatches) {
          const batchRaw = batch.toolCalls.reduce((s, tc) => s + tc.resultText.length, 0);
          safeNotify(
            ctx,
            `pruner: skipped pruning turn ${batch.turnIndex} (${batch.toolCalls.length} tool call${batch.toolCalls.length === 1 ? "" : "s"}) — only ${batchRaw} raw chars (< minBatchChars=${minChars}); no LLM call made; frontier advanced past this range`,
            "info"
          );
        }
        for (const batch of dedupedBatches) {
          const idx = batches.indexOf(batch);
          const n = dedupedPerBatch[idx].toolCalls.length;
          const chars = dedupedPerBatch[idx].rawChars;
          safeNotify(
            ctx,
            `pruner: deduplicated ${n} tool call${n === 1 ? "" : "s"} (turn ${batch.turnIndex}, ${chars} raw chars) against earlier prunes; no LLM call made; frontier advanced past this range`,
            "info"
          );
        }
        if (totalDedupedCount > 0 && dedupedBatches.length === 0) {
          // Partial-dedup case: some tool calls were dedup'd but the rest
          // of the batch went through the summarizer. Surface a single
          // aggregate notification so users see the savings.
          safeNotify(
            ctx,
            `pruner: deduplicated ${totalDedupedCount} tool call${totalDedupedCount === 1 ? "" : "s"} against earlier prunes (no LLM call for those); remaining tool calls were summarized normally.`,
            "info"
          );
        }
      }

      // Very end of the try block, deliberately after (and outside) the
      // chain-compression block's own try/catch above: a compression failure
      // must not eat this entry — the summarization phase already succeeded.
      processedCount = processedBatches.length;
      outcome = flushOutcome;

      const returnReason: "flushed" | "skipped-oversized" | "skipped-trivial" | "skipped-deduped" =
        actuallyFlushedCount > 0
          ? "flushed"
          : oversizedBatches.length > 0
            ? "skipped-oversized"
            : dedupedBatches.length > 0
              ? "skipped-deduped"
              : "skipped-trivial";

      return {
        ok: true,
        reason: returnReason,
        batchCount: processedBatches.length,
        toolCallCount: totalToolCallCount,
        rawCharCount: totalRawCharCount,
        summaryCharCount: totalSummaryCharCount,
        dedupedCount: totalDedupedCount,
      };
    } catch (err) {
      restoreBatches(batches);
      outcome = "error";
      // When the abort signal fired, summarizeBatch rethrows rather than
      // swallowing the error.  Don't show a UI error — the user intended this.
      if (signal.aborted) {
        // After a shutdown the ctx may already be invalid.
        if (!sessionEnd.signal.aborted) {
          setPruneStatusWidget(ctx, currentConfig.value, statsAccum.getLiveReclaim(), diagnostics.counts());
        }
        return { ok: false, reason: "aborted" };
      }
      if (isStaleContextError(err)) {
        return { ok: false, reason: "stale-context", error: errorMessage(err) };
      }
      safeNotify(ctx, `pruner: summarization failed: ${errorMessage(err)}`, "error");
      return { ok: false, reason: "failed", error: errorMessage(err) };
    } finally {
      isFlushing = false;
      emitFlushMetricsOnce();
    }
  };

  // ── session_start: restore config + index + stats ────────────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    const { config, readNamespace } = await loadConfigWithNotices();
    currentConfig.value = config;
    // ctx.hasUI is also true in RPC mode; this notice is for terminal sessions only.
    if (ctx.mode === "tui" && readNamespace === LEGACY_SETTINGS_KEY) {
      safeNotify(ctx, `pi-condense: "${LEGACY_SETTINGS_KEY}" in settings.json is deprecated; rename it to "${SETTINGS_KEY}".`, "warning");
    }

    // Rebuild in-memory index from persisted session entries
    indexer.reconstructFromSession(ctx);

    // Rebuild block-ref counter so new chain IDs don't collide with existing ones
    blockRefs.rebuildFrom(indexer.getChainEntries().map((e) => e.blockId));

    // Rebuild stats accumulator from persisted session entries
    statsAccum.reconstructFromSession(ctx);
    fallbackController.reset();
    diagnostics.reset();
    supersede.activated.clear();
    supersede.floor = 0;
    structuralSkips.clear();

    // Rebuild prune frontier from persisted session entries
    frontier.reconstructFromSession(ctx);

    // Clear any batches queued before the session reload
    pendingBatches.length = 0;
    previousFraction = null;
    probeRearm(ctx);

    // Update footer status
    setPruneStatusWidget(ctx, currentConfig.value, statsAccum.getLiveReclaim(), diagnostics.counts());

    if (currentConfig.value.showPruneStatusLine) {
      ctx.ui.setWidget(
        "pruner-boot",
        [
          `pruner loaded — pruning ${currentConfig.value.enabled ? "ON" : "OFF"} | model: ${currentConfig.value.summarizerModel}`,
        ],
        { placement: "belowEditor" },
      );
      setTimeout(() => {
        try {
          ctx.ui.setWidget("pruner-boot", undefined);
        } catch {
          // UI owner may be gone after session replacement.
        }
      }, 10000).unref?.();
    }
  });

  // Rebuild index and stats after tree navigation too (branch may have different history)
  pi.on("session_tree", async (_event, ctx) => {
    indexer.reconstructFromSession(ctx);
    blockRefs.rebuildFrom(indexer.getChainEntries().map((e) => e.blockId));
    statsAccum.reconstructFromSession(ctx);
    diagnostics.reset();
    supersede.activated.clear();
    supersede.floor = 0;
    structuralSkips.clear();
    frontier.reconstructFromSession(ctx);
    // Pending batches belong to the old branch — discard them
    pendingBatches.length = 0;
    previousFraction = null;
    probeRearm(ctx);

    setPruneStatusWidget(ctx, currentConfig.value, statsAccum.getLiveReclaim(), diagnostics.counts());
  });

  // Cache is a per-model prefix; these three moments are cold regardless, so
  // activating every pending supersession here costs no extra cache miss.
  pi.on("model_select", async () => {
    supersede.floor = 0;
  });
  pi.on("session_compact", async () => {
    supersede.floor = 0;
  });
  pi.on("thinking_level_select", async () => {
    supersede.floor = 0;
  });

  // ── turn_end: capture batch, flush immediately or queue ──────────────────
  pi.on("turn_end", async (event, ctx) => {
    if (!currentConfig.value.enabled) return;

    const hasToolResults = event.toolResults && event.toolResults.length > 0;

    // Text-only final turns are handled once the run settles (agent_settled).
    // In print mode, turn_end can fire after session shutdown, so do not start
    // deferred LLM work from this late lifecycle event — UNLESS a reload probe
    // (session_start/session_tree) found recoverable pending work: that flag
    // must still reach the budget/delta gate below without a freshly captured
    // batch on this turn.
    if (!hasToolResults && !rearmedPending) return;

    let pushedBatch = false;
    if (hasToolResults) {
      // Live batches must be numbered in the frontier's session-wide domain, not
      // Pi's run-local event.turnIndex (which resets on agent_start, #16). The
      // branch at turn_end already holds the just-ended assistant message (pi
      // persists it at message_end, a strictly earlier event), so the derived
      // index is the rescan index of this turn.
      let liveTurnIndex = event.turnIndex;
      let branch: SessionEntry[] | undefined;
      try {
        branch = ctx.sessionManager.getBranch();
      } catch {
        // Transient getBranch failure must never block the turn; fall back to
        // the run-local index (pre-#16 behavior). The flush-time rescan still
        // recovers the batch.
      }
      if (branch) liveTurnIndex = deriveLiveTurnIndex(branch);
      const capturedBatch = captureBatch(
        event.message,
        event.toolResults,
        liveTurnIndex,
        Date.now()
      );
      // Drop user-protected tool/path results so they stay verbatim in context.
      // Filtering at capture time keeps the
      // underlying assistant `toolCall` block AND its `ToolResultMessage`
      // untouched in Pi's session/event stream — only the in-memory
      // CapturedBatch is pruned, which is exactly what we want.
      const filtered = {
        ...capturedBatch,
        toolCalls: capturedBatch.toolCalls.filter((tc) => !protectionPredicate(tc.toolName, tc.args, tc.nestedCalls)),
      };

      // Eager spill: offload oversized single results to sidecar files before they
      // ever reach a request. addBatch inside marks them isSummarized, so
      // trimBatchToPendingRange drops them from the pending set below. Best-effort:
      // a spill failure leaves the result inline for the normal flush pipeline.
      try {
        await spillOversizedBatch({
          batch: filtered,
          indexer,
          config: {
            spillThreshold: currentConfig.value.spillThreshold,
            spillPreviewBytes: currentConfig.value.spillPreviewBytes,
            dedupByContentHash: currentConfig.value.dedupByContentHash,
          },
          sessionDir: ctx.sessionManager.getSessionDir(),
          sessionId: ctx.sessionManager.getSessionId(),
          appendEntry: (type, data) => (ctx.sessionManager as unknown as SessionAppender).appendCustomEntry(type, data),
        });
      } catch {
        // best-effort; never block the turn
      }

      const batch = trimBatchToPendingRange(filtered);
      if (batch) {
        pushedBatch = true;
        pendingBatches.push(batch);

        // Let the user know a batch is queued
        const n = pendingBatches.length;
        const trigger = currentConfig.value.pruneOn === "on-demand" ? "/pruner now" : "the agent's final reply";
        if (currentConfig.value.showPruneStatusLine) {
          setPruneStatusWidget(ctx, currentConfig.value, `prune: ${n} pending`);
          safeNotify(
            ctx,
            `pruner: ${n} turn${n === 1 ? "" : "s"} queued — will summarize after ${trigger}`,
            "info"
          );
        }
      }
    }

    // Mirrors main's `if (!batch) return;`: no freshly pushed batch this turn
    // means no gate evaluation, regardless of leftover pendingBatches from an
    // earlier turn — UNLESS a reload probe armed rearmedPending, in which case
    // the gate below must still run.
    if (!pushedBatch && !rearmedPending) return;

    // Token-budget auto-flush: an additional, mode-independent trigger. When context
    // usage crosses autoBudgetThreshold, compact the queued batches now instead of
    // waiting for this mode's flush boundary. The pendingBatches.length-or-rearmed
    // guard makes an already-drained, non-rearmed queue a no-op.
    const usage = ctx.getContextUsage?.();
    const budgetHit = shouldBudgetFlush(usage, currentConfig.value.autoBudgetThreshold);
    const deltaHit = shouldDeltaFlush(usage, previousFraction, currentConfig.value.budgetTurnDelta);
    // Frontier-gap auto-flush (opt-in): absolute un-pruned tail size, for huge
    // windows where fractional thresholds never trip. Threshold null (default)
    // skips the metrics snapshot entirely; a failed snapshot fails closed.
    const gapThreshold = currentConfig.value.frontierGapThresholdTokens;
    const gapHit = gapThreshold != null && shouldFrontierGapFlush(computeMetricsSnapshot(ctx), gapThreshold);
    // Update the per-turn baseline; leave it unchanged when tokens is null (e.g.
    // right after a compaction) so the next real reading compares to the last known.
    const f = usageFraction(usage);
    if (f != null) previousFraction = f;

    const n = pendingBatches.length;
    if ((n > 0 || rearmedPending) && !isFlushing && (budgetHit || deltaHit || gapHit)) {
      const reason = budgetHit ? "context budget reached" : deltaHit ? "context jumped this turn" : "un-pruned tail exceeded frontier gap threshold";
      // Always surface this flush (even when the routine status line is off): it's a
      // significant, infrequent event — context crossed a threshold, jumped sharply
      // this turn, or the un-pruned tail grew past the gap threshold — and it
      // self-throttles because pendingBatches is drained right after.
      safeNotify(
        ctx,
        n > 0
          ? `pruner: ${reason} — compacting ${n} pending turn${n === 1 ? "" : "s"}`
          : `pruner: ${reason} — compacting work recovered after reload`,
        "info",
      );
      await flushPending(ctx, {
        delivery: "session",
        trigger: n === 0 ? "rearmed" : budgetHit ? "budget" : deltaHit ? "delta" : "frontier-gap",
      });
    }
  });

  const flushesAutomatically = () => currentConfig.value.enabled && currentConfig.value.pruneOn !== "on-demand";

  // Drops the armed final flush: clears the delay, or aborts the summarizer call
  // in flight. Returns the running flush, if any, for callers that must see it
  // settle.
  const cancelSettledFlush = (): Promise<void> | undefined => {
    const armed = settledFlush;
    if (!armed) return undefined;
    settledFlush = undefined;
    clearTimeout(armed.timer);
    armed.abort.abort();
    return armed.promise;
  };

  // ── agent_settled: arm the final flush ──────────────────────────────────────
  // The run is over and pi is idle, so the flush holds neither the run's end nor
  // an orchestrator waiting on it. The final assistant message is already
  // persisted, so the newest chain is closed in the branch. Queued follow-ups
  // continue the run before it settles and keep relying on the turn_end triggers.
  //
  // No-UI sessions are treated as single-prompt to avoid a final prune print children never read.
  // Multi-prompt print/SDK hosts flush at the next prompt (before_agent_start) or on the turn_end triggers.
  pi.on("agent_settled", async (_event, ctx) => {
    cancelSettledFlush();
    if (!flushesAutomatically()) return;
    if (ctx.hasUI === false) return;
    const n = pendingBatches.length;
    if (n === 0 && !rearmedPending) return;
    const armed: NonNullable<typeof settledFlush> = { abort: new AbortController() };
    armed.timer = setTimeout(() => {
      armed.timer = undefined;
      // /pruner can turn automatic flushing off during the delay.
      if (!flushesAutomatically()) {
        if (settledFlush === armed) settledFlush = undefined;
        return;
      }
      armed.promise = flushPending(ctx, { delivery: "session", trigger: n === 0 ? "rearmed" : "settled", signal: armed.abort.signal })
        .then(
          () => undefined,
          (err) => {
            if (!isStaleContextError(err)) console.error("pi-condense: final flush failed", err);
          },
        )
        .finally(() => {
          if (settledFlush === armed) settledFlush = undefined;
        });
    }, SETTLED_FLUSH_DELAY_MS);
    armed.timer.unref?.();
    settledFlush = armed;
  });

  // ── before_agent_start: wait for the final flush, or run it now ─────────────
  // Every run start emits this before pi builds the starting message or sends
  // the first request, so no final flush overlaps a run. A flush in flight holds
  // the prompt only until it finishes; batches it left pending
  // wait for the next trigger rather than a retry that would double the wait. A
  // prompt that beats the delay, or finds recovered work in a UI session, flushes
  // here with session delivery: summaries land in the session before this run's
  // first `context` event. No-UI sessions wait for a run to queue new batches.
  pi.on("input", (event) => {
    inputSource = event.source;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const source = inputSource;
    inputSource = undefined;
    if (settledFlush?.promise) {
      await settledFlush.promise;
    } else {
      cancelSettledFlush();
      const n = pendingBatches.length;
      if (flushesAutomatically() && !isFlushing && (n > 0 || (rearmedPending && ctx.hasUI !== false))) {
        await flushPending(ctx, { delivery: "session", trigger: n === 0 ? "rearmed" : "next-prompt" });
      }
    }
    if (event.messageType !== "user" || (source !== "interactive" && source !== "rpc")) return;
    if (sessionEnd.signal.aborted) return;
    if (!flushesAutomatically() || !currentConfig.value.chainCompression.enabled || isFlushing) return;
    const branch = ctx.sessionManager.getBranch();
    if (!idleCleanupDue({
      branch,
      now: Date.now(),
      thresholdMinutes: currentConfig.value.chainCompression.idleCleanupMinutes ?? DEFAULT_CONFIG.chainCompression.idleCleanupMinutes,
      declaredLifetimeMs: ctx.model ? getPromptCacheTtlMs(ctx.model, undefined) : undefined,
    })) return;
    const pauseKey = String(lastCacheRefreshMs(branch));
    try {
      activateClosedChainSuperseded(projectBranchMessages(branch), supersede, protectionPredicate);
      await compactChains(ctx, { idle: true });
    } catch (err) {
      diagnostics.report("idle-cleanup-failed", pauseKey, errorMessage(err));
    }
  });

  // pi awaits this handler before it exits or replaces the session, so it only
  // signals the abort and does not wait for a flush to settle.
  pi.on("session_shutdown", async () => {
    sessionEnd.abort();
    cancelSettledFlush();
  });

  // Tree navigation keeps the session alive: wait for the aborted flush to put
  // its batches back before session_tree discards the old branch's queue.
  pi.on("session_before_tree", async () => {
    await cancelSettledFlush();
  });

  // Compaction rewrites the branch a running flush would write into. A threshold
  // compaction ahead of a prompt leaves the batches to before_agent_start.
  pi.on("session_before_compact", async () => {
    await cancelSettledFlush();
  });

  // ── agent_end: last-chance cleanup only ─────────────────────────────────────
  // The final flush is armed at agent_settled. By agent_end, print-mode Pi may
  // already be disposing the session, so avoid starting a best-effort LLM call here.
  pi.on("agent_end", async (_event, ctx) => {
    if (!currentConfig.value.enabled) return;
    if (pendingBatches.length === 0 && !rearmedPending) return;
    setPruneStatusWidget(
      ctx,
      currentConfig.value,
      pendingBatches.length > 0 ? `prune: ${pendingBatches.length} pending` : "prune: recovered pending (reload)",
    );
  });

  // ── context: prune summarized tool results from next LLM call ─────────────
  pi.on("context", async (event, ctx) => {
    let messages = event.messages;
    let changed = false;

    // Request-validity guard, independent of `enabled`: a transcript past the
    // provider's per-request image limit fails every request until trimmed.
    const imageCap = imageLimitFor(currentConfig.value.maxImagesPerRequest, ctx.model?.api);
    if (imageCap !== null) {
      const capped = capImages(messages, imageCap);
      if (capped) {
        messages = capped;
        changed = true;
      }
    }

    if (!currentConfig.value.enabled) return changed ? { messages } : undefined;

    // pruneMessages is the single source of truth for "is there work to do".
    // It returns the original array reference (pruned: false) only when none of
    // the five phases changed anything; index/registry emptiness alone does not
    // imply a no-op, since error-purge (phase 2) prunes independently of them.
    // Calling it unconditionally is safe and avoids a split gate here.
    const result = pruneMessages(
      messages,
      indexer,
      currentConfig.value.chainCompression,
      currentConfig.value.purgeErrors,
      currentConfig.value,
      currentConfig.value.recoveryGraceTurns,
      diagnostics,
      { state: supersede, isProtected: protectionPredicate },
    );
    if (result.pruned) {
      messages = result.messages;
      changed = true;
      statsAccum.setLiveReclaim(result.beforeChars, result.afterChars);
    }
    setPruneStatusWidget(ctx, currentConfig.value, statsAccum.getLiveReclaim(), diagnostics.counts());

    if (!changed) return undefined;
    return { messages };
  });

  // ── tool_call: refuse a call whose argument is a purge marker ─────────────
  // Independent of `enabled`: a marker the model already copied stays in raw history.
  pi.on("tool_call", async (event) => {
    const reason = purgeMarkerBlockReason(event.input, (ref) => indexer.getRecordsForId(ref).length > 0);
    return reason ? { block: true, reason } : undefined;
  });

  // ── Register context_tree_query tool ──────────────────────────────────────
  registerQueryTool(pi, indexer);

  // ── Register /pruner command + summary message renderer ────────────
  const compactChains = async (ctx: any, { idle = false }: { idle?: boolean } = {}) => {
    // The final flush compresses chains too. Let one in flight finish and drop
    // one still in its delay, so the two never compress the same chain.
    await settledFlush?.promise;
    cancelSettledFlush();
    const branchMessages = projectBranchMessages(ctx.sessionManager.getBranch());
    const chains = detectChains(branchMessages, protectionPredicate);
    const inGrace = inGraceRecoveryToolCallIds(branchMessages, currentConfig.value.recoveryGraceTurns);
    const committedEntries: ChainCompressionEntry[] = [];
    let result: Awaited<ReturnType<typeof compressEligible>>;
    try {
      result = await compressEligible(
        chains,
        0, // effectiveK=0: compress every closed chain not already compressed
        {
          indexer,
          blockRefs,
          appendEntry: (type: string, data: unknown) => pi.appendEntry(type, data),
          now: () => Date.now(),
          fuseRange: idle ? undefined : makeFuseRange(ctx),
          literalSummary: idle,
          messages: branchMessages,
          diagnostics,
          structuralSkips,
          onEntryCommitted: (entry) => committedEntries.push(entry),
          backfill: {
            spillThreshold: currentConfig.value.spillThreshold,
            spillPreviewBytes: currentConfig.value.spillPreviewBytes,
            sessionDir: ctx.sessionManager.getSessionDir(),
            sessionId: ctx.sessionManager.getSessionId(),
          },
        },
        inGrace,
      );
    } catch (err) {
      if (committedEntries.length > 0) {
        if (!idle) lowerFloor(supersede, earliestChainStart(committedEntries));
        statsAccum.addChainsCompressed(committedEntries.length);
        try {
          statsAccum.persist(pi);
          emitExternalCost(pi, statsAccum);
        } catch {
          // Best-effort stats persistence after partial chain-compression failure.
        }
      }
      throw err;
    }
    if (result.compressedEntries.length > 0) {
      if (!idle) lowerFloor(supersede, earliestChainStart(result.compressedEntries));
      statsAccum.addChainsCompressed(result.compressedEntries.length);
      statsAccum.persist(pi);
      emitExternalCost(pi, statsAccum);
    }
    return { compressedEntries: result.compressedEntries, skipped: result.skipped.filter((s) => s.reason === "no-summary").length };
  };

  registerCommands(
    pi,
    currentConfig,
    flushPending,
    capturePendingBatches,
    () => statsAccum.getStats(),
    () => statsAccum.getLiveReclaim(),
    indexer,
    compactChains,
    () => diagnostics.counts(),
    (ctx: any) => computeMetricsSnapshot(ctx) ?? EMPTY_METRICS_SNAPSHOT,
    () => rearmedPending,
    probeRearm,
  );
}
