import { describe, expect, it, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  selectEligible,
  compressEligible,
  extractChainRecords,
  buildDeterministicBody,
  isFullyProtectedChain,
} from "./chain-compressor.js";
import type { ChainCompressorIndexerDeps } from "./chain-compressor.js";
import type { ChainRange, ChainCompressionEntry, ToolCallRecord } from "./types.js";
import { CUSTOM_TYPE_CHAIN, CUSTOM_TYPE_INDEX, CUSTOM_TYPE_SUMMARY, INTERNAL_DEFAULTS, QUERY_TOOL_NAME } from "./types.js";
import { detectChains } from "./chain-detector.js";
import { inGraceRecoveryToolCallIds } from "./recovery-grace.js";
import { occKey } from "./occurrence-key.js";
import { captureBatch } from "./batch-capture.js";
import { BlockRefIssuer } from "./block-refs.js";
import { ToolCallIndexer } from "./indexer.js";
import { pruneMessages } from "./pruner.js";
import { blobPathFor, spillOversizedBatch } from "./spill.js";

function closed(startUserTimestamp: number, toolCallIds: string[] = [`tc-${startUserTimestamp}`]): ChainRange {
  return { startUserTimestamp, middleToolCallIds: toolCallIds, finalAssistantTimestamp: startUserTimestamp + 100 };
}

function emptyMiddle(startUserTimestamp: number): ChainRange {
  return { startUserTimestamp, middleToolCallIds: [], finalAssistantTimestamp: startUserTimestamp + 100 };
}

function open(startUserTimestamp: number): ChainRange {
  return { startUserTimestamp, middleToolCallIds: [], finalAssistantTimestamp: null };
}

describe("selectEligible", () => {
  test("empty input → empty output", () => {
    expect(selectEligible([], 3, new Set())).toEqual([]);
  });

  test("chains.length < K → empty", () => {
    expect(selectEligible([closed(100), closed(300)], 3, new Set())).toHaveLength(0);
  });

  test("chains.length === K → empty (window exactly full)", () => {
    expect(selectEligible([closed(100), closed(300), closed(500)], 3, new Set())).toHaveLength(0);
  });

  test("chains.length === K+1 → 1 chain (oldest)", () => {
    const chains = [closed(100), closed(300), closed(500), closed(700)];
    const result = selectEligible(chains, 3, new Set());
    expect(result).toHaveLength(1);
    expect(result[0].startUserTimestamp).toBe(100);
  });

  test("chains.length === K+3 → 3 chains (3 oldest, in input order)", () => {
    const chains = [100, 300, 500, 700, 900, 1100].map((t) => closed(t));
    const result = selectEligible(chains, 3, new Set());
    expect(result).toHaveLength(3);
    expect(result.map((c) => c.startUserTimestamp)).toEqual([100, 300, 500]);
  });

  test("open chains are never returned regardless of position", () => {
    // 4 closed + 1 open; K=3 → only 1 closed oldest eligible (open doesn't count toward window)
    const chains = [closed(100), open(200), closed(500), closed(700), closed(900)];
    const result = selectEligible(chains, 3, new Set());
    expect(result).toHaveLength(1);
    expect(result[0].startUserTimestamp).toBe(100);
  });

  test("already-compressed chains are excluded and don't count toward window", () => {
    // closed: [100, 300, 500, 700], K=1, already={100,300}
    // not-already-compressed closed: [500, 700]; 2 chains, K=1 → take 1 → [500]
    const chains = [closed(100), closed(300), closed(500), closed(700)];
    const result = selectEligible(chains, 1, new Set([100, 300]));
    expect(result).toHaveLength(1);
    expect(result[0].startUserTimestamp).toBe(500);
  });

  test("K=0 → all closed not-already-compressed chains returned", () => {
    const chains = [closed(100), closed(300), closed(500)];
    expect(selectEligible(chains, 0, new Set())).toHaveLength(3);
  });

  test("K=0 with already-compressed → only not-yet-compressed", () => {
    const chains = [closed(100), closed(300), closed(500)];
    const result = selectEligible(chains, 0, new Set([100]));
    expect(result).toHaveLength(2);
    expect(result.map((c) => c.startUserTimestamp)).toEqual([300, 500]);
  });

  test("empty-middle chains never selected regardless of K", () => {
    // Conversational exchanges (no tool calls) must never occupy rolling-window slots.
    const withTools = closed(300, ["tc1", "tc2"]);
    const withTools2 = closed(400, ["tc3"]);
    // K=0 means compress everything eligible; empty-middle chains should still be excluded.
    const result = selectEligible([emptyMiddle(100), emptyMiddle(200), withTools, withTools2], 0, new Set());
    expect(result).toHaveLength(2);
    expect(result.map((c) => c.startUserTimestamp)).toEqual([300, 400]);
    // K=1 — only withTools2 stays in window; withTools is oldest eligible.
    const result2 = selectEligible([emptyMiddle(100), emptyMiddle(200), withTools, withTools2], 1, new Set());
    expect(result2).toHaveLength(1);
    expect(result2[0].startUserTimestamp).toBe(300);
  });
});

describe("compressEligible", () => {
  function makeIndexer(opts: {
    chainEntries?: ChainCompressionEntry[];
    hasSummary?: boolean;
    toolRefs?: string[];
    perBatchSummaries?: string[];
  } = {}): ChainCompressorIndexerDeps {
    return {
      getChainEntries: () => opts.chainEntries ?? [],
      hasPerBatchSummaryCoveringAny: (_ids: string[]) => opts.hasSummary ?? true,
      isDedupAlias: () => false,
      getPerBatchSummariesForToolCallIds: (_ids: string[]) => opts.perBatchSummaries ?? [],
      getToolRefsForToolCallIds: (_ids: string[]) => opts.toolRefs ?? [],
      registerChain: (_entry: ChainCompressionEntry) => {},
      getIndex: () => new Map(),
      backfillChainRecords: async () => [{ shortId: "t1", toolCallId: "c1", resultTimestamp: 1050 }],
    } satisfies ChainCompressorIndexerDeps;
  }

  function makeBlockRefs(ids: string[] = ["b1", "b2", "b3"]) {
    let i = 0;
    return { issue: () => ids[i++] ?? `b${i}` } satisfies Pick<import("./block-refs.js").BlockRefIssuer, "issue">;
  }

  // Covered-path fixtures never take the deterministic branch (hasSummary
  // defaults true), so these three fields are unused at runtime - but
  // CompressEligibleDeps requires them, so the fixture supplies inert defaults.
  const NOOP_BACKFILL_DEPS = {
    messages: [] as any[],
    diagnostics: { report: () => {} },
    backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
  };

  test("compresses eligible chains and returns entries", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const appended: unknown[] = [];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: (_type, data) => appended.push(data),
      now: () => 9999,
      ...NOOP_BACKFILL_DEPS,
    });
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].blockId).toBe("b1");
    expect(result.compressedEntries[0].startUserTimestamp).toBe(100);
    expect(result.compressedEntries[0].compressedAt).toBe(9999);
    expect(appended).toHaveLength(1);
  });

  test("covered-path chain entry pinned shape (identity pin, pre-deterministic-branch)", async () => {
    // Pins the FULL entry shape produced by the existing covered path before
    // the deterministic zero-LLM branch is introduced. Must stay byte-identical.
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const appended: unknown[] = [];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true, toolRefs: ["t1"] }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: (_type, data) => appended.push(data),
      now: () => 42,
    });
    expect(result.compressedEntries).toHaveLength(1);
    const entry = result.compressedEntries[0];
    expect(entry).toEqual({
      blockId: "b1",
      startUserTimestamp: 100,
      droppedToolCallIds: ["tc1"],
      finalAssistantTimestamp: 200,
      toolRefs: ["t1"],
      compressedAt: 42,
    });
    expect(entry.bodySource).toBeUndefined();
    expect(appended[0]).toEqual(entry);
  });

  test("no coverage -> deterministic compression, not a permanent skip", async () => {
    // Was: "skips chain with no summary and records reason". Per spec
    // 2026-08-14, zero coverage now routes to the deterministic zero-LLM
    // branch instead of a terminal skip.
    const chainMessages = [
      { role: "user", timestamp: 100, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 101, content: [{ type: "toolCall", id: "tc1", name: "bash", input: { cmd: "a" } }] },
      { role: "toolResult", toolCallId: "tc1", toolName: "bash", timestamp: 150, isError: false, content: [{ type: "text", text: "out" }] },
      { role: "assistant", timestamp: 200, content: [{ type: "text", text: "done" }] },
    ];
    const chains = [closed(100, ["tc1"]), closed(300, ["tc2"]), closed(500), closed(700)];
    const result = await compressEligible(chains, 3, {
      indexer: {
        ...makeIndexer({ hasSummary: false }),
        getIndex: () => new Map(),
        backfillChainRecords: async () => [{ shortId: "t1", toolCallId: "tc1", resultTimestamp: 1050 }],
      },
      blockRefs: makeBlockRefs(),
      appendEntry: () => {},
      now: () => 1,
      messages: chainMessages,
      diagnostics: { report: () => {} },
      backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
    });
    expect(result.skipped).toHaveLength(0);
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].bodySource).toBe("deterministic");
    expect(result.compressedEntries[0].startUserTimestamp).toBe(100);
  });

  test("reports already-compressed chains in skipped list", async () => {
    const existing: ChainCompressionEntry = {
      blockId: "b1",
      startUserTimestamp: 100,
      droppedToolCallIds: ["tc-100"],
      finalAssistantTimestamp: 200,
      toolRefs: [],
      compressedAt: 0,
    };
    // 4 closed chains, K=3, chain@100 already compressed → none newly eligible
    const chains = [closed(100), closed(300), closed(500), closed(700)];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ chainEntries: [existing] }),
      blockRefs: makeBlockRefs(),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
    });
    // Primary contract: already-compressed chains must never be double-compressed.
    expect(result.compressedEntries).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toEqual({ startUserTimestamp: 100, reason: "already-compressed" });
  });

  test("appendEntry is called with CUSTOM_TYPE_CHAIN as the type argument", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const calls: Array<{ type: string; data: unknown }> = [];
    await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: (type, data) => calls.push({ type, data }),
      now: () => 0,
      ...NOOP_BACKFILL_DEPS,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].type).toBe(CUSTOM_TYPE_CHAIN);
  });

  test("fuses range summary when >=2 per-batch summaries and fuseRange is provided", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const fuseCalls: string[] = [];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true, perBatchSummaries: ["s1", "s2"] }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
      fuseRange: async (text) => {
        fuseCalls.push(text);
        return "FUSED";
      },
    });
    expect(fuseCalls).toEqual(["s1\n\ns2"]);
    expect(result.compressedEntries[0].rangeSummaryText).toBe("FUSED");
  });

  test("does not fuse a single per-batch summary", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    let fuseCalled = false;
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true, perBatchSummaries: ["only-one"] }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
      fuseRange: async () => {
        fuseCalled = true;
        return "FUSED";
      },
    });
    expect(fuseCalled).toBe(false);
    expect(result.compressedEntries[0].rangeSummaryText).toBeUndefined();
  });

  test("fusion returning null falls back to no rangeSummaryText (still compresses)", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true, perBatchSummaries: ["s1", "s2"] }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
      fuseRange: async () => null,
    });
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].rangeSummaryText).toBeUndefined();
  });

  test("fusion throwing is non-fatal — chain still compresses via fallback", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true, perBatchSummaries: ["s1", "s2"] }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
      fuseRange: async () => {
        throw new Error("boom");
      },
    });
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].rangeSummaryText).toBeUndefined();
  });

  test("copies protectedToolCallIds from the range onto the entry when non-empty", async () => {
    const chainWithProtected: ChainRange = {
      startUserTimestamp: 100,
      middleToolCallIds: ["tc1"],
      finalAssistantTimestamp: 200,
      protectedToolCallIds: ["b"],
    };
    const appended: unknown[] = [];
    const result = await compressEligible(
      [chainWithProtected, closed(300), closed(500), closed(700)],
      3,
      {
        indexer: makeIndexer({ hasSummary: true }),
        blockRefs: makeBlockRefs(["b1"]),
        appendEntry: (_type, data) => appended.push(data),
        now: () => 1,
        ...NOOP_BACKFILL_DEPS,
      },
    );
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].protectedToolCallIds).toEqual(["b"]);
    expect((appended[0] as ChainCompressionEntry).protectedToolCallIds).toEqual(["b"]);
  });

  test("omits protectedToolCallIds field entirely when range has none", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
    });
    expect(result.compressedEntries).toHaveLength(1);
    expect("protectedToolCallIds" in result.compressedEntries[0]).toBe(false);
  });

  test("no fuseRange provided → no rangeSummaryText (concat fallback at render)", async () => {
    const chains = [closed(100, ["tc1"]), closed(300), closed(500), closed(700)];
    const result = await compressEligible(chains, 3, {
      indexer: makeIndexer({ hasSummary: true, perBatchSummaries: ["s1", "s2"] }),
      blockRefs: makeBlockRefs(["b1"]),
      appendEntry: () => {},
      now: () => 1,
      ...NOOP_BACKFILL_DEPS,
    });
    expect(result.compressedEntries[0].rangeSummaryText).toBeUndefined();
  });
});

describe("selectEligible - recovery grace deferral", () => {
  const chain = (startTs: number, ids: string[]) =>
    ({
      startUserTimestamp: startTs,
      finalAssistantTimestamp: startTs + 10,
      middleToolCallIds: ids,
      protectedToolCallIds: [],
    }) as any;
  it("defers a chain whose span holds an in-grace recovery id", () => {
    const chains = [chain(1, ["a", "t1"]), chain(2, ["b"])];
    const eligible = selectEligible(chains, 0, new Set(), new Set(["t1"]));
    expect(eligible.map((c) => c.startUserTimestamp)).toEqual([2]);
  });
  it("compresses normally when no in-grace recovery id is present", () => {
    const chains = [chain(1, ["a", "t1"]), chain(2, ["b"])];
    const eligible = selectEligible(chains, 0, new Set(), new Set());
    expect(eligible.map((c) => c.startUserTimestamp)).toEqual([1, 2]);
  });
  it("defers only the grace chain without shrinking the rolling-window buffer", () => {
    // 5 eligible chains, rollingWindow=2 -> the window boundary is at n-W=3, so chains
    // 1,2,3 are candidates for compression and 4,5 sit in the protected buffer.
    // The in-grace id lives on chain 4, which is already outside the compress slice and
    // must not affect it. A pre-slice filter (the bug) removes chain 4 from `candidates`
    // before the boundary is computed, shrinking it to 4 items and shifting the cut to
    // n-W=2 -> wrongly dropping chain 3 too. The fix computes the boundary first, so the
    // in-buffer grace id changes nothing and the compress set stays [1, 2, 3].
    const chains = [chain(1, ["a"]), chain(2, ["b"]), chain(3, ["c"]), chain(4, ["d", "t1"]), chain(5, ["e"])];
    const eligible = selectEligible(chains, 2, new Set(), new Set(["t1"]));
    expect(eligible.map((c) => c.startUserTimestamp)).toEqual([1, 2, 3]);
  });
});

describe("occurrence keys in compression", () => {
  const chain = {
    startUserTimestamp: 1000,
    middleToolCallIds: ["bash_23"],
    middleOccurrenceKeys: ["bash_23@1150"],
    protectedToolCallIds: [],
    finalAssistantTimestamp: 1200,
  };

  test("summary/toolRef lookups receive occurrence keys, not bare ids", async () => {
    const asked: string[][] = [];
    const deps = {
      indexer: {
        getChainEntries: () => [],
        hasPerBatchSummaryCoveringAny: (ids: string[]) => (asked.push(ids), true),
        getPerBatchSummariesForToolCallIds: (ids: string[]) => (asked.push(ids), ["s1"]),
        getToolRefsForToolCallIds: (ids: string[]) => (asked.push(ids), ["t1"]),
        registerChain: () => {},
      },
      blockRefs: { issue: () => "b1" },
      appendEntry: () => {},
      now: () => 5000,
    };
    await compressEligible([chain as any], 0, deps as any);
    expect(asked).toEqual([["bash_23@1150"], ["bash_23@1150"]]);
  });

  test("persists droppedOccurrenceKeys alongside droppedToolCallIds", async () => {
    const appended: any[] = [];
    const deps = {
      indexer: {
        getChainEntries: () => [],
        hasPerBatchSummaryCoveringAny: () => true,
        getPerBatchSummariesForToolCallIds: () => ["s1"],
        getToolRefsForToolCallIds: () => ["t1"],
        registerChain: () => {},
      },
      blockRefs: { issue: () => "b1" },
      appendEntry: (_t: string, data: unknown) => appended.push(data),
      now: () => 5000,
    };
    const { compressedEntries } = await compressEligible([chain as any], 0, deps as any);
    expect(compressedEntries[0].droppedToolCallIds).toEqual(["bash_23"]);
    expect(compressedEntries[0].droppedOccurrenceKeys).toEqual(["bash_23@1150"]);
    expect((appended[0] as any).droppedOccurrenceKeys).toEqual(["bash_23@1150"]);
  });

  test("a chain without middleOccurrenceKeys falls back to bare ids", async () => {
    const deps = {
      indexer: {
        getChainEntries: () => [],
        hasPerBatchSummaryCoveringAny: () => true,
        getPerBatchSummariesForToolCallIds: () => ["s1"],
        getToolRefsForToolCallIds: () => ["t1"],
        registerChain: () => {},
      },
      blockRefs: { issue: () => "b1" },
      appendEntry: () => {},
      now: () => 5000,
    };
    const { compressedEntries } = await compressEligible(
      [{ ...chain, middleOccurrenceKeys: undefined } as any],
      0,
      deps as any,
    );
    expect(compressedEntries[0].droppedOccurrenceKeys).toBeUndefined();
  });
});

describe("selectEligible - recovery grace wiring (production boundary)", () => {
  // Crosses the real boundary: real detectChains() + real inGraceRecoveryToolCallIds()
  // feed real selectEligible(). Hand-injecting bare ids (as the suite above does) hides
  // the format mismatch this test pins down.
  it("does not compress a chain whose recovery-query result is still in grace", () => {
    const messages = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "u1" }] },
      {
        role: "assistant",
        timestamp: 1,
        content: [{ type: "toolCall", id: "t1", name: "context_tree_query", input: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "context_tree_query",
        timestamp: 100,
        content: [{ type: "text", text: "recovered" }],
      },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "done" }] },
      { role: "user", timestamp: 3, content: [{ type: "text", text: "u2" }] },
      { role: "assistant", timestamp: 3, content: [{ type: "toolCall", id: "b", name: "bash", input: {} }] },
      {
        role: "toolResult",
        toolCallId: "b",
        toolName: "bash",
        timestamp: 200,
        content: [{ type: "text", text: "ok" }],
      },
      { role: "assistant", timestamp: 4, content: [{ type: "text", text: "done2" }] },
    ];

    const chains = detectChains(messages);
    expect(chains.map((c) => c.startUserTimestamp)).toEqual([1, 3]);

    const inGrace = inGraceRecoveryToolCallIds(messages, 3);
    expect([...inGrace]).toEqual(["t1@100"]);

    const eligible = selectEligible(chains, 0, new Set(), inGrace);
    expect(eligible.map((c) => c.startUserTimestamp)).toEqual([3]);
  });

  test.each([
    [QUERY_TOOL_NAME, 3],
    ["codemode", 3],
    [QUERY_TOOL_NAME, 4],
    ["codemode", 4],
  ] as const)("recovery chain for %s at age %i defers only within grace", (toolName, age) => {
    const messages = [
      { role: "user", timestamp: 1000, content: [{ type: "text", text: "Recover evidence." }] },
      { role: "assistant", timestamp: 1001, content: [{ type: "toolCall", id: "lookup", name: toolName, arguments: {} }] },
      {
        role: "toolResult", toolCallId: "lookup", toolName, timestamp: 1002, isError: false,
        content: [{ type: "text", text: "Recovered evidence and other script output." }],
        ...(toolName === "codemode" ? {
          nestedCalls: { complete: true, calls: [{ id: "inner-query", name: QUERY_TOOL_NAME, arguments: {}, status: "ok" }] },
        } : {}),
      },
      { role: "assistant", timestamp: 1003, content: [{ type: "text", text: "Recovered." }] },
      { role: "user", timestamp: 2000, content: [{ type: "text", text: "Read something else." }] },
      { role: "assistant", timestamp: 2001, content: [{ type: "toolCall", id: "lookup", name: "codemode", arguments: {} }] },
      {
        role: "toolResult", toolCallId: "lookup", toolName: "codemode", timestamp: 2002, isError: false,
        content: [{ type: "text", text: "Ordinary script output." }],
        nestedCalls: { complete: true, calls: [{ id: "inner-read", name: "read", arguments: { path: "other.txt" }, status: "ok" }] },
      },
      { role: "assistant", timestamp: 2003, content: [{ type: "text", text: "Read." }] },
      ...Array.from({ length: age - 1 }, (_, i) => ({
        role: "user", timestamp: 3000 + i, content: [{ type: "text", text: "Continue." }],
      })),
    ];
    const chains = detectChains(messages);
    const closedChains = chains.filter((c) => c.finalAssistantTimestamp !== null);
    expect(closedChains.map((c) => c.startUserTimestamp)).toEqual([1000, 2000]);
    expect(closedChains.map((c) => c.finalAssistantTimestamp)).toEqual([1003, 2003]);
    expect(closedChains.map((c) => c.middleOccurrenceKeys)).toEqual([["lookup@1002"], ["lookup@2002"]]);
    expect(selectEligible(chains, 0, new Set()).map((c) => c.startUserTimestamp)).toEqual([1000, 2000]);

    const inGrace = inGraceRecoveryToolCallIds(messages, 3);
    const eligible = selectEligible(chains, 0, new Set(), inGrace);
    expect(eligible.map((c) => c.startUserTimestamp)).toEqual(age === 3 ? [2000] : [1000, 2000]);
  });
});

describe("extractChainRecords", () => {
  function messages() {
    return [
      { role: "user", timestamp: 1000, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 1001, content: [{ type: "toolCall", id: "c1", name: "bash", input: { cmd: "a" } }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", timestamp: 1050, isError: false, content: [{ type: "text", text: "out1" }] },
      { role: "assistant", timestamp: 1002, content: [{ type: "toolCall", id: "c2", name: "read", input: { path: "x" } }] },
      { role: "toolResult", toolCallId: "c2", toolName: "read", timestamp: 1150, isError: false, content: [{ type: "text", text: "out2" }] },
      { role: "assistant", timestamp: 1200, content: [{ type: "text", text: "done" }] },
    ];
  }
  const chain = { startUserTimestamp: 1000, finalAssistantTimestamp: 1200, protectedToolCallIds: [] as string[] };

  test("happy path: 2 middle calls -> 2 records with resultTimestamp/turnIndex/resultText", () => {
    const records = extractChainRecords(messages(), chain, () => false);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      toolCallId: "c1",
      toolName: "bash",
      args: { cmd: "a" },
      resultText: "out1",
      isError: false,
      turnIndex: -1,
      timestamp: 1050,
      resultTimestamp: 1050,
    });
    expect(records[1]).toEqual({
      toolCallId: "c2",
      toolName: "read",
      args: { path: "x" },
      resultText: "out2",
      isError: false,
      turnIndex: -1,
      timestamp: 1150,
      resultTimestamp: 1150,
    });
  });

  test("excludes protected and already-indexed occurrence keys", () => {
    const protectedChain = { ...chain, protectedToolCallIds: ["c1"] };
    const indexedKey = occKey("c2", 1150);
    const records = extractChainRecords(messages(), protectedChain, (k) => k === indexedKey);
    expect(records).toHaveLength(0);
  });

  test("falls back to block.args when block.input is absent (batch-capture parity)", () => {
    const msgs = [
      { role: "user", timestamp: 1000, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 1001, content: [{ type: "toolCall", id: "c1", name: "bash", args: { cmd: "a" } }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", timestamp: 1050, isError: false, content: [{ type: "text", text: "out1" }] },
      { role: "assistant", timestamp: 1200, content: [{ type: "text", text: "done" }] },
    ];
    const records = extractChainRecords(msgs, { ...chain, finalAssistantTimestamp: 1200 }, () => false);
    expect(records).toHaveLength(1);
    expect(records[0].args).toEqual({ cmd: "a" });
  });
});

describe("buildDeterministicBody", () => {
  function record(overrides: Partial<ToolCallRecord>): ToolCallRecord {
    return {
      toolCallId: "x",
      toolName: "bash",
      args: {},
      resultText: "",
      isError: false,
      turnIndex: -1,
      timestamp: 0,
      ...overrides,
    };
  }

  test("full grammar pin", () => {
    const records = [
      record({ toolCallId: "a1", toolName: "bash", args: { cmd: "ls" }, resultText: "r1", timestamp: 1000, resultTimestamp: 1000 }),
      record({ toolCallId: "a2", toolName: "bash", args: { cmd: "pwd" }, resultText: "r2", timestamp: 2000, resultTimestamp: 2000 }),
      record({ toolCallId: "a3", toolName: "read", args: { path: "f" }, resultText: "r3", timestamp: 3000, resultTimestamp: 3000 }),
    ];
    const body = buildDeterministicBody(records, ["t1", "t2", "t3"]);
    expect(body).toBe(
      [
        "Deterministic chain compression (no per-batch summary existed for this span; raw outputs recoverable via context_tree_query).",
        "Calls: 3",
        "Tools: bash x2, read x1",
        `Span: ${new Date(1000).toISOString()} -> ${new Date(3000).toISOString()} (2s)`,
        'First: bash {"cmd":"ls"}',
        'Last: read {"path":"f"}',
        "Refs: t1, t2, t3",
      ].join("\n"),
    );
  });

  test("sorts/spans by resultTimestamp when it differs from timestamp", () => {
    // timestamp order is reversed vs resultTimestamp order; resultTimestamp must win.
    const records = [
      record({ toolCallId: "a1", toolName: "bash", args: { cmd: "ls" }, timestamp: 9000, resultTimestamp: 1000 }),
      record({ toolCallId: "a2", toolName: "read", args: { path: "f" }, timestamp: 1000, resultTimestamp: 9000 }),
    ];
    const body = buildDeterministicBody(records, ["t1", "t2"]);
    expect(body).toContain("First: bash ");
    expect(body).toContain("Last: read ");
    expect(body).toContain(`Span: ${new Date(1000).toISOString()} -> ${new Date(9000).toISOString()} (8s)`);
  });

  test("empty toolRefs falls back to bare toolCallIds for the Refs line", () => {
    const records = [
      record({ toolCallId: "a1", toolName: "bash", timestamp: 1000 }),
      record({ toolCallId: "a2", toolName: "read", timestamp: 2000 }),
    ];
    const body = buildDeterministicBody(records, []);
    expect(body).toContain("Refs: a1, a2");
  });

  test("300-char args excerpt is capped at 200 chars + '...'", () => {
    const longArgs = { s: "a".repeat(300) };
    const records = [record({ toolName: "bash", args: longArgs, timestamp: 0 })];
    const body = buildDeterministicBody(records, ["t1"]);
    const firstLine = body.split("\n").find((l) => l.startsWith("First: "))!;
    const excerptText = firstLine.slice("First: bash ".length);
    expect(excerptText).toHaveLength(203);
    expect(excerptText.endsWith("...")).toBe(true);
  });

  test("empty-args chain still produces a non-empty body with Calls/Tools/Span lines", () => {
    const records = [record({ toolName: "bash", args: {}, resultText: "", timestamp: 500 })];
    const body = buildDeterministicBody(records, ["t1"]);
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain("Calls: 1");
    expect(body).toContain("Tools: bash x1");
    expect(body).toContain("Span:");
  });
});

describe("compressEligible - deterministic zero-LLM branch", () => {
  function chainMessages() {
    return [
      { role: "user", timestamp: 1000, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 1001, content: [{ type: "toolCall", id: "c1", name: "bash", input: { cmd: "a" } }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", timestamp: 1050, isError: false, content: [{ type: "text", text: "out1" }] },
      { role: "assistant", timestamp: 1002, content: [{ type: "toolCall", id: "c2", name: "read", input: { path: "x" } }] },
      { role: "toolResult", toolCallId: "c2", toolName: "read", timestamp: 1150, isError: false, content: [{ type: "text", text: "out2" }] },
      { role: "assistant", timestamp: 1200, content: [{ type: "text", text: "done" }] },
    ];
  }

  function uncoveredChain(): ChainRange {
    return {
      startUserTimestamp: 1000,
      middleToolCallIds: ["c1", "c2"],
      finalAssistantTimestamp: 1200,
      protectedToolCallIds: [],
    };
  }

  function makeDeterministicDeps(opts: {
    messages?: any[];
    indexRecords?: Map<string, ToolCallRecord>;
    backfillImpl?: (records: ToolCallRecord[], opts: unknown) => Promise<import("./types.js").SummaryToolCallRef[]>;
    toolRefs?: string[];
    diagnosticsReport?: (kind: string, dedupKey: string, detail: string) => void;
    fuseRange?: (text: string) => Promise<string | null>;
  } = {}) {
    const backfillCalls: Array<{ records: ToolCallRecord[]; opts: unknown }> = [];
    const registerChainCalls: ChainCompressionEntry[] = [];
    const appended: unknown[] = [];
    const deps = {
      indexer: {
        getChainEntries: () => [],
        hasPerBatchSummaryCoveringAny: () => false,
        isDedupAlias: (_key: string) => false,
        getPerBatchSummariesForToolCallIds: () => [],
        getToolRefsForToolCallIds: () => opts.toolRefs ?? ["t1", "t2"],
        registerChain: (entry: ChainCompressionEntry) => registerChainCalls.push(entry),
        getIndex: () => opts.indexRecords ?? new Map<string, ToolCallRecord>(),
        backfillChainRecords: async (records: ToolCallRecord[], backfillOpts: unknown) => {
          backfillCalls.push({ records, opts: backfillOpts });
          if (opts.backfillImpl) return opts.backfillImpl(records, backfillOpts);
          return [
            { shortId: "t1", toolCallId: "c1", resultTimestamp: 1050 },
            { shortId: "t2", toolCallId: "c2", resultTimestamp: 1150 },
          ];
        },
      } satisfies ChainCompressorIndexerDeps,
      blockRefs: { issue: () => "b1" } satisfies Pick<import("./block-refs.js").BlockRefIssuer, "issue">,
      appendEntry: (_type: string, data: unknown) => appended.push(data),
      now: () => 1,
      fuseRange: opts.fuseRange,
      messages: opts.messages ?? chainMessages(),
      diagnostics: { report: opts.diagnosticsReport ?? (() => {}) },
      backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
    };
    return { deps, backfillCalls, registerChainCalls, appended };
  }

  test("compresses an uncovered chain with a deterministic body", async () => {
    let fuseCalled = false;
    const { deps, backfillCalls, registerChainCalls } = makeDeterministicDeps({
      fuseRange: async () => {
        fuseCalled = true;
        return "FUSED";
      },
    });
    const result = await compressEligible(
      [{ ...uncoveredChain(), protectedToolCallIds: ["c2"] }],
      0,
      deps as any,
    );
    expect(result.compressedEntries).toHaveLength(1);
    const entry = result.compressedEntries[0];
    expect(entry.bodySource).toBe("deterministic");
    expect(entry.rangeSummaryText).toBeTruthy();
    expect(entry.toolRefs).toEqual(["t1", "t2"]);
    expect(fuseCalled).toBe(false);
    expect(backfillCalls).toHaveLength(1);
    expect(backfillCalls[0].records).toHaveLength(1);
    expect(backfillCalls[0].records.map((r) => r.toolCallId)).not.toContain("c2");
    expect(registerChainCalls).toHaveLength(1);
  });

  test.each([false, true])("idle retention uses summary coverage, not index membership (covered=%s)", async (covered) => {
    const messages = chainMessages();
    const keys = [occKey("c1", 1050), occKey("c2", 1150)];
    const records = extractChainRecords(messages, uncoveredChain(), () => false);
    const { deps, backfillCalls } = makeDeterministicDeps({
      messages, indexRecords: new Map(records.map((r, i) => [keys[i], r])),
    });
    deps.indexer.hasPerBatchSummaryCoveringAny = (lookup: string[] = []) => covered && lookup.includes(keys[0]);
    const result = await compressEligible(
      [{ ...uncoveredChain(), middleOccurrenceKeys: keys }], 0, { ...deps, literalSummary: true } as any,
    );
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].protectedToolCallIds).toEqual(covered ? [keys[1]] : keys);
    expect(result.compressedEntries[0].bodySource).toBe(covered ? undefined : "deterministic");
    expect(backfillCalls).toHaveLength(0);
  });

  test("custom-anchored uncovered chain still compresses deterministically and backfills", async () => {
    const messages = [
      { role: "custom", customType: "pi-gauntlet-transition-recovery", timestamp: 1000 },
      { role: "assistant", timestamp: 1001, content: [{ type: "toolCall", id: "c1", name: "bash", input: { cmd: "a" } }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", timestamp: 1050, isError: false, content: [{ type: "text", text: "out1" }] },
      { role: "assistant", timestamp: 1002, content: [{ type: "toolCall", id: "c2", name: "read", input: { path: "x" } }] },
      { role: "toolResult", toolCallId: "c2", toolName: "read", timestamp: 1150, isError: false, content: [{ type: "text", text: "out2" }] },
      { role: "assistant", timestamp: 1200, content: [{ type: "text", text: "done" }] },
    ];
    const { deps, backfillCalls } = makeDeterministicDeps({ messages });
    const result = await compressEligible([uncoveredChain()], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].bodySource).toBe("deterministic");
    expect(result.compressedEntries[0].startUserTimestamp).toBe(1000);
    expect(backfillCalls).toHaveLength(1);
  });

  test("covered path is untouched: backfill never invoked, entry matches identity pin", async () => {
    const { deps, backfillCalls } = makeDeterministicDeps();
    // Override to simulate coverage so the covered branch (not the deterministic one) runs.
    (deps.indexer as any).hasPerBatchSummaryCoveringAny = () => true;
    (deps.indexer as any).getToolRefsForToolCallIds = () => ["t1"];
    const chain: ChainRange = {
      startUserTimestamp: 100,
      middleToolCallIds: ["tc1"],
      finalAssistantTimestamp: 200,
      protectedToolCallIds: [],
    };
    const result = await compressEligible([chain], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(1);
    const entry = result.compressedEntries[0];
    expect(entry).toEqual({
      blockId: "b1",
      startUserTimestamp: 100,
      droppedToolCallIds: ["tc1"],
      finalAssistantTimestamp: 200,
      toolRefs: ["t1"],
      compressedAt: 1,
    });
    expect(backfillCalls).toHaveLength(0);
  });

  test("fail-closed: backfillChainRecords rejecting keeps the no-summary skip", async () => {
    const { deps, registerChainCalls, appended } = makeDeterministicDeps({
      backfillImpl: async () => {
        throw new Error("spill failed");
      },
    });
    const result = await compressEligible([uncoveredChain()], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(0);
    expect(result.skipped).toEqual([{ startUserTimestamp: 1000, reason: "no-summary" }]);
    expect(registerChainCalls).toHaveLength(0);
    expect(appended).toHaveLength(0);
  });

  test("an abort during backfill writes no index entry and stops before the next chain", async () => {
    const abort = new AbortController();
    const { deps, backfillCalls, registerChainCalls, appended } = makeDeterministicDeps({
      backfillImpl: async (_records, backfillOpts) => {
        // The real indexer awaits spill file I/O before it appends the index entry.
        await Promise.resolve();
        abort.abort();
        (backfillOpts as { appendEntry: (type: string, data: unknown) => void }).appendEntry(CUSTOM_TYPE_INDEX, {});
        return [];
      },
    });
    const laterMessages = [
      { role: "user", timestamp: 2000, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 2001, content: [{ type: "toolCall", id: "c3", name: "bash", input: { cmd: "b" } }] },
      { role: "toolResult", toolCallId: "c3", toolName: "bash", timestamp: 2050, isError: false, content: [{ type: "text", text: "out3" }] },
      { role: "assistant", timestamp: 2200, content: [{ type: "text", text: "done" }] },
    ];
    const laterChain = { ...uncoveredChain(), startUserTimestamp: 2000, middleToolCallIds: ["c3"], finalAssistantTimestamp: 2200 };
    const result = await compressEligible(
      [uncoveredChain(), laterChain],
      0,
      { ...deps, messages: [...chainMessages(), ...laterMessages], signal: abort.signal } as any,
    );
    expect(appended).toHaveLength(0);
    expect(registerChainCalls).toHaveLength(0);
    expect(result.compressedEntries).toHaveLength(0);
    expect(result.skipped).toEqual([]);
    expect(backfillCalls).toHaveLength(1);
  });

  test("retry discriminator: members already indexed, nothing new extracted -> composes from index", async () => {
    const indexed: ToolCallRecord = {
      toolCallId: "c1",
      toolName: "bash",
      args: { cmd: "a" },
      resultText: "out1",
      isError: false,
      turnIndex: -1,
      timestamp: 1050,
      resultTimestamp: 1050,
    };
    const indexed2: ToolCallRecord = {
      toolCallId: "c2",
      toolName: "read",
      args: { path: "x" },
      resultText: "out2",
      isError: false,
      turnIndex: -1,
      timestamp: 1150,
      resultTimestamp: 1150,
    };
    const index = new Map<string, ToolCallRecord>([
      [occKey("c1", 1050), indexed],
      [occKey("c2", 1150), indexed2],
    ]);
    const chainWithOccKeys: ChainRange = {
      ...uncoveredChain(),
      middleOccurrenceKeys: [occKey("c1", 1050), occKey("c2", 1150)],
    };
    const { deps, backfillCalls } = makeDeterministicDeps({ indexRecords: index });
    const result = await compressEligible([chainWithOccKeys], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(1);
    expect(result.compressedEntries[0].bodySource).toBe("deterministic");
    expect(backfillCalls).toHaveLength(0);
  });

  test("retry discriminator: genuine span mismatch -> skip + backfill-empty diagnostic", async () => {
    const reports: Array<[string, string, string]> = [];
    const { deps } = makeDeterministicDeps({
      messages: [], // span cannot resolve -> extraction empty, index empty
      diagnosticsReport: (kind, dedupKey, detail) => reports.push([kind, dedupKey, detail]),
    });
    const result = await compressEligible([uncoveredChain()], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(0);
    expect(result.skipped).toEqual([{ startUserTimestamp: 1000, reason: "no-summary" }]);
    expect(reports).toHaveLength(1);
    expect(reports[0][0]).toBe("backfill-empty");
    expect(reports[0][1]).toBe("1000");
  });

  test("fully-protected uncovered chain: plain no-summary skip, no backfill-empty diagnostic", async () => {
    // Every middle id is protected -> extraction excludes all of them by design,
    // not by span mismatch. Reporting backfill-empty here would be a false alarm.
    const reports: Array<[string, string, string]> = [];
    const { deps } = makeDeterministicDeps({
      diagnosticsReport: (kind, dedupKey, detail) => reports.push([kind, dedupKey, detail]),
    });
    const chain: ChainRange = {
      startUserTimestamp: 1000,
      middleToolCallIds: ["c1", "c2"],
      finalAssistantTimestamp: 1200,
      protectedToolCallIds: ["c1", "c2"],
    };
    const result = await compressEligible([chain], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(0);
    expect(result.skipped).toEqual([{ startUserTimestamp: 1000, reason: "no-summary" }]);
    expect(reports).toHaveLength(0);
  });

  test("empty-args chain compresses with a non-empty deterministic body", async () => {
    const messages = [
      { role: "user", timestamp: 1000, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 1001, content: [{ type: "toolCall", id: "c1", name: "bash", input: {} }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", timestamp: 1050, isError: false, content: [{ type: "text", text: "" }] },
      { role: "assistant", timestamp: 1200, content: [{ type: "text", text: "done" }] },
    ];
    const chain: ChainRange = {
      startUserTimestamp: 1000,
      middleToolCallIds: ["c1"],
      finalAssistantTimestamp: 1200,
      protectedToolCallIds: [],
    };
    const { deps } = makeDeterministicDeps({ messages });
    const result = await compressEligible([chain], 0, deps as any);
    expect(result.compressedEntries).toHaveLength(1);
    const body = result.compressedEntries[0].rangeSummaryText!;
    expect(body).toContain("Calls: 1");
    expect(body).toContain("Tools: bash x1");
    expect(body.length).toBeGreaterThan(0);
  });
});

describe("compressEligible - idle retention through the real indexer, spill, and render", () => {
  test.each([true, false])("idle cleanup keeps the stub of a capture-spilled result and of a dedup alias, and the raw text of an ordinary result, across reload; ordinary compression keeps none (idle=%s)", async (idle) => {
    const sessionDir = await mkdtemp(join(tmpdir(), "pi-condense-idle-pointer-"));
    const spill = { spillThreshold: 200, spillPreviewBytes: 32, sessionDir, sessionId: "s" };
    const entries: any[] = [];
    const appendEntry = (customType: string, data?: unknown) => { entries.push({ type: "custom", customType, data }); };
    const indexer = new ToolCallIndexer();

    const oversized = (tag: string) => `${tag} payload line\n`.repeat(20);
    const SUMMARIZED = "short output the flush summarized";
    const LATEST = "Task 2: in_progress";
    const turn = (timestamp: number, ids: string[]) => ({
      role: "assistant", timestamp, content: ids.map((id) => ({ type: "toolCall", id, name: "bash", input: { command: id } })),
    });
    const result = (toolCallId: string, timestamp: number, text: string) => ({
      role: "toolResult", toolCallId, toolName: "bash", timestamp, isError: false, content: [{ type: "text", text }],
    });
    const first = [result("summarized", 1010, SUMMARIZED), result("spilled", 1020, oversized("first"))];
    const second = [result("aliasOfSummarized", 1040, SUMMARIZED), result("aliasOfSpilled", 1050, oversized("first")), result("ordinary", 1060, LATEST)];
    const unsummarized = [result("loneSpilled", 2010, oversized("second")), result("loneAlias", 2020, SUMMARIZED)];
    const turns = [
      turn(1001, ["summarized", "spilled"]),
      turn(1030, ["aliasOfSummarized", "aliasOfSpilled", "ordinary"]),
      turn(2001, ["loneSpilled", "loneAlias"]),
    ];
    const batches = [first, second, unsummarized].map((results, i) => captureBatch(turns[i], results, i, results.at(-1)!.timestamp));

    // Turn end: capture spill, with its content dedup against earlier spills.
    for (const batch of batches) {
      await spillOversizedBatch({ batch, indexer, config: { ...spill, dedupByContentHash: true }, sessionDir, sessionId: "s", appendEntry });
    }
    // Flush: one summary for the first turn's remaining call, then the pre-flush dedup of the second turn.
    const summarizedBatch = { ...batches[0], toolCalls: batches[0].toolCalls.filter((tc) => tc.toolCallId === "summarized") };
    const refs = indexer.allocateSummaryRefs(summarizedBatch);
    const summaryText = "Summary of the first batch.";
    indexer.registerSummaryRefs(refs);
    indexer.addBatch(summarizedBatch, appendEntry);
    indexer.registerSummaryBody([occKey("summarized", 1010)], summaryText);
    const summaryDetails = { toolCallRefs: refs };
    entries.push({ type: "custom_message", customType: CUSTOM_TYPE_SUMMARY, content: summaryText, details: summaryDetails });
    for (const alias of [occKey("aliasOfSummarized", 1040), occKey("loneAlias", 2020)]) {
      indexer.registerDuplicate(alias, indexer.lookupByContent("bash", SUMMARIZED)!, appendEntry);
    }

    const messages = [
      { role: "user", timestamp: 1000, content: [{ type: "text", text: "Run it." }] },
      turns[0], ...first, turns[1], ...second,
      { role: "assistant", timestamp: 1100, content: [{ type: "text", text: "Done." }] },
      { role: "custom", customType: CUSTOM_TYPE_SUMMARY, content: summaryText, details: summaryDetails, timestamp: 1101 },
      { role: "user", timestamp: 2000, content: [{ type: "text", text: "Run the other one." }] },
      turns[2], ...unsummarized,
      { role: "assistant", timestamp: 2100, content: [{ type: "text", text: "Done again." }] },
    ];
    const render = (from: ToolCallIndexer) => pruneMessages(messages, from, INTERNAL_DEFAULTS.chainCompression).messages;
    const stubs = new Map<string, string>(
      render(indexer).filter((m: any) => m.role === "toolResult").map((m: any) => [m.toolCallId, m.content[0].text]),
    );
    expect(stubs.get("spilled")).toContain(blobPathFor(sessionDir, "s", occKey("spilled", 1020)));
    expect(stubs.get("aliasOfSpilled")).toContain(blobPathFor(sessionDir, "s", occKey("spilled", 1020)));
    for (const id of ["aliasOfSummarized", "loneAlias"]) expect(stubs.get(id)).toContain(`ref \`${refs[0].shortId}\``);
    expect(stubs.get("loneSpilled")).toContain(blobPathFor(sessionDir, "s", occKey("loneSpilled", 2010)));
    expect(stubs.get("ordinary")).toBe(LATEST);

    const { compressedEntries } = await compressEligible(detectChains(messages), 0, {
      indexer, blockRefs: new BlockRefIssuer(), appendEntry, now: () => 5000, literalSummary: idle,
      messages, diagnostics: { report: () => {} }, backfill: spill,
    });
    expect(compressedEntries.map((e) => e.bodySource)).toEqual([undefined, "deterministic"]);
    expect(compressedEntries.map((e) => e.protectedToolCallIds)).toEqual(idle ? [[occKey("ordinary", 1060)], undefined] : [undefined, undefined]);
    expect(compressedEntries.map((e) => e.stubbedToolCallIds)).toEqual(idle
      ? [
          [occKey("spilled", 1020), occKey("aliasOfSummarized", 1040), occKey("aliasOfSpilled", 1050)],
          [occKey("loneSpilled", 2010), occKey("loneAlias", 2020)],
        ]
      : [undefined, undefined]);

    const rendered = render(indexer);
    const [partlySummarized, zeroSummary] = rendered
      .filter((m: any) => m.role === "user" && m.content[0].text.startsWith("<compressed-chain"))
      .map((m: any) => m.content[0].text as string);
    const block = (text: string) => `\n\n<protected-output tool="bash">\n${text}\n</protected-output>`;
    for (const id of ["spilled", "aliasOfSummarized", "aliasOfSpilled", "ordinary"]) {
      expect(partlySummarized.includes(block(stubs.get(id)!))).toBe(idle);
    }
    for (const id of ["loneSpilled", "loneAlias"]) expect(zeroSummary.includes(block(stubs.get(id)!))).toBe(idle);
    expect(`${partlySummarized}${zeroSummary}`.includes("<protected-output")).toBe(idle);
    expect(partlySummarized).toContain(summaryText);
    const request = JSON.stringify(rendered);
    for (const raw of [SUMMARIZED, oversized("first"), oversized("second")]) {
      expect(request).not.toContain(JSON.stringify(raw).slice(1, -1));
    }
    expect(rendered.some((m: any) => m.role === "toolResult")).toBe(false);

    const reloaded = new ToolCallIndexer();
    reloaded.reconstructFromSession({ sessionManager: { getBranch: () => entries } } as any);
    expect(render(reloaded)).toEqual(rendered);
    await rm(sessionDir, { recursive: true, force: true });
  });
});

describe("selectEligible warm batch gate", () => {
  it("defers 4-7 closed tool-using chains under rollingWindow=3 and minBatchChains=5, then selects 5 oldest at 8", () => {
    const chains = Array.from({ length: 8 }, (_, i) => closed((i + 1) * 1000));
    for (const count of [4, 5, 6, 7]) {
      expect(selectEligible(chains.slice(0, count), 3, new Set(), new Set(), 5)).toEqual([]);
    }
    expect(selectEligible(chains, 3, new Set(), new Set(), 5).map((c) => c.startUserTimestamp)).toEqual([
      1000, 2000, 3000, 4000, 5000,
    ]);
  });

  it("drains >5 waiting chains together, honors custom minBatchChains including 1, and handles grace before counting", () => {
    const chains = Array.from({ length: 10 }, (_, i) => closed((i + 1) * 1000));
    // 10 chains with rollingWindow=3 -> 7 waiting chains compress together
    expect(selectEligible(chains, 3, new Set(), new Set(), 5).map((c) => c.startUserTimestamp)).toEqual([
      1000, 2000, 3000, 4000, 5000, 6000, 7000,
    ]);
    // Custom minBatchChains=1 restores per-flush cadence at 4 chains
    expect(selectEligible(chains.slice(0, 4), 3, new Set(), new Set(), 1).map((c) => c.startUserTimestamp)).toEqual([
      1000,
    ]);
    // Custom minBatchChains=3 triggers at 6 chains (3 waiting)
    expect(selectEligible(chains.slice(0, 5), 3, new Set(), new Set(), 3)).toEqual([]);
    expect(selectEligible(chains.slice(0, 6), 3, new Set(), new Set(), 3).map((c) => c.startUserTimestamp)).toEqual([
      1000, 2000, 3000,
    ]);
    // Recovery grace removes graced chain before batch counting: 8 chains with 1 graced older chain -> only 4 waiting -> deferred
    const graced = new Set(["tc-2000"]);
    expect(selectEligible(chains.slice(0, 8), 3, new Set(), graced, 5)).toEqual([]);
    // Once grace expires (or 9th chain closes), gate crosses and compresses non-graced waiting chains
    expect(selectEligible(chains.slice(0, 9), 3, new Set(), graced, 5).map((c) => c.startUserTimestamp)).toEqual([
      1000, 3000, 4000, 5000, 6000,
    ]);
  });

  it("isFullyProtectedChain handles omitted protectedToolCallIds", () => {
    expect(isFullyProtectedChain(closed(1000, ["tc-1"]))).toBe(false);
    expect(isFullyProtectedChain({ ...closed(1000, ["tc-1"]), protectedToolCallIds: ["tc-1"] })).toBe(true);
    expect(isFullyProtectedChain({ ...closed(1000, ["tc-1", "tc-2"]), protectedToolCallIds: ["tc-1"] })).toBe(false);
  });

  it("compressEligible preserves pre-collected already-compressed skipped records when warm gate defers", async () => {
    const chains = Array.from({ length: 6 }, (_, i) => closed((i + 1) * 1000));
    const appended: unknown[] = [];
    const fuseCalls: string[] = [];
    const result = await compressEligible(
      chains,
      3,
      {
        indexer: {
          getChainEntries: () => [{ startUserTimestamp: 1000 } as ChainCompressionEntry],
          hasPerBatchSummaryCoveringAny: () => true,
          isDedupAlias: () => false,
          getPerBatchSummariesForToolCallIds: () => ["s1", "s2"],
          getToolRefsForToolCallIds: () => ["t1"],
          registerChain: () => {},
          getIndex: () => new Map(),
          backfillChainRecords: async () => [],
        },
        blockRefs: { issue: () => "b1" },
        appendEntry: (_t, d) => appended.push(d),
        now: () => 9999,
        fuseRange: async (s) => {
          fuseCalls.push(s);
          return "fused";
        },
        messages: [],
        diagnostics: { report: () => {} },
        backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
      },
      new Set(),
      5,
    );
    expect(result.compressedEntries).toEqual([]);
    expect(result.skipped).toEqual([{ startUserTimestamp: 1000, reason: "already-compressed" }]);
    expect(appended).toEqual([]);
    expect(fuseCalls).toEqual([]);
  });

  it("excludes uncovered unindexed fully-protected chains from warm count, but counts protected chains with summary coverage or index records", async () => {
    const protectedUncovered = (ts: number): ChainRange => ({
      startUserTimestamp: ts,
      finalAssistantTimestamp: ts + 100,
      middleToolCallIds: [`p-${ts}`],
      middleOccurrenceKeys: [`p-${ts}@${ts + 50}`],
      protectedToolCallIds: [`p-${ts}`],
    });
    const normal = (ts: number): ChainRange => ({
      startUserTimestamp: ts,
      finalAssistantTimestamp: ts + 100,
      middleToolCallIds: [`n-${ts}`],
      middleOccurrenceKeys: [`n-${ts}@${ts + 50}`],
      protectedToolCallIds: [],
    });

    const coveredKeys = new Set<string>(["n-5000@5050", "n-6000@6050", "n-7000@7050", "n-8000@8050"]);
    const indexedMap = new Map<string, ToolCallRecord>();
    const makeDeps = (appended: ChainCompressionEntry[]) => ({
      indexer: {
        getChainEntries: () => [],
        hasPerBatchSummaryCoveringAny: (keys: string[]) => keys.some((k) => coveredKeys.has(k)),
        isDedupAlias: () => false,
        getPerBatchSummariesForToolCallIds: () => ["s1"],
        getToolRefsForToolCallIds: () => ["t1"],
        registerChain: () => {},
        getIndex: () => indexedMap,
        backfillChainRecords: async () => [],
      },
      blockRefs: { issue: (() => { let i = 0; return () => `b${++i}`; })() },
      appendEntry: (_t: string, d: unknown) => appended.push(d as ChainCompressionEntry),
      now: () => 9999,
      messages: [],
      diagnostics: { report: () => {} },
      backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
    });

    // 4 uncovered unindexed fully-protected chains + 1 normal chain beyond rollingWindow=3 -> writableCount=1 (<5) -> deferred
    const chains = [
      protectedUncovered(1000),
      protectedUncovered(2000),
      protectedUncovered(3000),
      protectedUncovered(4000),
      normal(5000),
      normal(6000),
      normal(7000),
      normal(8000),
    ];
    const appended1: ChainCompressionEntry[] = [];
    const r1 = await compressEligible(chains, 3, makeDeps(appended1), new Set(), 5);
    expect(r1.compressedEntries).toEqual([]);
    expect(appended1).toEqual([]);

    // Now give 2 of the protected chains summary coverage and 2 index records (e.g. protection added after summarization/indexing)
    coveredKeys.add("p-1000@1050");
    coveredKeys.add("p-2000@2050");
    indexedMap.set("p-3000@3050", {
      toolCallId: "p-3000",
      toolName: "read",
      args: {},
      resultText: "ok",
      isError: false,
      turnIndex: 1,
      timestamp: 3050,
      resultTimestamp: 3050,
    });
    indexedMap.set("p-4000@4050", {
      toolCallId: "p-4000",
      toolName: "read",
      args: {},
      resultText: "ok",
      isError: false,
      turnIndex: 2,
      timestamp: 4050,
      resultTimestamp: 4050,
    });
    const appended2: ChainCompressionEntry[] = [];
    const r2 = await compressEligible(chains, 3, makeDeps(appended2), new Set(), 5);
    expect(r2.compressedEntries.map((e) => e.startUserTimestamp)).toEqual([1000, 2000, 3000, 4000, 5000]);
  });

  it("remembers structural no-work skips per active branch, reconsiders when inputs change, and never blacklists transient errors or aborts", async () => {
    const structuralSkips = new Map<number, string>();
    const coveredKeys = new Set<string>(["tc-5000"]);
    const registered: ChainCompressionEntry[] = [];
    const makeDeps = (opts: {
      messages?: any[];
      backfillFail?: boolean;
      abort?: boolean;
    } = {}) => {
      const controller = new AbortController();
      if (opts.abort) controller.abort();
      return {
        indexer: {
          getChainEntries: () => registered,
          hasPerBatchSummaryCoveringAny: (keys: string[]) => keys.some((k) => coveredKeys.has(k)),
          isDedupAlias: () => false,
          getPerBatchSummariesForToolCallIds: () => ["s1"],
          getToolRefsForToolCallIds: () => ["t1"],
          registerChain: (e: ChainCompressionEntry) => registered.push(e),
          getIndex: () => new Map<string, ToolCallRecord>(),
          backfillChainRecords: async () => {
            if (opts.backfillFail) throw new Error("disk error");
            return [{ shortId: "t1", toolCallId: "tc-1", resultTimestamp: 1050 }];
          },
        },
        blockRefs: { issue: (() => { let i = 0; return () => `b${++i}`; })() },
        appendEntry: () => {},
        now: () => 9999,
        signal: controller.signal,
        structuralSkips,
        messages: opts.messages ?? [],
        diagnostics: { report: () => {} },
        backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
      };
    };

    // 4 unresolvable structural no-work chains (1000..4000) + 1 covered chain (5000) + 3 in rollingWindow (6000..8000)
    const chains8 = Array.from({ length: 8 }, (_, i) => closed((i + 1) * 1000));
    // First flush observes 5 initially-countable chains: 1000..4000 hit structural backfill-empty skip and are remembered; 5000 compresses.
    const r1 = await compressEligible(chains8, 3, makeDeps(), new Set(), 5);
    expect(r1.compressedEntries.map((e) => e.startUserTimestamp)).toEqual([5000]);
    expect(r1.skipped.filter((s) => s.reason === "no-summary").map((s) => s.startUserTimestamp)).toEqual([
      1000, 2000, 3000, 4000,
    ]);
    expect(structuralSkips.size).toBe(4);

    // Next flush adds 1 new covered chain (9000): 1000..4000 are excluded by structuralSkips, so writableCount=1 (<5) -> no 1-chain rewrite!
    coveredKeys.add("tc-6000");
    const chains9 = [...chains8, closed(9000)];
    const r2 = await compressEligible(chains9, 3, makeDeps(), new Set(), 5);
    expect(r2.compressedEntries).toEqual([]);

    // When coverage changes for 1000..4000, their fingerprints mismatch and they are reconsidered, crossing the 5-chain gate.
    coveredKeys.add("tc-1000");
    coveredKeys.add("tc-2000");
    coveredKeys.add("tc-3000");
    coveredKeys.add("tc-4000");
    const r3 = await compressEligible(chains9, 3, makeDeps(), new Set(), 5);
    expect(r3.compressedEntries.map((e) => e.startUserTimestamp)).toEqual([1000, 2000, 3000, 4000, 6000]);
    expect(structuralSkips.size).toBe(0);

    // Transient backfill I/O error and aborts must NOT record structuralSkips.
    const transientSkips = new Map<number, string>();
    const chainWithMsg = closed(20000, ["tc-20000"]);
    const msgs = [
      { role: "user", timestamp: 20000, content: [{ type: "text", text: "u" }] },
      { role: "assistant", timestamp: 20010, content: [{ type: "toolCall", id: "tc-20000", name: "bash", input: {} }] },
      { role: "toolResult", toolCallId: "tc-20000", toolName: "bash", timestamp: 20050, content: [{ type: "text", text: "out" }] },
      { role: "assistant", timestamp: 20100, content: [{ type: "text", text: "done" }] },
    ];
    await compressEligible([chainWithMsg], 0, {
      ...makeDeps({ messages: msgs, backfillFail: true }),
      structuralSkips: transientSkips,
    });
    expect(transientSkips.size).toBe(0);

    await compressEligible([chainWithMsg], 0, {
      ...makeDeps({ messages: msgs, abort: true }),
      structuralSkips: transientSkips,
    });
    expect(transientSkips.size).toBe(0);
  });

  it("reports already-committed prefix via onEntryCommitted when a later appendEntry throws", async () => {
    const chains = Array.from({ length: 8 }, (_, i) => closed((i + 1) * 1000));
    const committed: ChainCompressionEntry[] = [];
    let calls = 0;
    await expect(
      compressEligible(
        chains,
        3,
        {
          indexer: {
            getChainEntries: () => [],
            hasPerBatchSummaryCoveringAny: () => true,
            isDedupAlias: () => false,
            getPerBatchSummariesForToolCallIds: () => ["s1"],
            getToolRefsForToolCallIds: () => ["t1"],
            registerChain: () => {},
            getIndex: () => new Map(),
            backfillChainRecords: async () => [],
          },
          blockRefs: { issue: (() => { let i = 0; return () => `b${++i}`; })() },
          appendEntry: () => {
            calls++;
            if (calls === 2) throw new Error("disk full");
          },
          now: () => 9999,
          onEntryCommitted: (e) => committed.push(e),
          messages: [],
          diagnostics: { report: () => {} },
          backfill: { spillThreshold: 1_000_000, spillPreviewBytes: 2048, sessionDir: "/tmp", sessionId: "s1" },
        },
        new Set(),
        5,
      ),
    ).rejects.toThrow("disk full");
    expect(committed.map((e) => e.startUserTimestamp)).toEqual([1000]);
  });
});
