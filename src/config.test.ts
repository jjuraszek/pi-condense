import { describe, expect, it, beforeAll, afterAll, afterEach } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, INTERNAL_DEFAULTS } from "./types.js";
import type { ContextPruneConfig } from "./types.js";

/**
 * config.ts resolves the settings path from getAgentDir() lazily on each
 * read/write, so PI_CODING_AGENT_DIR set here is honored regardless of import
 * order (bun shares the module registry across test files). normalize() itself
 * isn't exported; loadConfig() is the only public entry point that exercises
 * it, so these tests drive normalization indirectly by writing settings.json
 * into an isolated agent dir and reading it back.
 */
let tmpDir: string;
let loadConfig: typeof import("./config.js").loadConfig;
let loadConfigWithNotices: typeof import("./config.js").loadConfigWithNotices;
let saveConfig: typeof import("./config.js").saveConfig;
let persistConfig: typeof import("./config.js").persistConfig;
let SettingsReadError: typeof import("./config.js").SettingsReadError;
let settingsPath: typeof import("./config.js").settingsPath;

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "pi-condense-config-test-"));
  process.env.PI_CODING_AGENT_DIR = tmpDir;
  const mod = await import("./config.js");
  loadConfig = mod.loadConfig;
  loadConfigWithNotices = mod.loadConfigWithNotices;
  saveConfig = mod.saveConfig;
  persistConfig = mod.persistConfig;
  SettingsReadError = mod.SettingsReadError;
  settingsPath = mod.settingsPath;
});

// Every case below may leave a malformed settings.json behind; remove it so
// the shared path is clean for the next case.
afterEach(async () => {
  await rm(settingsPath(), { force: true });
});

afterAll(async () => {
  delete process.env.PI_CODING_AGENT_DIR;
  await rm(tmpDir, { recursive: true, force: true });
});

async function writeContextPrune(overrides: Record<string, unknown>): Promise<void> {
  await writeFile(settingsPath(), JSON.stringify({ contextPrune: overrides }));
}

async function writeSettings(settings: Record<string, unknown>): Promise<void> {
  await writeFile(settingsPath(), JSON.stringify(settings));
}

const RETAINED_KEYS = [
  "autoBudgetThreshold",
  "budgetTurnDelta",
  "enabled",
  "frontierGapThresholdTokens",
  "maxImagesPerRequest",
  "protectedPaths",
  "protectedTools",
  "showPruneStatusLine",
  "summarizerModel",
  "summarizerThinking",
];

describe("condense namespace load", () => {
  it("reads settings from the condense block", async () => {
    const condense = { enabled: true, summarizerModel: "faux/model", protectedTools: ["todo"] };
    await writeSettings({ condense });
    expect(await loadConfig()).toMatchObject(condense);
  });
});

describe("legacy contextPrune fallback", () => {
  it("applies validation and defaults and reports the legacy namespace", async () => {
    await writeSettings({ contextPrune: { enabled: true, showPruneStatusLine: "yes" } });
    expect(await loadConfigWithNotices()).toEqual({
      config: { ...DEFAULT_CONFIG, enabled: true },
      readNamespace: "contextPrune",
      unknownKeys: [],
    });
  });
});

describe("condense precedence over contextPrune", () => {
  it.each([
    ["populated", { summarizerModel: "faux/condense" }, { summarizerModel: "faux/condense" }],
    ["empty", {}, {}],
    ["null", null, {}],
    ["array", ["enabled"], {}],
    ["primitive", "enabled", {}],
  ])("ignores contextPrune when condense is %s", async (_label, condense, expected) => {
    await writeSettings({ condense, contextPrune: { enabled: true, protectedTools: ["legacy"] } });
    expect(await loadConfig()).toEqual({ ...DEFAULT_CONFIG, ...expected });
  });
});

describe("condense-only save", () => {
  it("writes the retained keys under condense and leaves contextPrune and other settings untouched", async () => {
    const contextPrune = { enabled: true, pruneOn: "on-demand", custom: 1 };
    await writeSettings({ theme: "dark", contextPrune });
    await saveConfig({ ...(await loadConfig()), showPruneStatusLine: false });

    const saved = JSON.parse(await readFile(settingsPath(), "utf8"));
    expect(saved.theme).toBe("dark");
    expect(saved.contextPrune).toEqual(contextPrune);
    expect(Object.keys(saved.condense ?? {}).sort()).toEqual(RETAINED_KEYS);
    expect(saved.condense).toMatchObject({ enabled: true, showPruneStatusLine: false });
    expect(await loadConfigWithNotices()).toMatchObject({ readNamespace: "condense", unknownKeys: [] });
  });
});

describe("internal tuning knobs", () => {
  it("are fixed outside the persisted settings", () => {
    expect(Object.keys(DEFAULT_CONFIG).sort()).toEqual(RETAINED_KEYS);
    expect(INTERNAL_DEFAULTS).toEqual({
      dedupByContentHash: true,
      minBatchChars: 2000,
      recoveryGraceTurns: 3,
      spillThreshold: 65536,
      spillPreviewBytes: 2048,
      summarizerIdleTimeoutMs: 45000,
      summarizerMaxTimeoutMs: 180000,
      purgeErrors: { enabled: true, cooldownTurns: 2, minArgChars: 500 },
      chainCompression: {
        enabled: true,
        rollingWindow: 3,
        minBatchChains: 5,
        idleCleanupMinutes: 60,
        stripFinalAssistantThinking: true,
        fuseRangeSummary: true,
      },
    });
  });
});

describe("settings allowlist", () => {
  it.each(["condense", "contextPrune"])("drops and reports unknown keys under %s, and never saves them", async (namespace) => {
    await writeSettings({
      [namespace]: { zeta: 1, enabled: true, pruneOn: "on-demand", chainCompression: {}, batchingMode: "turn" },
    });
    const loaded = await loadConfigWithNotices();
    expect(loaded.unknownKeys).toEqual(["batchingMode", "chainCompression", "pruneOn", "zeta"]);
    expect(Object.keys(loaded.config).sort()).toEqual(RETAINED_KEYS);
    expect(loaded.config.enabled).toBe(true);

    await saveConfig(loaded.config);
    const saved = JSON.parse(await readFile(settingsPath(), "utf8"));
    expect(Object.keys(saved.condense).sort()).toEqual(RETAINED_KEYS);
  });

  it.each([
    ["enabled", "true", false],
    ["showPruneStatusLine", 0, true],
    ["summarizerModel", 7, "default"],
    ["summarizerThinking", "maximum", "default"],
    ["protectedTools", ["todo", 1], []],
    ["protectedPaths", "**/*.md", DEFAULT_CONFIG.protectedPaths],
    ["frontierGapThresholdTokens", 1000.9, 1000],
    ["frontierGapThresholdTokens", 0, null],
    ["frontierGapThresholdTokens", null, null],
    ["autoBudgetThreshold", 1, 1],
    ["autoBudgetThreshold", 1.5, null],
    ["autoBudgetThreshold", null, null],
    ["budgetTurnDelta", 0.25, 0.25],
    ["budgetTurnDelta", 0, null],
    ["budgetTurnDelta", null, null],
    ["maxImagesPerRequest", 2.9, 2],
    ["maxImagesPerRequest", 0, null],
    ["maxImagesPerRequest", null, null],
  ] as [string, unknown, unknown][])("normalizes %s from %p to %p", async (key, raw, expected) => {
    await writeSettings({ condense: { enabled: true, [key]: raw } });
    const config = await loadConfig();
    expect(config).toEqual({ ...DEFAULT_CONFIG, enabled: true, [key]: expected } as ContextPruneConfig);
  });

  it("returns arrays that do not alias the defaults", async () => {
    await writeSettings({ condense: {} });
    const config = await loadConfig();
    expect(config.protectedPaths).not.toBe(DEFAULT_CONFIG.protectedPaths);
    expect(config.protectedTools).not.toBe(DEFAULT_CONFIG.protectedTools);
  });
});

describe("loadConfig protectedPaths", () => {
  it("uses the defaults when unset", async () => {
    await writeContextPrune({});
    const config = await loadConfig();
    expect(config.protectedPaths).toEqual(DEFAULT_CONFIG.protectedPaths);
  });

  it("replaces defaults with user-supplied paths, including an empty list", async () => {
    for (const protectedPaths of [["**/custom.md"], []]) {
      await writeContextPrune({ protectedPaths });
      const config = await loadConfig();
      expect(config.protectedPaths).toEqual(protectedPaths);
    }
  });
});

describe("loadConfig frontierGapThresholdTokens normalization", () => {
  it("defaults to null when unset", async () => {
    await writeContextPrune({});
    const config = await loadConfig();
    expect(config.frontierGapThresholdTokens).toBeNull();
  });

  it("floors a fractional value", async () => {
    await writeContextPrune({ frontierGapThresholdTokens: 80000.7 });
    const config = await loadConfig();
    expect(config.frontierGapThresholdTokens).toBe(80000);
  });

  it("falls back to null for 0, negative, Infinity, or a string", async () => {
    for (const value of [0, -5, Infinity, "80000"]) {
      await writeContextPrune({ frontierGapThresholdTokens: value });
      const config = await loadConfig();
      expect(config.frontierGapThresholdTokens).toBeNull();
    }
  });
});

describe("loadConfig maxImagesPerRequest normalization", () => {
  it("defaults to null when unset", async () => {
    await writeContextPrune({});
    const config = await loadConfig();
    expect(config.maxImagesPerRequest).toBeNull();
  });

  it("floors a fractional value", async () => {
    await writeContextPrune({ maxImagesPerRequest: 20.9 });
    const config = await loadConfig();
    expect(config.maxImagesPerRequest).toBe(20);
  });

  it("falls back to null for 0, a value below 1, negative, Infinity, or a string", async () => {
    for (const value of [0, 0.5, -3, Infinity, "20"]) {
      await writeContextPrune({ maxImagesPerRequest: value });
      const config = await loadConfig();
      expect(config.maxImagesPerRequest).toBeNull();
    }
  });
});

describe("saveConfig fails closed (#15)", () => {
  const config: ContextPruneConfig = { ...DEFAULT_CONFIG, enabled: false };

  it("creates settings.json containing only condense when the file is absent", async () => {
    await rm(settingsPath(), { force: true });
    await saveConfig(config);
    const written = JSON.parse(await readFile(settingsPath(), "utf-8"));
    expect(Object.keys(written)).toEqual(["condense"]);
    expect(written.condense.enabled).toBe(false);
  });

  it("preserves other top-level keys and replaces condense", async () => {
    await writeFile(settingsPath(), '{"foo":1,"condense":{"enabled":true}}');
    await saveConfig(config);
    const written = JSON.parse(await readFile(settingsPath(), "utf-8"));
    expect(written.foo).toBe(1);
    expect(written.condense.enabled).toBe(false);
  });

  for (const [label, raw] of [
    ["0-byte file", ""],
    ["truncated JSON", '{"foo":'],
    ["array", "[]"],
    ["null", "null"],
    ["string", '"str"'],
    ["number", "42"],
  ] as const) {
    it(`rejects and leaves the file byte-identical for ${label}; loadConfig returns defaults`, async () => {
      await writeFile(settingsPath(), raw);
      const before = readFileSync(settingsPath());
      await expect(saveConfig(config)).rejects.toBeInstanceOf(SettingsReadError);
      expect(readFileSync(settingsPath()).equals(before)).toBe(true);
      expect(await loadConfig()).toEqual({ ...DEFAULT_CONFIG });
    });
  }

  it("rejects with reason EACCES when the injected read fails, leaving the file byte-identical", async () => {
    await writeFile(settingsPath(), '{"foo":1}');
    const before = readFileSync(settingsPath());
    const read = (async () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }) as unknown as typeof import("node:fs/promises").readFile;
    const err = await saveConfig(config, read).catch((e) => e);
    expect(err).toBeInstanceOf(SettingsReadError);
    expect(err.reason).toBe("EACCES");
    expect(err.path).toBe(settingsPath());
    expect(readFileSync(settingsPath()).equals(before)).toBe(true);
  });
});

describe("persistConfig (#15)", () => {
  const config: ContextPruneConfig = { ...DEFAULT_CONFIG, enabled: false };

  it("notifies once with type error and the settings path when the file is truncated", async () => {
    await writeFile(settingsPath(), '{"foo":');
    const calls: { message: string; type?: string }[] = [];
    await persistConfig((message, type) => calls.push({ message, type }), config);
    expect(calls).toHaveLength(1);
    expect(calls[0].type).toBe("error");
    expect(calls[0].message).toContain(settingsPath());
    expect(calls[0].message).toContain("invalid JSON");
    expect(calls[0].message).toContain("Change applies to this session only.");
  });

  it("does not notify when the file is missing", async () => {
    await rm(settingsPath(), { force: true });
    const calls: unknown[] = [];
    await persistConfig((message, type) => calls.push({ message, type }), config);
    expect(calls).toHaveLength(0);
    expect(JSON.parse(await readFile(settingsPath(), "utf-8")).condense.enabled).toBe(false);
  });

  it("handles a save that rejects with undefined", async () => {
    const calls: { message: string; type?: string }[] = [];
    await persistConfig(
      (message, type) => calls.push({ message, type }),
      config,
      () => Promise.reject(undefined),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].type).toBe("error");
    expect(calls[0].message).toContain(settingsPath());
    expect(calls[0].message).toContain("undefined");
  });
});
