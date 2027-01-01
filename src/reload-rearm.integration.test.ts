import { afterEach, beforeEach, describe, it, expect, jest, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureBatch, projectBranchMessages } from "./batch-capture.js";
import * as contextMetrics from "./context-metrics.js";
import { ToolCallIndexer } from "./indexer.js";
import { StatsAccumulator } from "./stats.js";
import { supersededStub } from "./supersede.js";
import { overrideInternalDefaults } from "./test-support.js";
import { DEFAULT_CONFIG, SETTLED_FLUSH_DELAY_MS } from "./types.js";

// This must run before any module that transitively reads PI_CODING_AGENT_DIR
// (src/config.ts's getAgentDir()) is imported/executed.
const tmpAgentDir = mkdtempSync(join(tmpdir(), "pi-condense-rearm-"));
process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
writeFileSync(
  join(tmpAgentDir, "settings.json"),
  JSON.stringify({
    condense: {
      enabled: true,
      autoBudgetThreshold: 0.5,
      summarizerModel: "default",
      showPruneStatusLine: true,
    },
  }),
);

let restoreDefaults = () => {};
afterEach(() => restoreDefaults());

let summarizerCalls = 0;

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function okStream() {
  return {
    async *[Symbol.asyncIterator]() {},
    async result() {
      return { stopReason: "stop", content: [{ type: "text", text: "[[1:read]] summary" }], usage: USAGE };
    },
  };
}

// Classified "transient" by runOnce (src/summarizer.ts) — with
// summarizerModel: "default" (no distinct fallback model) this yields a
// null SummarizeResult after exactly one stream() call, no retries.
function errStream(message: string) {
  return {
    async *[Symbol.asyncIterator]() {},
    async result() {
      return { stopReason: "error", errorMessage: message, content: [], usage: USAGE };
    },
  };
}

let streamImpl: (model: any, input?: any, opts?: any) => any = () => {
  summarizerCalls++;
  return okStream();
};

type AppendedEntry = { type: string; data: unknown };

// The captured-but-unflushed batch: a user message, an assistant message with
// one open toolCall (no closing text-only assistant — chain stays open), and
// its toolResult. This is what a reload's branch rescan must pick up
// (src/batch-capture.ts captureUnindexedBatchesFromSession).
function defaultBranch(): any[] {
  return [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "read the file" }] } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "read",
        content: [{ type: "text", text: "x".repeat(400) }],
        timestamp: Date.now(),
      },
    },
  ];
}

// Builds `count` independent closed chains (each: user -> assistant toolCall
// -> toolResult -> final text-only assistant), one per user turn, so each
// becomes its own captured batch and the
// chain detector (src/chain-detector.ts) sees `count` closed candidates.
// Used by the chain-compression-failure scenario below, which needs enough
// closed chains to clear the rolling window (hardcoded to 3 in this file's
// settings fixtures) and make at least one chain actually eligible for
// compression (src/chain-compressor.ts selectEligible).
function closedChainBranch(count: number): any[] {
  const msgs: any[] = [];
  let t = Date.now();
  for (let i = 0; i < count; i++) {
    t += 1000;
    msgs.push({ type: "message", message: { role: "user", content: [{ type: "text", text: `do task ${i}` }], timestamp: t } });
    msgs.push({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: `tc${i}`, name: "read", arguments: {} }] },
    });
    t += 1000;
    msgs.push({
      type: "message",
      message: { role: "toolResult", toolCallId: `tc${i}`, toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], timestamp: t },
    });
    t += 1000;
    msgs.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `done ${i}` }], timestamp: t } });
  }
  return msgs;
}

// Like closedChainBranch, but each chain holds two tool turns and the first is
// already summarized, as after a mid-task flush. The next flush gives every chain
// its second per-batch summary: the minimum the range fuser accepts.
function twoTurnChainBranch(count: number): any[] {
  const msgs: any[] = [];
  let t = Date.now();
  for (let i = 0; i < count; i++) {
    msgs.push({ type: "message", message: { role: "user", content: [{ type: "text", text: `do task ${i}` }], timestamp: (t += 1000) } });
    for (const id of [`tc${i}a`, `tc${i}b`]) {
      msgs.push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }], timestamp: (t += 1000) } });
      msgs.push({
        type: "message",
        message: { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: id.repeat(100) }], timestamp: (t += 1000) },
      });
    }
    msgs.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `done ${i}` }], timestamp: (t += 1000) } });
  }
  const indexer = new ToolCallIndexer();
  for (let i = 0; i < count; i++) {
    const [call, result] = msgs.slice(i * 6 + 1, i * 6 + 3).map((entry) => entry.message);
    const batch = captureBatch(call, [result], i, result.timestamp);
    indexer.addBatch(batch, (customType, data) => msgs.push({ type: "custom", customType, data }));
    msgs.push({
      type: "custom_message", customType: "context-prune-summary", content: `first half of task ${i}`, display: false,
      details: { toolCallRefs: indexer.allocateSummaryRefs(batch) }, timestamp: new Date(t).toISOString(),
    });
  }
  return msgs;
}

// Builds one independent pending batch: user -> assistant toolCall -> toolResult,
// with no closing text-only assistant (chain stays open, matching defaultBranch's
// shape). Used by the frontier-gap tests below to grow/shrink the branch's
// un-pruned tail across turns by direct array mutation (bootExtension returns
// the live `branch` array reference, so pushing onto it after boot is visible
// to every later getBranch() call).
function pendingBatchEntries(toolCallId: string, text: string, timestamp: number): any[] {
  return [
    { type: "message", message: { role: "user", content: [{ type: "text", text: `do ${toolCallId}` }], timestamp } },
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: {} }], timestamp: timestamp + 500 },
    },
    {
      type: "message",
      message: { role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], timestamp: timestamp + 1000 },
    },
  ];
}

function textOnlyTurns(count: number, startTs: number): any[] {
  const msgs: any[] = [];
  let t = startTs;
  for (let i = 0; i < count; i++) {
    msgs.push({ type: "message", message: { role: "user", content: [{ type: "text", text: `turn ${i}` }], timestamp: (t += 1000) } });
    msgs.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }], timestamp: (t += 1000) } });
  }
  return msgs;
}

function frontierEntry(turnIndex: number, toolCallId: string): any {
  return {
    type: "custom",
    customType: "context-prune-frontier",
    data: {
      lastAttemptedToolCallId: toolCallId,
      lastAttemptedToolName: "read",
      lastAttemptedTurnIndex: turnIndex,
      lastAttemptedTimestamp: Date.now(),
      attemptedBatchCount: 1,
      attemptedToolCallCount: 1,
      rawCharCount: 1000,
      summaryCharCount: 100,
      outcome: "summarized",
    },
  };
}

async function fireTurn(handlers: Map<string, any>, ctx: any, branch: any[], toolCallId: string, text: string, runLocalIndex: number) {
  const [, ...turn] = pendingBatchEntries(toolCallId, text, Date.now());
  await endTurn(handlers, ctx, branch, turn, runLocalIndex);
}

async function endTurn(handlers: Map<string, any>, ctx: any, branch: any[], turn: any[], runLocalIndex: number) {
  branch.push(...turn);
  const [assistant, ...results] = turn.map((entry) => entry.message);
  await handlers.get("turn_end")!({ message: assistant, toolResults: results, turnIndex: runLocalIndex }, ctx);
}

// One turn holding 20,000 visible tokens, the least the budget trigger accepts,
// split over two results so neither reaches the spill threshold.
function budgetSizedTurn(...ids: [string, string]): any[] {
  const timestamp = Date.now();
  return [
    { type: "message", message: { role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })) } },
    ...ids.map((id, i) => ({
      type: "message",
      message: { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: id.padEnd(40_000, "x") }], timestamp: timestamp + i },
    })),
  ];
}

// The mid-run flush lever for tests with small results: budgetTurnDelta has no
// pending-output floor, and growUsage passes it on every gate evaluation but the
// first, which only sets the baseline.
const DELTA_LEVER = { autoBudgetThreshold: null, budgetTurnDelta: 0.1 } as const;

function growUsage(ctx: any) {
  let tokens = 0;
  ctx.getContextUsage = () => ({ tokens: (tokens += 50_000), contextWindow: 1_000_000 });
}

// Spends the baseline evaluation on a turn whose result never reaches the
// branch, so the flush-time rescan leaves it out of the flush under test.
async function startUsageGrowth(handlers: Map<string, any>, ctx: any) {
  growUsage(ctx);
  await fireTurn(handlers, ctx, [], "tc-baseline", "baseline", 0);
}

// Boots a fresh index.ts extension instance against an isolated agent dir +
// session, mirroring the fixtures shared across the three scenarios below.
//
// By default pi.appendEntry and ctx.sessionManager.appendCustomEntry push
// into the SAME `appended` array (matching flushPending's actual behavior:
// most delivery="session" writes go through sessionManager, with pi.appendEntry
// only used as the emit-time fallback for empty/aborted/pre-capture-failure
// exits) — so `appended` is the single chronological log the first two
// scenarios assert against.
//
// `separatePiAppended: true` (stale-runtime scenario) gives pi.appendEntry
// its own array so a test can assert an entry never reached it, independent
// of what landed in `sessionAppended`.
//
// `sessionAppendCustomEntry`/`piAppendEntry` wrap the underlying push (still
// targeting the same array) so a scenario can inject a throw for a specific
// customType without duplicating the harness.
function bootExtension(
  options: {
    chainCompressionEnabled?: boolean;
    rollingWindow?: number;
    minBatchChains?: number | null;
    separatePiAppended?: boolean;
    piAppendEntry?: (push: (type: string, data?: unknown) => void) => (type: string, data?: unknown) => void;
    sessionAppendCustomEntry?: (push: (type: string, data?: unknown) => void) => (type: string, data?: unknown) => string;
    branch?: any[];
    protectedTools?: string[];
    protectedPaths?: string[];
    autoBudgetThreshold?: number | null;
    budgetTurnDelta?: number | null;
    frontierGapThresholdTokens?: number | null;
    showPruneStatusLine?: boolean;
    enabled?: boolean;
    /** Whole settings.json content, replacing the block built from the options above. */
    settings?: Record<string, unknown>;
  } = {},
) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-condense-rearm-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  restoreDefaults();
  restoreDefaults = overrideInternalDefaults({
    minBatchChars: 1,
    chainCompression: {
      rollingWindow: options.rollingWindow ?? 3,
      ...(!options.chainCompressionEnabled
        ? { minBatchChains: Infinity }
        : options.minBatchChains === null ? {} : { minBatchChains: options.minBatchChains ?? 1 }),
    },
  });
  const condense: any = {
    enabled: options.enabled ?? true,
    autoBudgetThreshold: options.autoBudgetThreshold === undefined ? 0.5 : options.autoBudgetThreshold,
    summarizerModel: "default",
    showPruneStatusLine: options.showPruneStatusLine ?? true,
    protectedTools: options.protectedTools ?? [],
  };
  // Omitted unless the test explicitly passes them, so the "default-null
  // inert" scenario can assert behavior with no key present at all (not an
  // explicit null), matching config.ts's own default.
  if (options.protectedPaths !== undefined) condense.protectedPaths = options.protectedPaths;
  if (options.budgetTurnDelta !== undefined) condense.budgetTurnDelta = options.budgetTurnDelta;
  if (options.frontierGapThresholdTokens !== undefined) {
    condense.frontierGapThresholdTokens = options.frontierGapThresholdTokens;
  }
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(options.settings ?? { condense }),
  );

  const sessionDir = mkdtempSync(join(tmpdir(), "pi-condense-rearm-session-"));
  const appended: AppendedEntry[] = [];
  const piAppended: AppendedEntry[] = options.separatePiAppended ? [] : appended;
  const sessionAppended: AppendedEntry[] = appended;
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  const notifications: string[] = [];
  const widgets: Array<{ id: string; content: unknown }> = [];

  const pushPi = (type: string, data?: unknown) => {
    piAppended.push({ type, data });
  };
  const pushSession = (type: string, data?: unknown) => {
    sessionAppended.push({ type, data });
  };

  const pi: any = {
    on(name: string, fn: (event: any, ctx: any) => any) {
      handlers.set(name, fn);
    },
    appendEntry: options.piAppendEntry ? options.piAppendEntry(pushPi) : pushPi,
    sendMessage() {},
    registerCommand(name: string, spec: { handler: (args: string, ctx: any) => Promise<void> }) {
      commands.set(name, spec.handler);
    },
    registerTool() {},
    registerMessageRenderer() {},
    events: { emit() {} },
  };

  const branch = options.branch ?? defaultBranch();

  const ctx: any = {
    sessionManager: {
      getBranch: () => branch,
      appendCustomEntry: options.sessionAppendCustomEntry
        ? options.sessionAppendCustomEntry(pushSession)
        : (type: string, data?: unknown) => {
            pushSession(type, data);
            return "id";
          },
      appendCustomMessageEntry(type: string, content: string, _display: boolean, details?: unknown) {
        sessionAppended.push({ type, data: { content, details } });
        return "id";
      },
      getSessionDir: () => sessionDir,
      getSessionId: () => "test",
    },
    getContextUsage: () => ({ tokens: 600000, contextWindow: 1000000 }),
    model: { id: "m", provider: "p", name: "M" },
    modelRegistry: {
      find: () => undefined,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {} }),
      streamSimple: (model: any, input: any, opts: any) => streamImpl(model, input, opts),
    },
    ui: {
      setStatus() {},
      setWidget(id: string, content: unknown) {
        widgets.push({ id, content });
      },
      notify(message: string) {
        notifications.push(message);
      },
      select: async () => undefined,
    },
  };

  return { handlers, commands, notifications, widgets, ctx, pi, piAppended, sessionAppended, appended, branch };
}

async function boot(options?: Parameters<typeof bootExtension>[0]) {
  const harness = bootExtension(options);
  const extension = (await import("../index.js")).default;
  extension(harness.pi);
  return harness;
}

async function startupNotices(mode: string, settings: Record<string, unknown>): Promise<string[]> {
  const { handlers, ctx, notifications } = await boot({ branch: [], settings });
  Object.assign(ctx, { mode, hasUI: mode === "tui" || mode === "rpc" });
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  return notifications.filter((message) => /deprecated|unknown settings/.test(message));
}

const SILENT_MODES = ["rpc", "print", "json"];

describe("legacy contextPrune fallback", () => {
  const settings = { contextPrune: { enabled: true } };

  it("warns once per TUI load to rename the key", async () => {
    const notices = await startupNotices("tui", settings);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/"contextPrune".*deprecated.*"condense"/);
  });

  it.each(SILENT_MODES)("stays silent in %s mode", async (mode) => {
    expect(await startupNotices(mode, settings)).toEqual([]);
  });

  it("stays silent about contextPrune when condense is present", async () => {
    expect(await startupNotices("tui", { condense: { enabled: true }, ...settings })).toEqual([]);
  });
});

describe("settings allowlist", () => {
  const settings = { condense: { zeta: 1, enabled: true, batchingMode: "turn" }, contextPrune: { old: 1 } };

  it("names every ignored key in one TUI warning", async () => {
    const notices = await startupNotices("tui", settings);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('"condense"');
    expect(notices[0]).toContain("batchingMode, zeta");
  });

  it.each(SILENT_MODES)("stays silent in %s mode", async (mode) => {
    expect(await startupNotices(mode, settings)).toEqual([]);
  });
});

describe("automatic-only pruning", () => {
  it.each(["reload", "/pruner on"])("flushes recovered work after %s despite a leftover pruneOn", async (trigger) => {
    const { handlers, commands, ctx, appended } = await boot({
      branch: pendingBatchEntries("pending", "x".repeat(4000), Date.now()),
      settings: { contextPrune: { enabled: trigger === "reload", pruneOn: "on-demand" } },
    });
    await handlers.get("session_start")!({ reason: "reload" }, ctx);
    if (trigger !== "reload") await commands.get("pruner")!("on", ctx);
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);
    expect(appended.filter((entry) => entry.type === "context-prune-index")).toHaveLength(1);
  });
});

describe("skip notifications", () => {
  it.each([
    { outcome: "skipped-trivial", texts: [""], summary: "[[1:read]] summary" },
    { outcome: "skipped-oversized", texts: ["x".repeat(2100)], summary: "y".repeat(5000) },
    { outcome: "skipped-deduped", texts: ["z".repeat(2100), "z".repeat(2100)], summary: "[[1:read]] summary" },
  ])("$outcome is recorded without notifying", async ({ outcome, texts, summary }) => {
    const branch: any[] = [];
    const { handlers, ctx, notifications, appended } = await boot({ branch, ...DELTA_LEVER });
    const previousStream = streamImpl;
    streamImpl = () => ({
      async *[Symbol.asyncIterator]() {},
      result: async () => ({ stopReason: "stop", content: [{ type: "text", text: summary }], usage: USAGE }),
    });
    try {
      await handlers.get("session_start")!({}, ctx);
      await startUsageGrowth(handlers, ctx);
      for (const [i, text] of texts.entries()) await fireTurn(handlers, ctx, branch, `skip${i}`, text, i);
    } finally {
      streamImpl = previousStream;
    }
    const metrics = appended.filter((entry) => entry.type === "context-prune-flush-metrics");
    expect((metrics.at(-1)?.data as any).outcome).toBe(outcome);
    expect(notifications.filter((message) => /skipped|dedup|trivial/i.test(message))).toEqual([]);
  });
});

describe("nested protection capture", () => {
  it.each([
    { mode: "live", incomplete: false },
    { mode: "rescan", incomplete: false },
    { mode: "live", incomplete: true },
    { mode: "rescan", incomplete: true },
  ])("%j excludes protected script output from summarizer and index", async ({ mode, incomplete }) => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ branch, ...(incomplete ? { protectedPaths: [] } : {}) });
    await handlers.get("session_start")!({}, ctx);
    const message = { role: "assistant", content: [
      { type: "toolCall", id: "script", name: "codemode", arguments: { code: "read()" } },
      { type: "toolCall", id: "control", name: "read", arguments: { path: "source.ts" } },
    ] };
    const toolResults = [
      { role: "toolResult", toolCallId: "script", toolName: "codemode", timestamp: 10, content: [{ type: "text", text: "PROTECTED-SCRIPT-BODY".repeat(incomplete ? Math.ceil(DEFAULT_CONFIG.spillThreshold / "PROTECTED-SCRIPT-BODY".length) + 1 : 200) }], nestedCalls: {
        complete: !incomplete, calls: incomplete ? [] : [{ id: "nested", name: "read", arguments: { path: "skills/x/SKILL.md" }, status: "ok" }],
      } },
      { role: "toolResult", toolCallId: "control", toolName: "read", timestamp: 11, content: [{ type: "text", text: "UNPROTECTED-CONTROL".repeat(200) }] },
    ];
    branch.push(...[message, ...toolResults].map(message => ({ type: "message", message })));
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });
    const inputs: string[] = [];
    const previousStream = streamImpl;
    streamImpl = (_model, input) => { inputs.push(JSON.stringify(input)); return okStream(); };
    try {
      await handlers.get("turn_end")!({ message, toolResults, turnIndex: 0 }, ctx);
      if (mode === "live") ctx.sessionManager.getBranch = () => { throw new Error("force pending live batch"); };
      await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toContain("UNPROTECTED-CONTROL");
      expect(inputs[0]).not.toContain("PROTECTED-SCRIPT-BODY");
      const indexed = appended.filter(entry => entry.type === "context-prune-index")
        .flatMap(entry => (entry.data as any).toolCalls.map((call: any) => call.toolCallId));
      expect(indexed).toEqual(["control"]);
    } finally {
      streamImpl = previousStream;
    }
  });
});

describe("reload rearm (issue #6)", () => {
  it("hides the startup widget when the prune status line is disabled", async () => {
    const { handlers, ctx, widgets } = await boot({ showPruneStatusLine: false });

    await handlers.get("session_start")!({}, ctx);

    expect(widgets.some(({ id }) => id === "pruner-boot")).toBe(false);
  });

  it("falls back to the run-local index at capture when getBranch throws, and the flush-time rescan re-derives the session-wide index", async () => {
    const { handlers, ctx, notifications, appended } = await boot();

    await handlers.get("session_start")!({}, ctx);
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });
    const healthyGetBranch = ctx.sessionManager.getBranch;
    ctx.sessionManager.getBranch = () => {
      throw new Error("boom");
    };

    await expect(
      handlers.get("turn_end")!(
        {
          message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "read", arguments: {} }] },
          toolResults: [
            { role: "toolResult", toolCallId: "tc2", toolName: "read", content: [{ type: "text", text: "result" }], timestamp: Date.now() },
          ],
          turnIndex: 7,
        },
        ctx,
      ),
    ).resolves.toBeUndefined();
    expect(notifications.filter((message) => message.includes("pruner: 1 turn queued"))).toHaveLength(1);

    ctx.sessionManager.getBranch = healthyGetBranch;
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const flushMetrics = appended.find((entry) => entry.type === "context-prune-flush-metrics");
    expect(flushMetrics).toBeDefined();
    expect((flushMetrics!.data as any).outcome).not.toBe("error");

    const frontier = appended.find((entry) => entry.type === "context-prune-frontier");
    expect(frontier).toBeDefined();
    // The flush-time rescan re-derives the session-wide index; the run-local fallback value never persists.
    expect((frontier!.data as any).lastAttemptedTurnIndex).toBe(0);
  });

  it("persists the queued batch's run-local index when the flush itself runs on the getBranch fallback", async () => {
    const { handlers, ctx, appended } = await boot();

    await handlers.get("session_start")!({}, ctx);
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });
    ctx.sessionManager.getBranch = () => {
      throw new Error("boom");
    };

    // Long result text so the queued batch clears the oversized-summary guard
    // and reaches indexer.addBatch (a 6-char result would be skipped-oversized
    // and leave no index entry to assert against).
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc2", toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 7,
      },
      ctx,
    );

    // getBranch is still down at flush time: capturePendingBatches' catch
    // branch serves pendingBatches.slice() (index.ts), so the queued batch's
    // captured run-local index (7) is what reaches persistence.
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const flushMetrics = appended.find((entry) => entry.type === "context-prune-flush-metrics");
    expect(flushMetrics).toBeDefined();
    expect((flushMetrics!.data as any).outcome).toBe("summarized");

    const indexEntry = appended.find((entry) => entry.type === "context-prune-index");
    expect(indexEntry).toBeDefined();
    expect((indexEntry!.data as any).toolCalls[0].turnIndex).toBe(7);

    const frontier = appended.find((entry) => entry.type === "context-prune-frontier");
    expect(frontier).toBeDefined();
    expect((frontier!.data as any).lastAttemptedTurnIndex).toBe(7);
  });

  it("propagates turn-index derivation errors at turn_end", async () => {
    const { handlers, ctx, branch } = await boot();

    await handlers.get("session_start")!({}, ctx);
    branch.push(null);

    await expect(
      handlers.get("turn_end")!(
        {
          message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "read", arguments: {} }] },
          toolResults: [
            { role: "toolResult", toolCallId: "tc2", toolName: "read", content: [{ type: "text", text: "result" }], timestamp: Date.now() },
          ],
          turnIndex: 0,
        },
        ctx,
      ),
    ).rejects.toThrow();
  });

  it("rearms the turn_end gate after a reload so recovered pending work still flushes", async () => {
    const { handlers, ctx, appended } = await boot(DELTA_LEVER);

    await handlers.get("session_start")!({}, ctx);
    growUsage(ctx);
    const callsBefore = summarizerCalls;
    await handlers.get("turn_end")!(
      { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex: 1 },
      ctx,
    );
    expect(summarizerCalls).toBe(callsBefore);

    // Gate reachable without a fresh turn_end batch: the reload probe found
    // recoverable work, so the turn_end below, whose usage jumped, must flush it
    // even though event.toolResults is empty.
    await handlers.get("turn_end")!(
      { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex: 2 },
      ctx,
    );

    expect(summarizerCalls).toBe(callsBefore + 1);

    const indexEntry = appended.find((e) => e.type === "context-prune-index");
    expect(indexEntry).toBeDefined();

    // Prune visibility: the raw tc1 toolResult must now render as a stub.
    const rawMessages = ctx.sessionManager.getBranch().filter((e: any) => e.type === "message").map((e: any) => e.message);
    const res = await handlers.get("context")!({ messages: rawMessages }, ctx);
    const prunedToolResult = res.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "tc1");
    expect(prunedToolResult).toBeDefined();
    const prunedText = Array.isArray(prunedToolResult.content)
      ? prunedToolResult.content.map((c: any) => c.text).join("\n")
      : String(prunedToolResult.content);
    expect(prunedText).toContain("context_tree_query");

    const callsAfterFirstFlush = summarizerCalls;

    // Next turn_end, with usage up again: the flag was cleared by the first flush, and
    // the work is now summarized, so this must not re-trigger the summarizer.
    await handlers.get("turn_end")!(
      { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex: 3 },
      ctx,
    );

    expect(summarizerCalls).toBe(callsAfterFirstFlush);

    // ── Per-attempt flush-metrics entry (issue #6, Task 5) ──────────────────
    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    const fm = flushMetricsEntries[0].data as any;
    expect(fm.trigger).toBe("rearmed");
    expect(fm.outcome).toBe("summarized");
    expect(fm.capturedBatches).toBe(1);
    expect(fm.processedBatches).toBe(1);
    expect(fm.metrics.frontierGapTokens).toBeGreaterThan(0);
  });

  it("agent_end shows 'recovered pending (reload)' when rearmed but the in-memory queue is empty", async () => {
    const { handlers, ctx } = await boot();

    await handlers.get("session_start")!({}, ctx);

    const statusCalls: unknown[] = [];
    ctx.ui.setStatus = (_id: string, text?: string) => statusCalls.push(text);

    await handlers.get("agent_end")!({}, ctx);

    expect(statusCalls).toContain("\u2502 prune: recovered pending (reload)");
  });

it("/pruner on rearms the gate so work recovered from a disabled stretch flushes", async () => {
  const { handlers, commands, ctx, appended } = await boot({ enabled: false, ...DELTA_LEVER });
  await handlers.get("session_start")!({}, ctx);
  growUsage(ctx);
  const callsBefore = summarizerCalls;

  const textTurn = { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex: 2 };
  await handlers.get("turn_end")!(textTurn, ctx);
  await handlers.get("turn_end")!(textTurn, ctx);
  expect(summarizerCalls).toBe(callsBefore);

  await commands.get("pruner")!("on", ctx);
  await handlers.get("turn_end")!(textTurn, ctx);
  await handlers.get("turn_end")!(textTurn, ctx);

  expect(summarizerCalls).toBe(callsBefore + 1);
  const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
  expect(fm.length).toBe(1);
  expect((fm[0].data as any).trigger).toBe("rearmed");
});

  it("reports a rescan failure to console.error and leaves rearmedPending false, without failing session_start (G4)", async () => {
    // Spec (Component 2, Rescan failure): "if the reload rearm probe throws,
    // console.error ... and leave rearmedPending = false - reload must never
    // fail because of the probe." The probe's own try/catch in session_start
    // can only observe a failure if the branch rescan actually propagates
    // one out of capturePendingBatches for this call site.
    const { handlers, ctx } = await boot(DELTA_LEVER);

    let getBranchCalls = 0;
    const realGetBranch = ctx.sessionManager.getBranch;
    ctx.sessionManager.getBranch = () => {
      getBranchCalls++;
      // Within session_start, getBranch() is called once each by
      // indexer/stats/frontier reconstruction (calls 1-3) before the reload
      // rearm probe's own rescan (call 4). Fail only call 4 so the earlier
      // reconstruction steps are unaffected and the failure is isolated to
      // the probe.
      if (getBranchCalls === 4) {
        throw new Error("simulated branch rescan failure");
      }
      return realGetBranch();
    };

    const errorSpy: unknown[][] = [];
    const realConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorSpy.push(args);
    };

    try {
      await handlers.get("session_start")!({}, ctx);
    } finally {
      console.error = realConsoleError;
    }

    expect(errorSpy.some((args) => String(args[0]).includes("reload rearm probe"))).toBe(true);

    // rearmedPending must have stayed false: a toolResult-free turn_end must
    // not reach the budget/delta gate (the observable proxy for the flag,
    // exercised elsewhere in this file), so no flush/summarizer call happens.
    // The second turn is the one whose usage jump would flush.
    growUsage(ctx);
    const callsBefore = summarizerCalls;
    for (const turnIndex of [2, 3]) {
      await handlers.get("turn_end")!(
        { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex },
        ctx,
      );
    }
    expect(summarizerCalls).toBe(callsBefore);
  });

  it("non-rearmed turn_end with an all-excluded batch does not evaluate the flush gates (main parity)", async () => {
    // Regression for the rearmed=false path: a turn whose toolResults are
    // entirely protected (so trimBatchToPendingRange yields null) must
    // return before touching previousFraction or the budget/delta gate —
    // exactly main's `if (!batch) return;` — even when pendingBatches
    // already holds a batch queued by an earlier turn.
    const { handlers, ctx, appended } = await boot({ branch: [], protectedTools: ["secret_tool"], ...DELTA_LEVER });

    await handlers.get("session_start")!({}, ctx);

    // Turn 1: a non-protected batch, low usage — pushes into pendingBatches
    // without triggering a flush.
    ctx.getContextUsage = () => ({ tokens: 100, contextWindow: 1000000 });
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-a", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc-a", toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 5,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
    const callsBeforeTurn2 = summarizerCalls;

    // Turn 2: every tool call is protected, so trimBatchToPendingRange
    // returns null — but usage now jumps past the delta. Main
    // returns before the gate for this turn; the leftover batch from turn 1
    // must not cause a flush here.
    ctx.getContextUsage = () => ({ tokens: 900000, contextWindow: 1000000 });
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-b", name: "secret_tool", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc-b", toolName: "secret_tool", content: [{ type: "text", text: "y".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 6,
      },
      ctx,
    );

    expect(summarizerCalls).toBe(callsBeforeTurn2);
    expect(appended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
  });

  it("still writes the flush-metrics entry when chain compression fails", async () => {
    // The chain-compression block routes its appendEntry through the same
    // sessionManager.appendCustomEntry as the rest of the session-delivery
    // path (delivery: "session" here). Throwing only for the chain entry's
    // customType breaks compressEligible's write without touching the index /
    // frontier / stats writes the summarization phase already made.
    //
    // The compressor only attempts a write when a chain is actually eligible:
    // closed (has a final text-only assistant turn) AND older than the
    // rolling window (bootExtension defaults chainCompression.rollingWindow
    // to 3 — see the settings fixture above). A single closed chain never
    // clears that window, so the fixture below builds four independent
    // closed chains (separate user turns, so each becomes its own captured
    // batch and gets its own per-batch summary before compression runs) —
    // the oldest one becomes eligible and drives the injected throw. A local
    // counter proves the throw actually fired, so this test can never go
    // vacuous again.
    let chainWriteAttempts = 0;
    const { handlers, ctx, appended } = await boot({
      chainCompressionEnabled: true,
      branch: closedChainBranch(4),
      sessionAppendCustomEntry: (push) => (type: string, data?: unknown) => {
        if (type === "context-prune-chain") {
          chainWriteAttempts++;
          throw new Error("simulated chain-compression persistence failure");
        }
        push(type, data);
        return "id";
      },
    });

    await handlers.get("session_start")!({}, ctx);

    // The first prompt after the reload flushes the recovered work: captures
    // the four batches, summarizes them, then attempts chain compression on
    // the oldest eligible chain, which fails and is swallowed.
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    // Positive proof the injected throw was actually exercised (not vacuous).
    expect(chainWriteAttempts).toBeGreaterThan(0);

    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    const fm = flushMetricsEntries[0].data as any;
    expect(fm.outcome).toBe("summarized");
    expect(fm.trigger).toBe("rearmed");
    expect(fm.capturedBatches).toBe(4);
    expect(fm.processedBatches).toBe(4);
  });

  it("binds the sessionManager appender before the empty-capture exit, so an empty session-delivery flush still lands via sessionManager", async () => {
    // Regression: the sessionManager-backed appender used to bind only after
    // a non-empty capture, so an empty rescan on a session-delivery flush
    // fell back to pi.appendEntry for the flush-metrics emit — a stale-pi
    // drop risk (print-mode, reload). The prompt-start flush uses delivery:
    // "session"; a queued batch whose tool call has left the branch by flush
    // time makes the rescan find nothing.
    const branch: any[] = [];
    const { handlers, ctx, piAppended, sessionAppended } = await boot({
      branch,
      autoBudgetThreshold: null,
      budgetTurnDelta: null,
      separatePiAppended: true,
      piAppendEntry: (push) => (type: string, data?: unknown) => {
        push(type, data);
        throw new Error("simulated stale runtime: pi.appendEntry unavailable");
      },
    });

    await handlers.get("session_start")!({}, ctx);
    await fireTurn(handlers, ctx, branch, "tc-gone", "g".repeat(800), 0);
    branch.length = 0;

    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const flushMetricsEntries = sessionAppended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    expect((flushMetricsEntries[0].data as any).outcome).toBe("empty");
    expect(piAppended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
  });

  it("still writes the flush-metrics entry via sessionManager when pi.appendEntry is stale (print-mode) during session delivery", async () => {
    // Simulates a stale runtime `pi` reference during print-mode: any call
    // that still routes through pi.appendEntry throws, as it would against a
    // dead/replaced runtime.
    const { handlers, ctx, piAppended, sessionAppended } = await boot({
      separatePiAppended: true,
      piAppendEntry: (push) => (type: string, data?: unknown) => {
        push(type, data);
        throw new Error("simulated stale runtime: pi.appendEntry unavailable");
      },
    });

    await handlers.get("session_start")!({}, ctx);

    // The first prompt after the reload drives a session-delivery flush.
    // Under the pre-fix unconditional pi.appendEntry, this entry is lost to
    // the swallowing try/catch because pi.appendEntry throws above.
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const flushMetricsEntries = sessionAppended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    const fm = flushMetricsEntries[0].data as any;
    expect(fm.outcome).toBe("summarized");
    expect(fm.trigger).toBe("rearmed");

    // Confirms the routing decision, not just a lucky duplicate write: the
    // stale pi.appendEntry must never be the source of this entry.
    expect(piAppended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
  });

  it("includes a persisted summary custom_message entry in the largest-chain-share denominator (G1)", async () => {
    // Component 1 (spec): denominator = per-message chars over the entire
    // branch projection, INCLUDING retained custom_message summary entries.
    // A pre-fix `e.type === "message"` filter drops them, so the chain's
    // share comes out inflated (denominator too small).
    //
    // The custom_message sits between two final text-only assistant
    // messages so it lands outside both the chain range and the open-cycle
    // segment (see src/context-metrics.test.ts's matching pure-level test) --
    // isolating the denominator effect from any open-segment interaction.
    const closedChain = closedChainBranch(1); // user -> assistant toolCall -> toolResult -> final text-only assistant
    const summaryEntry = {
      type: "custom_message",
      customType: "context-prune-summary",
      content: "s".repeat(3000),
      display: false,
      details: {},
      timestamp: new Date().toISOString(),
    };
    const closer = {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now() + 100000 },
    };
    const branch = [...closedChain, summaryEntry, closer];

    const { handlers, commands, notifications, ctx } = await boot({ branch });
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });

    await handlers.get("session_start")!({}, ctx);

    await commands.get("pruner")!("status", ctx);
    const text = notifications[notifications.length - 1] as string;

    const chainChars = closedChain.map((e: any) => JSON.stringify(e.message).length).reduce((a, b) => a + b, 0);
    const totalWithSummary = [...closedChain.map((e: any) => e.message), summaryEntry, closer.message]
      .map((m) => JSON.stringify(m).length)
      .reduce((a, b) => a + b, 0);
    const expectedPct = Math.round((100 * chainChars) / totalWithSummary);
    const inflatedPct = Math.round(
      (100 * chainChars) / closedChain.map((e: any) => JSON.stringify(e.message).length).reduce((a, b) => a + b, 0),
    );

    expect(text).toContain(`chain share:  ${expectedPct}%`);
    expect(expectedPct).toBeLessThan(inflatedPct);
  });

  it("feeds persisted custom_message steers into chain detection via the shared projection (#13)", async () => {
    // A production-feed regression: chain detection/compaction/metrics must
    // all see custom_message entries projected as role "custom" (src/batch-
    // capture.ts projectBranchMessages), not just plain "message" entries.
    // A non-pruner customType (isChainAnchorCustom) opens a chain while idle
    // and anchors resolveRange the same way a user message does; a pruner-
    // namespaced customType (context-prune-*) must NOT anchor one.
    const t0 = new Date().toISOString();
    let t = new Date(t0).getTime();

    const customAnchoredChain: any[] = [
      {
        type: "custom_message",
        customType: "pi-gauntlet-transition-recovery",
        content: [{ type: "text", text: "continue" }],
        timestamp: t0,
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-custom", name: "read", arguments: {} }] },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-custom",
          toolName: "read",
          content: [{ type: "text", text: "x".repeat(400) }],
          timestamp: (t += 1000),
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "done custom" }], timestamp: (t += 1000) },
      },
    ];

    // A second closed, user-anchored chain so the custom-anchored chain above
    // is not the newest/frontier chain (rollingWindow: 0 makes every closed
    // chain not already compressed eligible regardless, but this mirrors a
    // realistic multi-turn session and rules out any "only chain" special case).
    const trailingChain: any[] = [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "do more" }], timestamp: (t += 1000) } },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-trail", name: "read", arguments: {} }] },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-trail",
          toolName: "read",
          content: [{ type: "text", text: "y".repeat(400) }],
          timestamp: (t += 1000),
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "done trailing" }], timestamp: (t += 1000) },
      },
    ];

    const branch = [...customAnchoredChain, ...trailingChain];

    const { handlers, ctx, appended } = await boot({ chainCompressionEnabled: true, rollingWindow: 0, branch });

    await handlers.get("session_start")!({}, ctx);
    await handlers.get("turn_end")!(
      { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex: 2 },
      ctx,
    );
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const chainEntries = appended.filter((e) => e.type === "context-prune-chain");
    const anchoredAtCustom = chainEntries.find(
      (e) => (e.data as any).startUserTimestamp === new Date(t0).getTime(),
    );
    expect(anchoredAtCustom).toBeDefined();
  });

  it("does not let a pruner-namespaced custom_message (context-prune-*) anchor a chain (#13)", async () => {
    const t0 = new Date().toISOString();
    let t = new Date(t0).getTime();

    const pruneSummaryEntry: any[] = [
      {
        type: "custom_message",
        customType: "context-prune-summary",
        content: [{ type: "text", text: "prior summary" }],
        timestamp: t0,
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-p", name: "read", arguments: {} }] },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-p",
          toolName: "read",
          content: [{ type: "text", text: "x".repeat(400) }],
          timestamp: (t += 1000),
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "done p" }], timestamp: (t += 1000) },
      },
    ];

    const { handlers, ctx, appended } = await boot({ chainCompressionEnabled: true, rollingWindow: 0, branch: pruneSummaryEntry });

    await handlers.get("session_start")!({}, ctx);
    await handlers.get("turn_end")!(
      { toolResults: [], message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, turnIndex: 2 },
      ctx,
    );
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const chainEntries = appended.filter((e) => e.type === "context-prune-chain");
    const anchoredAtSummary = chainEntries.find(
      (e) => (e.data as any).startUserTimestamp === new Date(t0).getTime(),
    );
    expect(anchoredAtSummary).toBeUndefined();
  });

  it("frontier-gap trigger fires at turn_end when the un-pruned tail exceeds the threshold (#13)", async () => {
    const { handlers, ctx, notifications, appended } = await boot({
      autoBudgetThreshold: null,
      frontierGapThresholdTokens: 10,
    });

    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });

    await handlers.get("session_start")!({}, ctx);

    // defaultBranch() already carries an unsummarized ~400-char toolResult
    // (~100 tokens), well past the threshold of 10.
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 2,
      },
      ctx,
    );

    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    const fm = flushMetricsEntries[0].data as any;
    expect(fm.trigger).toBe("frontier-gap");
    // defaultBranch's single tc1 call is summarized+indexed by this flush.
    expect(fm.stubCount).toBe(1);
    expect(fm.metrics.frontierGapTokens).toBeGreaterThanOrEqual(10);

    expect(notifications.some((n) => n.includes("un-pruned tail exceeded frontier gap threshold"))).toBe(true);
  });

  it("budget trigger takes precedence over frontier-gap when both conditions are met at turn_end (#13)", async () => {
    const { handlers, ctx, appended } = await boot({
      branch: [],
      autoBudgetThreshold: 0.5,
      frontierGapThresholdTokens: 10,
    });

    await handlers.get("session_start")!({}, ctx);

    // Usage fraction 0.9 crosses the 0.5 budget threshold; the turn's
    // un-pruned tail also crosses the 10-token gap threshold. Budget must win.
    ctx.getContextUsage = () => ({ tokens: 900000, contextWindow: 1000000 });

    await endTurn(handlers, ctx, ctx.sessionManager.getBranch(), budgetSizedTurn("tc1", "tc2"), 2);

    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    expect((flushMetricsEntries[0].data as any).trigger).toBe("budget");
  });

  it("frontier-gap trigger stays inert when frontierGapThresholdTokens is unset (default null), even with a huge un-pruned tail (#13)", async () => {
    const { handlers, ctx, appended } = await boot({
      autoBudgetThreshold: null,
    });

    await handlers.get("session_start")!({}, ctx);
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });

    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 2,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
  });

  it("frontier-gap cadence: a partial-failure flush persists the surviving prefix and advances the frontier; the next gap-triggered flush advances it further (#13)", async () => {
    const { handlers, ctx, appended } = await boot({
      autoBudgetThreshold: null,
      frontierGapThresholdTokens: 10,
      branch: [],
    });

    await handlers.get("session_start")!({}, ctx);
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });

    // Turn 1: branch still empty -> frontierGapTokens is 0 -> no flush, even
    // though this turn's own toolResults are pushed into pendingBatches.
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-warmup", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc-warmup", toolName: "read", content: [{ type: "text", text: "w".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 1,
      },
      ctx,
    );
    expect(appended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);

    // Grow the branch with two independent unindexed batches (tc-a, tc-b) —
    // capturePendingBatches rescans the branch, not the in-memory queue, so
    // this is what actually makes the upcoming flush see two batches.
    let t = Date.now();
    ctx.sessionManager.getBranch().push(...pendingBatchEntries("tc-a", "a".repeat(400), (t += 1000)));
    ctx.sessionManager.getBranch().push(...pendingBatchEntries("tc-b", "b".repeat(400), (t += 1000)));

    let callCount = 0;
    streamImpl = () => {
      callCount++;
      summarizerCalls++;
      if (callCount === 2) return errStream("simulated summarizer failure on second batch");
      return okStream();
    };

    // Turn 2: gap now over threshold (tc-a + tc-b unsummarized) -> flush fires,
    // processes tc-a successfully, tc-b's summarization call fails.
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-a", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc-a", toolName: "read", content: [{ type: "text", text: "a".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 2,
      },
      ctx,
    );

    let frontierEntries = appended.filter((e) => e.type === "context-prune-frontier");
    expect(frontierEntries.length).toBe(1);
    const firstFrontier = frontierEntries[0].data as any;
    expect(firstFrontier.lastAttemptedToolCallId).toBe("tc-a");
    // Turn 2's flush indexed tc-a (1 call) and aliased nothing else.
    const firstMetrics = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect((firstMetrics[0].data as any).stubCount).toBe(1);

    // Grow the branch again (tc-b is still unsummarized/pending after the
    // restore; add tc-c as this turn's new work) — gap stays over threshold.
    ctx.sessionManager.getBranch().push(...pendingBatchEntries("tc-c", "c".repeat(400), (t += 1000)));

    // Turn 3: gap still over threshold -> flush fires again, this time both
    // tc-b (restored) and tc-c succeed (streamImpl only fails on call #2).
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-c", name: "read", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "tc-c", toolName: "read", content: [{ type: "text", text: "c".repeat(400) }], timestamp: Date.now() },
        ],
        turnIndex: 3,
      },
      ctx,
    );

    frontierEntries = appended.filter((e) => e.type === "context-prune-frontier");
    expect(frontierEntries.length).toBe(2);
    const secondFrontier = frontierEntries[1].data as any;
    expect(secondFrontier.lastAttemptedTimestamp).toBeGreaterThan(firstFrontier.lastAttemptedTimestamp);
  });
});

describe("supersede floor cadence (spec 2026-09-07)", () => {
  const PROTECTED_PATH = "/x/skills/a/SKILL.md";
  const PROTECTED_GLOB = "**/skills/**/*.md";

  function protectedRead(id: string, ts: number, text = `content-${id}`): any[] {
    return [
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: PROTECTED_PATH } }] },
      },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], timestamp: ts },
      },
    ];
  }

  function bashCall(id: string, ts: number, text = "x".repeat(400)): any[] {
    return [
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: {} }] } },
      { type: "message", message: { role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }], timestamp: ts } },
    ];
  }

  async function render(branch: any[], handlers: Map<string, any>, ctx: any): Promise<any[]> {
    const rawMessages = branch.filter((e) => e.type === "message").map((e) => e.message);
    const res = await handlers.get("context")!({ messages: rawMessages }, ctx);
    return res?.messages ?? rawMessages;
  }

  function toolResultText(messages: any[], toolCallId: string): string | undefined {
    const m = messages.find((m: any) => m.role === "toolResult" && m.toolCallId === toolCallId);
    if (!m) return undefined;
    return Array.isArray(m.content) ? m.content.map((c: any) => c.text).join("\n") : String(m.content);
  }

  it("no rewrite between two protected reads leaves both verbatim", async () => {
    const branch: any[] = [];
    const { handlers, ctx } = await boot({ protectedPaths: [PROTECTED_GLOB], branch });

    branch.push(...protectedRead("r1", 10));
    await handlers.get("session_start")!({}, ctx);
    // Prime: consumes the session_start floor=0 while only the first read
    // exists (no candidate yet), so it cannot spuriously activate anything.
    await render(branch, handlers, ctx);

    branch.push(...protectedRead("r2", 30));
    // No flush/compression/cold-cache event between the two reads.
    const rendered = await render(branch, handlers, ctx);

    expect(toolResultText(rendered, "r1")).toBe("content-r1");
    expect(toolResultText(rendered, "r2")).toBe("content-r2");
  });

  it("an indexed flush whose unprotected result precedes the older read stubs it", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    branch.push(...bashCall("bash1", 10));
    branch.push(...protectedRead("r1", 20));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime: consume floor=0, single occurrence so far

    branch.push(...protectedRead("r2", 30));

    // Usage jumped since the baseline turn, so this turn_end flushes.
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bash1", name: "bash", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "bash1", toolName: "bash", content: [{ type: "text", text: "x".repeat(400) }], timestamp: 10 },
        ],
        turnIndex: 1,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-index")).toBe(true);

    const rendered = await render(branch, handlers, ctx);
    expect(toolResultText(rendered, "r1")).toBe(supersededStub(PROTECTED_PATH));
    expect(toolResultText(rendered, "r2")).toBe("content-r2");
    // Phase 1 (unrelated to supersede) already stubs bash1's own result.
    expect(toolResultText(rendered, "bash1")).not.toBe("x".repeat(400));
  });

  it("an indexed flush whose unprotected result follows the older read leaves it verbatim (floor is positional)", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    branch.push(...protectedRead("r1", 10));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime

    branch.push(...bashCall("bash1", 20));
    branch.push(...protectedRead("r2", 30));

    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bash1", name: "bash", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "bash1", toolName: "bash", content: [{ type: "text", text: "x".repeat(400) }], timestamp: 20 },
        ],
        turnIndex: 1,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-index")).toBe(true);

    const rendered = await render(branch, handlers, ctx);
    // Floor = 20 (bash1's resultTimestamp); r1's timestamp (10) is before it,
    // so the floor never reaches it even though a real rewrite just happened.
    expect(toolResultText(rendered, "r1")).toBe("content-r1");
    expect(toolResultText(rendered, "r2")).toBe("content-r2");
  });

  it("a protected-only turn sets no floor", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    branch.push(...protectedRead("r1", 10));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime

    branch.push(...protectedRead("r2", 30));

    await handlers.get("turn_end")!(
      {
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "r1", name: "read", arguments: { path: PROTECTED_PATH } },
            { type: "toolCall", id: "r2", name: "read", arguments: { path: PROTECTED_PATH } },
          ],
        },
        toolResults: [
          { role: "toolResult", toolCallId: "r1", toolName: "read", content: [{ type: "text", text: "content-r1" }], timestamp: 10 },
          { role: "toolResult", toolCallId: "r2", toolName: "read", content: [{ type: "text", text: "content-r2" }], timestamp: 30 },
        ],
        turnIndex: 1,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-index")).toBe(false);

    const rendered = await render(branch, handlers, ctx);
    expect(toolResultText(rendered, "r1")).toBe("content-r1");
    expect(toolResultText(rendered, "r2")).toBe("content-r2");
  });

  const COLD_CACHE_EVENTS = ["session_start", "session_tree", "model_select", "session_compact", "thinking_level_select"];

  for (const eventName of COLD_CACHE_EVENTS) {
    it(`${eventName} activates every pending supersession (floor = 0)`, async () => {
      const branch: any[] = [];
      const { handlers, ctx } = await boot({ protectedPaths: [PROTECTED_GLOB], branch });

      branch.push(...protectedRead("r1", 10));
      await handlers.get("session_start")!({}, ctx);
      await render(branch, handlers, ctx); // prime

      branch.push(...protectedRead("r2", 30));
      const beforeEvent = await render(branch, handlers, ctx);
      expect(toolResultText(beforeEvent, "r1")).toBe("content-r1");
      expect(toolResultText(beforeEvent, "r2")).toBe("content-r2");

      await handlers.get(eventName)!({}, ctx);

      const afterEvent = await render(branch, handlers, ctx);
      expect(toolResultText(afterEvent, "r1")).toBe(supersededStub(PROTECTED_PATH));
      expect(toolResultText(afterEvent, "r2")).toBe("content-r2");
    });
  }

  it("stays sticky after cold-cache activation: the older read stays stubbed on a later render with no new event", async () => {
    const branch: any[] = [];
    const { handlers, ctx } = await boot({ protectedPaths: [PROTECTED_GLOB], branch });

    branch.push(...protectedRead("r1", 10));
    await handlers.get("session_start")!({}, ctx);
    await render(branch, handlers, ctx); // prime

    branch.push(...protectedRead("r2", 30));
    await handlers.get("model_select")!({}, ctx);

    const first = await render(branch, handlers, ctx);
    expect(toolResultText(first, "r1")).toBe(supersededStub(PROTECTED_PATH));

    const second = await render(branch, handlers, ctx);
    expect(toolResultText(second, "r1")).toBe(supersededStub(PROTECTED_PATH));
    expect(toolResultText(second, "r2")).toBe("content-r2");
  });

  it("chain compression lowers the floor: the older read stubs inside the compressed chain's <protected-output>, the newer read stays raw", async () => {
    // Chain 0 mixes an unprotected bash call with the OLD protected read in the
    // same turn, so the chain gets a real per-batch summary (a fully-protected
    // chain is intentionally never compressed - chain-compressor.ts fullyProtected
    // guard) while still carrying protectedToolCallIds for the read.
    function closedChain(index: number, extraToolCalls: { id: string; name: string; args: any; text: string }[], startTs: number) {
      const msgs: any[] = [];
      let t = startTs;
      msgs.push({ type: "message", message: { role: "user", content: [{ type: "text", text: `do task ${index}` }], timestamp: t } });
      msgs.push({
        type: "message",
        message: {
          role: "assistant",
          content: extraToolCalls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
        },
      });
      for (const c of extraToolCalls) {
        t += 100;
        msgs.push({
          type: "message",
          message: { role: "toolResult", toolCallId: c.id, toolName: c.name, content: [{ type: "text", text: c.text }], timestamp: t },
        });
      }
      t += 1000;
      msgs.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `done ${index}` }], timestamp: t } });
      return { msgs, startUserTimestamp: startTs };
    }

    const chain0 = closedChain(
      0,
      [
        { id: "c0-bash", name: "bash", args: {}, text: "x".repeat(400) },
        { id: "c0-read", name: "read", args: { path: PROTECTED_PATH }, text: "content-r1" },
      ],
      1000,
    );
    const chain1 = closedChain(1, [{ id: "c1-bash", name: "bash", args: {}, text: "y".repeat(400) }], 5000);
    const chain2 = closedChain(2, [{ id: "c2-bash", name: "bash", args: {}, text: "z".repeat(400) }], 9000);
    const chain3 = closedChain(3, [{ id: "c3-bash", name: "bash", args: {}, text: "w".repeat(400) }], 13000);

    const branch: any[] = [...chain0.msgs, ...chain1.msgs, ...chain2.msgs, ...chain3.msgs];
    const { handlers, ctx, appended } = await boot({
      protectedPaths: [PROTECTED_GLOB],
      chainCompressionEnabled: true,
      rollingWindow: 3,
      branch,
    });

    await handlers.get("session_start")!({}, ctx);
    await render(branch, handlers, ctx); // prime: only one occurrence of the protected path exists so far

    // The first prompt after the reload flushes the recovered work: summarizes
    // the four turns, then compresses whichever chains fall outside rollingWindow=3
    // (chain0, the oldest of four).
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const chainEntries = appended.filter((e) => e.type === "context-prune-chain");
    const chain0Entry = chainEntries.find((e) => (e.data as any).startUserTimestamp === chain0.startUserTimestamp);
    if (!chain0Entry) {
      throw new Error(`chain0 was not compressed - chainEntries: ${JSON.stringify(chainEntries.map((e) => e.data))}`);
    }
    expect(((chain0Entry.data as any).protectedToolCallIds ?? []).includes("c0-read")).toBe(true);

    // The newer read of the same path, added after compression - never indexed,
    // never compressed, must stay the winner.
    branch.push(...protectedRead("r2", 20000));

    const rendered = await render(branch, handlers, ctx);

    const compressedChainMsg = rendered.find(
      (m: any) => m.role === "user" && Array.isArray(m.content) && m.content[0]?.text?.includes(`id="${(chain0Entry.data as any).blockId}"`),
    );
    expect(compressedChainMsg).toBeDefined();
    const chainText = compressedChainMsg.content[0].text as string;
    expect(chainText).toContain('<protected-output tool="read">');
    expect(chainText).toContain(supersededStub(PROTECTED_PATH));

    expect(toolResultText(rendered, "r2")).toBe("content-r2");
  });

  it("a skipped-trivial batch (below minBatchChars) sets no floor", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    // minBatchChars is overridden to 1 in this harness, so an
    // empty result (0 raw chars) is the only way to land below it and take the
    // trivial path instead of an actual LLM call.
    branch.push(...bashCall("bash1", 10, ""));
    branch.push(...protectedRead("r1", 20));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime

    branch.push(...protectedRead("r2", 30));

    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bash1", name: "bash", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "bash1", toolName: "bash", content: [{ type: "text", text: "" }], timestamp: 10 },
        ],
        turnIndex: 1,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-index")).toBe(false);
    const frontierEntries = appended.filter((e) => e.type === "context-prune-frontier");
    expect(frontierEntries.length).toBe(1);
    expect((frontierEntries[0].data as any).outcome).toBe("skipped-trivial");
    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    expect((flushMetricsEntries[0].data as any).outcome).toBe("skipped-trivial");
    expect((flushMetricsEntries[0].data as any).stubCount).toBe(0);

    const rendered = await render(branch, handlers, ctx);
    expect(toolResultText(rendered, "r1")).toBe("content-r1");
    expect(toolResultText(rendered, "r2")).toBe("content-r2");
  });

  it("a partially deduped skipped-trivial batch counts only its alias in stubCount", async () => {
    const R = "R".repeat(400);
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await fireTurn(handlers, ctx, branch, "bashOrig", R, 1);
    expect(appended.some((e) => e.type === "context-prune-index")).toBe(true);

    const assistant = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "bashDup", name: "read", arguments: {} },
        { type: "toolCall", id: "trivial", name: "read", arguments: {} },
      ],
    };
    const toolResults = [
      { role: "toolResult", toolCallId: "bashDup", toolName: "read", content: [{ type: "text", text: R }], timestamp: 90 },
      { role: "toolResult", toolCallId: "trivial", toolName: "read", content: [{ type: "text", text: "" }], timestamp: 91 },
    ];
    branch.push({ type: "message", message: assistant }, ...toolResults.map((message) => ({ type: "message", message })));
    await handlers.get("turn_end")!({ message: assistant, toolResults, turnIndex: 2 }, ctx);

    const aliasEntries = appended.filter((e) => e.type === "context-prune-dedup-alias");
    expect(aliasEntries.length).toBe(1);
    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    const metrics = flushMetricsEntries[flushMetricsEntries.length - 1].data as any;
    expect(metrics.outcome).toBe("skipped-trivial");
    expect(metrics.stubCount).toBe(1);
  });

  it("a skipped-oversized batch (summary longer than raw) sets no floor", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    // A 1-char raw result clears minBatchChars=1 (not trivial) but the mocked
    // summarizer's decorated output is always longer than 1 char, so
    // shouldSkipOversized (index.ts) fires and the batch never indexes.
    branch.push(...bashCall("bash1", 10, "x"));
    branch.push(...protectedRead("r1", 20));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime

    branch.push(...protectedRead("r2", 30));

    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bash1", name: "bash", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "bash1", toolName: "bash", content: [{ type: "text", text: "x" }], timestamp: 10 },
        ],
        turnIndex: 1,
      },
      ctx,
    );

    expect(appended.some((e) => e.type === "context-prune-index")).toBe(false);
    const frontierEntries = appended.filter((e) => e.type === "context-prune-frontier");
    expect(frontierEntries.length).toBe(1);
    expect((frontierEntries[0].data as any).outcome).toBe("skipped-oversized");
    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(flushMetricsEntries.length).toBe(1);
    expect((flushMetricsEntries[0].data as any).outcome).toBe("skipped-oversized");
    expect((flushMetricsEntries[0].data as any).stubCount).toBe(0);

    const rendered = await render(branch, handlers, ctx);
    expect(toolResultText(rendered, "r1")).toBe("content-r1");
    expect(toolResultText(rendered, "r2")).toBe("content-r2");
  });

  it("a dedup alias registered in a fully-deduped (skipped-deduped) batch still lowers the floor", async () => {
    // Batch 1 (turn 1): a real bash result R, flushed and indexed normally.
    // Its own resultTimestamp (500) is deliberately AFTER the older protected
    // read (100), so on its own it could never explain that read's
    // activation. Batch 2 (turn 2) resends the identical bash content at an
    // EARLIER timestamp (90, <= the older read's 100) — content-hash dedup
    // (indexer.lookupByContent/registerDuplicate) turns it into a pure alias,
    // no LLM call, batch outcome skipped-deduped — but the alias's own
    // timestamp still feeds floorSources (index.ts, unconditionally, before
    // the per-batch outcome switch), so it alone must be what activates the
    // supersession, isolating G4's "alias counts regardless of outcome" claim
    // from the ordinary indexed-flush floor path already covered above.
    const R = "R".repeat(400);
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    branch.push(...protectedRead("r_old", 100));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime: single occurrence so far

    branch.push(...bashCall("bashOrig", 500, R));
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bashOrig", name: "bash", arguments: {} }] },
        toolResults: [{ role: "toolResult", toolCallId: "bashOrig", toolName: "bash", content: [{ type: "text", text: R }], timestamp: 500 }],
        turnIndex: 1,
      },
      ctx,
    );
    expect(appended.some((e) => e.type === "context-prune-index")).toBe(true);

    branch.push(...bashCall("bashDup", 90, R));
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bashDup", name: "bash", arguments: {} }] },
        toolResults: [{ role: "toolResult", toolCallId: "bashDup", toolName: "bash", content: [{ type: "text", text: R }], timestamp: 90 }],
        turnIndex: 2,
      },
      ctx,
    );

    const dedupAliasEntries = appended.filter((e) => e.type === "context-prune-dedup-alias");
    expect(dedupAliasEntries.length).toBe(1);
    const frontierEntries = appended.filter((e) => e.type === "context-prune-frontier");
    expect(frontierEntries[frontierEntries.length - 1].data && (frontierEntries[frontierEntries.length - 1].data as any).outcome).toBe(
      "skipped-deduped",
    );
    const flushMetricsEntries = appended.filter((e) => e.type === "context-prune-flush-metrics");
    const dedupMetrics = flushMetricsEntries[flushMetricsEntries.length - 1].data as any;
    expect(dedupMetrics.outcome).toBe("skipped-deduped");
    expect(dedupMetrics.stubCount).toBe(1);
    // The alias's own resultTimestamp (90) is <= the older read's (100) — the
    // property that lets it, alone, explain the activation below.

    branch.push(...protectedRead("r_new", 99999));
    const rendered = await render(branch, handlers, ctx);

    expect(toolResultText(rendered, "r_old")).toBe(supersededStub(PROTECTED_PATH));
    expect(toolResultText(rendered, "r_new")).toBe("content-r_new");
  });

  it("a chain-compression floor (anchor timestamp) is distinguishable from the indexed-result floor", async () => {
    // Every unprotected indexed result across all four chains (5000/7000/8000)
    // is timestamped AFTER the older protected read (100). Only chain0's
    // startUserTimestamp (10, the compression anchor) is timestamped before
    // it — so only compressEligible's separate lowerFloor(startUserTimestamp)
    // call (index.ts, after the per-batch flush's own lowerFloor call) can
    // explain the older read's activation, isolating the chain-anchor floor
    // source from the ordinary indexed-batch floor source already covered
    // above.
    function closedChain(startTs: number, toolCalls: { id: string; name: string; args: any; text: string }[]) {
      const msgs: any[] = [];
      msgs.push({ type: "message", message: { role: "user", content: [{ type: "text", text: `task ${startTs}` }], timestamp: startTs } });
      msgs.push({
        type: "message",
        message: { role: "assistant", content: toolCalls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })) },
      });
      for (const c of toolCalls) {
        msgs.push({
          type: "message",
          message: { role: "toolResult", toolCallId: c.id, toolName: c.name, content: [{ type: "text", text: c.text }], timestamp: (c as any).ts },
        });
      }
      msgs.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `done ${startTs}` }], timestamp: startTs + 1 } });
      return msgs;
    }

    const chain0 = closedChain(10, [{ id: "c0-bash", name: "bash", args: {}, text: "x".repeat(400), ts: 5000 } as any]);
    const chain1 = closedChain(6000, [{ id: "c1-read", name: "read", args: { path: PROTECTED_PATH }, text: "content-r_old", ts: 100 } as any]);
    const chain2 = closedChain(9000, [{ id: "c2-bash", name: "bash", args: {}, text: "y".repeat(400), ts: 7000 } as any]);
    const chain3 = closedChain(13000, [{ id: "c3-bash", name: "bash", args: {}, text: "z".repeat(400), ts: 8000 } as any]);

    const branch: any[] = [...chain0, ...chain1, ...chain2, ...chain3];
    const { handlers, ctx, appended } = await boot({
      protectedPaths: [PROTECTED_GLOB],
      chainCompressionEnabled: true,
      rollingWindow: 3,
      branch,
    });

    await handlers.get("session_start")!({}, ctx);
    await render(branch, handlers, ctx); // prime: only c1-read exists so far, no second occurrence

    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    const chainEntries = appended.filter((e) => e.type === "context-prune-chain");
    const chain0Entry = chainEntries.find((e) => (e.data as any).startUserTimestamp === 10);
    if (!chain0Entry) {
      throw new Error(`chain0 was not compressed - chainEntries: ${JSON.stringify(chainEntries.map((e) => e.data))}`);
    }
    expect((chain0Entry.data as any).startUserTimestamp).toBeLessThanOrEqual(100);

    branch.push(...protectedRead("r_new", 99999));
    const rendered = await render(branch, handlers, ctx);

    expect(toolResultText(rendered, "c1-read")).toBe(supersededStub(PROTECTED_PATH));
    expect(toolResultText(rendered, "r_new")).toBe("content-r_new");
  });

  it("combined lowering is monotonic: a later, higher-timestamp floor source cannot raise floor back up", async () => {
    // The task's suggested shape (one indexed flush + one compression in the
    // same turn) is exercised above by the chain-anchor test; this covers the
    // explicitly-allowed alternative instead: two floor sources, in either
    // order, across separate turns — the low value (10) is set first, the
    // high value (1000) arrives after, and the floor must stay clamped at the
    // min (10), not get overwritten by the later, higher call.
    const branch: any[] = [];
    const { handlers, ctx } = await boot({ protectedPaths: [PROTECTED_GLOB], branch, ...DELTA_LEVER });

    branch.push(...protectedRead("r_mid", 500));
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await render(branch, handlers, ctx); // prime: single occurrence so far

    branch.push(...bashCall("bashLow", 10));
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bashLow", name: "bash", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "bashLow", toolName: "bash", content: [{ type: "text", text: "x".repeat(400) }], timestamp: 10 },
        ],
        turnIndex: 1,
      },
      ctx,
    );

    branch.push(...bashCall("bashHigh", 1000));
    await handlers.get("turn_end")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", id: "bashHigh", name: "bash", arguments: {} }] },
        toolResults: [
          { role: "toolResult", toolCallId: "bashHigh", toolName: "bash", content: [{ type: "text", text: "y".repeat(400) }], timestamp: 1000 },
        ],
        turnIndex: 2,
      },
      ctx,
    );

    branch.push(...protectedRead("r_new", 99999));
    const rendered = await render(branch, handlers, ctx);

    // r_mid (500) sits between the low floor source (10) and the high one
    // (1000): only a floor still clamped at 10 explains its activation.
    expect(toolResultText(rendered, "r_mid")).toBe(supersededStub(PROTECTED_PATH));
    expect(toolResultText(rendered, "r_new")).toBe("content-r_new");
  });
});

describe("session-wide live turn index (#16)", () => {
  it("AC8: pre-fix fixture with frontier 83 flushes one eligible live turn past the frontier", async () => {
    const fixture = readFileSync(join(import.meta.dirname, "fixtures", "gh16-frontier-83.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const { handlers, ctx, appended } = await boot({
      branch: fixture,
      autoBudgetThreshold: null,
      budgetTurnDelta: null,
      frontierGapThresholdTokens: 100,
    });
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });
    await handlers.get("session_start")!({}, ctx);

    await fireTurn(handlers, ctx, ctx.sessionManager.getBranch(), "tc-live", "x".repeat(800), 0);

    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(1);
    expect((fm[0].data as any).trigger).toBe("frontier-gap");
    expect((fm[0].data as any).outcome).toBe("summarized");
    expect((fm[0].data as any).stubCount).toBeGreaterThan(0);

    const frontierEntries = appended.filter((e) => e.type === "context-prune-frontier");
    const next = frontierEntries[frontierEntries.length - 1].data as any;
    expect(next.lastAttemptedTurnIndex).toBeGreaterThanOrEqual(83);
  });

  it("AC1: a new run's first batch survives the frontier and reaches the budget gate", async () => {
    const branch = [...textOnlyTurns(84, 1700000000000), frontierEntry(83, "tc-old")];
    const { handlers, ctx, appended } = await boot({ branch, autoBudgetThreshold: 0.5 });
    ctx.getContextUsage = () => ({ tokens: 900000, contextWindow: 1000000 });
    await handlers.get("session_start")!({}, ctx);
    await endTurn(handlers, ctx, ctx.sessionManager.getBranch(), budgetSizedTurn("tc-new-1", "tc-new-2"), 0);
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(1);
    expect((fm[0].data as any).trigger).toBe("budget");
    expect((fm[0].data as any).trigger).not.toBe("rearmed");
  });

  it("AC2: an already-summarized live batch is still dropped (no re-summarization)", async () => {
    const branch = [...textOnlyTurns(84, 1700000000000), frontierEntry(83, "tc-old")];
    const { handlers, ctx, appended } = await boot({ branch, ...DELTA_LEVER });
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    await fireTurn(handlers, ctx, ctx.sessionManager.getBranch(), "tc-new", "x".repeat(400), 0);
    const callsAfterFirst = summarizerCalls;
    expect(appended.filter((e) => e.type === "context-prune-flush-metrics").length).toBe(1);
    const [assistant, result] = ctx.sessionManager.getBranch().slice(-2);
    await handlers.get("turn_end")!({ message: assistant.message, toolResults: [result.message], turnIndex: 1 }, ctx);
    expect(summarizerCalls).toBe(callsAfterFirst);
    expect(appended.filter((e) => e.type === "context-prune-flush-metrics").length).toBe(1);
  });

  it("AC3: above-frontier live batches in a continuing run keep flushing", async () => {
    const branch = [...textOnlyTurns(84, 1700000000000), frontierEntry(83, "tc-old")];
    const { handlers, ctx, appended } = await boot({ branch, autoBudgetThreshold: 0.5 });
    ctx.getContextUsage = () => ({ tokens: 900000, contextWindow: 1000000 });
    await handlers.get("session_start")!({}, ctx);
    await endTurn(handlers, ctx, ctx.sessionManager.getBranch(), budgetSizedTurn("tc-a1", "tc-a2"), 0);
    await endTurn(handlers, ctx, ctx.sessionManager.getBranch(), budgetSizedTurn("tc-b1", "tc-b2"), 1);
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(2);
    expect((fm[1].data as any).trigger).toBe("budget");
  });

  it("AC4: equal-index partial turn keeps only the suffix after the recorded call", async () => {
    const branch = [...textOnlyTurns(2, 1700000000000), frontierEntry(2, "tc-2")];
    const { handlers, ctx, appended } = await boot({ branch, ...DELTA_LEVER });
    await handlers.get("session_start")!({}, ctx);
    growUsage(ctx);
    const t = Date.now();
    const assistant = { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", id: "tc-1", name: "read", arguments: {} },
      { type: "toolCall", id: "tc-2", name: "read", arguments: {} },
      { type: "toolCall", id: "tc-3", name: "read", arguments: {} },
    ] }, timestamp: t };
    const results = ["tc-1", "tc-2", "tc-3"].map((id, i) => ({
      type: "message", message: { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], timestamp: t + 1 + i },
    }));
    ctx.sessionManager.getBranch().push(assistant, ...results);
    // Ending the same turn twice sets the usage baseline, then flushes.
    for (let i = 0; i < 2; i++) {
      await handlers.get("turn_end")!({ message: assistant.message, toolResults: results.map((r) => r.message), turnIndex: 0 }, ctx);
    }
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(1);
    expect((fm[0].data as any).stubCount).toBe(1);
    const indexEntries = appended.filter((e) => e.type === "context-prune-index");
    const indexPayload = JSON.stringify(indexEntries.map((e) => e.data));
    expect(indexPayload).toContain("tc-3");
    expect(indexPayload).not.toContain("tc-1");
  });

  it("AC7: frontier-gap fires on the second post-reply turn, not before", async () => {
    const branch = [...textOnlyTurns(51, 1700000000000), frontierEntry(50, "tc-old")];
    const { handlers, ctx, appended } = await boot({ branch, autoBudgetThreshold: null, budgetTurnDelta: null, frontierGapThresholdTokens: 1000 });
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });
    await handlers.get("session_start")!({}, ctx);
    await fireTurn(handlers, ctx, ctx.sessionManager.getBranch(), "tc-g1", "g".repeat(3500), 0);
    expect(appended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
    await fireTurn(handlers, ctx, ctx.sessionManager.getBranch(), "tc-g2", "g".repeat(3500), 1);
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(1);
    expect((fm[0].data as any).trigger).toBe("frontier-gap");
  });
});

describe("budget flush floor (#52)", () => {
  // Two turns, so two distinct sub-spill results are pending: the first ends far
  // below every trigger, the second at the usage under test.
  async function endSecondTurn(options: {
    tokens: number;
    contextWindow: number;
    secondResultChars: number;
    frontierGapThresholdTokens?: number;
    metricsFail?: boolean;
  }) {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({
      branch, autoBudgetThreshold: 0.4, budgetTurnDelta: null, frontierGapThresholdTokens: options.frontierGapThresholdTokens ?? null,
    });
    ctx.getContextUsage = () => ({ tokens: 10, contextWindow: options.contextWindow });
    await handlers.get("session_start")!({}, ctx);
    await fireTurn(handlers, ctx, branch, "tc-a", "a".repeat(40_000), 0);

    ctx.getContextUsage = () => ({ tokens: options.tokens, contextWindow: options.contextWindow });
    const metrics = spyOn(contextMetrics, "computeContextMetrics");
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    if (options.metricsFail) metrics.mockImplementation(() => { throw new Error("metrics failed"); });
    try {
      await fireTurn(handlers, ctx, branch, "tc-b", "b".repeat(options.secondResultChars), 1);
      const flushes = appended.filter((e) => e.type === "context-prune-flush-metrics").map((e) => e.data as any);
      return {
        flushes: flushes.map((f) => [f.trigger, f.metrics.frontierGapTokens]),
        metricsCalls: metrics.mock.calls.length,
      };
    } finally {
      metrics.mockRestore();
      consoleError.mockRestore();
    }
  }

  // A started flush samples the metrics once more for its own entry, so a
  // flushing turn makes one gate call plus one entry call.
  it.each([
    ["19,999 pending tokens on a 1M window", { tokens: 301_000, contextWindow: 1_000_000, secondResultChars: 39_996 }, [], 1],
    ["20,000 pending tokens on a 1M window", { tokens: 301_000, contextWindow: 1_000_000, secondResultChars: 40_000 }, [["budget", 20_000]], 2],
    ["usage one token below the 200k-window ceiling", { tokens: 79_999, contextWindow: 200_000, secondResultChars: 40_000 }, [], 0],
    ["usage at the 200k-window ceiling", { tokens: 80_000, contextWindow: 200_000, secondResultChars: 40_000 }, [["budget", 20_000]], 2],
    ["a failed snapshot", { tokens: 301_000, contextWindow: 1_000_000, secondResultChars: 40_000, metricsFail: true }, [], 1],
    ["both gates met", { tokens: 301_000, contextWindow: 1_000_000, secondResultChars: 40_000, frontierGapThresholdTokens: 15_000 }, [["budget", 20_000]], 2],
    ["only the frontier-gap gate met", { tokens: 301_000, contextWindow: 1_000_000, secondResultChars: 39_996, frontierGapThresholdTokens: 15_000 }, [["frontier-gap", 19_999]], 2],
    ["a failed snapshot shared by both gates", { tokens: 301_000, contextWindow: 1_000_000, secondResultChars: 40_000, frontierGapThresholdTokens: 15_000, metricsFail: true }, [], 1],
  ])("turn_end boundary: %s", async (_name, options, flushes, metricsCalls) => {
    expect(await endSecondTurn(options)).toEqual({ flushes, metricsCalls });
  });

  it("labels a budget-sized flush of reload-recovered work \"rearmed\"", async () => {
    const { handlers, ctx, appended } = await boot({ branch: budgetSizedTurn("tc-a", "tc-b"), autoBudgetThreshold: 0.5, budgetTurnDelta: null });
    await handlers.get("session_start")!({}, ctx);
    await endTurn(handlers, ctx, ctx.sessionManager.getBranch(), textOnlyTurns(1, Date.now()).slice(1), 1);
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics").map((e) => e.data as any);
    expect(fm.map((f) => [f.trigger, f.metrics.frontierGapTokens])).toEqual([["rearmed", 20_000]]);
  });

  it("gates, /pruner status, and flush metrics share the model-visible gap, and the footer shows none of it", async () => {
    const branch: any[] = [];
    const { handlers, commands, ctx, appended, notifications } = await boot({
      branch, autoBudgetThreshold: null, budgetTurnDelta: null, frontierGapThresholdTokens: 2000,
    });
    const footer: unknown[] = [];
    ctx.ui.setStatus = (_id: string, text?: string) => footer.push(text);
    await handlers.get("session_start")!({}, ctx);

    // Metadata alone would put the first 1,000-token result past the threshold.
    branch.push = (...entries: any[]) => {
      for (const entry of entries) {
        if (entry.message?.role === "toolResult") entry.message.details = { diff: "d".repeat(40_000) };
      }
      return Array.prototype.push.apply(branch, entries);
    };
    await fireTurn(handlers, ctx, branch, "tc-a", "a".repeat(4000), 0);
    expect(appended.some((e) => e.type === "context-prune-flush-metrics")).toBe(false);
    await commands.get("pruner")!("status", ctx);
    expect(notifications.at(-1)).toContain("frontier gap: 1.0k tokens");

    await fireTurn(handlers, ctx, branch, "tc-b", "b".repeat(4000), 1);
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics").map((e) => e.data as any);
    expect(fm.map((f) => [f.trigger, f.metrics.frontierGapTokens])).toEqual([["frontier-gap", 2000]]);

    expect(footer.length).toBeGreaterThan(0);
    expect(footer.filter((text) => /gap|think|chain/i.test(String(text)))).toEqual([]);
  });
});

describe("sessions without a UI (#29)", () => {
  it("still flushes mid-prompt at turn_end when ctx.hasUI is false", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ branch, ...DELTA_LEVER });
    ctx.hasUI = false;
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);

    await fireTurn(handlers, ctx, branch, "tc-b", "b".repeat(800), 0);

    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(1);
    expect((fm[0].data as any).trigger).toBe("delta");
    expect((fm[0].data as any).outcome).toBe("summarized");
  });
});

describe("purge marker tool_call guard (#33)", () => {
  it.each([{ enabled: true }, { enabled: false }])("blocks a call whose argument is a marker, pruning %j", async (options) => {
    const branch = [{ type: "custom", customType: "context-prune-index", data: {
      backfilled: true,
      refs: [{ shortId: "t22", toolCallId: "call_abc", resultTimestamp: 12 }],
      toolCalls: [{ toolCallId: "call_abc", resultTimestamp: 12, toolName: "bash", args: { command: "pwd" }, resultText: "/repo", isError: false, turnIndex: 1, timestamp: 12 }],
    } }];
    const { handlers, ctx } = await boot({ ...options, branch });
    await handlers.get("session_start")!({}, ctx);
    const toolCall = handlers.get("tool_call")!;

    for (const ref of ["t22", "call_abc"]) {
      const bash = await toolCall(
        { type: "tool_call", toolCallId: "tc-bash", toolName: "bash", input: { command: `<purged-args size="900" ref="${ref}"/>` } },
        ctx,
      );
      expect(bash.block).toBe(true);
      expect(bash.reason).toContain(`context_tree_query({ toolCallIds: ["${ref}"] }), or rewrite it in full.`);
    }

    const write = await toolCall(
      { type: "tool_call", toolCallId: "tc-write", toolName: "write", input: { path: "spec.md", content: "[Errored argument omitted from context (657 chars)]" } },
      ctx,
    );
    expect(write.block).toBe(true);
    expect(write.reason).toContain("content: write the argument in full");

    const subagent = await toolCall(
      {
        type: "tool_call",
        toolCallId: "tc-subagent",
        toolName: "subagent",
        input: { tasks: [
          { agent: "worker", task: " [Argument omitted from context (1887 chars); see paired tool result for recovery ref]\n" },
          { agent: "worker", task: '<purged-args size="1887" ref="t24"/>' },
        ] },
      },
      ctx,
    );
    expect(subagent.block).toBe(true);
    expect(subagent.reason).toContain("tasks[0].task: write the argument in full");
    expect(subagent.reason).toContain('tasks[1].task: ref "t24" is not in session history. Write the argument in full');
    expect(subagent.reason).not.toContain("toolCallIds");
  });

  it("lets a write through when the marker sits inside other text", async () => {
    const { handlers, ctx } = await boot();
    await handlers.get("session_start")!({}, ctx);
    const result = await handlers.get("tool_call")!(
      {
        type: "tool_call",
        toolCallId: "tc-write",
        toolName: "write",
        input: { path: "PRUNING.md", content: 'Markers look like <purged-args size="30000" ref="t6"/> in context.' },
      },
      ctx,
    );
    expect(result).toBeUndefined();
  });
});

describe("final flush after the run settles (#37)", () => {
  const quiet = { autoBudgetThreshold: null, budgetTurnDelta: null } as const;
  const finalReply = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } };
  const settled = { type: "agent_settled", aborted: false };
  const summaryEntries = (appended: AppendedEntry[]) => appended.filter((e) => e.type === "context-prune-summary");
  const flushMetrics = (appended: AppendedEntry[]) =>
    appended.filter((e) => e.type === "context-prune-flush-metrics").map((e) => e.data as any);

  let previousStream: typeof streamImpl;
  beforeEach(() => {
    previousStream = streamImpl;
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    streamImpl = previousStream;
  });

  // A finished run: one tool turn is queued and the final reply is persisted.
  async function finishedRun(options: Parameters<typeof bootExtension>[0] = {}) {
    const branch: any[] = [];
    const harness = await boot({ branch, ...quiet, ...options });
    harness.ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 1000000 });
    // pi's SessionManager appends a custom_message entry to the branch, and pi
    // rebuilds each request from that branch; mirror it so a request built
    // from `branch` holds whatever the flush wrote.
    const recordSummary = harness.ctx.sessionManager.appendCustomMessageEntry;
    harness.ctx.sessionManager.appendCustomMessageEntry = (customType: string, content: string, display: boolean, details?: unknown) => {
      branch.push({ type: "custom_message", customType, content, display, details, timestamp: new Date().toISOString() });
      return recordSummary(customType, content, display, details);
    };
    await harness.handlers.get("session_start")!({}, harness.ctx);
    await fireTurn(harness.handlers, harness.ctx, branch, "tc-s", "s".repeat(800), 0);
    branch.push(finalReply);
    return harness;
  }

  // Every flush attempt ends by writing one flush-metrics entry.
  function nextFlushDone(appended: AppendedEntry[]): Promise<void> {
    return new Promise((resolve) => {
      const push = appended.push;
      appended.push = (...entries: AppendedEntry[]) => {
        const length = push.apply(appended, entries);
        if (entries.some((e) => e.type === "context-prune-flush-metrics")) {
          appended.push = push;
          resolve();
        }
        return length;
      };
    });
  }

  // A summarizer whose response stays outstanding until `release()`.
  function heldSummarizer() {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const seen: { signal?: AbortSignal } = {};
    streamImpl = (_model, _input, opts) => {
      summarizerCalls++;
      seen.signal = opts?.signal;
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          await released;
          return { stopReason: "stop", content: [{ type: "text", text: "[[1:read]] summary" }], usage: USAGE };
        },
      };
    };
    return { release, seen };
  }

  // The summarizer stub settles on promises alone, so a flush that has started
  // reaches its summarizer call, and one that can finish does, within these turns.
  async function drainMicrotasks() {
    for (let i = 0; i < 100; i++) await Promise.resolve();
  }

  async function isSettled(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(() => { done = true; });
    await drainMicrotasks();
    return done;
  }

  const textOf = (m: any) => (Array.isArray(m.content) ? m.content.map((c: any) => c.text).join("\n") : String(m.content));

  async function firstRequest(handlers: Map<string, any>, ctx: any, branch: any[], prompt: string) {
    branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } });
    const res = await handlers.get("context")!({ messages: projectBranchMessages(branch) }, ctx);
    return res.messages as any[];
  }

  function expectPruned(messages: any[], prompt: string) {
    const summaryAt = messages.findIndex((m) => m.role === "custom" && m.customType === "context-prune-summary");
    const promptAt = messages.findIndex((m) => m.role === "user" && textOf(m) === prompt);
    expect(summaryAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeLessThan(promptAt);
    const stubbed = messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc-s");
    expect(textOf(stubbed)).toContain("context_tree_query");
    expect(textOf(stubbed)).not.toContain("s".repeat(800));
  }

  it("the run settles without a summarizer call", async () => {
    const { handlers, ctx, appended } = await finishedRun();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS - 1);

    expect(summarizerCalls).toBe(callsBefore);
    expect(flushMetrics(appended)).toEqual([]);
  });

  it("an idle session is pruned after the delay, and the next prompt pays for no summarizer call", async () => {
    const { handlers, ctx, appended, branch } = await finishedRun();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    const flushed = nextFlushDone(appended);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await flushed;

    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["settled", "summarized"]]);

    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);
    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).length).toBe(1);
    expectPruned(await firstRequest(handlers, ctx, branch, "next"), "next");
  });

  it("a prompt sent while the flush is in flight waits for it and sends no second summarizer request", async () => {
    const { handlers, ctx, appended, branch } = await finishedRun();
    const { release } = heldSummarizer();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    const prompt = handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    expect(await isSettled(prompt)).toBe(false);
    expect(summarizerCalls).toBe(callsBefore + 1);

    release();
    await prompt;

    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["settled", "summarized"]]);
    expectPruned(await firstRequest(handlers, ctx, branch, "next"), "next");
  });

  it("a prompt sent before the flush has started runs it ahead of the first request", async () => {
    const { handlers, ctx, appended, branch } = await finishedRun();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS - 1);
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["next-prompt", "summarized"]]);
    expectPruned(await firstRequest(handlers, ctx, branch, "next"), "next");

    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).length).toBe(1);
  });

  it("a prompt that waited on a failed flush does not retry it", async () => {
    const { handlers, ctx, appended } = await finishedRun();
    const callsBefore = summarizerCalls;
    streamImpl = () => {
      summarizerCalls++;
      return errStream("503 upstream unavailable");
    };

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["settled", "error"]]);
  });

  it("a session shut down before the delay passes sends no summarizer request", async () => {
    const { handlers, ctx, appended } = await finishedRun();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(10);
    await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await drainMicrotasks();

    expect(summarizerCalls).toBe(callsBefore);
    expect(flushMetrics(appended)).toEqual([]);
    expect(summaryEntries(appended)).toEqual([]);
  });

  it("session_shutdown while the flush is in flight aborts it and writes nothing", async () => {
    const { handlers, ctx, appended } = await finishedRun();
    const { release, seen } = heldSummarizer();
    const writtenBefore = appended.length;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    while (!seen.signal) await Promise.resolve();

    // The handler returns while the summarizer response is still outstanding.
    await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, ctx);
    expect(seen.signal.aborted).toBe(true);
    release();
    await drainMicrotasks();

    expect(appended.slice(writtenBefore)).toEqual([]);
  });

  it.each(["session_before_tree", "session_before_compact"])("%s while the flush is in flight aborts it and writes no summary", async (eventName) => {
    const { handlers, ctx, appended } = await finishedRun();
    const { release, seen } = heldSummarizer();

    await handlers.get("agent_settled")!(settled, ctx);
    const flushed = nextFlushDone(appended);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    while (!seen.signal) await Promise.resolve();

    // The handler returns while the summarizer response is still outstanding.
    await handlers.get(eventName)!({ type: eventName, reason: "quit" }, ctx);
    expect(seen.signal.aborted).toBe(true);
    await flushed;
    release();
    await drainMicrotasks();

    expect(summaryEntries(appended)).toEqual([]);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["settled", "error"]]);
  });

  it.each([
    ["session_shutdown", []],
    ["session_before_tree", [["settled", "error"]]],
  ])("a %s abort that lands as the summarizer response arrives still writes no summary", async (eventName, metricsWritten) => {
    const { handlers, ctx, appended } = await finishedRun();
    streamImpl = () => {
      summarizerCalls++;
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          return {
            stopReason: "stop",
            usage: USAGE,
            // Read after the summarizer has stopped racing the abort signal.
            get content() {
              void handlers.get(eventName)!({ type: eventName, reason: "quit" }, ctx);
              return [{ type: "text", text: "[[1:read]] summary" }];
            },
          };
        },
      };
    };

    const callsBefore = summarizerCalls;
    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await drainMicrotasks();

    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(summaryEntries(appended)).toEqual([]);
    expect(appended.some((e) => e.type === "context-prune-index")).toBe(false);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual(metricsWritten);
  });

  it.each(["session_before_tree", "session_before_compact"])("%s returns once the aborted flush has put its batches back, and the next prompt flushes them", async (eventName) => {
    const { handlers, ctx, appended, branch } = await finishedRun();
    const { release, seen } = heldSummarizer();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    while (!seen.signal) await Promise.resolve();
    await handlers.get(eventName)!({ type: eventName }, ctx);

    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["settled", "error"]]);

    release();
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    expect(summarizerCalls).toBe(callsBefore + 2);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["settled", "error"], ["next-prompt", "summarized"]]);
    expectPruned(await firstRequest(handlers, ctx, branch, "next"), "next");
  });

  it("a shutdown during the chain-compression fuse call aborts it and writes no chain entry", async () => {
    const { handlers, ctx, appended } = await boot({
      branch: twoTurnChainBranch(4),
      chainCompressionEnabled: true,
      ...quiet,
    });
    await handlers.get("session_start")!({}, ctx);
    let fuseSignal: AbortSignal | undefined;
    streamImpl = (_model, input, opts) => {
      summarizerCalls++;
      if (!JSON.stringify(input).includes("<sub-task-summaries>")) return okStream();
      fuseSignal = opts?.signal;
      return { async *[Symbol.asyncIterator]() {}, result: () => new Promise(() => {}) };
    };

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    for (let i = 0; i < 1000 && !fuseSignal; i++) await Promise.resolve();
    expect(fuseSignal).toBeDefined();
    const writtenBeforeShutdown = appended.length;
    expect(appended.some((e) => e.type === "context-prune-frontier")).toBe(true);

    await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, ctx);
    expect(fuseSignal!.aborted).toBe(true);
    await drainMicrotasks();

    expect(appended.slice(writtenBeforeShutdown)).toEqual([]);
  });

  describe("once the session has received session_shutdown", () => {
    const shutdown = { type: "session_shutdown", reason: "new" };

    // pi invalidates the ctx once every extension's shutdown handler has
    // returned: its getters throw, while a session manager captured before
    // that still appends to the outgoing session.
    function invalidate(ctx: any) {
      for (const key of ["sessionManager", "ui", "modelRegistry"]) {
        Object.defineProperty(ctx, key, {
          get() {
            throw new Error("This extension ctx is stale after session replacement or reload.");
          },
        });
      }
    }

    it("a prompt starts no flush and reads nothing from the session", async () => {
      const { handlers, ctx, appended } = await finishedRun();
      const callsBefore = summarizerCalls;
      const writtenBefore = appended.length;
      let branchReads = 0;
      const getBranch = ctx.sessionManager.getBranch;
      ctx.sessionManager.getBranch = () => { branchReads++; return getBranch(); };

      await handlers.get("session_shutdown")!(shutdown, ctx);
      await handlers.get("before_agent_start")!({ prompt: "late" }, ctx);

      expect(summarizerCalls).toBe(callsBefore);
      expect(appended.slice(writtenBefore)).toEqual([]);
      expect(branchReads).toBe(0);
    });

    it("a turn whose usage jumps starts no flush", async () => {
      const { handlers, ctx, appended, branch } = await finishedRun(DELTA_LEVER);
      const callsBefore = summarizerCalls;
      const writtenBefore = appended.length;

      await handlers.get("session_shutdown")!(shutdown, ctx);
      ctx.getContextUsage = () => ({ tokens: 600000, contextWindow: 1000000 });
      await fireTurn(handlers, ctx, branch, "tc-late", "l".repeat(800), 1);

      expect(summarizerCalls).toBe(callsBefore);
      expect(appended.slice(writtenBefore)).toEqual([]);
    });

    it("a prompt-start flush in flight is aborted, releases the prompt, and writes nothing", async () => {
      const { handlers, ctx, appended } = await finishedRun({ chainCompressionEnabled: true });
      const { release, seen } = heldSummarizer();
      const callsBefore = summarizerCalls;
      const writtenBefore = appended.length;

      const prompt = handlers.get("before_agent_start")!({ prompt: "late" }, ctx);
      for (let i = 0; i < 1000 && summarizerCalls === callsBefore; i++) await Promise.resolve();
      expect(summarizerCalls).toBe(callsBefore + 1);

      // The ctx goes stale before the aborted flush has unwound.
      const down = handlers.get("session_shutdown")!(shutdown, ctx);
      invalidate(ctx);
      await down;

      expect(seen.signal?.aborted).toBe(true);
      expect(await isSettled(prompt)).toBe(true);
      await prompt;
      release();
      await drainMicrotasks();

      expect(appended.slice(writtenBefore)).toEqual([]);
    });

    it("a prompt waiting on credentials is released before the lookup finishes and writes nothing", async () => {
      const { handlers, ctx, appended } = await finishedRun();
      const callsBefore = summarizerCalls;
      const writtenBefore = appended.length;
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let lookupStarted = false;
      ctx.modelRegistry.getApiKeyAndHeaders = async () => {
        lookupStarted = true;
        await released;
        return { ok: true, apiKey: "test", headers: {} };
      };

      const prompt = handlers.get("before_agent_start")!({ prompt: "late" }, ctx);
      try {
        expect(await isSettled(prompt)).toBe(false);
        expect(lookupStarted).toBe(true);
        expect(summarizerCalls).toBe(callsBefore);

        const down = handlers.get("session_shutdown")!(shutdown, ctx);
        invalidate(ctx);
        await down;

        expect(await isSettled(prompt)).toBe(true);
        await prompt;
        expect(appended.slice(writtenBefore)).toEqual([]);
      } finally {
        release();
        await drainMicrotasks();
      }

      expect(summarizerCalls).toBe(callsBefore);
      expect(appended.slice(writtenBefore)).toEqual([]);
    });

    it("a mid-run flush in flight is aborted, releases the turn, and writes nothing", async () => {
      const { handlers, ctx, appended, branch } = await finishedRun(DELTA_LEVER);
      const { release, seen } = heldSummarizer();
      const callsBefore = summarizerCalls;
      ctx.getContextUsage = () => ({ tokens: 600000, contextWindow: 1000000 });

      const turn = fireTurn(handlers, ctx, branch, "tc-late", "l".repeat(800), 1);
      for (let i = 0; i < 1000 && summarizerCalls === callsBefore; i++) await Promise.resolve();
      expect(summarizerCalls).toBe(callsBefore + 1);
      const writtenBefore = appended.length;

      const down = handlers.get("session_shutdown")!(shutdown, ctx);
      invalidate(ctx);
      await down;

      expect(seen.signal?.aborted).toBe(true);
      expect(await isSettled(turn)).toBe(true);
      await turn;
      release();
      await drainMicrotasks();

      expect(appended.slice(writtenBefore)).toEqual([]);
    });
  });

  it("/pruner off during the delay drops the armed flush", async () => {
    const { handlers, commands, ctx, appended } = await finishedRun();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    await commands.get("pruner")!("off", ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await drainMicrotasks();

    expect(summarizerCalls).toBe(callsBefore);
    expect(flushMetrics(appended)).toEqual([]);
  });

  it("a second settle replaces the armed flush instead of adding one", async () => {
    const { handlers, ctx, appended } = await finishedRun();
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(10);
    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS - 10);
    await drainMicrotasks();
    expect(summarizerCalls).toBe(callsBefore);

    const flushed = nextFlushDone(appended);
    jest.advanceTimersByTime(10);
    await flushed;
    expect(summarizerCalls).toBe(callsBefore + 1);
  });

  it("arms no final flush when ctx.hasUI is false", async () => {
    const { handlers, ctx, appended } = await finishedRun();
    ctx.hasUI = false;
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await drainMicrotasks();

    expect(summarizerCalls).toBe(callsBefore);
    expect(flushMetrics(appended)).toEqual([]);
  });

  it("arms no final flush when the run left nothing pending", async () => {
    const branch: any[] = [];
    const { handlers, ctx, appended } = await boot({ branch, ...quiet });
    await handlers.get("session_start")!({}, ctx);
    const callsBefore = summarizerCalls;

    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await handlers.get("before_agent_start")!({ prompt: "first" }, ctx);

    expect(summarizerCalls).toBe(callsBefore);
    expect(flushMetrics(appended)).toEqual([]);
  });

  it("defers recovered pending work without a UI until a later prompt after a captured run", async () => {
    const { handlers, ctx, appended, branch } = await boot(quiet);
    ctx.hasUI = false;
    branch.push(finalReply);
    const callsBefore = summarizerCalls;
    await handlers.get("session_start")!({}, ctx);

    await handlers.get("before_agent_start")!({ prompt: "first" }, ctx);

    expect(summarizerCalls).toBe(callsBefore);
    expect(appended.filter((e) => ["context-prune-summary", "context-prune-index", "context-prune-frontier"].includes(e.type))).toEqual([]);
    expect(flushMetrics(appended)).toEqual([]);

    branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text: "first" }] } });
    await fireTurn(handlers, ctx, branch, "tc-live", "n".repeat(800), 0);
    branch.push(finalReply);
    await handlers.get("agent_settled")!(settled, ctx);
    jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
    await drainMicrotasks();
    expect(summarizerCalls).toBe(callsBefore);

    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);

    expect(summarizerCalls).toBe(callsBefore + 2);
    expect(summaryEntries(appended)).toHaveLength(2);
    expect(appended.some((e) => e.type === "context-prune-index")).toBe(true);
    expect(appended.some((e) => e.type === "context-prune-frontier")).toBe(true);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome, m.processedBatches])).toEqual([["next-prompt", "summarized", 2]]);
  });

  it("flushes recovered pending work on the first prompt after a reload", async () => {
    const { handlers, ctx, appended } = await boot(quiet);
    ctx.hasUI = true;
    await handlers.get("session_start")!({}, ctx);
    const callsBefore = summarizerCalls;

    await handlers.get("before_agent_start")!({ prompt: "resume" }, ctx);

    expect(summarizerCalls).toBe(callsBefore + 1);
    expect(flushMetrics(appended).map((m) => [m.trigger, m.outcome])).toEqual([["rearmed", "summarized"]]);
  });

  it.each(["/pruner on", "settings Enabled"])("flushes work left by a disabled resume on the first prompt after %s", async (enablePath) => {
    const { handlers, commands, ctx, appended } = await boot({ enabled: false, ...quiet });
    await handlers.get("session_start")!({}, ctx);
    const callsBefore = summarizerCalls;

    await handlers.get("before_agent_start")!({ prompt: "while disabled" }, ctx);
    expect(summarizerCalls).toBe(callsBefore);

    if (enablePath === "/pruner on") {
      await commands.get("pruner")!("on", ctx);
    } else {
      const { initTheme } = await import("@earendil-works/pi-coding-agent");
      const { SettingsList } = await import("@earendil-works/pi-tui");
      initTheme("dark");
      ctx.modelRegistry.getAvailable = () => [];
      let overlay: any;
      ctx.ui.custom = async (factory: any) => {
        overlay = factory(undefined, undefined, undefined, () => {});
      };
      await commands.get("pruner")!("settings", ctx);
      const list = overlay.children.find((child: any) => child instanceof SettingsList);
      let branchReads = 0;
      const getBranch = ctx.sessionManager.getBranch;
      ctx.sessionManager.getBranch = () => { branchReads++; return getBranch(); };

      list.selectItem("enabled");
      overlay.handleInput(" ");
      const readsAfterEnabling = branchReads;
      list.selectItem("showPruneStatusLine");
      overlay.handleInput(" ");
      expect(branchReads).toBe(readsAfterEnabling);
      list.selectItem("enabled");
      overlay.handleInput(" ");
      expect(branchReads).toBe(readsAfterEnabling);
      overlay.handleInput(" ");
    }
    await handlers.get("before_agent_start")!({ prompt: "text only" }, ctx);

    expect(summarizerCalls).toBe(callsBefore + 1);
    const fm = appended.filter((e) => e.type === "context-prune-flush-metrics");
    expect(fm.length).toBe(1);
    expect((fm[0].data as any).trigger).toBe("rearmed");
    expect((fm[0].data as any).outcome).toBe("summarized");
  });
});

describe("warm chain batching provider independence", () => {
  it("applies identical warm chain gating across Anthropic and non-Anthropic providers", async () => {
    const models = [
      { id: "claude-sonnet", provider: "anthropic", api: "anthropic-messages", promptCache: { short: 300, long: 3600 } },
      { id: "gpt-5", provider: "openai", api: "openai-responses" },
    ];
    const results: Array<{ at7: number[]; at8: number[] }> = [];
    const baseBranch8 = closedChainBranch(8);
    // 4 messages per chain in closedChainBranch
    const baseBranch7 = baseBranch8.slice(0, 7 * 4);

    for (const model of models) {
      const run7 = await boot({
        chainCompressionEnabled: true,
        minBatchChains: null,
        branch: structuredClone(baseBranch7),
      });
      run7.ctx.model = model;
      await run7.handlers.get("session_start")!({}, run7.ctx);
      await run7.handlers.get("before_agent_start")!({ prompt: "next" }, run7.ctx);
      const at7 = run7.appended
        .filter((e) => e.type === "context-prune-chain")
        .map((e) => (e.data as any).startUserTimestamp);

      const run8 = await boot({
        chainCompressionEnabled: true,
        minBatchChains: null,
        branch: structuredClone(baseBranch8),
      });
      run8.ctx.model = model;
      await run8.handlers.get("session_start")!({}, run8.ctx);
      await run8.handlers.get("before_agent_start")!({ prompt: "next" }, run8.ctx);
      const at8 = run8.appended
        .filter((e) => e.type === "context-prune-chain")
        .map((e) => (e.data as any).startUserTimestamp);

      results.push({ at7, at8 });
    }

    expect(results[0].at7).toEqual([]);
    expect(results[1].at7).toEqual([]);
    expect(results[0].at8).toHaveLength(5);
    expect(results[1].at8).toEqual(results[0].at8);
  });
});

describe("warm chain batching compatibility with existing pruning mechanisms", () => {
  const PROTECTED_PATH = "/x/skills/a/SKILL.md";
  const PROTECTED_PATH_B = "/x/skills/b/SKILL.md";
  const PROTECTED_GLOB = "**/skills/**/*.md";

  let previousStream: typeof streamImpl;
  beforeEach(() => {
    previousStream = streamImpl;
  });
  afterEach(() => {
    jest.useRealTimers();
    streamImpl = previousStream;
  });

  function makeClosedChain(
    index: number,
    startTs: number,
    opts: { toolName?: string; args?: Record<string, unknown>; text?: string; budgetSized?: boolean } = {},
  ) {
    const id = `tc-${index}`;
    const toolName = opts.toolName ?? "read";
    const text = opts.text ?? "x".repeat(400);
    const user = {
      type: "message",
      message: { role: "user", content: [{ type: "text", text: `do task ${index}` }], timestamp: startTs },
    };
    const assistant = {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id, name: toolName, arguments: opts.args ?? {} }],
        timestamp: startTs + 500,
      },
    };
    const result = {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text }],
        timestamp: startTs + 1000,
      },
    };
    const closing = {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: `done ${index}` }], timestamp: startTs + 1500 },
    };
    if (opts.budgetSized) {
      const [call, ...results] = budgetSizedTurn(id, `${id}-more`);
      results.forEach((entry, i) => { entry.message.timestamp = startTs + 1000 + i; });
      return { entries: [user, call, ...results, closing], assistant: call, result: results[0], results, startTs, id };
    }
    return { entries: [user, assistant, result, closing], assistant, result, results: [result], startTs, id };
  }

  async function runClosedChain(handlers: Map<string, any>, ctx: any, branch: any[], chain: ReturnType<typeof makeClosedChain>) {
    branch.push(...chain.entries);
    await handlers.get("turn_end")!(
      { message: chain.assistant.message, toolResults: [chain.result.message], turnIndex: 0 },
      ctx,
    );
  }

  async function flushAtPrompt(handlers: Map<string, any>, ctx: any) {
    await handlers.get("before_agent_start")!({ prompt: "next" }, ctx);
  }

  async function renderContext(branch: any[], handlers: Map<string, any>, ctx: any): Promise<any[]> {
    const rawMessages = branch.filter((e) => e.type === "message").map((e) => e.message);
    const res = await handlers.get("context")!({ messages: rawMessages }, ctx);
    return res?.messages ?? rawMessages;
  }

  function toolResultText(messages: any[], toolCallId: string): string | undefined {
    const m = messages.find((msg: any) => msg.role === "toolResult" && msg.toolCallId === toolCallId);
    if (!m) return undefined;
    return Array.isArray(m.content) ? m.content.map((c: any) => c.text).join("\n") : String(m.content);
  }

  function nextFlushDone(appended: AppendedEntry[]): Promise<void> {
    return new Promise((resolve) => {
      const push = appended.push;
      appended.push = (...entries: AppendedEntry[]) => {
        const length = push.apply(appended, entries);
        if (entries.some((e) => e.type === "context-prune-flush-metrics")) {
          appended.push = push;
          resolve();
        }
        return length;
      };
    });
  }

  it.each(["auto-budget", "delta", "frontier-gap", "settled"] as const)(
    "%s flush shortens recent tool results while 4-7 chains wait and compresses 5 older chains at 8",
    async (trigger) => {
      if (trigger === "settled") jest.useFakeTimers();

      const branch: any[] = [];
      const baseTs = Date.now() - 100_000;
      for (let i = 0; i < 6; i++) {
        branch.push(...makeClosedChain(i, baseTs + i * 3000).entries);
      }

      const opts: Parameters<typeof bootExtension>[0] = {
        chainCompressionEnabled: true,
        minBatchChains: null,
        branch,
        autoBudgetThreshold: trigger === "auto-budget" ? 0.5 : null,
        budgetTurnDelta: trigger === "delta" ? 0.1 : null,
        frontierGapThresholdTokens: trigger === "frontier-gap" ? 50 : null,
      };

      const { handlers, commands, ctx, appended } = await boot(opts);
      ctx.hasUI = true;
      let ratio = trigger === "auto-budget" ? 0.6 : 0.1;
      ctx.getContextUsage = () => ({ tokens: Math.round(ratio * 1_000_000), contextWindow: 1_000_000 });

      await handlers.get("session_start")!({}, ctx);

      if (trigger === "delta") {
        // Seed previousFraction with a quiet turn so the next jump triggers delta flush.
        const seedChain = makeClosedChain(5, baseTs + 5 * 3000);
        await handlers.get("turn_end")!(
          { message: seedChain.assistant.message, toolResults: [seedChain.result.message], turnIndex: 5 },
          ctx,
        );
        ratio = 0.25;
      }

      const triggerFlushForChain = async (chainIndex: number) => {
        const chain = makeClosedChain(chainIndex, baseTs + chainIndex * 3000, { budgetSized: trigger === "auto-budget" });
        branch.push(...chain.entries);
        if (trigger === "settled") {
          await handlers.get("turn_end")!(
            { message: chain.assistant.message, toolResults: chain.results.map((r) => r.message), turnIndex: chainIndex },
            ctx,
          );
          const done = nextFlushDone(appended);
          await handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx);
          jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
          await done;
          return chain;
        }
        await handlers.get("turn_end")!(
          { message: chain.assistant.message, toolResults: chain.results.map((r) => r.message), turnIndex: chainIndex },
          ctx,
        );
        return chain;
      };

      // 7th closed chain: below default minBatchChains=5 (only 4 beyond rollingWindow=3).
      // Per-batch shortening must still run and stub recent tool results without warm chain compression.
      const chain6 = await triggerFlushForChain(6);
      expect(appended.filter((e) => e.type === "context-prune-index").length).toBeGreaterThan(0);
      expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(0);
      const renderedAt7 = await renderContext(branch, handlers, ctx);
      expect(toolResultText(renderedAt7, chain6.id)).not.toBe(chain6.result.message.content[0].text);

      // 8th closed chain: 5 waiting chains cross default minBatchChains=5 -> compress 5 oldest, keep newest 3 raw.
      if (trigger === "delta") ratio = 0.4;
      await triggerFlushForChain(7);
      const chainEntries = appended.filter((e) => e.type === "context-prune-chain");
      expect(chainEntries).toHaveLength(5);
      expect(chainEntries.map((e) => (e.data as any).startUserTimestamp)).toEqual([
        baseTs + 0 * 3000,
        baseTs + 1 * 3000,
        baseTs + 2 * 3000,
        baseTs + 3 * 3000,
        baseTs + 4 * 3000,
      ]);

      const flushes = appended.filter((e) => e.type === "context-prune-flush-metrics").map((e) => e.data as any);
      if (trigger === "auto-budget") expect(flushes.map((f) => f.trigger)).toEqual(["budget", "budget"]);
      if (trigger === "delta") {
        expect(flushes.map((f) => f.trigger)).toEqual(["delta", "delta"]);
        for (const flush of flushes) expect(flush.metrics.frontierGapTokens).toBeLessThan(20_000);
      }
    },
  );

  it("preserves superseded protected-read two-floor behavior while eligible chains wait", async () => {
    const branch: any[] = [];
    const baseTs = Date.now() - 100_000;

    // Chain 0: contains an older protected read of PROTECTED_PATH plus an unprotected bash call.
    branch.push(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "task 0" }], timestamp: baseTs } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "r-old-1", name: "read", arguments: { path: PROTECTED_PATH } },
            { type: "toolCall", id: "b-0", name: "bash", arguments: {} },
          ],
          timestamp: baseTs + 200,
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "r-old-1",
          toolName: "read",
          content: [{ type: "text", text: "old-skill-v1" }],
          timestamp: baseTs + 500,
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "b-0",
          toolName: "bash",
          content: [{ type: "text", text: "b".repeat(400) }],
          timestamp: baseTs + 800,
        },
      },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done 0" }], timestamp: baseTs + 1000 } },
    );
    // Chains 1..5: normal closed chains.
    for (let i = 1; i <= 5; i++) {
      branch.push(...makeClosedChain(i, baseTs + i * 3000, { toolName: "bash" }).entries);
    }

    const { handlers, ctx, appended } = await boot({
      chainCompressionEnabled: true,
      minBatchChains: null,
      protectedPaths: [PROTECTED_GLOB],
      branch,
      ...DELTA_LEVER,
    });
    await handlers.get("session_start")!({}, ctx);
    await startUsageGrowth(handlers, ctx);
    // Prime: consume session_start floor=0 while only one occurrence of PROTECTED_PATH exists.
    await renderContext(branch, handlers, ctx);

    // Chain 6 (7th closed chain): bash call precedes r-mid-1 (covered by per-batch floor),
    // followed by r-mid-2 (supersedes r-mid-1) and r-old-2 (supersedes r-old-1 whose timestamp precedes the per-batch floor).
    const t6 = baseTs + 6 * 3000;
    const b6Assistant = {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "b-6", name: "bash", arguments: {} },
          { type: "toolCall", id: "r-mid-1", name: "read", arguments: { path: PROTECTED_PATH_B } },
          { type: "toolCall", id: "r-mid-2", name: "read", arguments: { path: PROTECTED_PATH_B } },
          { type: "toolCall", id: "r-old-2", name: "read", arguments: { path: PROTECTED_PATH } },
        ],
        timestamp: t6 + 200,
      },
    };
    const b6Result = {
      type: "message",
      message: { role: "toolResult", toolCallId: "b-6", toolName: "bash", content: [{ type: "text", text: "b".repeat(400) }], timestamp: t6 + 400 },
    };
    const rMid1 = {
      type: "message",
      message: { role: "toolResult", toolCallId: "r-mid-1", toolName: "read", content: [{ type: "text", text: "mid-skill-v1" }], timestamp: t6 + 600 },
    };
    const rMid2 = {
      type: "message",
      message: { role: "toolResult", toolCallId: "r-mid-2", toolName: "read", content: [{ type: "text", text: "mid-skill-v2" }], timestamp: t6 + 800 },
    };
    const rOld2 = {
      type: "message",
      message: { role: "toolResult", toolCallId: "r-old-2", toolName: "read", content: [{ type: "text", text: "old-skill-v2" }], timestamp: t6 + 900 },
    };
    branch.push(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "task 6" }], timestamp: t6 } },
      b6Assistant,
      b6Result,
      rMid1,
      rMid2,
      rOld2,
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done 6" }], timestamp: t6 + 1000 } },
    );
    await handlers.get("turn_end")!(
      {
        message: b6Assistant.message,
        toolResults: [b6Result.message, rMid1.message, rMid2.message, rOld2.message],
        turnIndex: 6,
      },
      ctx,
    );

    // Below warm gate: 0 chains compressed.
    expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(0);
    const renderedAt7 = await renderContext(branch, handlers, ctx);
    // Per-batch floor covered r-mid-1 -> stubbed; r-mid-2 stays verbatim.
    expect(toolResultText(renderedAt7, "r-mid-1")).toBe(supersededStub(PROTECTED_PATH_B));
    expect(toolResultText(renderedAt7, "r-mid-2")).toBe("mid-skill-v2");
    // Older r-old-1 predates the per-batch floor -> stays verbatim until chain-anchor floor lowers!
    expect(toolResultText(renderedAt7, "r-old-1")).toBe("old-skill-v1");
    expect(toolResultText(renderedAt7, "r-old-2")).toBe("old-skill-v2");

    // 8th closed chain crosses minBatchChains=5 -> chain 0 compresses and lowers chain-anchor floor to baseTs.
    const chain7 = makeClosedChain(7, baseTs + 7 * 3000, { toolName: "bash" });
    branch.push(...chain7.entries);
    await handlers.get("turn_end")!(
      { message: chain7.assistant.message, toolResults: [chain7.result.message], turnIndex: 7 },
      ctx,
    );
    expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(5);

    const renderedAt8 = await renderContext(branch, handlers, ctx);
    const serialized = JSON.stringify(renderedAt8);
    expect(serialized).toContain(supersededStub(PROTECTED_PATH));
    expect(serialized).not.toContain("old-skill-v1");
    expect(toolResultText(renderedAt8, "r-old-2")).toBe("old-skill-v2");
  });

  it("preserves protected reads and recovery grace turns while eligible chains wait", async () => {
    const branch: any[] = [];
    const baseTs = Date.now() - 100_000;

    // 8 closed chains:
    // - chain 0: protected read (stays verbatim, uncovered/unindexed if alone, so give it an unprotected sibling or test protected-only)
    // - chain 4 (5th chain, UTG=5 out of 8 -> age=3 <= default recoveryGraceTurns=3): context_tree_query recovery result!
    for (let i = 0; i < 8; i++) {
      if (i === 4) {
        branch.push(
          ...makeClosedChain(i, baseTs + i * 3000, {
            toolName: "context_tree_query",
            text: "recovered-original-payload-" + "r".repeat(300),
          }).entries,
        );
      } else if (i === 7) {
        // Newest chain includes a protected read alongside an unprotected bash call.
        const t = baseTs + i * 3000;
        branch.push(
          { type: "message", message: { role: "user", content: [{ type: "text", text: `task ${i}` }], timestamp: t } },
          {
            type: "message",
            message: {
              role: "assistant",
              content: [
                { type: "toolCall", id: "prot-latest", name: "read", arguments: { path: PROTECTED_PATH } },
                { type: "toolCall", id: "bash-latest", name: "bash", arguments: {} },
              ],
              timestamp: t + 200,
            },
          },
          {
            type: "message",
            message: { role: "toolResult", toolCallId: "prot-latest", toolName: "read", content: [{ type: "text", text: "protected-verbatim" }], timestamp: t + 500 },
          },
          {
            type: "message",
            message: { role: "toolResult", toolCallId: "bash-latest", toolName: "bash", content: [{ type: "text", text: "u".repeat(400) }], timestamp: t + 700 },
          },
          { type: "message", message: { role: "assistant", content: [{ type: "text", text: `done ${i}` }], timestamp: t + 1000 } },
        );
      } else {
        branch.push(...makeClosedChain(i, baseTs + i * 3000, { toolName: "bash" }).entries);
      }
    }

    const { handlers, commands, ctx, appended } = await boot({
      chainCompressionEnabled: true,
      minBatchChains: null,
      protectedPaths: [PROTECTED_GLOB],
      branch,
      autoBudgetThreshold: null,
      budgetTurnDelta: null,
    });
    await handlers.get("session_start")!({}, ctx);
    await flushAtPrompt(handlers, ctx);

    // Beyond rollingWindow=3 are chains 0..4 (5 chains), but chain 4 is in recovery grace (age=3 <= 3),
    // leaving only 4 eligible chains (< 5) -> warm compression defers.
    expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(0);
    const renderedAt8 = await renderContext(branch, handlers, ctx);
    // Protected read stays verbatim while unprotected tool result is shortened.
    expect(toolResultText(renderedAt8, "prot-latest")).toBe("protected-verbatim");
    expect(toolResultText(renderedAt8, "bash-latest")).not.toBe("u".repeat(400));
    // Graced recovery result stays verbatim.
    expect(toolResultText(renderedAt8, "tc-4")).toContain("recovered-original-payload-");

    // Adding a 9th closed chain pushes chain 4's age to 9 - 5 = 4 > 3 (grace expired),
    // so chains 0..5 (6 chains) compress together in one flush.
    await runClosedChain(handlers, ctx, branch, makeClosedChain(8, baseTs + 8 * 3000, { toolName: "bash" }));
    await flushAtPrompt(handlers, ctx);
    expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(6);
  });

  it("counts the five committed chains once when their stats append fails", async () => {
    let chainsWritten = 0;
    let failedStatsAppend = false;
    const { handlers, commands, ctx, notifications } = await boot({
      chainCompressionEnabled: true,
      minBatchChains: null,
      branch: closedChainBranch(8),
      piAppendEntry: (push) => (type, data) => {
        if (type === "context-prune-stats" && chainsWritten === 5 && !failedStatsAppend) {
          failedStatsAppend = true;
          throw new Error("disk full after fifth chain");
        }
        push(type, data);
      },
      sessionAppendCustomEntry: (push) => (type, data) => {
        push(type, data);
        if (type === "context-prune-chain") chainsWritten++;
        return "id";
      },
    });
    await handlers.get("session_start")!({}, ctx);
    await flushAtPrompt(handlers, ctx);
    expect(chainsWritten).toBe(5);
    expect(failedStatsAppend).toBe(true);
    await commands.get("pruner")!("stats", ctx);
    expect(notifications.at(-1)).toMatch(/chains:\s+5 compressed/);
  });

  it("accounts for committed prefix and advances chain-anchor floor once on partial append failure", async () => {
    const branch: any[] = [];
    const baseTs = Date.now() - 100_000;

    // Chain 0 includes an older protected read + unprotected bash call.
    branch.push(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "task 0" }], timestamp: baseTs } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "r-p-1", name: "read", arguments: { path: PROTECTED_PATH } },
            { type: "toolCall", id: "b-p-0", name: "bash", arguments: {} },
          ],
          timestamp: baseTs + 200,
        },
      },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: "r-p-1", toolName: "read", content: [{ type: "text", text: "partial-v1" }], timestamp: baseTs + 500 },
      },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: "b-p-0", toolName: "bash", content: [{ type: "text", text: "b".repeat(400) }], timestamp: baseTs + 700 },
      },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done 0" }], timestamp: baseTs + 1000 } },
    );
    for (let i = 1; i < 7; i++) {
      branch.push(...makeClosedChain(i, baseTs + i * 3000, { toolName: "bash" }).entries);
    }

    let failSecondChain = true;
    let chainWrites = 0;
    const { handlers, commands, ctx, appended } = await boot({
      chainCompressionEnabled: true,
      minBatchChains: null,
      protectedPaths: [PROTECTED_GLOB],
      branch,
      autoBudgetThreshold: null,
      budgetTurnDelta: null,
      sessionAppendCustomEntry: (push) => (type, data) => {
        if (type === "context-prune-chain") {
          chainWrites++;
          if (failSecondChain && chainWrites === 2) {
            throw new Error("disk full on second chain");
          }
        }
        push(type, data);
        return "id";
      },
    });

    await handlers.get("session_start")!({}, ctx);
    await renderContext(branch, handlers, ctx); // prime floor=0

    // Add 8th closed chain containing superseding read r-p-2 and an unprotected bash call.
    const t7 = baseTs + 7 * 3000;
    branch.push(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "task 7" }], timestamp: t7 } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "b-p-7", name: "bash", arguments: {} },
            { type: "toolCall", id: "r-p-2", name: "read", arguments: { path: PROTECTED_PATH } },
          ],
          timestamp: t7 + 200,
        },
      },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: "b-p-7", toolName: "bash", content: [{ type: "text", text: "b".repeat(400) }], timestamp: t7 + 500 },
      },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: "r-p-2", toolName: "read", content: [{ type: "text", text: "partial-v2" }], timestamp: t7 + 700 },
      },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done 7" }], timestamp: t7 + 1000 } },
    );

    await flushAtPrompt(handlers, ctx);

    // First chain stands without rollback; second threw.
    const chainsAfterFailure = appended.filter((e) => e.type === "context-prune-chain");
    expect(chainsAfterFailure).toHaveLength(1);
    expect((chainsAfterFailure[0].data as any).startUserTimestamp).toBe(baseTs);

    // Stats accounted for the committed prefix (1 chain).
    const statsEntries = appended.filter((e) => e.type === "context-prune-stats");
    const lastStats = statsEntries[statsEntries.length - 1]?.data as any;
    expect(lastStats.chainsCompressed).toBe(1);

    // Chain-anchor floor advanced to baseTs so older r-p-1 is now stubbed.
    const rendered = await renderContext(branch, handlers, ctx);
    expect(JSON.stringify(rendered)).toContain(supersededStub(PROTECTED_PATH));
    expect(JSON.stringify(rendered)).not.toContain("partial-v1");

    // Subsequent flush with error cleared does not rewrite chain 0; 4 remaining waiting chains stay below minBatchChains=5.
    failSecondChain = false;
    await runClosedChain(handlers, ctx, branch, makeClosedChain(8, baseTs + 8 * 3000, { toolName: "bash" }));
    await flushAtPrompt(handlers, ctx);
    const chainsAfterRecovery = appended.filter((e) => e.type === "context-prune-chain");
    // Chains 1..5 (5 new chains) compress without duplicating chain 0 -> total 6 unique chains.
    expect(chainsAfterRecovery).toHaveLength(6);
    expect(new Set(chainsAfterRecovery.map((e) => (e.data as any).startUserTimestamp)).size).toBe(6);
  });

  it("prompt arriving during a multi-chain batch flush awaits it, and mid-batch abort leaves written chains intact", async () => {
    jest.useFakeTimers();

    // Case 1: prompt awaits an in-flight multi-chain batch flush and sees all 5 written chains.
    {
      const branch = twoTurnChainBranch(8);
      const { handlers, ctx, appended } = await boot({
        chainCompressionEnabled: true,
        minBatchChains: null,
          autoBudgetThreshold: null,
        budgetTurnDelta: null,
        branch,
      });
      ctx.hasUI = true;
      await handlers.get("session_start")!({}, ctx);

      let fuseCallCount = 0;
      let releaseFirstFuse!: () => void;
      const firstFuseHeld = new Promise<void>((r) => { releaseFirstFuse = r; });
      let firstFuseEntered!: () => void;
      const onFirstFuseEntered = new Promise<void>((r) => { firstFuseEntered = r; });

      streamImpl = (_model, input) => {
        const promptText = JSON.stringify(input);
        const isFuse = promptText.includes("<sub-task-summaries>");
        if (isFuse) {
          fuseCallCount++;
          if (fuseCallCount === 1) {
            firstFuseEntered();
            return {
              async *[Symbol.asyncIterator]() {},
              async result() {
                await firstFuseHeld;
                return { stopReason: "stop", content: [{ type: "text", text: "fused chain" }], usage: USAGE };
              },
            };
          }
        }
        return okStream();
      };

      const flushDone = nextFlushDone(appended);
      await handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx);
      jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
      await onFirstFuseEntered;

      // Prompt arrives while the multi-chain batch flush is held in fuseRangeSummary.
      let promptResolved = false;
      const promptPromise = handlers.get("before_agent_start")!({ prompt: "continue" }, ctx).then(() => {
        promptResolved = true;
      });
      await Promise.resolve();
      expect(promptResolved).toBe(false);

      releaseFirstFuse();
      await Promise.all([flushDone, promptPromise]);
      expect(promptResolved).toBe(true);
      expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(5);
      // Only one flush ran (not duplicated by before_agent_start).
      expect(appended.filter((e) => e.type === "context-prune-flush-metrics")).toHaveLength(1);
    }

    // Case 2: mid-batch abort after chain 0 is written leaves chain 0 intact and remaining chains gated.
    {
      const branch = twoTurnChainBranch(8);
      const { handlers, commands, ctx, appended } = await boot({
        chainCompressionEnabled: true,
        minBatchChains: null,
          autoBudgetThreshold: null,
        budgetTurnDelta: null,
        branch,
      });
      ctx.hasUI = true;
      await handlers.get("session_start")!({}, ctx);

      let fuseCallCount = 0;
      let releaseSecondFuse!: () => void;
      const secondFuseHeld = new Promise<void>((r) => { releaseSecondFuse = r; });
      let secondFuseEntered!: () => void;
      const onSecondFuseEntered = new Promise<void>((r) => { secondFuseEntered = r; });

      streamImpl = (_model, input) => {
        const promptText = JSON.stringify(input);
        const isFuse = promptText.includes("<sub-task-summaries>");
        if (isFuse) {
          fuseCallCount++;
          if (fuseCallCount === 2) {
            secondFuseEntered();
            return {
              async *[Symbol.asyncIterator]() {},
              async result() {
                await secondFuseHeld;
                return { stopReason: "stop", content: [{ type: "text", text: "fused chain 2" }], usage: USAGE };
              },
            };
          }
        }
        return okStream();
      };

      const flushDone = nextFlushDone(appended);
      await handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx);
      jest.advanceTimersByTime(SETTLED_FLUSH_DELAY_MS);
      await onSecondFuseEntered;

      // Chain 0 was already appended before chain 1 entered fuseRangeSummary.
      expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(1);

      // Abort the in-flight flush mid-batch via session_before_tree.
      const abortPromise = handlers.get("session_before_tree")!({}, ctx);
      releaseSecondFuse();
      await Promise.all([flushDone, abortPromise]);

      // Chain 0 stands and unwritten chains 1..4 were not written.
      expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(1);

      const restored = new StatsAccumulator();
      branch.push(...appended
        .filter(({ type }) => type === "context-prune-chain" || type === "context-prune-stats")
        .map(({ type, data }) => ({ type: "custom", customType: type, data })));
      restored.reconstructFromSession(ctx);
      expect(restored.getStats().chainsCompressed).toBe(1);

      // The next flush covers an open chain, so only 4 closed chains wait (< 5) -> still gated!
      streamImpl = () => okStream();
      const [user] = pendingBatchEntries("tc-open", "", Date.now());
      branch.push(user);
      await fireTurn(handlers, ctx, branch, "tc-open", "o".repeat(400), 0);
      await flushAtPrompt(handlers, ctx);
      expect(appended.filter((e) => e.type === "context-prune-flush-metrics")).toHaveLength(2);
      expect(appended.filter((e) => e.type === "context-prune-chain")).toHaveLength(1);
    }
  });
});
