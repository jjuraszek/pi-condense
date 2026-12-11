<p align="center">
  <img src="https://raw.githubusercontent.com/jjuraszek/pi-condense/main/pi-condense.png" alt="pi-condense" width="180">
</p>

# pi-condense

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-donate-yellow?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/jjurasszek)

A [Pi coding-agent](https://github.com/earendil-works/pi) extension that keeps long agent sessions cheap by pruning context - **the context-economy layer of the pi agent toolkit** (see below).

## The problem

Every long agent session accumulates raw tool output - file reads, command dumps, search results - that the model already used and will never need again verbatim. Left in context, it degrades reasoning on later turns, inflates the cost of *every* subsequent request, and pushes a smaller/cheaper model past the point where it can still drive. Provider prompt-caching does not fix this on its own: naive trimming actively fights it, because rewriting the prompt on every turn busts the cache you were relying on to keep costs down.

**pi-condense** replaces finished tool-call batches with short, recoverable summaries, timed around exactly that caching problem. Nothing is deleted - the session file on disk is untouched, and any summarized result can be pulled back verbatim via the `context_tree_query` tool. Net effect: long sessions stay affordable, and a smaller/cheaper driver model stays viable for longer.

## Why this, not naive trimming

- **Recoverable, not lossy.** Originals are archived and addressable by a short ref. Summarizing only changes what the model *sees by default* - not what it can retrieve on demand.
- **Batched against the cache, not per turn.** Pruning fires once per finished unit of work (configurable), so the prompt prefix stays stable in between and providers keep serving it from cache. Pruning every turn instead would bust the cache on every single turn - the opposite of the intended savings.

The full argument, with diagrams, is in **[PRUNING.md](PRUNING.md)**; this README stays at the "why and how to use it" level.

## Part of the pi agent toolkit

Four independent extensions for the [pi coding agent](https://github.com/earendil-works/pi), each owning one concern of running agents seriously:

- [pi-quiver](https://github.com/jjuraszek/pi-quiver) - capabilities (fetch, doc conversion, session tools)
- [pi-cohort](https://github.com/jjuraszek/pi-cohort) - coordination (delegate to focused child agents)
- **pi-condense - context economy (this repo): prune context, keep it recoverable**
- [pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet) - process (the gated brainstorm->ship workflow)

No code dependency either way. The practical coupling: pi-condense is what keeps a long pi-cohort fan-out or a long pi-gauntlet gated run affordable as it grows, and both can surface pi-condense's live cost via the shared `cost:external` channel (see [External cost channel](#external-cost-channel)).

## Mental model

Two-layer memory, not deletion:

- **Hot:** a compact summary of a finished batch, kept in active context.
- **Cold:** the full original tool results, archived in a session-local index and addressable by a short ref (`t1`, `t2`, ...).

The model reads the hot summary by default and calls `context_tree_query` when it actually needs the cold original back. See [PRUNING.md](PRUNING.md) for the full before/after diagrams and the prefix-cache mechanics behind the batching schedule.

```mermaid
flowchart LR
    B["finished tool-call batch<br/>(t1, t2, t3 ...)"] --> S[summarize into short stub]
    S --> H["hot: model sees the stub"]
    B -.archived, session file untouched.-> C["cold: originals by ref"]
    H -->|"context_tree_query(t2)"| C
    C -.restores original.-> H
```

## Quick example

```bash
pi install npm:pi-condense
```

```bash
/pruner on                          # enable pruning (off by default)
/pruner model openai/gpt-4.1-mini   # pick a cheap summarizer
/pruner status                      # see mode, model, trigger, cumulative stats
```

## Architecture

| Trigger mode | Fires | Cache impact |
|---|---|---|
| `agent-message` (default) | About 1.5 s after the run settles on the agent's final reply, while the session is idle | ~1 cache rewrite per task batch |
| `on-demand` | Only when you run `/pruner now` | None until you ask |

The final `agent-message` flush stays off the run's critical path. The run settles first, so the session is idle and an orchestrator has its child's result before any summarizer request is sent:

- A session shut down within the 1.5 s delay sends no summarizer request. One shut down while the request is in flight drops it and writes no summary.
- A prompt submitted while the flush is running waits only for the rest of it.
- A prompt submitted before the flush has started runs it first, ahead of the prompt's first model request.

[PRUNING.md](PRUNING.md#cache-impact-trade-off) lists what each session event does to the flush. Queued follow-up messages continue the current run, which has not settled, so they neither start this flush nor wait for it. The `turn_end` budget/delta/frontier-gap flushes, when set, still summarize mid-run in every mode.

pi-condense treats a session without a UI (`pi -p`, `--mode json`, an SDK host with no UI context) as single-prompt and starts no flush after its reply: for a single-prompt `-p` / `--mode json` child, nothing reads the pruned context afterwards. A multi-message print run or a headless SDK host flushes the previous run's pending work at the top of each later prompt, and can add those `turn_end` flushes to prune mid-run: set `autoBudgetThreshold` (e.g. `0.8`), `budgetTurnDelta`, or `frontierGapThresholdTokens` to enable them. Recovered-only work does not flush at a no-UI session's first prompt after a fork or resume; prompt-start flushing requires batches queued by that extension instance.

### Trigger mode for subagent children

pi-condense reads `contextPrune` from the agent directory's `settings.json` at each session start or resume: children use the top-level session's values unless their launch overrides them. Children closed when they report send no final flush under either mode, so most need no override. For one agent type's `contextPrune` values, use pi-cohort's `settings` override (8.1.0 or later):

```json
{ "contextPrune": { "pruneOn": "on-demand" } }
```

[pi-cohort's launch rules](https://github.com/jjuraszek/pi-cohort/blob/main/skills/pi-cohort/reference/config-fields.md#child-settings-override-settings) take the first value set: call `settings`, agent-config `settings`, then the top-level session's file; a call-level override is not replayed on resume, an override is not handed down to the child's own children, and there is no single default for all children.

`on-demand` flushes on `/pruner now` or configured `turn_end` budget/delta/frontier-gap triggers. A `/pruner` change in an overridden child saves to its private agent directory and ends with it.

Before any summarizer call, a pre-flush pipeline can drop or redirect a batch at zero LLM cost: protected tools/paths are never touched, content-hash duplicates are aliased to the original, batches too small to be worth summarizing are skipped outright, and oversized single results are spilled straight to a sidecar file. Closed tool-call chains older than a rolling window accumulate behind a warm batch gate before range-compressing together (or compress immediately on idle cleanup or `/pruner compact`). Full pipeline and each safeguard: [PRUNING.md § Pre-flush Pipeline & Safeguards](PRUNING.md#pre-flush-pipeline--safeguards), [§ Chain Compression](PRUNING.md#chain-compression).

### External cost channel

Every summarizer cost update is emitted on the shared `pi.events` channel `cost:external` (`source: "pi-condense"`, cumulative per session, live only - not persisted, not re-seeded on restart). This is a generic channel: pi-condense is a producer, not the owner. [pi-cohort](https://github.com/jjuraszek/pi-cohort) is the canonical consumer, folding it into a single `Σ$` total alongside its own subagent costs.

## Key concepts

| Term | Meaning |
|---|---|
| Stub | The short breadcrumb (`[Summarized in pruner summary, ref \`t1\`...]`) that replaces a pruned tool result in context |
| `context_tree_query` | The tool the model calls to recover a stubbed original by ref (`tN`) or `toolCallId`. Image results come back with their original image blocks. A reused id returns every matching occurrence, not just one, including any that were content-deduplicated to an earlier record - see [PRUNING.md § Occurrence Identity](PRUNING.md#occurrence-identity) |
| Batch vs chain | A batch is one flush's worth of tool calls; a chain is a longer closed sequence eligible for range compression |
| Prune frontier | The last attempted prune boundary - advances even on a skip, so nothing is reconsidered twice |
| Diagnostics (`diag u/m/o/b`) | A self-hiding status-line segment surfacing prune-time degradations: `u` = unresolved chain range, `m` = detection/render id mismatch (informational, does not change what's dropped), `o` = orphan tool-result sweep, `b` = a zero-coverage chain with nothing left to backfill (genuine span mismatch, see below). Each letter's count is omitted when zero; the whole segment disappears when all four are zero. Backing session entries are `context-prune-diagnostic` - see below |
| Context metrics (`thinking`/`chain share`/`frontier gap`) | Open-cycle thinking tokens, largest-chain share, frontier gap - what the pruner cannot (yet) reclaim, notably in single-chain sessions. Shown on `/pruner status`, never on the footer. See below and [PRUNING.md § Single-chain sessions](PRUNING.md#single-chain-sessions) |
| Prompt-cache interaction | Why batching (not per-turn pruning) is the default - see [PRUNING.md](PRUNING.md#how-prefix-caching-works) |
| `cost:external` | The shared cost-reporting channel pi-condense emits on (see above) |

### Diagnostic entries (`context-prune-diagnostic`)

The status-line `diag u<N>/m<N>/o<N>/b<N>` segment above is backed by `context-prune-diagnostic` session entries - session-log-only, never added to what the model sees. Full mechanics: [PRUNING.md § Diagnostics](PRUNING.md#diagnostics).

### Uncovered chains compress too

`/pruner compact` and the automatic flush both compress eligible chains **even when no per-batch summary ever covered them** - a trivial batch, an oversized-skip, a fully-deduped batch, or a plain capture miss all used to strand the chain permanently with a `no-summary` skip. These chains now get a deterministic, zero-LLM-cost stub body (call count, tool histogram, span duration, working `t<N>` refs) instead; the raw tool outputs are archived exactly like the covered path and stay recoverable via `context_tree_query`. **Exception:** a zero-coverage chain whose middle calls are *all* protected stays uncompressed (plain `no-summary` skip, no diagnostic) - every output would relocate verbatim into the synthetic body anyway, so compressing saves nothing. Full mechanics: [PRUNING.md § Deterministic fallback (uncovered chains)](PRUNING.md#deterministic-fallback-uncovered-chains).

**Limitation:** a chain stranded in an otherwise-idle session is not healed by `/pruner now` on an empty queue (the flush returns early before chain detection runs at all) - it heals on the next flush that has any work, or immediately via `/pruner compact`.

### Context metrics (`context-prune-flush-metrics`)

Three metrics the pruner cannot yet reclaim - open-cycle thinking tokens, largest-chain share (%), frontier gap tokens - surface in two places, both backed by `computeContextMetrics` (`src/context-metrics.ts`). They are deliberately kept off the footer status line, which stays limited to prune state, reclaim, and diagnostics:

- `/pruner status` prints a `--- context ---` block: `thinking:`, `chain share:`, `frontier gap:`, plus a `rearmed: yes` line while a reload-rearm probe (below) has recoverable work armed.
- Each flush attempt (every outcome, including empty/error) writes one `context-prune-flush-metrics` session entry with the pre-flush snapshot - session-log-only, never added to what the model sees, and not reconstructed on reload. A flush cut short by `session_shutdown` writes none.

These are most informative for long single-chain sessions where Phase 3 (chain compression) never gets a closed chain to act on - see [PRUNING.md § Single-chain sessions](PRUNING.md#single-chain-sessions) for the limitation and config guidance, and [PRUNING.md § Reload rearm](PRUNING.md#reload-rearm) for how a reload with recoverable pending work re-arms the automatic flush trigger.

## When to use / when NOT to use

**Use it for:** long coding or research sessions where tool output dominates the prompt; setups deliberately running a smaller/cheaper driver model; pi-cohort fan-outs or pi-gauntlet runs where cost compounds across many turns or many children.

**Don't reach for it when:** the session is short and one-shot - there is nothing accumulated to prune, only latency to add. It also doesn't replace a provider's own native context-compaction feature if you already rely on that, and it doesn't reduce the cost of the *current* turn's tool calls - only of history that has already been produced.

## Limitations

- Pruning only applies to batches captured *while enabled*. Enabling mid-session does not retroactively summarize earlier turns.
- Summarizer calls run synchronously inside the turn boundary, so they add latency proportional to the summarizer model's response time. Pick a fast one.
- Content-hash dedup only matches against records already in the indexer (cross-flush); two identical outputs within the *same* flush both go through the summarizer.
- The tree browser (`/pruner tree`) does not inline original tool outputs - use `context_tree_query` for that.

## Install

Published to npm as [`pi-condense`](https://www.npmjs.com/package/pi-condense).

Requires pi >= 1.5.1: the idle cleanup reads a model's declared cache lifetime with pi-ai's `getPromptCacheTtlMs`, which pi 1.5.0 and older do not export. Older hosts are unsupported.

**User scope** (all repos under your pi profile):

```bash
pi install npm:pi-condense
```

**Project scope** (current repo only, committable via `.pi/settings.json`):

```bash
pi install -l npm:pi-condense
```

**Try without installing**:

```bash
pi -e npm:pi-condense
```

**From a local checkout** (for hacking on the extension itself):

```bash
git clone git@github.com:jjuraszek/pi-condense.git ~/repos/pi-condense
cd ~/path/to/your/repo
pi install -l ~/repos/pi-condense
# or one-shot, no install:
pi -e ~/repos/pi-condense/index.ts
```

Pin a specific version with `npm:pi-condense@X.Y.Z`. Upgrade by re-running `pi install`. Remove with `pi remove pi-condense`. Once installed, the extension auto-loads on every `pi` invocation; no flags needed. See [CHANGELOG.md](CHANGELOG.md) for release history.

By default the extension is **off**. `/pruner on` enables it and it stays enabled across sessions in the same pi agent directory.

## Configuration - the knobs most people touch

Settings live under `contextPrune` in `<agent-dir>/settings.json` (`$PI_CODING_AGENT_DIR` if set, else `~/.pi/agent`). Each pi preset gets its own settings. A `settings.json` that cannot be read as a JSON object is never overwritten by a `/pruner` change: the change applies to the current session and an error notification names the file.

| Key | Default | Notes |
|---|---|---|
| `enabled` | `false` | Master switch (or just use `/pruner on`) |
| `summarizerModel` | `"default"` | Pin a cheap model instead of reusing your active one - see the plan-by-plan table in [doc/configuration.md](doc/configuration.md#choosing-a-summarizer-model) |
| `pruneOn` | `agent-message` | Trigger mode (`agent-message`, `on-demand`) - see Architecture above |
| `chainCompression.minBatchChains` | `5` | Warm chain-compression gate: wait until at least this many eligible closed chains accumulate beyond `chainCompression.rollingWindow` (default `3`) before compressing them together in one flush. Keeps prompt prefixes stable across active turns while per-batch tool-result shortening continues. Idle cleanup and `/pruner compact` bypass this gate; `/pruner now` honors it. `/pruner settings` cycles `1`, `3`, `5`, `10`, `20`. See [rolling window and warm batching](PRUNING.md#rolling-window). |
| `chainCompression.idleCleanupMinutes` | `60` | Before the first request of a human prompt after this idle gap, compress eligible closed chains (bypassing `rollingWindow` and `minBatchChains`) and replace their waiting superseded reads, without fusing summaries. Requires pruning and chain compression in `agent-message` mode; honors a longer declared cache lifetime. Assistant and `cache_warm` entries restart the clock. `/pruner settings` cycles `60`, `180`, `480`, `1440` minutes. An already saved `180` in `settings.json` stays in effect until changed in `/pruner settings` or removed from `settings.json`. See [idle cleanup](PRUNING.md#idle-cleanup). |
| `autoBudgetThreshold` | `null` | Fraction (e.g. `0.8`) of the context window that force-flushes everything regardless of `pruneOn`; the trigger point is capped at 300k tokens |
| `frontierGapThresholdTokens` | `null` | Opt-in absolute-token flush trigger: fires at `turn_end` once the un-pruned tail past the prune frontier reaches N tokens, regardless of window size; recommended starting value `80000` |
| `maxImagesPerRequest` | `null` | Once a request carries more than N images, the oldest become a text note (in cache-friendly steps of half of N) so a long session stays under a provider's per-request image limit; applies even with pruning off. `null` = built-in limit for the model's API (Anthropic Messages: 100; others: no cap); a number overrides it for every API |
| `protectedTools` / `protectedPaths` | `[]` / `["**/skills/**/*.md", "**/gauntlet-overrides.md", "**/gauntlet.md"]` | Tool names / path globs that bypass summarization, including reads made inside codemode scripts through the result's recorded nested calls (`nestedCalls`). A protected scripted read stays verbatim and is not stubbed by a later read of the same path; only direct reads can supersede earlier reads when their delivered lines cover them and the cache-rewrite cadence allows it. An incomplete nested-call record (over 8 KiB of arguments per call, 32 KiB total, 256 calls, or a call still running when the script ends) keeps the whole result inline verbatim regardless of `protectedPaths`, even above `spillThreshold`. `protectedPaths: []` disables path matching only |
| `spillThreshold` | `65536` | Chars above which a single oversized result spills straight to a sidecar file |

The default also keeps reads of [pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet)'s `gauntlet.md` (under `.pi/`, the repo root, or `doc/`) and `gauntlet-overrides.md` verbatim so the repo's rules stay available for gate decisions after pruning.

The full settings JSON, every key, the commands table, footer widget states, spilled-output details, and the summarizer-model-by-plan table live in **[doc/configuration.md](doc/configuration.md)**.

## Relationship to the rest of the platform

pi-condense is the context-economy layer: it has no code dependency on the other three, but it is what keeps a long [pi-cohort](https://github.com/jjuraszek/pi-cohort) parallel fan-out or a long [pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet) gated run affordable as they grow, and research on summarization-based context management suggests it can also make a smaller driver model hold up better on long tasks (see [PRUNING.md § Research Evidence](PRUNING.md#why-summarization-works-research-evidence) - a cited hypothesis, not a benchmark run in this repo).

## Roadmap

No committed roadmap beyond what's already tracked in [CHANGELOG.md](CHANGELOG.md); proposals and in-progress work show up there and in repo issues first.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) - issues follow a Context / Problem / Idea / Acceptance Criteria template; PRs run the [pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet) workflow (one-liners exempt from ceremony, never from keeping docs truthful).

For paid synthetic context-quality checks and retained behavioral baselines, see the [behavioral eval guide](eval/README.md).

## Support

If this saves you tokens, [buy me a coffee](https://buymeacoffee.com/jjurasszek).

## Lineage

Adds pre-flush safeguards, agent-message batching, chain compression, and an npm release flow on top of the original approach from [`championswimmer/pi-context-prune`](https://github.com/championswimmer/pi-context-prune).

## References

- Anthropic prompt caching: <https://docs.claude.com/en/docs/build-with-claude/prompt-caching>
- AWS Bedrock prompt caching: <https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html>
- OpenAI prompt caching: <https://platform.openai.com/docs/guides/prompt-caching>
- Research backing summarization-based context management: see [PRUNING.md § Research Evidence](PRUNING.md#why-summarization-works-research-evidence)

## License

MIT - see [LICENSE](LICENSE).
