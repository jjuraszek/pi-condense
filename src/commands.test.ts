import { describe, it, expect, mock } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Command handlers persist through src/config.ts, which resolves the settings
// path lazily from PI_CODING_AGENT_DIR; point it at a scratch dir so no test
// ever touches the developer's real settings.json.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-condense-commands-test-"));

import { pruneStatusText, setPruneStatusWidget, registerCommands } from "./commands.js";
import { settingsPath, loadConfig } from "./config.js";
import type { ContextPruneConfig, ContextMetricsSnapshot, SummarizerStats } from "./types.js";
import { DEFAULT_CONFIG } from "./types.js";
import { Container, SettingsList } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";

const cfg = (enabled: boolean): ContextPruneConfig => ({ enabled } as ContextPruneConfig);
const cfgVisible = (enabled: boolean): ContextPruneConfig =>
  ({ enabled, showPruneStatusLine: true } as ContextPruneConfig);

function captureStatus(
  config: ContextPruneConfig,
  value?: Parameters<typeof setPruneStatusWidget>[2],
  diagnostics?: Parameters<typeof setPruneStatusWidget>[3],
): string | undefined {
  let captured: string | undefined;
  setPruneStatusWidget({ ui: { setStatus: (_id, text) => { captured = text; } } }, config, value, diagnostics);
  return captured;
}

// ── /pruner command handler harness (registerCommands) ──────────────────────
// Drives the real switch-statement handler registered by registerCommands,
// with all injected collaborators stubbed. This is the seam for exercising
// /pruner subcommands without booting the full index.ts extension.
function setupPrunerCommand(overrides: {
  capturePendingBatches?: () => any[];
  flushPending?: (ctx: any, options?: any) => Promise<any>;
  getRearmed?: () => boolean;
  getContextMetrics?: (ctx: any) => ContextMetricsSnapshot;
  save?: (config: ContextPruneConfig) => Promise<void>;
} = {}) {
  let handler: (args: string, ctx: any) => Promise<void>;
  let complete: (prefix: string) => { value: string }[];
  const notifications: { message: string; type?: string }[] = [];
  const flushCalls: any[] = [];
  let overlay: Container & { handleInput(data: string): void };

  const flushPending =
    overrides.flushPending ??
    (async (_ctx: any, options?: any) => {
      flushCalls.push(options);
      return { ok: false, reason: "empty" };
    });

  const pi: any = {
    registerCommand(_name: string, spec: { handler: typeof handler; getArgumentCompletions: typeof complete }) {
      handler = spec.handler;
      complete = spec.getArgumentCompletions;
    },
    registerMessageRenderer() {},
  };

  const currentConfig = { value: { ...DEFAULT_CONFIG, enabled: true } };

  registerCommands(
    pi,
    currentConfig,
    flushPending,
    overrides.capturePendingBatches ?? (() => []),
    () => ({ callCount: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCost: 0 } as SummarizerStats),
    () => undefined,
    {} as any,
    async () => ({ compressedEntries: [], skipped: 0 }),
    undefined,
    overrides.getContextMetrics,
    overrides.getRearmed,
    undefined,
    overrides.save,
  );

  const ctx: any = {
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setStatus() {},
      async custom(factory: (...args: any[]) => typeof overlay) {
        overlay = factory(undefined, undefined, undefined, () => {});
      },
    },
  };

  return {
    run: (args: string) => handler(args, ctx),
    completions: () => complete("").map((item) => item.value),
    notifications,
    flushCalls,
    currentConfig,
    get overlay() { return overlay; },
  };
}

const RETAINED_SUBCOMMANDS = ["help", "model", "off", "on", "settings", "stats", "status"];
const MANUAL_SUBCOMMANDS = ["now", "compact", "tree", "prune-on"];
const KNOB_SUBCOMMANDS = ["min-batch-chars", "recovery-grace", "dedup"];
const FILE_ONLY_SUBCOMMANDS = ["batching", "thinking", "protected-tools", "protected-paths"];
const RETIRED_SUBCOMMANDS = [...MANUAL_SUBCOMMANDS, ...KNOB_SUBCOMMANDS, ...FILE_ONLY_SUBCOMMANDS];
const RETAINED_SETTINGS = [
  "enabled", "showPruneStatusLine", "summarizerModel", "summarizerThinking", "protectedTools", "protectedPaths",
  "frontierGapThresholdTokens", "autoBudgetThreshold", "budgetTurnDelta", "maxImagesPerRequest",
];
const RETIRED_SETTINGS = [
  "pruneOn", "batchingMode", "quietOversizedSkips", "minBatchChars", "dedupByContentHash", "recoveryGraceTurns",
  "spillThreshold", "spillPreviewBytes", "summarizerIdleTimeoutMs", "summarizerMaxTimeoutMs", "purgeErrors",
  "chainCompression",
];
const USER_DOCS = ["README.md", "doc/configuration.md"];
const readDoc = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf-8");

async function openSettings(save: (config: ContextPruneConfig) => Promise<void> = async () => {}) {
  initTheme("dark");
  const harness = setupPrunerCommand({ save });
  await harness.run("settings");
  const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;
  const ids = (list as unknown as { items: { id: string }[] }).items.map((item) => item.id);
  return { harness, list, ids };
}

describe("automatic-only /pruner", () => {
  it.each(MANUAL_SUBCOMMANDS)("rejects /pruner %s as unknown", async (subcommand) => {
    const harness = setupPrunerCommand();
    await harness.run(subcommand);
    expect(harness.notifications.at(-1)?.message).toContain(`Unknown subcommand: "${subcommand}"`);
  });

  it("ships no tree browser", () => {
    expect(existsSync(join(import.meta.dir, "tree-browser.ts"))).toBe(false);
  });
});

describe("internal tuning knobs", () => {
  it.each(KNOB_SUBCOMMANDS)("have no /pruner %s subcommand", async (subcommand) => {
    const harness = setupPrunerCommand();
    await harness.run(subcommand);
    expect(harness.notifications.at(-1)?.message).toContain(`Unknown subcommand: "${subcommand}"`);
  });

  it("have no settings overlay row", async () => {
    const { ids } = await openSettings();
    expect(ids.filter((id) => !RETAINED_SETTINGS.includes(id))).toEqual([]);
  });
});

describe("retained /pruner surface", () => {
  it("completes and explains only the retained subcommands", async () => {
    const harness = setupPrunerCommand();
    expect(harness.completions().sort()).toEqual(RETAINED_SUBCOMMANDS);
    await harness.run("help");
    const help = harness.notifications.at(-1)?.message ?? "";
    for (const subcommand of RETAINED_SUBCOMMANDS) expect(help).toContain(`/pruner ${subcommand}`);
    for (const subcommand of RETIRED_SUBCOMMANDS) expect(help).not.toContain(`/pruner ${subcommand}`);
  });

  it("shows the five editable controls and the two protection rows", async () => {
    const { ids } = await openSettings();
    expect(ids.sort()).toEqual([
      "autoBudgetThreshold", "enabled", "protectedPaths", "protectedTools",
      "showPruneStatusLine", "summarizerModel", "summarizerThinking",
    ]);
  });

  it.each(["protectedTools", "protectedPaths"])("points %s at the condense block and never saves it", async (id) => {
    const saved: ContextPruneConfig[] = [];
    const { harness, list } = await openSettings(async (config) => { saved.push(config); });
    list.selectItem(id);
    harness.overlay.handleInput(" ");
    const rendered = harness.overlay.render(400).join("\n");
    expect(rendered).toMatch(/condense.*settings\.json/);
    expect(rendered).not.toContain("/pruner protected-");
    expect(saved).toEqual([]);
  });
});

describe("namespace documentation", () => {
  it.each(USER_DOCS)("%s names condense and the deprecated contextPrune fallback", (path) => {
    const doc = readDoc(path);
    expect(doc).toContain('"condense"');
    expect(doc).toMatch(/contextPrune.*(deprecated|read-only)|(deprecated|read-only).*contextPrune/i);
  });
});

describe("retained surface documentation", () => {
  it.each(USER_DOCS)("%s names no retired command or setting", (path) => {
    const doc = readDoc(path);
    const retired = [...RETIRED_SUBCOMMANDS.map((subcommand) => `/pruner ${subcommand}`), ...RETIRED_SETTINGS];
    expect(retired.filter((name) => doc.includes(name))).toEqual([]);
  });

  it("doc/configuration.md covers every retained command and setting", () => {
    const doc = readDoc("doc/configuration.md");
    const retained = [...RETAINED_SUBCOMMANDS.map((subcommand) => `/pruner ${subcommand}`), ...RETAINED_SETTINGS];
    expect(retained.filter((name) => !doc.includes(name))).toEqual([]);
  });
});

describe("/pruner settings descriptions", () => {
  initTheme("dark");

  it.each([
    ["purgeErrorsEnabled", "Argument purge", "Shrink long strings in summarized calls when their results are stubbed in the same render, and in errored calls after the error cooldown, keeping argument shape."],
    ["purgeErrorsCooldown", "Error purge cooldown (turns)", "Wait this many turns after a tool error before purging its argument body."],
    ["purgeErrorsMinArgChars", "Argument purge min arg chars", "Only purge summarized or errored argument bodies at least this many chars."],
    ["protectedPaths", "Protected paths", "reads made inside codemode scripts"],
    ["chainCompressionIdleCleanupMinutes", "Idle cleanup (minutes)", "first human prompt after this many idle minutes"],
  ])("describes %s through the settings overlay", async (id, label, description) => {
    const harness = setupPrunerCommand({ save: async () => {} });
    await harness.run("settings");
    const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;
    list.selectItem(id);

    const rendered = harness.overlay.render(400).join("\n");
    expect(rendered).toContain(label);
    expect(rendered).toContain(description);
    if (id === "purgeErrorsCooldown") expect(rendered).not.toContain("same render");
    if (id === "protectedPaths") {
      expect(rendered).toContain("nestedCalls");
      expect(rendered).toContain("incomplete nested-call record is kept verbatim regardless of this setting");
      expect(rendered).toContain("Set to 'none' to disable path matching only");
    }
  });

  it("cycles and saves all four idle thresholds beside the warm chain batch gate", async () => {
    const saved: ContextPruneConfig[] = [];
    const harness = setupPrunerCommand({ save: async (config) => { saved.push(structuredClone(config)); } });
    const initial = structuredClone(harness.currentConfig.value);
    await harness.run("settings");
    const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;
    list.selectItem("chainCompressionIdleCleanupMinutes");
    const rendered = harness.overlay.render(400).join("\n");
    expect(rendered.indexOf("Chain window (K)")).toBeLessThan(rendered.indexOf("Warm chain batch"));
    expect(rendered.indexOf("Warm chain batch")).toBeLessThan(rendered.indexOf("Idle cleanup (minutes)"));
    expect(rendered.indexOf("Idle cleanup (minutes)")).toBeLessThan(rendered.indexOf("Strip final thinking"));
    expect(rendered).toContain("default 60");
    expect(rendered).toContain("Currently 60 minutes.");

    const cycle = [180, 480, 1440, 60];
    for (const minutes of cycle) {
      harness.overlay.handleInput(" ");
      const after = harness.overlay.render(400).join("\n");
      expect(after).toContain("default 60");
      expect(after).toContain(`Currently ${minutes} minutes.`);
    }
    expect(saved).toEqual(cycle.map((idleCleanupMinutes) => ({
      ...initial, chainCompression: { ...initial.chainCompression, idleCleanupMinutes },
    })));
    expect(harness.currentConfig.value).toEqual(saved.at(-1));
  });

  it("persists the shared disabled toggle and minimum using only existing purgeErrors fields", async () => {
    const saved: ContextPruneConfig[] = [];
    const harness = setupPrunerCommand({ save: async (config) => { saved.push(structuredClone(config)); } });
    const initial = structuredClone(harness.currentConfig.value);
    await harness.run("settings");
    const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;

    list.selectItem("purgeErrorsEnabled");
    harness.overlay.handleInput(" ");
    list.selectItem("purgeErrorsMinArgChars");
    harness.overlay.handleInput(" ");

    expect(saved).toEqual([
      { ...initial, purgeErrors: { ...initial.purgeErrors, enabled: false } },
      { ...initial, purgeErrors: { ...initial.purgeErrors, enabled: false, minArgChars: 1000 } },
    ]);
    expect(harness.currentConfig.value).toEqual(saved[1]);
  });
});

describe("/pruner now (empty capture)", () => {
  it("invokes flushPending even when nothing is pending, so a flush-metrics entry is recorded", async () => {
    const harness = setupPrunerCommand({ capturePendingBatches: () => [] });
    await harness.run("now");

    expect(harness.flushCalls.length).toBe(1);
    expect(harness.flushCalls[0]).toMatchObject({ previewedBatches: [], trigger: "manual" });
    expect(harness.notifications[0]?.message).toBe("pruner: nothing pending — no batches to summarize");
  });
});

describe("/pruner status context block", () => {
  it("reports the resolved 45s idle default when the setting is absent", async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), "pi-condense-idle-status-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = scratchDir;
      writeFileSync(settingsPath(), JSON.stringify({ contextPrune: { enabled: true } }));
      const harness = setupPrunerCommand();
      harness.currentConfig.value = await loadConfig();
      await harness.run("status");
      expect(harness.notifications[0]?.message).toContain("idle to:  45s");
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  const metrics: ContextMetricsSnapshot = {
    openCycleThinkingTokens: 12000,
    largestChainSharePct: 62,
    frontierGapTokens: 195000,
  };

  it("renders the --- context --- block with all three metrics", async () => {
    const harness = setupPrunerCommand({ getContextMetrics: () => metrics, getRearmed: () => false });
    await harness.run("status");

    const text = harness.notifications[0]?.message ?? "";
    expect(text).toContain("--- context ---");
    expect(text).toContain("thinking:     12.0k tokens (open segment)");
    expect(text).toContain("chain share:  62%");
    expect(text).toContain("frontier gap: 195.0k tokens");
  });

  it("appends the rearmed: line only when getRearmed() is true", async () => {
    const armed = setupPrunerCommand({ getContextMetrics: () => metrics, getRearmed: () => true });
    await armed.run("status");
    expect(armed.notifications[0]?.message).toContain("rearmed:      yes");

    const notArmed = setupPrunerCommand({ getContextMetrics: () => metrics, getRearmed: () => false });
    await notArmed.run("status");
    expect(notArmed.notifications[0]?.message).not.toContain("rearmed:");
  });

  it("omits the context block entirely when getContextMetrics is unwired", async () => {
    const harness = setupPrunerCommand();
    await harness.run("status");
    expect(harness.notifications[0]?.message).not.toContain("--- context ---");
  });
});

describe("pruneStatusText", () => {
  it("disabled config -> 'prune: OFF'", () => {
    expect(pruneStatusText(cfg(false))).toBe("prune: OFF");
  });

  it("enabled, no reclaim -> 'prune: ON'", () => {
    expect(pruneStatusText(cfg(true))).toBe("prune: ON");
  });

  it("enabled, undefined reclaim -> 'prune: ON'", () => {
    expect(pruneStatusText(cfg(true), undefined)).toBe("prune: ON");
  });

  it("enabled, beforeChars=0, afterChars=0 -> 'prune: ON' (guard divide-by-zero)", () => {
    expect(pruneStatusText(cfg(true), { beforeChars: 0, afterChars: 0 })).toBe("prune: ON");
  });

  it("enabled, {beforeChars:368000, afterChars:56000} -> ratio line", () => {
    // beforeTok=92000 -> "92.0k", afterTok=14000 -> "14.0k", reduction=85%
    expect(pruneStatusText(cfg(true), { beforeChars: 368000, afterChars: 56000 })).toBe(
      "prune: ON \u00b7 92.0k->14.0k (-85%)",
    );
  });

  it("enabled, no reduction (before==after) -> clamps to 0%", () => {
    // beforeTok=25, afterTok=25
    expect(pruneStatusText(cfg(true), { beforeChars: 100, afterChars: 100 })).toBe(
      "prune: ON \u00b7 25->25 (-0%)",
    );
  });

  it("enabled, expansion (afterChars > beforeChars) -> clamps to 0%", () => {
    expect(pruneStatusText(cfg(true), { beforeChars: 100, afterChars: 150 })).toMatch(/\(-0%\)$/);
  });
});

describe("setPruneStatusWidget", () => {
  it("prefixes every rendered state with a single leading '\u2502' for load-order-independent isolation", () => {
    expect(captureStatus(cfgVisible(false))).toBe("\u2502 prune: OFF");
    expect(captureStatus(cfgVisible(true))).toBe("\u2502 prune: ON");
    expect(captureStatus(cfgVisible(true), { beforeChars: 368000, afterChars: 56000 })).toBe(
      "\u2502 prune: ON \u00b7 92.0k->14.0k (-85%)",
    );
  });

  it("prefixes string progress values too", () => {
    expect(captureStatus(cfgVisible(true), "prune: 3 pending")).toBe("\u2502 prune: 3 pending");
  });

  it("clears (no wrap) when the status line is hidden", () => {
    expect(captureStatus(cfg(true))).toBeUndefined();
  });
});

describe("/pruner prune-on <mode>", () => {
  it("sets a known mode", async () => {
    const { run, currentConfig } = setupPrunerCommand({ save: async () => {} });

    await run("prune-on on-demand");

    expect(currentConfig.value.pruneOn).toBe("on-demand");
  });

  it("rejects an unknown mode and keeps the current one", async () => {
    const { run, currentConfig, notifications } = setupPrunerCommand({ save: async () => {} });

    await run("prune-on sometimes");

    expect(currentConfig.value.pruneOn).toBe("agent-message");
    expect(notifications).toEqual([
      { message: "Invalid prune-on mode: sometimes. Use one of: agent-message, on-demand.", type: "warning" },
    ]);
  });
});

describe("/pruner off with a rejecting save (#15)", () => {
  it("keeps the in-memory change, notifies an error naming the settings path, and raises no unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const recorder = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", recorder);
    try {
      const { run, notifications, currentConfig } = setupPrunerCommand({
        save: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })),
      });

      await run("off");

      // The error toast lands after the handler returns; wait for it with a
      // bounded poll rather than a microtask hop.
      const deadline = Date.now() + 2000;
      while (!notifications.some((n) => n.type === "error") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setImmediate(r));

      const errorIdx = notifications.findIndex((n) => n.type === "error");
      const successIdx = notifications.findIndex((n) => n.message === "Context pruning disabled.");
      expect(errorIdx).toBeGreaterThan(-1);
      expect(successIdx).toBeGreaterThan(-1);
      expect(successIdx).toBeLessThan(errorIdx);
      expect(notifications[errorIdx].message).toContain(settingsPath());
      expect(notifications[errorIdx].message).toContain("EACCES");
      expect(currentConfig.value.enabled).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", recorder);
    }
  });
});

describe("diagnostic counters on the status line", () => {
  const zeroDiag = { "unresolved-range": 0, "range-id-mismatch": 0, "orphan-sweep": 0, "backfill-empty": 0, "idle-cleanup-failed": 0 } as const;
  const mixedDiag = { ...zeroDiag, "unresolved-range": 2, "orphan-sweep": 1 } as const;

  it("omits the diagnostic segment when all counters are zero", () => {
    expect(pruneStatusText(cfg(true), undefined, zeroDiag)).toBe("prune: ON");
  });

  it("appends a compact segment when a counter fires, omitting zero kinds", () => {
    const text = pruneStatusText(cfg(true), undefined, mixedDiag);
    expect(text).toBe("prune: ON \u00b7 diag u2/o1");
  });

  it("appends the diagnostic segment to the reclaim form too", () => {
    const text = pruneStatusText(cfg(true), { beforeChars: 368000, afterChars: 56000 }, mixedDiag);
    expect(text).toBe("prune: ON \u00b7 92.0k->14.0k (-85%) \u00b7 diag u2/o1");
  });

  it("setPruneStatusWidget forwards the counters", () => {
    expect(captureStatus(cfgVisible(true), undefined, { ...zeroDiag, "unresolved-range": 1 })).toBe(
      "\u2502 prune: ON \u00b7 diag u1",
    );
  });

  it("appends b<N> for backfill-empty and i<N> for idle-cleanup-failed alongside u/m/o", () => {
    const text = pruneStatusText(cfg(true), undefined, {
      ...mixedDiag,
      "backfill-empty": 2,
      "idle-cleanup-failed": 1,
    });
    expect(text).toBe("prune: ON \u00b7 diag u2/o1/b2/i1");
  });
});

describe("warm batch gate and 60m idle default UI and docs", () => {
  it("exposes minBatchChains=5 and idleCleanupMinutes=60 in /pruner settings and documents them in README.md, PRUNING.md, doc/configuration.md, and CHANGELOG.md", async () => {
    const harness = setupPrunerCommand({ save: async () => {} });
    await harness.run("settings");
    const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;
    list.selectItem("chainCompressionMinBatchChains");
    const minBatchRendered = harness.overlay.render(400).join("\n");
    expect(minBatchRendered).toContain("Warm chain batch");
    expect(minBatchRendered.toLowerCase()).toContain("default 5");
    expect(minBatchRendered).toContain("Currently 5.");

    list.selectItem("chainCompressionIdleCleanupMinutes");
    const idleRendered = harness.overlay.render(400).join("\n");
    expect(idleRendered.toLowerCase()).toContain("default 60");
    expect(idleRendered).toContain("Currently 60 minutes.");

    const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf-8");
    const pruning = readFileSync(join(import.meta.dir, "..", "PRUNING.md"), "utf-8");
    const configDoc = readFileSync(join(import.meta.dir, "..", "doc", "configuration.md"), "utf-8");
    const changelog = readFileSync(join(import.meta.dir, "..", "CHANGELOG.md"), "utf-8");
    expect(readme).toContain("chainCompression.minBatchChains");
    expect(readme).toContain("| `chainCompression.idleCleanupMinutes` | `60` |");
    expect(readme).toContain("already saved `180`");
    expect(pruning).toContain("chainCompression.minBatchChains");
    expect(pruning).toContain("default `60`");
    expect(configDoc).toContain("`chainCompression.minBatchChains`");
    expect(configDoc).toContain('"minBatchChains": 5');
    expect(configDoc).toContain('"idleCleanupMinutes": 60');
    expect(configDoc).toContain("minBatchChars");
    expect(changelog).toContain("minBatchChains");
    expect(changelog).toContain("idleCleanupMinutes");
  });

  it("cycles minBatchChains presets (1, 3, 5, 10, 20), refreshes descriptions onChange, and persists selection", async () => {
    const saved: ContextPruneConfig[] = [];
    const harness = setupPrunerCommand({ save: async (config) => { saved.push(structuredClone(config)); } });
    const initial = structuredClone(harness.currentConfig.value);
    await harness.run("settings");
    const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;
    list.selectItem("chainCompressionMinBatchChains");

    const cycle = [10, 20, 1, 3, 5];
    for (const minBatchChains of cycle) {
      harness.overlay.handleInput(" ");
      const rendered = harness.overlay.render(400).join("\n");
      expect(rendered.toLowerCase()).toContain("default 5");
      expect(rendered).toContain(`Currently ${minBatchChains}.`);
    }
    expect(saved).toEqual(cycle.map((minBatchChains) => ({
      ...initial, chainCompression: { ...initial.chainCompression, minBatchChains },
    })));
    expect(harness.currentConfig.value).toEqual(saved.at(-1));
  });

  it("appends non-preset positive integers to minBatchChains values and cycles cleanly without silent reset", async () => {
    const saved: ContextPruneConfig[] = [];
    const harness = setupPrunerCommand({ save: async (config) => { saved.push(structuredClone(config)); } });
    harness.currentConfig.value = {
      ...harness.currentConfig.value,
      chainCompression: { ...harness.currentConfig.value.chainCompression, minBatchChains: 7 },
    };
    await harness.run("settings");
    const list = harness.overlay.children.find((child) => child instanceof SettingsList) as SettingsList;
    list.selectItem("chainCompressionMinBatchChains");
    const initialRendered = harness.overlay.render(400).join("\n");
    expect(initialRendered).toContain("Warm chain batch");
    expect(initialRendered).toContain("Currently 7.");
    expect(saved).toEqual([]);

    // Cycling from appended custom value 7 wraps to preset 1, then through 3, 5, 10, 20, and back to 7.
    const expectedCycle = [1, 3, 5, 10, 20, 7];
    for (const expected of expectedCycle) {
      harness.overlay.handleInput(" ");
      expect(harness.overlay.render(400).join("\n")).toContain(`Currently ${expected}.`);
    }
    expect(saved.map((c) => c.chainCompression.minBatchChains)).toEqual(expectedCycle);
  });

  it("documents /pruner compact bypassing rollingWindow and minBatchChains and /pruner now honoring minBatchChains in HELP_TEXT", async () => {
    const harness = setupPrunerCommand({ save: async () => {} });
    await harness.run("help");
    const help = harness.notifications[0]?.message ?? "";
    expect(help).toContain("/pruner compact");
    expect(help).toContain("bypasses rollingWindow and minBatchChains");
    expect(help).toContain("/pruner now");
    expect(help).toContain("honors minBatchChains");
  });
});

