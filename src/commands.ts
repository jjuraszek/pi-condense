import {
  type ContextPruneConfig,
  type SummarizerStats,
  type LiveReclaim,
  type CapturedBatch,
  type ChainCompressionEntry,
  type FlushOptions,
  type DiagnosticKind,
  type ContextMetricsSnapshot,
  PRUNE_ON_MODES,
  BATCHING_MODES,
  STATUS_WIDGET_ID,
  PROGRESS_WIDGET_ID,
  SUMMARIZER_THINKING_LEVELS,
  MIN_BATCH_CHARS_PRESETS,
  RECOVERY_GRACE_PRESETS,
  SUMMARIZER_IDLE_TIMEOUT_PRESETS,
  SUMMARIZER_MAX_TIMEOUT_PRESETS,
  AUTO_BUDGET_PRESETS,
  ROLLING_WINDOW_PRESETS,
  MIN_BATCH_CHAINS_PRESETS,
  PURGE_COOLDOWN_PRESETS,
  PURGE_MIN_ARG_PRESETS,
  DEFAULT_CONFIG,
} from "./types.js";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { saveConfig, persistConfig, toPruneOn } from "./config.js";
import { MAX_BUDGET_WINDOW } from "./budget.js";
import { formatTokens, formatCost, formatCharProgress, formatCompactCount } from "./stats.js";
import { Container, Text, SettingsList, type SettingItem } from "@earendil-works/pi-tui";
import { DynamicBorder, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { buildPruneTree, TreeBrowser } from "./tree-browser.js";
import { normalizeSummaryToolCallRefs } from "./summary-refs.js";
import type { ToolCallIndexer } from "./indexer.js";

/**
 * Wraps a SettingsList with a border + title, delegating all input handling
 * to the inner list. Container alone doesn't handle input, so we must
 * forward handleInput manually.
 */
class SettingsOverlay extends Container {
  constructor(
    title: string,
    private readonly settingsList: SettingsList,
  ) {
    super();
    this.addChild(new DynamicBorder());
    this.addChild(new Text(title, 0, 0));
    this.addChild(settingsList);
    this.addChild(new DynamicBorder());
  }

  handleInput(data: string) {
    this.settingsList.handleInput(data);
  }

  invalidate() {
    this.settingsList.invalidate();
  }
}

// ── Status widget text ──────────────────────────────────────────────────────

export function pruneStatusText(
  config: ContextPruneConfig,
  reclaim?: LiveReclaim,
  diagnostics?: Record<DiagnosticKind, number>,
): string {
  if (!config.enabled) return "prune: OFF";
  const diag = diagnostics
    ? [
        diagnostics["unresolved-range"] ? `u${diagnostics["unresolved-range"]}` : "",
        diagnostics["range-id-mismatch"] ? `m${diagnostics["range-id-mismatch"]}` : "",
        diagnostics["orphan-sweep"] ? `o${diagnostics["orphan-sweep"]}` : "",
        diagnostics["backfill-empty"] ? `b${diagnostics["backfill-empty"]}` : "",
        diagnostics["idle-cleanup-failed"] ? `i${diagnostics["idle-cleanup-failed"]}` : "",
      ].filter(Boolean)
    : [];
  const suffix = diag.length > 0 ? ` \u00b7 diag ${diag.join("/")}` : "";
  if (!reclaim || reclaim.beforeChars <= 0) return `prune: ON${suffix}`;
  const beforeTok = Math.round(reclaim.beforeChars / 4);
  const afterTok = Math.round(reclaim.afterChars / 4);
  const reduction = Math.max(0, Math.round((1 - afterTok / beforeTok) * 100));
  return `prune: ON \u00b7 ${formatCompactCount(beforeTok)}->${formatCompactCount(afterTok)} (-${reduction}%)${suffix}`;
}

export function setPruneStatusWidget(
  ctx: { ui: { setStatus: (id: string, text?: string) => void } },
  config: ContextPruneConfig,
  value?: LiveReclaim | string,
  diagnostics?: Record<DiagnosticKind, number>,
): void {
  if (!config.showPruneStatusLine) {
    ctx.ui.setStatus(STATUS_WIDGET_ID, undefined);
    return;
  }
  const text = typeof value === "string" ? value : pruneStatusText(config, value, diagnostics);
  // Leading-only separator: the footer joins extension status segments with a
  // single space, so a trailing divider collides with the next segment's leading
  // one and renders doubled. One leading bar yields single dividers between
  // sections, load-order independent.
  ctx.ui.setStatus(STATUS_WIDGET_ID, `\u2502 ${text}`);
}

// ── Subcommand list (for completions & interactive picker) ──────────────────

const SUBCOMMANDS = [
  { value: "settings", label: "settings  — interactive settings overlay" },
  { value: "on",       label: "on        — enable context pruning" },
  { value: "off",      label: "off       — disable context pruning" },
  { value: "status",  label: "status    — show status, model, thinking, prune trigger, and status line" },
  { value: "model",   label: "model     — show or set the summarizer model" },
  { value: "thinking", label: "thinking  — show or set the summarizer thinking level" },
  { value: "prune-on", label: "prune-on  — show or set the trigger mode" },
  { value: "batching", label: "batching  — show or set the batching mode (turn / agent-message)" },
  { value: "stats",   label: "stats     — show cumulative summarizer token/cost stats" },
  { value: "tree",    label: "tree      — browse pruned tool calls in a foldable tree" },
  { value: "now",     label: "now       — flush pending tool calls immediately (widget progress)" },
  { value: "compact", label: "compact   — retroactively compress all eligible closed chains" },
  { value: "protected-tools", label: "protected-tools — show or edit the never-pruned tool allowlist" },
  { value: "protected-paths", label: "protected-paths — show or edit the never-pruned path globs" },
  { value: "min-batch-chars", label: "min-batch-chars — show or set the pre-flush trivial-batch threshold" },
  { value: "recovery-grace", label: "recovery-grace - show or set how long context_tree_query output stays verbatim (user-turn-groups)" },
  { value: "dedup",   label: "dedup     — toggle pre-flush content-hash dedup (on/off/status)" },
  { value: "help",    label: "help      — show this help" },
] as const;

// ── Help text ───────────────────────────────────────────────────────────────

const PRUNE_MODE_GUIDANCE: Record<ContextPruneConfig["pruneOn"], string> = {
  "agent-message": "Recommended default. Batches tool work and prunes once after the final text reply, while the session is idle, giving the best balance of automation, context savings, and cache stability. A prompt sent before that prune finishes waits for it.",
  "on-demand": "Maximum manual control. Nothing is pruned until you run /pruner now, so cache invalidation happens only when you choose.",
};

function pruneModeGuidance(mode: ContextPruneConfig["pruneOn"]): string {
  return PRUNE_MODE_GUIDANCE[mode] ?? "Controls when summarized tool outputs replace raw tool results in future context.";
}

function pruneModeLabel(mode: ContextPruneConfig["pruneOn"]): string {
  return PRUNE_ON_MODES.find((entry) => entry.value === mode)?.label ?? mode;
}

function summarizerThinkingLabel(level: ContextPruneConfig["summarizerThinking"]): string {
  return SUMMARIZER_THINKING_LEVELS.find((entry) => entry.value === level)?.label ?? level;
}

function summarizerThinkingDescription(level: ContextPruneConfig["summarizerThinking"]): string {
  if (level === "default") {
    return "Preserve old behavior: send no explicit thinking option for summarizer calls.";
  }
  if (level === "off") {
    return "Request no summarizer reasoning where the provider adapter supports it; some providers may fall back to their default.";
  }
  return `Request ${level} thinking/reasoning for summarizer calls where supported.`;
}

function parseModelAndThinkingArg(
  value: string,
): { model: string; thinking?: ContextPruneConfig["summarizerThinking"]; error?: string } {
  const separatorIndex = value.lastIndexOf(":");
  if (separatorIndex === -1) {
    return { model: value };
  }

  const model = value.slice(0, separatorIndex);
  const suffix = value.slice(separatorIndex + 1);
  const thinking = SUMMARIZER_THINKING_LEVELS.find((level) => level.value === suffix)?.value;
  if (!model || !thinking) {
    return {
      model: value,
      error: `Invalid model thinking suffix: ${suffix}. Use one of: ${SUMMARIZER_THINKING_LEVELS.map((level) => level.value).join(", ")}.`,
    };
  }
  return { model, thinking };
}

function pruneTriggerDescription(mode: ContextPruneConfig["pruneOn"]): string {
  return `When to summarize tool outputs. Current mode: ${pruneModeLabel(mode)} (${mode}) — ${pruneModeGuidance(mode)} Press Enter/Space to cycle through modes.`;
}

function batchingModeLabel(mode: ContextPruneConfig["batchingMode"]): string {
  return BATCHING_MODES.find((m) => m.value === mode)?.label ?? mode;
}

function batchingModeDescription(mode: ContextPruneConfig["batchingMode"]): string {
  if (mode === "turn") {
    return "Per turn (default): one summary per assistant turn. Keeps summaries small and granular.";
  }
  return "Per agent message: merges all assistant turns between two user messages into one summary. Fewer, larger summaries per conversation exchange.";
}

function pruneStatusLineDescription(config: ContextPruneConfig): string {
  const base = config.showPruneStatusLine ? "ON" : "OFF";
  if (config.showPruneStatusLine) {
    return `Show the prune footer status line and queued turn notifications. Currently ${base}.`;
  }
  return `Hide the prune footer status line and queued turn notifications. Currently ${base}.`;
}

function quietOversizedSkipsDescription(config: ContextPruneConfig): string {
  const base = config.quietOversizedSkips ? "ON" : "OFF";
  if (config.quietOversizedSkips) {
    return `Suppress all non-error 'skipped pruning' notifications — both 'oversized' (summary was larger than the raw output) and 'trivial' (batch was below minBatchChars, no LLM call made). The frontier still advances in both cases. Currently ${base}.`;
  }
  return `Show 'skipped pruning' info notifications when a batch is skipped — either because the summary would have been larger than the raw output (oversized) or because the batch was below minBatchChars (trivial, no LLM call). Currently ${base}.`;
}

function minBatchCharsDescription(config: ContextPruneConfig): string {
  if (config.minBatchChars === 0) {
    return `Pre-flush guard: skip batches whose total raw resultText is below this many chars (no LLM call, frontier advances anyway). Currently 0 — disabled, every batch is sent to the summarizer.`;
  }
  return `Pre-flush guard: skip batches whose total raw resultText is below this many chars (no LLM call, frontier advances anyway). Currently ${config.minBatchChars}. Useful for sessions with many tiny tool calls. Set to 0 to disable.`;
}

function recoveryGraceDescription(config: ContextPruneConfig): string {
  if (config.recoveryGraceTurns === 0) {
    return "Grace is disabled. Normal pruning rules apply to recovered output returned directly or inside a script. Set a positive number of user-turn-groups to keep that output verbatim.";
  }
  return `Recovered output returned directly or inside a script stays verbatim for ${config.recoveryGraceTurns} user-turn-group(s) after recovery. After that, normal pruning rules apply. Set to 0 to disable grace.`;
}

function idleTimeoutDescription(config: ContextPruneConfig): string {
  if (config.summarizerIdleTimeoutMs === 0) {
    return "Summarizer idle timeout DISABLED - a stalled stream is only bounded by the ceiling (or not at all if that is 0 too).";
  }
  return `Abort a summarizer call after ${Math.round(config.summarizerIdleTimeoutMs / 1000)}s of silence (no stream event). Resets on every event, so it never aborts a flowing generation; a timeout feeds the same outage-fallback retry as a provider error. Set 0 to disable.`;
}
function maxTimeoutDescription(config: ContextPruneConfig): string {
  if (config.summarizerMaxTimeoutMs === 0) {
    return "Summarizer total-duration ceiling DISABLED - only the idle timeout bounds a call.";
  }
  return `Hard ceiling on total duration of a single summarizer call: ${Math.round(config.summarizerMaxTimeoutMs / 1000)}s. Backstop for a stream that dribbles forever without going idle. Set 0 to disable.`;
}

function autoBudgetThresholdDescription(config: ContextPruneConfig): string {
  const cap = `${MAX_BUDGET_WINDOW / 1000}k`;
  if (config.autoBudgetThreshold == null) {
    return `Token-budget auto-flush: force a prune when context usage reaches this share of the window (or ${cap} tokens, whichever comes first), regardless of prune-on mode. Currently off. Pick a percentage to enable.`;
  }
  const pct = Math.round(config.autoBudgetThreshold * 100);
  return `Token-budget auto-flush: force a prune when context usage reaches ${pct}% of the window or ${cap} tokens, whichever comes first, regardless of prune-on mode. The ${cap} ceiling keeps this reachable on huge-window models. Set to Off to disable.`;
}

function protectedToolsDisplay(list: string[]): string {
  return list.length === 0 ? "(none)" : list.join(", ");
}

function dedupByContentHashDescription(config: ContextPruneConfig): string {
  const state = config.dedupByContentHash ? "ON" : "OFF";
  if (config.dedupByContentHash) {
    return `Pre-flush content-hash dedup. When a captured tool call's (toolName, normalized resultText) matches a record already in the indexer, the duplicate is registered as an alias of the original — no summarizer LLM call. Currently ${state}.`;
  }
  return `Pre-flush content-hash dedup. Currently ${state}. Identical re-reads will be sent to the summarizer like any other tool call.`;
}

function protectedToolsDescription(config: ContextPruneConfig): string {
  return `Tool names whose outputs are NEVER pruned (kept verbatim in context). Currently: ${protectedToolsDisplay(config.protectedTools)}. Edit via \`/pruner protected-tools\` for an interactive prompt, or \`/pruner protected-tools <comma-separated names>\` to set directly. Common candidates: todowrite, todoread.`;
}

function protectedPathsDescription(config: ContextPruneConfig): string {
  return `Glob patterns match a tool call's \`args.path\` and reads recorded in a result's \`nestedCalls\`, including reads made inside codemode scripts. Matching outputs bypass summarization. An incomplete nested-call record is kept verbatim regardless of this setting. Set to 'none' to disable path matching only. Currently: ${protectedToolsDisplay(config.protectedPaths)}. Edit via \`/pruner protected-paths\` (interactive) or \`/pruner protected-paths <comma-separated globs>\`. Default protects skill files and per-repo gauntlet files: ${protectedToolsDisplay(DEFAULT_CONFIG.protectedPaths)}`;
}

function chainCompressionEnabledDescription(config: ContextPruneConfig): string {
  const minBatch = config.chainCompression.minBatchChains ?? DEFAULT_CONFIG.chainCompression.minBatchChains;
  return `Range-compress closed chains beyond the rolling window (K=${config.chainCompression.rollingWindow}) once ${minBatch} eligible chains wait (or immediately on idle cleanup / /pruner compact). Drops middle assistant turns + tool results, injects a synthetic summary. Currently ${config.chainCompression.enabled ? "ON" : "OFF"}.`;
}

function chainCompressionRollingWindowDescription(config: ContextPruneConfig): string {
  const minBatch = config.chainCompression.minBatchChains ?? DEFAULT_CONFIG.chainCompression.minBatchChains;
  return `Keep the K most-recently-closed chains raw; older eligible chains wait for the warm batch gate (minBatchChains=${minBatch}) unless compressed by idle cleanup or /pruner compact. Currently ${config.chainCompression.rollingWindow}.`;
}

function minBatchChainsDescription(config: ContextPruneConfig): string {
  const current = config.chainCompression.minBatchChains ?? DEFAULT_CONFIG.chainCompression.minBatchChains;
  return `Warm chain-compression gate: wait until at least this many eligible closed chains accumulate beyond the rolling window before warm compression runs (default ${DEFAULT_CONFIG.chainCompression.minBatchChains}). Idle cleanup and /pruner compact bypass this gate; /pruner now honors it. Currently ${current}.`;
}

function idleCleanupDescription(config: ContextPruneConfig): string {
  return `In agent-message mode, clean up closed chains and superseded reads before the first human prompt after this many idle minutes reaches the model (default ${DEFAULT_CONFIG.chainCompression.idleCleanupMinutes}). No new summaries are generated. Currently ${config.chainCompression.idleCleanupMinutes} minutes.`;
}

const HELP_TEXT = `pruner — automatically summarizes tool-call outputs to keep context lean.

Usage:
  /pruner settings                         Interactive settings overlay
  /pruner on                               Enable context pruning
  /pruner off                              Disable context pruning
  /pruner status                           Show status, model, prune trigger, batching mode, and stats
  /pruner model                            Show the current summarizer model
  /pruner model <id>                       Set summarizer model (e.g. anthropic/claude-haiku-3-5)
  /pruner model <id>:<thinking>            Set summarizer model and thinking together (e.g. openai/gpt-5-mini:low)
  /pruner thinking                         Show the current summarizer thinking level
  /pruner thinking <level>                 Set summarizer thinking: default, off, minimal, low, medium, high, xhigh
  /pruner prune-on                         Show or interactively pick the trigger
  /pruner prune-on on-demand               Only summarize when /pruner now runs
  /pruner prune-on agent-message           Summarize after the agent's final text reply (default; safest for cache stability)
  /pruner batching                         Show or interactively pick the batching granularity
  /pruner batching turn                    One summary per assistant turn (default)
  /pruner batching agent-message           One summary per user→final-agent-message span (merges all turns in a span)
  /pruner stats                            Show cumulative summarizer token/cost stats
  /pruner tree                             Browse pruned tool calls in a foldable tree (Ctrl-O opens selected summary)
  /pruner now                              Flush pending tool calls immediately (shows live footer progress; warm chain compression honors minBatchChains)
  /pruner protected-tools                  Interactively edit the never-pruned tool allowlist
  /pruner protected-tools <names>          Set the allowlist (comma- or space-separated; 'none' clears)
  /pruner protected-paths                  Interactively edit the never-pruned path globs
  /pruner protected-paths <globs>          Set the globs (comma- or space-separated; 'none' clears)
  /pruner min-batch-chars                  Show the current pre-flush trivial-batch threshold
  /pruner min-batch-chars <n>              Set the threshold (non-negative integer; 0 disables)
  /pruner recovery-grace                   Show the current recovery grace window (user-turn-groups)
  /pruner recovery-grace <n>               Set the window (non-negative integer; 0 disables)
  /pruner compact                          Retroactively compress all closed chains (bypasses rollingWindow and minBatchChains; force-compresses every eligible chain)
  /pruner dedup                            Show the current pre-flush content-hash dedup state
  /pruner dedup on|off                     Enable or disable content-hash dedup
  /pruner help                             Show this help

Trivial-batch skip (minBatchChars):
  If the total raw resultText across a batch is below minBatchChars, the
  batch is skipped: no summarizer LLM call is made, no summary message is
  injected, and the prune frontier still advances so the same tool calls are
  not reconsidered next flush. Default is 1000. Set to 0 to disable.
  This runs BEFORE summarization, so it is cheaper than the post-LLM
  skipped-oversized path that also rejects summaries larger than the raw
  input. Both skip notifications are silenced by quietOversizedSkips.

Protected tools:
  Some tools' outputs must stay verbatim across turns — typically planning tools
  like todowrite / todoread that carry state the agent re-reads later. List
  those tool names in 'protectedTools' (settings) or via /pruner protected-tools.
  Protected calls bypass the summarizer/index entirely: their raw
  ToolResultMessage stays in context. Names that don't match any captured
  tool call are silently ignored.

Content-hash dedup (dedupByContentHash):
  When ON (default), each captured tool call is hashed by
  (toolName, normalize(resultText)) using SHA-1 and compared against records
  already in the indexer. If an earlier prune already covered identical
  content, the duplicate is registered as an alias of the original — no
  summarizer LLM call is made, the duplicate's ToolResultMessage gets
  stub-replaced via pruneMessages, and context_tree_query returns the
  original record when asked with the duplicate's id. Normalization is
  conservative: line endings, per-line trailing whitespace, and a final
  trim() only. Internal whitespace and capitalization are preserved.
  V1 dedupes only against records ALREADY in the indexer (from previous
  flushes); intra-flush dedup is deferred to v2 to avoid dangling aliases
  when a canonical batch is skipped as oversized / trivial.

Batching mode:
  - turn (default): each assistant turn that used tools gets its own summary block. Small, granular.
  - agent-message: all assistant turns between two consecutive user messages are merged into one summary.
    Use this when a single user request triggers many back-to-back tool rounds that belong together.

Mode guidance:
  - on-demand: maximum manual control. Best when you want to decide exactly when to trade cache stability for shorter context.
  - agent-message: recommended default. Batches a whole tool-using run, then prunes once after the final text reply so future requests become cacheable again.

Why this matters:
  Frequent edits to earlier context can reduce prompt/prefix cache hits on providers that cache identical prefixes. Batched pruning is usually cheaper and faster than pruning every turn.

Related:
  - Anthropic prompt caching docs: https://docs.claude.com/en/docs/build-with-claude/prompt-caching

Settings are saved under the "contextPrune" key in <agent-dir>/settings.json (where <agent-dir> is $PI_CODING_AGENT_DIR or ~/.pi/agent).`;

// ── Pruner progress widget ────────────────────────────────────────────────────

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 120;

type RowStatus = "pending" | "running" | "done" | "skipped";

interface WidgetRow {
  label: string;
  toolCallCount: number;
  rawChars: number;
  status: RowStatus;
  receivedChars: number;
}

/**
 * Registers a multi-row progress widget above the editor for /pruner now.
 * Returns helpers to update row state and clear the widget when done.
 * Each row shows a spinner, label, tool-call count, and live summary char count.
 */
function startPrunerWidget(
  ctx: ExtensionCommandContext,
  batches: CapturedBatch[],
): {
  updateRow: (index: number, status: RowStatus, chars?: number) => void;
  clearWidget: (updateUI?: boolean) => void;
} {
  const total = batches.length;
  const rows: WidgetRow[] = batches.map((b, i) => ({
    label: `Batch ${i + 1}/${total}`,
    toolCallCount: b.toolCalls.length,
    rawChars: b.toolCalls.reduce((sum, tc) => sum + tc.resultText.length, 0),
    status: "pending",
    receivedChars: 0,
  }));

  // Capture tui reference from the factory so updateRow can call requestRender.
  let requestRender: (() => void) | undefined;
  let animationTimer: ReturnType<typeof setInterval> | undefined;

  const hasRunningRows = () => rows.some((row) => row.status === "running");

  const stopAnimationLoop = () => {
    if (!animationTimer) return;
    clearInterval(animationTimer);
    animationTimer = undefined;
  };

  // The widget only re-renders when Pi is asked to draw again. Drive a tiny
  // timer while any row is running so the spinner advances even before the
  // summarizer streams its first text chunk.
  const ensureAnimationLoop = () => {
    if (animationTimer || !requestRender || !hasRunningRows()) return;
    animationTimer = setInterval(() => {
      if (!hasRunningRows()) {
        stopAnimationLoop();
        return;
      }
      requestRender?.();
    }, SPINNER_INTERVAL_MS);
    animationTimer.unref?.();
  };

  const syncAnimationLoop = () => {
    if (hasRunningRows()) {
      ensureAnimationLoop();
    } else {
      stopAnimationLoop();
    }
    requestRender?.();
  };

  ctx.ui.setWidget(
    PROGRESS_WIDGET_ID,
    (tui, _theme) => {
      requestRender = () => tui.requestRender();
      syncAnimationLoop();
      return {
        invalidate() {},
        render(_width: number): string[] {
          return rows.map((row) => {
            const count = `${row.toolCallCount} tool call${row.toolCallCount === 1 ? "" : "s"}`;
            if (row.status === "running") {
              const frame = SPINNER_FRAMES[Math.floor(Date.now() / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length];
              const chars =
                row.receivedChars > 0
                  ? ` · ${formatCharProgress(row.receivedChars, row.rawChars)}`
                  : "";
              return `${frame} ${row.label} · ${count}${chars}`;
            } else if (row.status === "done") {
              return `✓ ${row.label} · ${count} · ${formatCharProgress(row.receivedChars, row.rawChars)}`;
            } else if (row.status === "skipped") {
              return `⚠ ${row.label} · ${count} · skipped`;
            } else {
              return `○ ${row.label} · ${count} · pending`;
            }
          });
        },
      };
    },
    { placement: "aboveEditor" },
  );

  return {
    updateRow(index: number, status: RowStatus, chars?: number) {
      if (index >= 0 && index < rows.length) {
        rows[index].status = status;
        if (chars !== undefined) rows[index].receivedChars = chars;
        syncAnimationLoop();
      }
    },
    clearWidget(updateUI = true) {
      stopAnimationLoop();
      requestRender = undefined;
      if (updateUI) ctx.ui.setWidget(PROGRESS_WIDGET_ID, undefined);
    },
  };
}

// ── Command registration ────────────────────────────────────────────────────

export function registerCommands(
  pi: ExtensionAPI,
  currentConfig: { value: ContextPruneConfig },
  flushPending: (ctx: ExtensionCommandContext, options?: FlushOptions) => Promise<
    | { ok: true; reason: "flushed" | "skipped-oversized" | "skipped-trivial" | "skipped-deduped"; batchCount: number; toolCallCount: number; rawCharCount: number; summaryCharCount: number; dedupedCount?: number }
    | { ok: false; reason: string; error?: string }
  >,
  capturePendingBatches: (ctx: ExtensionCommandContext) => CapturedBatch[],
  getStats: () => SummarizerStats,
  getLiveReclaim: () => LiveReclaim | undefined,
  indexer: ToolCallIndexer,
  compactChains: (ctx: ExtensionCommandContext) => Promise<{ compressedEntries: ChainCompressionEntry[]; skipped: number }>,
  getDiagnosticCounts?: () => Record<DiagnosticKind, number>,
  getContextMetrics?: (ctx: ExtensionCommandContext) => ContextMetricsSnapshot,
  getRearmed?: () => boolean,
  probeRearm?: (ctx: ExtensionCommandContext) => void,
  save: (config: ContextPruneConfig) => Promise<void> = saveConfig,
): void {
  // Register the /pruner command
  pi.registerCommand("pruner", {
    description: "Context-prune settings and commands",
    getArgumentCompletions(prefix: string) {
      return SUBCOMMANDS.filter((s) => s.value.startsWith(prefix));
    },
    async handler(args: string, ctx: ExtensionCommandContext) {
      // Parse subcommand and remaining args from the raw argument string
      const parts = args.trim().split(/\s+/);
      let subcommand = parts[0] || undefined;
      const subArgs = parts.slice(1); // e.g. ["model", "anthropic/claude-haiku-3-5"] or ["on"])

      // ── Bare /pruner → interactive picker ──
      if (!subcommand) {
        const options = SUBCOMMANDS.map((s) => s.label);
        const choice = await ctx.ui.select("pruner — choose a subcommand", options);
        if (!choice) return;
        // Extract the value (first word) from the label like "settings — interactive settings overlay"
        subcommand = choice.split(/\s+/)[0];
      }

      switch (subcommand) {
        // ── /pruner settings ── interactive overlay ──
        case "settings": {
          const config = currentConfig.value;
          const availableModels = ctx.modelRegistry?.getAvailable() ?? [];

          const items: SettingItem[] = [
            {
              id: "enabled",
              label: "Enabled",
              values: ["true", "false"],
              currentValue: String(config.enabled),
              description: "Enable or disable context pruning",
            },
            {
              id: "showPruneStatusLine",
              label: "Prune status line",
              values: ["true", "false"],
              currentValue: String(config.showPruneStatusLine),
              description: pruneStatusLineDescription(config),
            },
            {
              id: "pruneOn",
              label: "Prune trigger",
              values: PRUNE_ON_MODES.map((m) => m.value),
              currentValue: config.pruneOn,
              description: pruneTriggerDescription(config.pruneOn),
            },
            {
              id: "summarizerModel",
              label: "Summarizer model",
              values: [config.summarizerModel], // show current value as the cycling option
              currentValue: config.summarizerModel,
              description: "Model used for summarizing tool outputs — press Enter to browse models",
              submenu: (currentValue: string, done: (newValue?: string) => void) => {
                const modelItems: SettingItem[] = [
                  {
                    id: "default",
                    label: "default (active model)",
                    values: ["default"],
                    currentValue: currentValue === "default" ? "default" : "",
                    description: "Use the currently active model for summarization",
                  },
                  ...availableModels.map((m) => {
                    const displayId = `${m.provider}/${m.id}`;
                    return {
                      id: displayId,
                      label: displayId,
                      values: [displayId],
                      currentValue: currentValue === displayId ? displayId : "",
                      description: m.name || displayId,
                    };
                  }),
                ];
                return new SettingsList(
                  modelItems,
                  15,
                  getSettingsListTheme(),
                  (_id: string, newValue: string) => done(newValue),
                  () => done(undefined), // onCancel — ESC closes submenu, returns to parent
                  { enableSearch: true },
                );
              },
            },
            {
              id: "summarizerThinking",
              label: "Summarizer thinking",
              values: SUMMARIZER_THINKING_LEVELS.map((level) => level.value),
              currentValue: config.summarizerThinking,
              description: summarizerThinkingDescription(config.summarizerThinking),
            },
            {
              id: "batchingMode",
              label: "Batching mode",
              values: BATCHING_MODES.map((m) => m.value),
              currentValue: config.batchingMode,
              description: batchingModeDescription(config.batchingMode),
            },
            {
              id: "quietOversizedSkips",
              label: "Quiet skip notifications",
              values: ["true", "false"],
              currentValue: String(config.quietOversizedSkips),
              description: quietOversizedSkipsDescription(config),
            },
            {
              id: "minBatchChars",
              label: "Min batch chars",
              values: MIN_BATCH_CHARS_PRESETS.map((p) => p.value),
              currentValue: MIN_BATCH_CHARS_PRESETS.some((p) => p.value === String(config.minBatchChars))
                ? String(config.minBatchChars)
                : MIN_BATCH_CHARS_PRESETS[3].value, // fall back to "2000" if a custom value isn't in the preset cycle
              description: minBatchCharsDescription(config),
            },
            {
              id: "recoveryGraceTurns",
              label: "Recovery grace (user-turn-groups)",
              values: RECOVERY_GRACE_PRESETS.map((p) => p.value),
              currentValue: RECOVERY_GRACE_PRESETS.some((p) => p.value === String(config.recoveryGraceTurns))
                ? String(config.recoveryGraceTurns)
                : RECOVERY_GRACE_PRESETS[2].value,
              description: recoveryGraceDescription(config),
            },
            {
              id: "summarizerIdleTimeoutMs",
              label: "Summarizer idle timeout",
              values: SUMMARIZER_IDLE_TIMEOUT_PRESETS.map((p) => p.value),
              currentValue: SUMMARIZER_IDLE_TIMEOUT_PRESETS.some((p) => p.value === String(config.summarizerIdleTimeoutMs))
                ? String(config.summarizerIdleTimeoutMs)
                : (SUMMARIZER_IDLE_TIMEOUT_PRESETS.find((p) => p.value === String(DEFAULT_CONFIG.summarizerIdleTimeoutMs))?.value ?? SUMMARIZER_IDLE_TIMEOUT_PRESETS[0].value), // fall back to the default preset if a custom value isn't in the cycle
              description: idleTimeoutDescription(config),
            },
            {
              id: "summarizerMaxTimeoutMs",
              label: "Summarizer max timeout",
              values: SUMMARIZER_MAX_TIMEOUT_PRESETS.map((p) => p.value),
              currentValue: SUMMARIZER_MAX_TIMEOUT_PRESETS.some((p) => p.value === String(config.summarizerMaxTimeoutMs))
                ? String(config.summarizerMaxTimeoutMs)
                : (SUMMARIZER_MAX_TIMEOUT_PRESETS.find((p) => p.value === String(DEFAULT_CONFIG.summarizerMaxTimeoutMs))?.value ?? SUMMARIZER_MAX_TIMEOUT_PRESETS[0].value), // fall back to the default preset if a custom value isn't in the cycle
              description: maxTimeoutDescription(config),
            },
            {
              id: "autoBudgetThreshold",
              label: "Auto-flush at context %",
              values: AUTO_BUDGET_PRESETS.map((p) => p.value),
              currentValue: (() => {
                const v = config.autoBudgetThreshold == null ? "0" : String(config.autoBudgetThreshold);
                return AUTO_BUDGET_PRESETS.some((p) => p.value === v) ? v : "0";
              })(),
              description: autoBudgetThresholdDescription(config),
            },
            {
              id: "dedupByContentHash",
              label: "Dedup by content hash",
              values: ["true", "false"],
              currentValue: String(config.dedupByContentHash),
              description: dedupByContentHashDescription(config),
            },
            {
              id: "chainCompressionEnabled",
              label: "Chain compression",
              values: ["true", "false"],
              currentValue: String(config.chainCompression.enabled),
              description: chainCompressionEnabledDescription(config),
            },
            {
              id: "chainCompressionRollingWindow",
              label: "Chain window (K)",
              values: ROLLING_WINDOW_PRESETS.map((p) => p.value),
              // Fall back to the closest preset if the persisted value isn't in the cycle
              // (e.g. user hand-edited settings.json with a non-preset integer).
              currentValue: ROLLING_WINDOW_PRESETS.some((p) => p.value === String(config.chainCompression.rollingWindow))
                ? String(config.chainCompression.rollingWindow)
                : ROLLING_WINDOW_PRESETS[2].value,
              description: chainCompressionRollingWindowDescription(config),
            },
            (() => {
              const raw = config.chainCompression.minBatchChains ?? DEFAULT_CONFIG.chainCompression.minBatchChains;
              const current = Number.isInteger(raw) && raw >= 1
                ? raw
                : DEFAULT_CONFIG.chainCompression.minBatchChains!;
              const currentStr = String(current);
              const presetValues = MIN_BATCH_CHAINS_PRESETS.map((p) => p.value);
              const values = presetValues.includes(currentStr)
                ? presetValues
                : [...presetValues, currentStr];
              return {
                id: "chainCompressionMinBatchChains",
                label: "Warm chain batch",
                values,
                currentValue: currentStr,
                description: minBatchChainsDescription(config),
              };
            })(),
            {
              id: "chainCompressionIdleCleanupMinutes",
              label: "Idle cleanup (minutes)",
              values: ["60", "180", "480", "1440"],
              currentValue: String(config.chainCompression.idleCleanupMinutes),
              description: idleCleanupDescription(config),
            },
            {
              id: "chainCompressionStripThinking",
              label: "Strip final thinking",
              values: ["true", "false"],
              currentValue: String(config.chainCompression.stripFinalAssistantThinking),
              description: `Strip thinking blocks from the kept final text-only assistant message when compressing a chain. Currently ${config.chainCompression.stripFinalAssistantThinking ? "ON" : "OFF"}.`,
            },
            {
              id: "chainCompressionFuseRange",
              label: "Fuse range summary",
              values: ["true", "false"],
              currentValue: String(config.chainCompression.fuseRangeSummary),
              description: `Fuse a compressed chain's per-batch summaries into one cohesive LLM summary (one extra summarizer call per multi-batch span). Off keeps the per-batch concatenation. Currently ${config.chainCompression.fuseRangeSummary ? "ON" : "OFF"}.`,
            },
            {
              id: "purgeErrorsEnabled",
              label: "Argument purge",
              values: ["true", "false"],
              currentValue: String(config.purgeErrors.enabled),
              description: `Shrink long strings in summarized calls when their results are stubbed in the same render, and in errored calls after the error cooldown, keeping argument shape. Currently ${config.purgeErrors.enabled ? "ON" : "OFF"}.`,
            },
            {
              id: "purgeErrorsCooldown",
              label: "Error purge cooldown (turns)",
              values: PURGE_COOLDOWN_PRESETS.map((p) => p.value),
              currentValue: PURGE_COOLDOWN_PRESETS.some((p) => p.value === String(config.purgeErrors.cooldownTurns))
                ? String(config.purgeErrors.cooldownTurns)
                : PURGE_COOLDOWN_PRESETS[1].value,
              description: `Wait this many turns after a tool error before purging its argument body. Currently ${config.purgeErrors.cooldownTurns}.`,
            },
            {
              id: "purgeErrorsMinArgChars",
              label: "Argument purge min arg chars",
              values: PURGE_MIN_ARG_PRESETS.map((p) => p.value),
              currentValue: PURGE_MIN_ARG_PRESETS.some((p) => p.value === String(config.purgeErrors.minArgChars))
                ? String(config.purgeErrors.minArgChars)
                : PURGE_MIN_ARG_PRESETS[1].value,
              description: `Only purge summarized or errored argument bodies at least this many chars. Currently ${config.purgeErrors.minArgChars}.`,
            },
            {
              // Read-only display row. Editing goes through `/pruner protected-tools`
              // because SettingsList.submenu requires a synchronous Component,
              // while editing a free-form list needs `ctx.ui.input()` (async).
              id: "protectedTools",
              label: "Protected tools",
              values: [protectedToolsDisplay(config.protectedTools)],
              currentValue: protectedToolsDisplay(config.protectedTools),
              description: protectedToolsDescription(config),
            },
            {
              id: "protectedPaths",
              label: "Protected paths",
              values: [protectedToolsDisplay(config.protectedPaths)],
              currentValue: protectedToolsDisplay(config.protectedPaths),
              description: protectedPathsDescription(config),
            },
          ];

          let settingsList: SettingsList;
          let closeSettingsOverlay = () => {};

          const onChange = (id: string, newValue: string) => {
            // Read-only row — SettingsList still fires onChange when the user
            // presses Enter on a single-value item. Short-circuit so we don't
            // do a redundant saveConfig / status-widget refresh on no-op presses.
            if (id === "protectedTools" || id === "protectedPaths") return;
            const wasEnabled = currentConfig.value.enabled;
            const newConfig = { ...currentConfig.value };
            if (id === "enabled") {
              newConfig.enabled = newValue === "true";
            } else if (id === "showPruneStatusLine") {
              newConfig.showPruneStatusLine = newValue === "true";
              const statusLineItem = items.find((item) => item.id === "showPruneStatusLine");
              if (statusLineItem) {
                statusLineItem.description = pruneStatusLineDescription(newConfig);
              }
            } else if (id === "pruneOn") {
              newConfig.pruneOn = newValue as ContextPruneConfig["pruneOn"];
              const pruneTriggerItem = items.find((item) => item.id === "pruneOn");
              if (pruneTriggerItem) {
                pruneTriggerItem.description = pruneTriggerDescription(newConfig.pruneOn);
              }
            } else if (id === "summarizerModel") {
              newConfig.summarizerModel = newValue;
            } else if (id === "summarizerThinking") {
              newConfig.summarizerThinking = newValue as ContextPruneConfig["summarizerThinking"];
              const thinkingItem = items.find((item) => item.id === "summarizerThinking");
              if (thinkingItem) {
                thinkingItem.description = summarizerThinkingDescription(newConfig.summarizerThinking);
              }
            } else if (id === "batchingMode") {
              newConfig.batchingMode = newValue as ContextPruneConfig["batchingMode"];
              const batchingItem = items.find((item) => item.id === "batchingMode");
              if (batchingItem) {
                batchingItem.description = batchingModeDescription(newConfig.batchingMode);
              }
            } else if (id === "quietOversizedSkips") {
              newConfig.quietOversizedSkips = newValue === "true";
              const quietItem = items.find((item) => item.id === "quietOversizedSkips");
              if (quietItem) {
                quietItem.description = quietOversizedSkipsDescription(newConfig);
              }
            } else if (id === "minBatchChars") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.minBatchChars = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CONFIG.minBatchChars;
              const mbItem = items.find((item) => item.id === "minBatchChars");
              if (mbItem) {
                mbItem.description = minBatchCharsDescription(newConfig);
              }
            } else if (id === "recoveryGraceTurns") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.recoveryGraceTurns = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CONFIG.recoveryGraceTurns;
              const rgItem = items.find((item) => item.id === "recoveryGraceTurns");
              if (rgItem) {
                rgItem.description = recoveryGraceDescription(newConfig);
              }
            } else if (id === "summarizerIdleTimeoutMs") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.summarizerIdleTimeoutMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CONFIG.summarizerIdleTimeoutMs;
              const it = items.find((item) => item.id === "summarizerIdleTimeoutMs");
              if (it) it.description = idleTimeoutDescription(newConfig);
            } else if (id === "summarizerMaxTimeoutMs") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.summarizerMaxTimeoutMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CONFIG.summarizerMaxTimeoutMs;
              const it = items.find((item) => item.id === "summarizerMaxTimeoutMs");
              if (it) it.description = maxTimeoutDescription(newConfig);
            } else if (id === "autoBudgetThreshold") {
              const parsed = Number.parseFloat(newValue);
              newConfig.autoBudgetThreshold =
                Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : null;
              const abItem = items.find((item) => item.id === "autoBudgetThreshold");
              if (abItem) {
                abItem.description = autoBudgetThresholdDescription(newConfig);
              }
            } else if (id === "dedupByContentHash") {
              newConfig.dedupByContentHash = newValue === "true";
              const dedupItem = items.find((item) => item.id === "dedupByContentHash");
              if (dedupItem) {
                dedupItem.description = dedupByContentHashDescription(newConfig);
              }
            } else if (id === "chainCompressionEnabled") {
              newConfig.chainCompression = { ...newConfig.chainCompression, enabled: newValue === "true" };
              const enabledItem = items.find((item) => item.id === "chainCompressionEnabled");
              if (enabledItem) enabledItem.description = chainCompressionEnabledDescription(newConfig);
            } else if (id === "chainCompressionRollingWindow") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.chainCompression = {
                ...newConfig.chainCompression,
                rollingWindow: Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_CONFIG.chainCompression.rollingWindow,
              };
              const enabledItem = items.find((item) => item.id === "chainCompressionEnabled");
              if (enabledItem) enabledItem.description = chainCompressionEnabledDescription(newConfig);
              const windowItem = items.find((item) => item.id === "chainCompressionRollingWindow");
              if (windowItem) windowItem.description = chainCompressionRollingWindowDescription(newConfig);
            } else if (id === "chainCompressionMinBatchChains") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.chainCompression = {
                ...newConfig.chainCompression,
                minBatchChains: Number.isInteger(parsed) && parsed >= 1
                  ? parsed
                  : DEFAULT_CONFIG.chainCompression.minBatchChains,
              };
              const minBatchItem = items.find((item) => item.id === "chainCompressionMinBatchChains");
              if (minBatchItem) minBatchItem.description = minBatchChainsDescription(newConfig);
              const enabledItem = items.find((item) => item.id === "chainCompressionEnabled");
              if (enabledItem) enabledItem.description = chainCompressionEnabledDescription(newConfig);
              const windowItem = items.find((item) => item.id === "chainCompressionRollingWindow");
              if (windowItem) windowItem.description = chainCompressionRollingWindowDescription(newConfig);
            } else if (id === "chainCompressionIdleCleanupMinutes") {
              newConfig.chainCompression = { ...newConfig.chainCompression, idleCleanupMinutes: Number(newValue) };
              const idleItem = items.find((item) => item.id === "chainCompressionIdleCleanupMinutes");
              if (idleItem) idleItem.description = idleCleanupDescription(newConfig);
            } else if (id === "chainCompressionStripThinking") {
              newConfig.chainCompression = { ...newConfig.chainCompression, stripFinalAssistantThinking: newValue === "true" };
            } else if (id === "chainCompressionFuseRange") {
              newConfig.chainCompression = { ...newConfig.chainCompression, fuseRangeSummary: newValue === "true" };
            } else if (id === "purgeErrorsEnabled") {
              newConfig.purgeErrors = { ...newConfig.purgeErrors, enabled: newValue === "true" };
            } else if (id === "purgeErrorsCooldown") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.purgeErrors = {
                ...newConfig.purgeErrors,
                cooldownTurns: Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_CONFIG.purgeErrors.cooldownTurns,
              };
            } else if (id === "purgeErrorsMinArgChars") {
              const parsed = Number.parseInt(newValue, 10);
              newConfig.purgeErrors = {
                ...newConfig.purgeErrors,
                minArgChars: Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CONFIG.purgeErrors.minArgChars,
              };
            }
            currentConfig.value = newConfig;
            if (!wasEnabled && newConfig.enabled) probeRearm?.(ctx);
            void persistConfig((m, t) => ctx.ui.notify(m, t), newConfig, save);
            setPruneStatusWidget(ctx, newConfig, getLiveReclaim(), getDiagnosticCounts?.());
            settingsList?.invalidate();
          };

          settingsList = new SettingsList(
            items,
            10,
            getSettingsListTheme(),
            onChange,
            () => closeSettingsOverlay(), // onCancel — close the custom overlay
            { enableSearch: false },
          );

          // Use ctx.ui.custom() to show the settings list as an overlay.
          // The factory receives (tui, theme, keybindings, done) and returns a Component.
          // Wire Escape through the SettingsList constructor's onCancel callback instead
          // of mutating private SettingsList fields.
          await ctx.ui.custom(
            (_tui, _theme, _keybindings, done) => {
              closeSettingsOverlay = () => done(undefined);
              return new SettingsOverlay("pruner settings", settingsList);
            },
            {
              overlay: true,
              overlayOptions: { width: 60 },
            },
          );
          break;
        }

        // ── /pruner on ──
        case "on": {
          const wasEnabled = currentConfig.value.enabled;
          currentConfig.value = { ...currentConfig.value, enabled: true };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          // Tool results produced while disabled were never queued; the probe
          // puts them back in front of the next gate check.
          if (!wasEnabled) probeRearm?.(ctx);
          ctx.ui.notify("Context pruning enabled.");
          setPruneStatusWidget(ctx, currentConfig.value, getLiveReclaim(), getDiagnosticCounts?.());
          break;
        }

        // ── /pruner off ──
        case "off": {
          currentConfig.value = { ...currentConfig.value, enabled: false };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify("Context pruning disabled.");
          setPruneStatusWidget(ctx, currentConfig.value, getLiveReclaim(), getDiagnosticCounts?.());
          break;
        }

        // ── /pruner status ──
        case "status": {
          const cfg = currentConfig.value;
          const mode = PRUNE_ON_MODES.find((m) => m.value === cfg.pruneOn)?.label ?? cfg.pruneOn;
          const s = getStats();
          const statsLine = s.callCount > 0
            ? `\n  --- summarizer ---\n  calls:       ${s.callCount}\n  input:       ${formatTokens(s.totalInputTokens)} tokens\n  output:      ${formatTokens(s.totalOutputTokens)} tokens\n  cost:        ${formatCost(s.totalCost)}`
            : "\n  (no summarizer calls yet)";
          const fmtTimeout = (ms: number) => (ms === 0 ? "disabled" : `${Math.round(ms / 1000)}s`);
          const m = getContextMetrics?.(ctx);
          const contextLine = m
            ? `\n  --- context ---\n  thinking:     ${formatTokens(m.openCycleThinkingTokens)} tokens (open segment)\n  chain share:  ${m.largestChainSharePct}%\n  frontier gap: ${formatTokens(m.frontierGapTokens)} tokens${getRearmed?.() ? "\n  rearmed:      yes" : ""}`
            : "";
          ctx.ui.notify(
            `pruner status:\n  enabled:  ${cfg.enabled}\n  model:    ${cfg.summarizerModel}\n  thinking: ${summarizerThinkingLabel(cfg.summarizerThinking)} (${cfg.summarizerThinking})\n  idle to:  ${fmtTimeout(cfg.summarizerIdleTimeoutMs)}\n  max to:   ${fmtTimeout(cfg.summarizerMaxTimeoutMs)}\n  trigger:  ${mode}\n  batching: ${batchingModeLabel(cfg.batchingMode)} (${cfg.batchingMode})\n  dedup:    ${cfg.dedupByContentHash ? "on" : "off"}\n  status:   ${cfg.showPruneStatusLine ? "on" : "off"}${statsLine}${contextLine}`,
          );
          break;
        }

        // ── /pruner tree ── foldable tree browser ──
        case "tree": {
          const roots = buildPruneTree(ctx, indexer);
          if (roots.length === 0) {
            ctx.ui.notify("No pruned tool calls found in this session.", "info");
            break;
          }

          await ctx.ui.custom(
            (_tui, theme, _keybindings, done) => {
              const browser = new TreeBrowser(roots, theme, () => done(undefined));
              return browser;
            },
            {
              overlay: true,
              overlayOptions: { width: "80%", maxHeight: "70%", anchor: "center" },
            },
          );
          break;
        }

        // ── /pruner stats ──
        case "stats": {
          const s = getStats();
          if (s.callCount === 0 && s.chainsCompressed === 0) {
            ctx.ui.notify("pruner stats: no summarizer calls yet.");
          } else {
            const chainsLine = s.chainsCompressed > 0 ? `\n  chains:      ${s.chainsCompressed} compressed` : "";
            ctx.ui.notify(
              `pruner stats:\n  calls:       ${s.callCount}\n  input:       ${formatTokens(s.totalInputTokens)} tokens\n  output:      ${formatTokens(s.totalOutputTokens)} tokens\n  cost:        ${formatCost(s.totalCost)}${chainsLine}`,
            );
          }
          break;
        }

        // ── /pruner model [value] ──
        case "model": {
          const modelArg = subArgs[0];
          if (!modelArg) {
            ctx.ui.notify(
              `Current summarizer model: ${currentConfig.value.summarizerModel}\nCurrent summarizer thinking: ${summarizerThinkingLabel(currentConfig.value.summarizerThinking)} (${currentConfig.value.summarizerThinking})`,
            );
          } else {
            const parsed = parseModelAndThinkingArg(modelArg);
            if (parsed.error) {
              ctx.ui.notify(parsed.error, "warning");
              return;
            }
            currentConfig.value = {
              ...currentConfig.value,
              summarizerModel: parsed.model,
              summarizerThinking: parsed.thinking ?? currentConfig.value.summarizerThinking,
            };
            void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
            const thinkingText = parsed.thinking ? ` with thinking ${parsed.thinking}` : "";
            ctx.ui.notify(`Summarizer model set to: ${parsed.model}${thinkingText}`);
          }
          break;
        }

        // ── /pruner thinking [value] ──
        case "thinking": {
          const thinkingArg = subArgs[0];
          if (!thinkingArg) {
            ctx.ui.notify(
              `Current summarizer thinking: ${summarizerThinkingLabel(currentConfig.value.summarizerThinking)} (${currentConfig.value.summarizerThinking})`,
            );
            return;
          }
          if (SUMMARIZER_THINKING_LEVELS.some((level) => level.value === thinkingArg)) {
            currentConfig.value = {
              ...currentConfig.value,
              summarizerThinking: thinkingArg as ContextPruneConfig["summarizerThinking"],
            };
          } else {
            ctx.ui.notify(
              `Invalid summarizer thinking level: ${thinkingArg}. Use one of: ${SUMMARIZER_THINKING_LEVELS.map((level) => level.value).join(", ")}.`,
              "warning",
            );
            return;
          }
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(`Summarizer thinking set to: ${currentConfig.value.summarizerThinking}`);
          break;
        }

        // ── /pruner prune-on [value] ──
        case "prune-on": {
          const modeArg = subArgs[0];
          if (!modeArg) {
            const options = PRUNE_ON_MODES.map((m) => `${m.value} — ${m.label}`);
            const choice = await ctx.ui.select("pruner — choose when to trigger summarization", options);
            if (!choice) return;
            // Extract the value (first word) from "agent-message — On agent message"
            const chosenValue = choice.split(/\s+/)[0] as ContextPruneConfig["pruneOn"];
            currentConfig.value = { ...currentConfig.value, pruneOn: chosenValue };
          } else {
            const pruneOn = toPruneOn(modeArg);
            if (!pruneOn) {
              ctx.ui.notify(
                `Invalid prune-on mode: ${modeArg}. Use one of: ${PRUNE_ON_MODES.map((m) => m.value).join(", ")}.`,
                "warning",
              );
              return;
            }
            currentConfig.value = { ...currentConfig.value, pruneOn };
          }
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          setPruneStatusWidget(ctx, currentConfig.value, getLiveReclaim(), getDiagnosticCounts?.());
          break;
        }

        // ── /pruner batching [value] ──
        case "batching": {
          const batchArg = subArgs[0];
          if (!batchArg) {
            const options = BATCHING_MODES.map((m) => `${m.value} — ${m.label}`);
            const choice = await ctx.ui.select("pruner — choose batching granularity", options);
            if (!choice) return;
            const chosenValue = choice.split(/\s+/)[0] as ContextPruneConfig["batchingMode"];
            currentConfig.value = { ...currentConfig.value, batchingMode: chosenValue };
          } else {
            if (!BATCHING_MODES.some((m) => m.value === batchArg)) {
              ctx.ui.notify(
                `Invalid batching mode: ${batchArg}. Use one of: ${BATCHING_MODES.map((m) => m.value).join(", ")}.`,
                "warning",
              );
              return;
            }
            currentConfig.value = { ...currentConfig.value, batchingMode: batchArg as ContextPruneConfig["batchingMode"] };
          }
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(`Batching mode set to: ${batchingModeLabel(currentConfig.value.batchingMode)}`);
          break;
        }

        // ── /pruner compact ──
        // Runs regardless of chainCompression.enabled — that flag gates automatic compression;
        // the user invoking /pruner compact is explicit intent.
        case "compact": {
          try {
            const { compressedEntries, skipped } = await compactChains(ctx);
            if (compressedEntries.length === 0) {
              ctx.ui.notify(
                skipped > 0
                  ? `pruner: no chains eligible for compaction (${skipped} skipped — no per-batch summary available)`
                  : "pruner: no chains eligible for compaction",
                "info",
              );
              break;
            }
            // Coarse estimate: uses original (unstubbed) toolResult sizes which overstates
            // tool-result savings; but assistant-message savings (thinking + toolCall args + text)
            // are not counted at all, so the two errors partly cancel. Treat as a rough proxy.
            const droppedChars = compressedEntries.reduce((total, entry) => {
              const records = indexer.lookupToolCalls(entry.droppedOccurrenceKeys ?? entry.droppedToolCallIds);
              return total + records.reduce((s, r) => s + r.resultText.length, 0);
            }, 0);
            const reclaimedTokens = Math.ceil(droppedChars / 4);
            const ids = compressedEntries.map((e) => e.blockId).join(", ");
            ctx.ui.notify(
              `pruner: compacted ${compressedEntries.length} chain${compressedEntries.length === 1 ? "" : "s"} (${ids}), reclaimed ~${reclaimedTokens} tokens`,
              "info",
            );
          } catch (err) {
            ctx.ui.notify(`pruner: compact failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
          }
          break;
        }

        // ── /pruner now ──
        case "now": {
          if (!currentConfig.value.enabled) {
            ctx.ui.notify("Context pruning is disabled. Run /pruner on first.", "warning");
            return;
          }

          // Capture the pending queue first so we can pre-build the widget rows.
          const batches = capturePendingBatches(ctx);
          if (batches.length === 0) {
            ctx.ui.notify("pruner: nothing pending — no batches to summarize", "info");
            // Still invoke flushPending so its finally-emitted flush-metrics entry
            // records this attempt (outcome "empty") — the incident's exact
            // undiagnosable "nothing pending" report is precisely what this log
            // exists to make diagnosable on recurrence.
            await flushPending(ctx, { previewedBatches: batches, trigger: "manual" });
            break;
          }

          // Open the progress widget above the editor — one row per batch.
          const { updateRow, clearWidget } = startPrunerWidget(ctx, batches);

          const result = await flushPending(ctx, {
            previewedBatches: batches,
            onProgress: (index, _total, _batch, stage) => {
              if (stage === "start") {
                updateRow(index, "running", 0);
              } else if (stage === "done") {
                updateRow(index, "done");
              } else {
                updateRow(index, "skipped");
              }
            },
            onBatchTextProgress: (index, _total, _batch, receivedChars) => {
              updateRow(index, "running", receivedChars);
            },
          });

          // Only shutdown aborts a manual flush; stop the timer without touching its stale UI.
          const aborted = !result.ok && result.reason === "aborted";
          clearWidget(!aborted);
          if (aborted) break;
          setPruneStatusWidget(ctx, currentConfig.value, getLiveReclaim(), getDiagnosticCounts?.());

          if (!result.ok) {
            const suffix = "error" in result && result.error ? ` (${result.error})` : "";
            ctx.ui.notify(`pruner: nothing flushed — ${result.reason}${suffix}`, result.reason === "empty" ? "info" : "warning");
            break;
          }

          if (result.reason === "skipped-oversized") {
            ctx.ui.notify(
              `pruner: skipped pruning ${result.toolCallCount} tool call${result.toolCallCount === 1 ? "" : "s"} — summary was ${result.summaryCharCount} chars vs ${result.rawCharCount} raw chars; frontier advanced past this range`,
              "warning"
            );
            break;
          }

          if (result.reason === "skipped-trivial") {
            ctx.ui.notify(
              `pruner: skipped ${result.toolCallCount} trivial tool call${result.toolCallCount === 1 ? "" : "s"} — only ${result.rawCharCount} raw chars below minBatchChars=${currentConfig.value.minBatchChars}; no LLM call made; frontier advanced past this range`,
              "info"
            );
            break;
          }

          if (result.reason === "skipped-deduped") {
            const n = result.dedupedCount ?? result.toolCallCount;
            ctx.ui.notify(
              `pruner: deduplicated ${n} tool call${n === 1 ? "" : "s"} (${result.rawCharCount} raw chars) against earlier prunes; no LLM call made; frontier advanced past this range`,
              "info"
            );
            break;
          }

          ctx.ui.notify(
            `pruner: pruned ${result.toolCallCount} tool call${result.toolCallCount === 1 ? "" : "s"} from ${result.batchCount} batch${result.batchCount === 1 ? "" : "es"} — summary ${result.summaryCharCount} chars vs ${result.rawCharCount} raw chars`,
            "info"
          );
          break;
        }

        // ── /pruner protected-tools [list] ──
        // Bare form opens ctx.ui.input() so the user can edit the list
        // interactively (pre-filled with the current value).  Argument form
        // accepts a comma- and/or whitespace-separated list, or the sentinels
        // `none` / `clear` to empty the list.
        case "protected-tools": {
          const raw = subArgs.join(" ").trim();
          let nextList: string[] | undefined;

          if (!raw) {
            const currentDisplay =
              currentConfig.value.protectedTools.length === 0
                ? ""
                : currentConfig.value.protectedTools.join(", ");
            const entered = await ctx.ui.input(
              "Protected tools (comma-separated tool names; empty or 'none' to clear)",
              currentDisplay,
            );
            if (entered === undefined) return; // user cancelled
            const trimmed = entered.trim();
            if (trimmed === "" || trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "clear") {
              nextList = [];
            } else {
              nextList = trimmed.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
            }
          } else if (raw.toLowerCase() === "none" || raw.toLowerCase() === "clear") {
            nextList = [];
          } else {
            nextList = raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
          }

          currentConfig.value = { ...currentConfig.value, protectedTools: nextList };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(`Protected tools: ${protectedToolsDisplay(nextList)}`);
          break;
        }

        // ── /pruner protected-paths [list] ──
        case "protected-paths": {
          const raw = subArgs.join(" ").trim();
          let nextList: string[] | undefined;

          if (!raw) {
            const currentDisplay =
              currentConfig.value.protectedPaths.length === 0
                ? ""
                : currentConfig.value.protectedPaths.join(", ");
            const entered = await ctx.ui.input(
              "Protected paths (comma-separated globs; empty or 'none' to clear)",
              currentDisplay,
            );
            if (entered === undefined) return; // user cancelled
            const trimmed = entered.trim();
            if (trimmed === "" || trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "clear") {
              nextList = [];
            } else {
              nextList = trimmed.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
            }
          } else if (raw.toLowerCase() === "none" || raw.toLowerCase() === "clear") {
            nextList = [];
          } else {
            nextList = raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
          }

          currentConfig.value = { ...currentConfig.value, protectedPaths: nextList };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(`Protected paths: ${protectedToolsDisplay(nextList)}`);
          break;
        }

        // ── /pruner min-batch-chars [value] ──
        // Bare form shows the current value. Numeric form sets it directly
        // (any non-negative integer accepted; not restricted to the preset
        // cycle exposed in the SettingsList). `0` disables the pre-flush
        // guard.
        case "min-batch-chars": {
          const arg = subArgs[0];
          if (!arg) {
            const cur = currentConfig.value.minBatchChars;
            const state = cur === 0 ? "disabled" : `${cur} chars`;
            ctx.ui.notify(`Current minBatchChars: ${state}.`);
            break;
          }
          const parsed = Number.parseInt(arg, 10);
          if (!Number.isFinite(parsed) || parsed < 0) {
            ctx.ui.notify(`Invalid minBatchChars: "${arg}". Expected a non-negative integer (0 disables).`, "warning");
            break;
          }
          currentConfig.value = { ...currentConfig.value, minBatchChars: parsed };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(
            parsed === 0
              ? "minBatchChars set to 0 — pre-flush trivial-batch skipping disabled."
              : `minBatchChars set to ${parsed}.`,
          );
          break;
        }

        case "recovery-grace": {
          const arg = subArgs[0];
          if (!arg) {
            const cur = currentConfig.value.recoveryGraceTurns;
            const state = cur === 0 ? "disabled" : `${cur} user-turn-group(s)`;
            ctx.ui.notify(`Current recovery grace: ${state}.`);
            break;
          }
          const parsed = Number.parseInt(arg, 10);
          if (!Number.isFinite(parsed) || parsed < 0) {
            ctx.ui.notify(`Invalid recovery-grace: "${arg}". Expected a non-negative integer (0 disables).`, "warning");
            break;
          }
          currentConfig.value = { ...currentConfig.value, recoveryGraceTurns: parsed };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(
            parsed === 0
              ? "recovery-grace set to 0 - normal pruning rules apply to direct and scripted lookups."
              : `recovery-grace set to ${parsed} user-turn-group(s).`,
          );
          break;
        }

        // ── /pruner dedup [on|off|status] ──
        // Bare form shows current state; `on`/`off` flip and persist;
        // `status` is an explicit synonym for bare.
        case "dedup": {
          const arg = (subArgs[0] ?? "").toLowerCase();
          if (!arg || arg === "status") {
            const state = currentConfig.value.dedupByContentHash ? "ON" : "OFF";
            ctx.ui.notify(`Content-hash dedup is ${state}. ${dedupByContentHashDescription(currentConfig.value)}`);
            break;
          }
          if (arg !== "on" && arg !== "off" && arg !== "true" && arg !== "false") {
            ctx.ui.notify(`Invalid dedup value: "${arg}". Expected on, off, status, true, or false.`, "warning");
            break;
          }
          const next = arg === "on" || arg === "true";
          currentConfig.value = { ...currentConfig.value, dedupByContentHash: next };
          void persistConfig((m, t) => ctx.ui.notify(m, t), currentConfig.value, save);
          ctx.ui.notify(`Content-hash dedup turned ${next ? "ON" : "OFF"}.`);
          break;
        }

        // ── /pruner help ──
        case "help":
          ctx.ui.notify(HELP_TEXT);
          break;

        // ── Unknown subcommand ──
        default:
          ctx.ui.notify(
            `Unknown subcommand: "${subcommand}". Run /pruner help for usage.`,
          );
      }
    },
  });

  // Register custom renderer for context-prune-summary messages
  pi.registerMessageRenderer("context-prune-summary", (message, { expanded }, theme) => {
    const details = message.details as {
      toolCallRefs?: { shortId: string; toolCallId: string }[];
      toolCallIds?: string[];
      turnIndex: number;
      toolNames: string[];
    };
    const turnIndex = details?.turnIndex ?? "?";
    const toolCount = normalizeSummaryToolCallRefs(details).length;
    const header = theme.fg("accent", `[pruner] Turn ${turnIndex} summary (${toolCount} tool${toolCount === 1 ? "" : "s"})`);
    if (expanded) {
      return new Text(header + "\n" + message.content, 0, 0);
    }
    return new Text(header, 0, 0);
  });
}