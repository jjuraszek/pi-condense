import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ContextPruneConfig, SummarizerThinking } from "./types.js";
import { DEFAULT_CONFIG, SUMMARIZER_THINKING_LEVELS } from "./types.js";

/**
 * Settings location: the active pi agent's main `settings.json` under the
 * `condense` namespace, mirroring pi's own conventions for `compaction`,
 * `retry`, `branchSummary`, etc. Pi's SettingsManager preserves unknown
 * top-level keys when it rewrites settings, so the namespace coexists safely
 * with pi's own settings.
 *
 * Resolved against `getAgentDir()` so it honors `PI_CODING_AGENT_DIR`
 * (defaults to `~/.pi/agent`). Each pi preset directory therefore gets its
 * own context-prune config — including its own summarizer model.
 *
 * Computed lazily on each read/write rather than frozen at module load, so the
 * resolved path always reflects the current `PI_CODING_AGENT_DIR` regardless of
 * when the module was first imported.
 */
export function settingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

/** Top-level key under which context-prune state lives in `settings.json`. */
export const SETTINGS_KEY = "condense" as const;

/** Deprecated key, read only when {@link SETTINGS_KEY} is absent and never written. */
export const LEGACY_SETTINGS_KEY = "contextPrune" as const;

/** The only keys read from or written to the settings block. */
const VALID_CONFIG_KEYS: ReadonlySet<string> = new Set(Object.keys(DEFAULT_CONFIG));

function isSummarizerThinking(value: unknown): value is SummarizerThinking {
  return typeof value === "string" && SUMMARIZER_THINKING_LEVELS.some((level) => level.value === value);
}

function stringList(value: unknown, fallback: string[]): string[] {
  return [...(Array.isArray(value) && value.every((item) => typeof item === "string") ? value : fallback)];
}

function isFraction(value: unknown): value is number {
  return typeof value === "number" && value > 0 && value <= 1;
}

/**
 * Builds the config key by key, so a key outside {@link ContextPruneConfig}
 * can neither reach the runtime nor be saved back. Arrays are copies.
 */
function normalize(raw: Record<string, unknown>): ContextPruneConfig {
  const gap = raw.frontierGapThresholdTokens;
  const maxImages = raw.maxImagesPerRequest;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    showPruneStatusLine:
      typeof raw.showPruneStatusLine === "boolean" ? raw.showPruneStatusLine : DEFAULT_CONFIG.showPruneStatusLine,
    summarizerModel: typeof raw.summarizerModel === "string" ? raw.summarizerModel : DEFAULT_CONFIG.summarizerModel,
    summarizerThinking: isSummarizerThinking(raw.summarizerThinking)
      ? raw.summarizerThinking
      : DEFAULT_CONFIG.summarizerThinking,
    protectedTools: stringList(raw.protectedTools, DEFAULT_CONFIG.protectedTools),
    protectedPaths: stringList(raw.protectedPaths, DEFAULT_CONFIG.protectedPaths),
    autoBudgetThreshold: isFraction(raw.autoBudgetThreshold)
      ? raw.autoBudgetThreshold
      : DEFAULT_CONFIG.autoBudgetThreshold,
    budgetTurnDelta: isFraction(raw.budgetTurnDelta) ? raw.budgetTurnDelta : DEFAULT_CONFIG.budgetTurnDelta,
    frontierGapThresholdTokens:
      typeof gap === "number" && Number.isFinite(gap) && gap > 0
        ? Math.floor(gap)
        : DEFAULT_CONFIG.frontierGapThresholdTokens,
    maxImagesPerRequest:
      typeof maxImages === "number" && Number.isFinite(maxImages) && maxImages >= 1
        ? Math.floor(maxImages)
        : DEFAULT_CONFIG.maxImagesPerRequest,
  };
}

export class SettingsReadError extends Error {
  constructor(
    public readonly path: string,
    public readonly reason: string,
  ) {
    super(`settings.json unreadable at ${path}: ${reason}`);
    this.name = "SettingsReadError";
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Single classifier for settings.json read outcomes. Only ENOENT means "no
 * file"; every other failure throws so a save never starts from `{}` over a
 * file it could not read.
 */
async function readJsonObject(
  path: string,
  read: typeof readFile = readFile,
): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await read(path, "utf-8");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") return undefined;
    throw new SettingsReadError(path, e.code ?? e.message);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SettingsReadError(path, "invalid JSON");
  }
  if (isJsonObject(parsed)) return parsed;
  throw new SettingsReadError(path, "not a JSON object");
}

export interface LoadedConfig {
  config: ContextPruneConfig;
  /** Key the settings came from; null when neither is present. */
  readNamespace: typeof SETTINGS_KEY | typeof LEGACY_SETTINGS_KEY | null;
  /** Sorted keys found in that block that are not settings. */
  unknownKeys: string[];
}

/**
 * Reads the settings block from `<agent-dir>/settings.json`, plus what a caller
 * may want to report about it. The namespace is chosen by key presence, so an
 * empty or malformed `condense` still shadows `contextPrune` instead of letting
 * stale values back in. Fail-soft: an unreadable or malformed file yields
 * defaults, since a broken settings.json is pi-wide and not this extension's to
 * report.
 */
export async function loadConfigWithNotices(): Promise<LoadedConfig> {
  let settings: Record<string, unknown> = {};
  try {
    settings = (await readJsonObject(settingsPath())) ?? {};
  } catch (err) {
    if (!(err instanceof SettingsReadError)) throw err;
  }
  const readNamespace = ([SETTINGS_KEY, LEGACY_SETTINGS_KEY] as const).find((key) => Object.hasOwn(settings, key)) ?? null;
  const block = readNamespace === null ? undefined : settings[readNamespace];
  const raw = isJsonObject(block) ? block : {};
  return {
    config: normalize(raw),
    readNamespace,
    unknownKeys: Object.keys(raw).filter((key) => !VALID_CONFIG_KEYS.has(key)).sort(),
  };
}

export async function loadConfig(): Promise<ContextPruneConfig> {
  return (await loadConfigWithNotices()).config;
}

/**
 * Writes the settings back to `<agent-dir>/settings.json` under
 * {@link SETTINGS_KEY}, preserving every other top-level key in the file.
 * Tmp-file + atomic rename, so a concurrent reader never observes a partial
 * file. A file that cannot be read as a JSON object is never replaced: the
 * read throws {@link SettingsReadError} before anything is written. Concurrent
 * saves (ours or pi's own) are last-write-wins; that race is not coordinated.
 */
export async function saveConfig(config: ContextPruneConfig, read: typeof readFile = readFile): Promise<void> {
  const path = settingsPath();
  const current = (await readJsonObject(path, read)) ?? {};
  const next = { ...current, [SETTINGS_KEY]: normalize({ ...config }) };
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`);
  await rename(tmpPath, path);
}

type Notify = (message: string, type?: "info" | "warning" | "error") => void;

/**
 * Saves and reports failure through `notify` instead of rejecting, so callers
 * can fire-and-forget. The in-memory change stands; only persistence failed.
 */
export async function persistConfig(
  notify: Notify,
  config: ContextPruneConfig,
  save: (config: ContextPruneConfig) => Promise<void> = saveConfig,
): Promise<void> {
  try {
    await save(config);
  } catch (err) {
    const reason = err instanceof SettingsReadError
      ? err.reason
      : ((err as NodeJS.ErrnoException | null | undefined)?.code ?? String(err));
    notify(`Could not save settings to ${settingsPath()}: ${reason}. Change applies to this session only.`, "error");
  }
}
