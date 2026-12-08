import { describe, expect, it } from "bun:test";
import { purgeErroredArgs, purgeMarkerBlockReason } from "./error-purge.js";
import { occKey } from "./occurrence-key.js";
import { expectNoOrphanToolResults } from "./test-support.js";
import type { ErrorPurgeConfig } from "./types.js";

const defaultConfig: ErrorPurgeConfig = {
  enabled: true,
  cooldownTurns: 2,
  minArgChars: 10,
};

const LONG = "x".repeat(300);
const erroredPlaceholder = `[Errored argument omitted from context (${LONG.length} chars)]`;

function makeAssistant(toolCallId: string, argsObj: any, turnN?: number) {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: toolCallId,
        name: "bash",
        arguments: argsObj,
      },
    ],
    timestamp: turnN ?? 1,
  };
}

function makeToolResult(toolCallId: string, isError: boolean) {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    content: [{ type: "text", text: isError ? "Error: file not found" : "ok" }],
    isError,
    timestamp: 2,
  };
}

describe("purgeErroredArgs", () => {
  it("returns input array reference unchanged when no errored tool results", () => {
    const messages = [
      makeAssistant("tc1", { cmd: "ls" }),
      makeToolResult("tc1", false),
    ];
    const result = purgeErroredArgs(messages, defaultConfig);
    expect(result).toBe(messages);
  });

  it("does not purge while still within cooldown", () => {
    // Error at turn 1, current = turn 2, age = 1 < cooldownTurns 2
    const messages = [
      makeAssistant("tc1", { content: LONG }),
      makeToolResult("tc1", true),
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2 });
    expect(result).toBe(messages);
    const asstMsg = result[0] as any;
    expect(asstMsg.content[0].arguments).toEqual({ content: LONG });
  });

  it("purges args after cooldown when args meet minArgChars", () => {
    const largeArgs = { content: LONG };
    const messages = [
      makeAssistant("tc1", largeArgs),
      makeToolResult("tc1", true),
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "pwd" }),
      makeToolResult("tc3", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars: 10 });
    expect(result).not.toBe(messages);
    const purgedAsst = result[0] as any;
    expect(purgedAsst.content[0].arguments).toEqual({
      content: erroredPlaceholder,
    });
    // toolResult stays unchanged
    expect((result[1] as any).content[0].text).toBe("Error: file not found");
  });

  it("does not purge when args are below minArgChars", () => {
    const messages = [
      makeAssistant("tc1", { x: LONG }),
      makeToolResult("tc1", true),
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "pwd" }),
      makeToolResult("tc3", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars: 1000 });
    expect(result).toBe(messages);
  });

  it("does not purge when isError is false", () => {
    const messages = [
      makeAssistant("tc1", { content: LONG }),
      makeToolResult("tc1", false), // NOT an error
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "pwd" }),
      makeToolResult("tc3", false),
    ];
    const result = purgeErroredArgs(messages, defaultConfig);
    expect(result).toBe(messages);
  });

  it("only purges errored toolCalls in a multi-toolCall assistant message", () => {
    const largeArgs = { content: LONG };
    const okArgs = { cmd: "ls" };
    const messages = [
      // One assistant with two toolCalls: tc-err is errored, tc-ok is not
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-err", name: "write", arguments: largeArgs },
          { type: "toolCall", id: "tc-ok", name: "bash", arguments: okArgs },
        ],
        timestamp: 1,
      },
      makeToolResult("tc-err", true),
      makeToolResult("tc-ok", false),
      makeAssistant("tc2", { cmd: "pwd" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "date" }),
      makeToolResult("tc3", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars: 5 });
    expect(result).not.toBe(messages);
    const asst = result[0] as any;
    // errored one is purged
    expect(asst.content[0].arguments).toEqual({
      content: erroredPlaceholder,
    });
    // non-errored one is untouched
    expect(asst.content[1].arguments).toEqual(okArgs);
  });

  it("does not mutate the input messages array or any message object", () => {
    const largeArgs = { content: LONG };
    const messages = [
      makeAssistant("tc1", largeArgs),
      makeToolResult("tc1", true),
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "pwd" }),
      makeToolResult("tc3", false),
    ];
    const originalAsst = messages[0];
    const originalArgs = (messages[0] as any).content[0].arguments;
    purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars: 10 });
    // Input array unchanged
    expect(messages[0]).toBe(originalAsst);
    expect((messages[0] as any).content[0].arguments).toBe(originalArgs);
  });

  it("exactly-at-cooldown boundary: age === cooldownTurns is purged", () => {
    // Error at turn 1, 2 more assistant turns -> age = 2 = cooldownTurns (should purge)
    const largeArgs = { content: LONG };
    const messages = [
      makeAssistant("tc1", largeArgs),
      makeToolResult("tc1", true),
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "pwd" }),
      makeToolResult("tc3", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars: 5 });
    expect(result).not.toBe(messages);
    expect((result[0] as any).content[0].arguments.content).toBe(erroredPlaceholder);
  });

  it("one-below-cooldown boundary: age === cooldownTurns - 1 is NOT purged", () => {
    // Error at turn 1, 1 more assistant turn -> age = 1 < cooldownTurns 2
    const largeArgs = { content: LONG };
    const messages = [
      makeAssistant("tc1", largeArgs),
      makeToolResult("tc1", true),
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars: 5 });
    expect(result).toBe(messages);
  });

  function purgedAfterCooldown(args: Record<string, any>, name: string, minArgChars: number) {
    const messages = [
      { ...makeAssistant("tc1", args), content: [{ type: "toolCall", id: "tc1", name, arguments: args }] },
      { ...makeToolResult("tc1", true), toolName: name },
      makeAssistant("tc2", { cmd: "ls" }),
      makeToolResult("tc2", false),
      makeAssistant("tc3", { cmd: "pwd" }),
      makeToolResult("tc3", false),
    ];
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 2, minArgChars });
    return { messages, result, args: (result[0] as any).content[0].arguments };
  }

  it("keeps a grammar tool's input property a string (codemode, #19)", () => {
    const { messages, result, args } = purgedAfterCooldown({ code: "x".repeat(1000) }, "codemode", 500);
    expect(result).not.toBe(messages);
    expect(typeof args.code).toBe("string");
    expect(Object.keys(args)).toEqual(["code"]);
    expect(args.code).toBe("[Errored argument omitted from context (1000 chars)]");
    expect(JSON.stringify(args).length).toBeLessThan(500);
  });

  it("write-shaped call keeps path verbatim and shrinks content", () => {
    const { args } = purgedAfterCooldown({ path: "src/foo.ts", content: "x".repeat(30000) }, "write", 500);
    expect(args.path).toBe("src/foo.ts");
    expect(args.content).toBe("[Errored argument omitted from context (30000 chars)]");
    expect(JSON.stringify(args).length).toBeLessThan(100);
  });

  it("edit-shaped call keeps the edits array length and shrinks only long values", () => {
    const original = {
      path: "src/foo.ts",
      edits: [
        { oldText: "a".repeat(15000), newText: "x" },
        { oldText: "y", newText: "b".repeat(15000) },
      ],
    };
    const { args } = purgedAfterCooldown(original, "edit", 500);
    expect(args.path).toBe("src/foo.ts");
    expect(Array.isArray(args.edits)).toBe(true);
    expect(args.edits).toHaveLength(2);
    expect(args.edits[0]).toEqual({ oldText: "[Errored argument omitted from context (15000 chars)]", newText: "x" });
    expect(args.edits[1]).toEqual({ oldText: "y", newText: "[Errored argument omitted from context (15000 chars)]" });
    expect(JSON.stringify(args).length).toBeLessThan(500);
  });

  it("non-string scalars and short strings pass through by type", () => {
    const { args } = purgedAfterCooldown({ line: 42, force: true, z: null, s: "short", big: "x".repeat(201) }, "bash", 10);
    expect(args.line).toBe(42);
    expect(args.force).toBe(true);
    expect(args.z).toBeNull();
    expect(args.s).toBe("short");
    expect(args.big).toBe("[Errored argument omitted from context (201 chars)]");
  });

  it("a string of exactly 200 chars stays verbatim", () => {
    const { messages, result } = purgedAfterCooldown({ s: "x".repeat(200) }, "bash", 10);
    expect(result).toBe(messages);
  });

  it("eligible body made only of short strings is returned by identity", () => {
    const original: Record<string, string> = {};
    for (let i = 0; i < 600; i++) original[`k${i}`] = "v";
    const { messages, result } = purgedAfterCooldown(original, "bash", 500);
    expect(result).toBe(messages);
  });

  it("a second pass over purged output returns the same reference", () => {
    const { result } = purgedAfterCooldown({ path: "src/foo.ts", content: "x".repeat(1000) }, "write", 10);
    expect(purgeErroredArgs(result, { ...defaultConfig, cooldownTurns: 2, minArgChars: 10 })).toBe(result);
  });

  it("preserves own JSON keys even when a key is __proto__", () => {
    const original = JSON.parse(`{"__proto__":"${LONG}","content":"${LONG}"}`);
    const { args } = purgedAfterCooldown(original, "write", 10);
    expect(Object.keys(args)).toEqual(Object.keys(original));
    expect(args.__proto__).toBe(erroredPlaceholder);
  });

  it("never mutates the original nested arguments", () => {
    const original = { path: "src/foo.ts", edits: [{ oldText: "a".repeat(300), newText: "x" }] };
    const snapshot = structuredClone(original);
    purgedAfterCooldown(original, "edit", 10);
    expect(original).toEqual(snapshot);
  });
});

describe("positional argument purge", () => {
  const marker = "[Argument omitted from context (600 chars); see paired tool result for recovery ref]";
  const body = "x".repeat(600);

  it.each([
    ["below body threshold", { code: body }, 612, false],
    ["at body threshold", { code: body }, 611, true],
    ["200-char string", { code: "x".repeat(200) }, 10, false],
    ["201-char string", { code: "x".repeat(201) }, 10, true],
    ["only short strings", { code: Array(20).fill("x".repeat(100)) }, 500, false],
    ["top-level string", body, 10, true],
  ])("summarized gates: %s", (_, args, minArgChars, changed) => {
    const messages = [makeAssistant("tc1", args), makeToolResult("tc1", false)];
    expectNoOrphanToolResults(messages);
    const refs = new Map([[occKey("tc1", 2), "t6"]]);
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 99, minArgChars }, refs);
    expectNoOrphanToolResults(result);
    if (changed) {
      expect(result).not.toBe(messages);
      expect((result[0] as any).content[0].arguments).toEqual(
        typeof args === "string" ? marker : { code: `[Argument omitted from context (${args.code.length} chars); see paired tool result for recovery ref]` },
      );
    } else expect(result).toBe(messages);
    expect(purgeErroredArgs(result, { ...defaultConfig, minArgChars }, refs)).toBe(result);
  });

  it("keeps nested shapes, grammar keys, and own prototype keys without mutation", () => {
    const args = { code: body, nested: [[body, true, null, 42, "short"]], ...JSON.parse(`{"__proto__":"${body}"}`) };
    const snapshot = structuredClone(args);
    const messages = [makeAssistant("tc1", args), makeToolResult("tc1", false)];
    expectNoOrphanToolResults(messages);
    const result = purgeErroredArgs(messages, defaultConfig, new Map([[occKey("tc1", 2), "t6"]]));
    expectNoOrphanToolResults(result);
    const shrunk = (result[0] as any).content[0].arguments;
    expect(Object.keys(shrunk)).toEqual(Object.keys(args));
    expect(shrunk).toEqual({ code: marker, nested: [[marker, true, null, 42, "short"]], ...JSON.parse(`{"__proto__":${JSON.stringify(marker)}}`) });
    expect(args).toEqual(snapshot);
    expect(result[1]).toBe(messages[1]);
  });

  it.each([false, true])("disabled leaves summarized and error sources intact (error=%s)", (isError) => {
    const messages = [makeAssistant("tc1", { code: body }), makeToolResult("tc1", isError)];
    expectNoOrphanToolResults(messages);
    expect(purgeErroredArgs(messages, { ...defaultConfig, enabled: false, cooldownTurns: 0 }, new Map([[occKey("tc1", 2), "t6"]]))).toBe(messages);
  });

  it("prefers the summarized marker even when the paired result is errored", () => {
    const messages = [makeAssistant("tc1", { code: body }), makeToolResult("tc1", true)];
    expectNoOrphanToolResults(messages);
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 0 }, new Map([[occKey("tc1", 2), "t6"]]));
    expectNoOrphanToolResults(result);
    expect((result[0] as any).content[0].arguments.code).toBe(marker);
  });

  it.each([
    ["timestamped summarized", "summarized", true, "paired"],
    ["timestamp-less summarized", "summarized", false, "paired"],
    ["error only", "error", true, "paired"],
    ["summarized after aborted call", "summarized", true, "aborted"],
    ["timestamp-less after aborted call", "summarized", false, "aborted"],
    ["error after aborted call", "error", true, "aborted"],
    ["summarized after user barrier", "summarized", true, "barrier"],
    ["timestamp-less after user barrier", "summarized", false, "barrier"],
    ["error after user barrier", "error", true, "barrier"],
  ])("isolates reused ids: %s", (_, source, timestamped, earlier) => {
    const first = makeAssistant("reused", { code: body });
    const lastResult: any = { ...makeToolResult("reused", source === "error"), timestamp: 4 };
    if (!timestamped) delete lastResult.timestamp;
    const messages: any[] = [first];
    if (earlier === "paired") {
      // A timestamp-less sibling must not resolve the later timestamped key (or vice versa).
      const sibling: any = makeToolResult("reused", false);
      if (timestamped) delete sibling.timestamp;
      messages.push(sibling);
    }
    if (earlier === "barrier") messages.push({ role: "user", content: "continue" });
    messages.push(makeAssistant("reused", { code: body }, 3), lastResult);
    expectNoOrphanToolResults(messages);
    const refs = source === "summarized" ? new Map([[occKey("reused", timestamped ? 4 : undefined), "t6"]]) : new Map<string, string>();
    const result = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 0 }, refs);
    expectNoOrphanToolResults(result);
    expect(result[0]).toBe(first);
    expect((result[result.length - 2] as any).content[0].arguments.code).toBe(
      source === "summarized" ? marker : "[Errored argument omitted from context (600 chars)]",
    );
  });
});

describe("purgeMarkerBlockReason", () => {
  const summarized = '<purged-args size="900" ref="t323"/>';
  const errored = '<purged-errored-args size="657"/>';

  it.each(["t323", "call_abc", "call\\path\npart"])("offers recovery or a rewrite for indexed ref %j", (ref) => {
    const reason = purgeMarkerBlockReason({ command: `<purged-args size="900" ref="${ref}"/>` }, (id) => id === ref);
    expect(reason).toContain(`- command: recover the original with context_tree_query({ toolCallIds: [${JSON.stringify(ref)}] }), or rewrite it in full.`);
  });

  it.each([errored, erroredPlaceholder, "[Argument omitted from context (250 chars); see paired tool result for recovery ref]"])("asks for a full argument when %s carries no ref", (content) => {
    const reason = purgeMarkerBlockReason({ path: "doc/spec.md", content }, () => false);
    expect(reason).toContain("- content: write the argument in full; to look up an earlier tool call that was summarized, pass a real ref from a pruner summary to context_tree_query.");
    expect(reason).not.toContain("toolCallIds");
  });

  it("finds nested leaves and reports each path", () => {
    const reason = purgeMarkerBlockReason({
      tasks: [
        { agent: "worker", task: "short task" },
        { agent: "worker", task: '<purged-args size="1887" ref="t127"/>' },
        { agent: "worker", task: '<purged-args size="300" ref="call\\path\npart"/>' },
      ],
      edits: [{ oldText: "a", newText: errored }],
    }, (ref) => ref === "t127");
    expect(reason).toContain("tasks[1].task");
    expect(reason).toContain('context_tree_query({ toolCallIds: ["t127"] })');
    expect(reason).toContain('- tasks[2].task: ref "call\\\\path\\npart" is not in session history. Write the argument in full; to look up an earlier tool call that was summarized, pass a real ref from a pruner summary to context_tree_query.');
    expect(reason).not.toContain('toolCallIds: ["call');
    expect(reason).toContain("edits[0].newText");
    expect(reason).not.toContain("tasks[0]");
  });

  it("matches a marker padded only by whitespace", () => {
    expect(purgeMarkerBlockReason({ content: `${summarized}\n` }, (ref) => ref === "t323")).toContain("t323");
  });

  it.each([
    ["marker inside other text", { content: `The stub looks like ${summarized} in context.` }],
    ["two markers", { content: `${summarized}\n${errored}` }],
    ["malformed marker", { content: '<purged-args size="900"/>' }],
    ["quote inside ref", { content: '<purged-args size="900" ref="t3"2"/>' }],
    ["bracketed marker inside other text", { content: `Example: ${erroredPlaceholder}` }],
    ["concatenated bracketed markers", { content: erroredPlaceholder.repeat(2) }],
    ["incomplete bracketed marker", { content: "[Argument omitted from context]" }],
    ["marker as an object key", { [summarized]: "value", [erroredPlaceholder]: "value" }],
    ["no strings", { limit: 5, flags: [true, null] }],
  ])("allows %s", (_, input) => {
    expect(purgeMarkerBlockReason(input, () => false)).toBeUndefined();
  });

  it("recognizes every marker purgeErroredArgs emits", () => {
    const messages = [
      makeAssistant("tc1", { command: LONG }),
      makeToolResult("tc1", false),
      makeAssistant("tc2", { command: LONG }),
      { ...makeToolResult("tc2", true), timestamp: 3 },
    ];
    const purged = purgeErroredArgs(messages, { ...defaultConfig, cooldownTurns: 0 }, new Map([[occKey("tc1", 2), "t6"]]));
    const reissued = [0, 2].map((i) => (purged[i] as any).content[0].arguments);
    for (const { command } of reissued) {
      expect(purgeMarkerBlockReason({ command: `\n${command}\t` }, () => false)).toContain("- command:");
    }
  });
});
