import {
  type ContextPruneConfig,
  type SummarizerStats,
  type LiveReclaim,
  type DiagnosticKind,
  type ContextMetricsSnapshot,
  STATUS_WIDGET_ID,
  SUMMARIZER_THINKING_LEVELS,
  AUTO_BUDGET_PRESETS,
  DEFAULT_CONFIG,
} from "./types.js";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SETTINGS_KEY, saveConfig, persistConfig } from "./config.js";
import { MAX_BUDGET_WINDOW, MIN_BUDGET_FRONTIER_GAP } from "./budget.js";
import { formatTokens, formatCost, formatCompactCount } from "./stats.js";
import { Container, Text, SettingsList, type SettingItem } from "@earendil-works/pi-tui";
import { DynamicBorder, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { normalizeSummaryToolCallRefs } from "./summary-refs.js";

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
  { value: "status",  label: "status    — show status, model, thinking, and context metrics" },
  { value: "model",   label: "model     — show or set the summarizer model" },
  { value: "stats",   label: "stats     — show cumulative summarizer token/cost stats" },
  { value: "help",    label: "help      — show this help" },
] as const;

// ── Help text ───────────────────────────────────────────────────────────────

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

function pruneStatusLineDescription(config: ContextPruneConfig): string {
  const base = config.showPruneStatusLine ? "ON" : "OFF";
  if (config.showPruneStatusLine) {
    return `Show the prune footer status line and queued turn notifications. Currently ${base}.`;
  }
  return `Hide the prune footer status line and queued turn notifications. Currently ${base}.`;
}

function autoBudgetThresholdDescription(config: ContextPruneConfig): string {
  const cap = `${MAX_BUDGET_WINDOW / 1000}k`;
  const floor = `at least ${MIN_BUDGET_FRONTIER_GAP.toLocaleString("en-US")} estimated tokens of tool output are pending. Pending output counts visible text and 1,600 tokens per image, not tool-result metadata.`;
  if (config.autoBudgetThreshold == null) {
    return `Token-budget auto-flush: force a prune when context usage reaches this share of the window (or ${cap} tokens, whichever comes first) and ${floor} Currently off. Pick a percentage to enable.`;
  }
  const pct = Math.round(config.autoBudgetThreshold * 100);
  return `Token-budget auto-flush: force a prune when context usage reaches ${pct}% of the window or ${cap} tokens, whichever comes first, and ${floor} The ${cap} ceiling keeps this reachable on huge-window models. Set to Off to disable.`;
}

function protectedToolsDisplay(list: string[]): string {
  return list.length === 0 ? "(none)" : list.join(", ");
}

function protectedToolsDescription(config: ContextPruneConfig): string {
  return `Read-only here: edit \`protectedTools\` under \`${SETTINGS_KEY}\` in settings.json. Tool names whose outputs are NEVER pruned (kept verbatim in context). Currently: ${protectedToolsDisplay(config.protectedTools)}. Common candidates: todowrite, todoread.`;
}

function protectedPathsDescription(config: ContextPruneConfig): string {
  return `Read-only here: edit \`protectedPaths\` under \`${SETTINGS_KEY}\` in settings.json. Glob patterns match a tool call's \`args.path\` and reads recorded in a result's \`nestedCalls\`, including reads made inside codemode scripts. Matching outputs bypass summarization. An incomplete nested-call record is kept verbatim regardless of this setting. Set to [] to disable path matching only. Currently: ${protectedToolsDisplay(config.protectedPaths)}. Default protects skill files and per-repo gauntlet files: ${protectedToolsDisplay(DEFAULT_CONFIG.protectedPaths)}`;
}

const HELP_TEXT = `pruner — automatically summarizes tool-call outputs to keep context lean.

Usage:
  /pruner                                  Pick a subcommand interactively
  /pruner settings                         Interactive settings overlay
  /pruner on                               Enable context pruning
  /pruner off                              Disable context pruning
  /pruner status                           Show status, model, thinking, stats, and context metrics
  /pruner model                            Show the current summarizer model and thinking level
  /pruner model <id>                       Set summarizer model (e.g. anthropic/claude-haiku-3-5)
  /pruner model <id>:<thinking>            Set summarizer model and thinking together (e.g. openai/gpt-5-mini:low)
  /pruner stats                            Show cumulative summarizer token/cost stats
  /pruner help                             Show this help

While enabled, pruning is automatic: all tool work between two user messages is
summarized together after the agent's final text reply. It also runs mid-task
when context usage crosses the configured budget.

Settings are saved under the "${SETTINGS_KEY}" key in <agent-dir>/settings.json (where <agent-dir> is $PI_CODING_AGENT_DIR or ~/.pi/agent).
Edit protectedTools, protectedPaths, frontierGapThresholdTokens, budgetTurnDelta, and maxImagesPerRequest there directly.`;

// ── Command registration ────────────────────────────────────────────────────

export function registerCommands(
  pi: ExtensionAPI,
  currentConfig: { value: ContextPruneConfig },
  getStats: () => SummarizerStats,
  getLiveReclaim: () => LiveReclaim | undefined,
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
              // Read-only display row: SettingsList.submenu requires a synchronous
              // Component, while a free-form list needs `ctx.ui.input()` (async).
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
            } else if (id === "summarizerModel") {
              newConfig.summarizerModel = newValue;
            } else if (id === "summarizerThinking") {
              newConfig.summarizerThinking = newValue as ContextPruneConfig["summarizerThinking"];
              const thinkingItem = items.find((item) => item.id === "summarizerThinking");
              if (thinkingItem) {
                thinkingItem.description = summarizerThinkingDescription(newConfig.summarizerThinking);
              }
            } else if (id === "autoBudgetThreshold") {
              const parsed = Number.parseFloat(newValue);
              newConfig.autoBudgetThreshold =
                Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : null;
              const abItem = items.find((item) => item.id === "autoBudgetThreshold");
              if (abItem) {
                abItem.description = autoBudgetThresholdDescription(newConfig);
              }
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
          const s = getStats();
          const statsLine = s.callCount > 0
            ? `\n  --- summarizer ---\n  calls:       ${s.callCount}\n  input:       ${formatTokens(s.totalInputTokens)} tokens\n  output:      ${formatTokens(s.totalOutputTokens)} tokens\n  cost:        ${formatCost(s.totalCost)}`
            : "\n  (no summarizer calls yet)";
          const m = getContextMetrics?.(ctx);
          const contextLine = m
            ? `\n  --- context ---\n  thinking:     ${formatTokens(m.openCycleThinkingTokens)} tokens (open segment)\n  chain share:  ${m.largestChainSharePct}%\n  frontier gap: ${formatTokens(m.frontierGapTokens)} tokens${getRearmed?.() ? "\n  rearmed:      yes" : ""}`
            : "";
          ctx.ui.notify(
            `pruner status:\n  enabled:  ${cfg.enabled}\n  model:    ${cfg.summarizerModel}\n  thinking: ${summarizerThinkingLabel(cfg.summarizerThinking)} (${cfg.summarizerThinking})\n  status:   ${cfg.showPruneStatusLine ? "on" : "off"}${statsLine}${contextLine}`,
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