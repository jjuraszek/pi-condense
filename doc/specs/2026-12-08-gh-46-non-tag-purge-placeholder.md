# Non-Tag Purge-Argument Placeholders and Index-Aware Guard

**Ticket:** #46
**Goal:** Replace bare XML purge-argument tags with short non-tag placeholders that omit sequential refs, and make the `tool_call` safety guard check the live session index before recommending `context_tree_query`.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** doc/specs/2026-10-20-multi-stage-context-retention.md, Change 1 summarized marker representation and test expectations

## Problem

When `pi-condense` shrinks long string arguments in past assistant tool calls (`PURGE_STRING_MIN_CHARS = 200`, strictly over 200 characters, gated by `config.enabled` and serialized `minArgChars`), it currently writes bare self-closing XML tags: `<purged-args size="<N>" ref="<ref>"/>` for summarized calls and `<purged-errored-args size="<N>"/>` for unsummarized aged errored calls. In reporter-provided anonymized telemetry from Nov 10 - Dec 8 (post-`#34`, not independently rerun here), 454 of 454 blocked `<purged-args>` calls across 242 sessions invented a future reference (`ref > maxExistingRef`) on brand-new `bash`, `write`, `codemode`, and `subagent` calls (observed Dec 1-8 rates: `gemini-4-carbon` 22.91/1k calls, `gemini-4-neon` 3.07/1k, `claude-fable-5-2` 0.58/1k, `gpt-6.2-astra` 0.11/1k; these measurements describe the observed input, not a numeric target). Models saw sequential `<purged-args ... ref="tK"/>` tags in recent assistant history and emitted fabricated future tags such as `ref="t24"` when only `t22` existed.

When the pre-execution `tool_call` safety guard (`purgeMarkerBlockReason` in `src/error-purge.ts`, wired in `index.ts`) blocks a ref-carrying marker, it does not consult the session index. It unconditionally instructs `context_tree_query({ toolCallIds: ["<ref>"] })`, misdirecting models to query nonexistent references (causing an extra wasted not-found turn, or confusion loops such as back-to-back `t35` -> `t36` retries) instead of stating that the reference is not in session history and directing them to write the full argument.

Adding a separate summarized-only cooldown window was considered and rejected: shrinking summarized arguments on a later turn than result stubbing rewrites the cached prompt prefix a second time (`PRUNING.md:1178-1180`, `doc/specs/2026-10-20-multi-stage-context-retention.md:55-59`). Synchronized single-render shrinking avoids that second cache bust.

### Verified claims and implicit dependencies

- **Held (same-render copy-on-write shrinking):** Checked `src/error-purge.ts:5-36,79-145` and `src/pruner.ts:108-178`. `pruneMessages` stubs summarized results in Phase 1 (excluding dedup aliases and honoring `protection` and `recoveryGraceTurns`) and passes `summarizedRefs` to Phase 2 `purgeErroredArgs` on the same render. `shrinkStrings` copies only changed objects/arrays, shrinks strings strictly longer than 200 chars, and preserves keys, JSON types, and array lengths (`#19`); unsummarized errored calls remain gated by `cooldownTurns` (default 2) and `minArgChars` (default 500).
- **Held (unconditional guard without index lookup):** Checked `src/error-purge.ts:40-73` and `index.ts:1207-1212`. The `tool_call` hook runs even when `enabled: false`, calls `purgeMarkerBlockReason(event.input)` with no index lookup, and emits a `context_tree_query` hint for any captured ref.
- **Held (live index parity beside hook):** Checked `src/indexer.ts:251-315`, `src/query-tool.ts:46-55`, and `index.ts:1207-1215`. `indexer.getRecordsForId(id)` is already in scope beside the `tool_call` hook and resolves short refs, occurrence keys, dedup aliases, and bare IDs (including multi-occurrence collisions and raw-ID fallbacks from `src/pruner.ts:141`) identically to `context_tree_query`.
- **Held (paired result stubs and docs footprint):** Checked `src/pruner.ts:141-151`, `PRUNING.md:1159-1196`, and repo-wide search. Every summarized call whose arguments are shrunk has its paired `toolResult` stubbed in the same render with `ref \`${ref}\``; all `<purged-args` / `<purged-errored-args` references outside historical specs and changelog live in `src/error-purge.ts`, tests, and `PRUNING.md`.
- **Missing implicit dependency (corrected premise):** Checked `eval/README.md:23-27`. The standard seven-case behavioral eval activates only `context_tree_query` (no `bash`, `write`, `codemode`, or `subagent` tools), so it cannot directly measure whether non-tag placeholders reduce fabrication rates; it checks general context-retention stability only. Treating the placeholder format change as an unverified mitigation while relying on the index-aware guard as the deterministic fix reflects this limit honestly.
- **Not checkable implicit dependency:** Checked `eval/README.md:79-86`, installed SDK packages (`@earendil-works/pi-ai@1.8.0`, `@earendil-works/pi-coding-agent@1.8.0`), and issue comments. Committed eval baselines (`eval/baseline/claude-haiku-5-5.md`, `eval/baseline/gpt-6-luna.md`) were captured on Pi SDK 1.5.0 while this checkout runs 1.8.0 (an SDK-mismatch warning that `eval/README.md` treats as a workflow blocker for claiming a controlled comparison without version alignment or intentional baseline recapture), no paid runs were executed during design, and original reporter logs are anonymized excerpts only.

Framing: kept - checked `src/error-purge.ts`, `src/pruner.ts`, `src/indexer.ts`, `src/query-tool.ts`, `index.ts`, `PRUNING.md`, and `eval/README.md`; omitting sequential refs from the new non-tag placeholders removes the incrementing `tN` pattern models extrapolated while keeping the ref one message away on the paired tool-result stub, and the index-aware guard deterministically removes the wasted not-found lookup turn.

## Acceptance criteria

Ticket #46, Acceptance Criteria, rows verbatim:

- [ ] Summarized tool-call arguments shrunk by argument purge render as short non-tag placeholder text rather than a bare self-closing `<purged-args .../>` XML tag, while preserving all argument keys, JSON types, and array lengths (`#19`, including string `code` for grammar-constrained `codemode` calls).
  in-scope
- [ ] Shrinking summarized tool-call arguments remains synchronized with result stubbing on the same render (no second delayed rewrite of the cached prefix), and repeated renders on fixed index and grace state emit identical prefix bytes.
  in-scope
- [ ] The `tool_call` safety guard blocks whole-argument purge placeholders across top-level and nested string leaves (including `command`, `content`, `edits[].newText`, and `tasks[].task`) for both the updated non-tag placeholder format and legacy `<purged-args .../>` / `<purged-errored-args .../>` markers from prior sessions, while allowing placeholders embedded inside longer text.
  in-scope
- [ ] When the `tool_call` safety guard blocks a placeholder whose `ref` exists in the session index, the block message directs the model to recover the original via `context_tree_query` with that ref or rewrite the argument in full.
  in-scope
- [ ] When the `tool_call` safety guard blocks a placeholder whose `ref` does not exist in the session index, or a placeholder with no `ref`, the block message does not instruct calling `context_tree_query` with a missing ref, states that the supplied reference is not in session history when an unindexed ref was given, tells the model to write the argument in full, and notes how to retrieve real earlier tool calls with `context_tree_query`.
  in-scope
- [ ] `PRUNING.md` documents the updated non-tag placeholder format and the index-aware safety guard behavior.
  in-scope

## Legs

### Leg: jjuraszek/pi-condense
branch: gh-46-non-tag-purge-placeholder
contract:
- create: git worktree add <home> -b <branch>
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: bun test src/; bun x tsc --noEmit --target es2022 --module nodenext --moduleResolution nodenext --strict --skipLibCheck --allowJs --esModuleInterop --resolveJsonModule --lib es2022 --types node index.ts
Rules: AGENTS.md
Rules: README.md
Rules: PRUNING.md
Rules: eval/README.md
Rules: .agents/skills/release/SKILL.md
Rules: CHANGELOG.md
Rules: .pi/gauntlet.md
Rules: AGENTS.core.md
scope: AC 1, AC 2, AC 3, AC 4, AC 5, AC 6
design: Owns src/error-purge.ts, index.ts, src/pruner.ts (comment-only JSDoc update), PRUNING.md, CHANGELOG.md, and tests in src/error-purge.test.ts, src/error-purge.transport.test.ts, src/pruner.test.ts, src/query-tool.test.ts, and src/reload-rearm.integration.test.ts; delivers non-tag summarized and errored argument placeholders, index-aware tool_call guard blocking and refusal routing, updated Argument Purge documentation, and the Unreleased changelog entry.

## Design

### Architecture and responsibilities

All placeholder formatting, matching, and refusal wording stay inside the pure `src/error-purge.ts` module (no `ToolCallIndexer` import). `index.ts` supplies live session-index membership via a predicate callback in the `tool_call` hook. `src/pruner.ts` requires only a JSDoc comment update noting that the paired tool-result stub carries the recovery ref (no runtime logic or stub-wording changes); `src/indexer.ts` and `src/query-tool.ts` require no code changes.

### Placeholder formats

When `shrinkStrings` replaces string leaves strictly longer than `PURGE_STRING_MIN_CHARS` (200 chars), it emits non-tag bracketed prose matching the style of `[Summarized in pruner summary, ...]` in `src/pruner.ts`, keeping every object key, JSON value type (including string `code` for grammar-constrained `codemode` calls, preserving the invariants of `doc/specs/2026-10-04-gh-19-error-purge-keeps-arg-types.md`), and array length intact:

- Summarized tool call (`formatSummarizedPlaceholder(size)`):
  `[Argument omitted from context (${size} chars); see paired tool result for recovery ref]`
- Unsummarized aged errored tool call (`formatErroredPlaceholder(size)`):
  `[Errored argument omitted from context (${size} chars)]`

Both strings are well under 200 characters (so a second pass is a copy-free no-op returning the same object reference), contain no XML angle brackets or self-closing tag syntax, and omit sequential `ref` tokens from assistant arguments because the adjacent paired tool-result stub already shows the exact `ref` and `context_tree_query` instructions. Switching errored-only arguments as well ensures no bare XML purge tag is emitted anywhere in new sessions while keeping summarized and aged-errored placeholders distinct.

### Render synchronization

`pruneMessages` in `src/pruner.ts` continues stubbing summarized tool results and populating `summarizedRefs` (`Map<string, string>` keyed by occurrence key) in Phase 1, then passing `summarizedRefs` into `purgeErroredArgs(current, errorPurge, summarizedRefs)` in Phase 2 on the same render. `purgeErroredArgs` retains its existing defaulted `summarizedRefs: ReadonlyMap<string, string> = new Map()` parameter and leaves `src/pruner.ts` map construction unchanged, ignoring the map values in the purge path. Pass 1 derives a per-target `summarized: boolean` via `summarizedRefs.has(key)` and stores `{ turn: paired.turn, summarized }` on each target record (skipping entries where `!summarized && msg.isError !== true`). Pass 2 uses `!target.summarized` as both the cooldown-bypass discriminant (`!target.summarized && turnCount - target.turn < config.cooldownTurns`) and the placeholder selector (`target.summarized ? formatSummarizedPlaceholder : formatErroredPlaceholder`). Copy-on-write behavior, `minArgChars` gating, `cooldownTurns`, dedup-alias exclusion, protection rules, and recovery grace remain unchanged, guaranteeing identical prefix bytes on repeated renders over fixed index and grace state.

### Pre-execution safety guard and index-aware refusal

The existing `collectMarkerLeaves` traversal in `src/error-purge.ts` walks top-level and nested string leaves of `event.input`, trims leading and trailing whitespace (`value.trim()`), and applies whole-string matching against:

- New summarized placeholder: `/^\[Argument omitted from context \(\d+ chars\); see paired tool result for recovery ref\]$/` (captures no `ref`)
- New errored placeholder: `/^\[Errored argument omitted from context \(\d+ chars\)\]$/` (captures no `ref`)
- Legacy XML placeholders: `/^<purged-(?:errored-args size="\d+"|args size="\d+" ref="([^"]+)")\/>$/` (captures `ref` when `<purged-args ... ref="..."/>`, no `ref` when `<purged-errored-args .../>`)

`purgeMarkerBlockReason` changes signature to:

```ts
export function purgeMarkerBlockReason(
  input: Record<string, unknown>,
  hasRef: (ref: string) => boolean,
): string | undefined
```

In `index.ts`, the unconditional `tool_call` hook (active regardless of `enabled`) calls:

```ts
const reason = purgeMarkerBlockReason(
  event.input,
  (ref) => indexer.getRecordsForId(ref).length > 0,
);
```

This matches `src/query-tool.ts`'s exact index resolution across short refs (`t6`), occurrence keys, dedup aliases, multi-occurrence bare IDs, and raw-ID fallbacks (`call_abc`).

Each matched leaf (`{ path, ref }`) is formatted independently under the header `pi-condense blocked this call. A purge placeholder marks where a long argument was removed from context; it is not the argument's value.` and footer `Call the tool again with the real value.`:

1. **Indexed ref (`ref !== undefined && hasRef(ref)`):**
   `- ${path}: recover the original with context_tree_query({ toolCallIds: [${JSON.stringify(ref)}] }), or rewrite it in full.`
   (Active for legacy `<purged-args ... ref="..."/>` tags whose ref exists in the index; newly emitted summarized placeholders carry no `ref` and route to branch 3.)
2. **Unindexed ref (`ref !== undefined && !hasRef(ref)`):**
   `- ${path}: ref ${JSON.stringify(ref)} is not in session history. Write the argument in full; to look up an earlier tool call that was summarized, pass a real ref from a pruner summary to context_tree_query.`
   (Does not instruct calling `context_tree_query` with the missing ref.)
3. **No ref (`ref === undefined`, covering both new non-tag placeholders and legacy `<purged-errored-args .../>`):**
   `- ${path}: write the argument in full; to look up an earlier tool call that was summarized, pass a real ref from a pruner summary to context_tree_query.`

### Moving parts

- **Remove:** `<purged-args size="..." ref="..."/>` and `<purged-errored-args size="..."/>` writer literals, target `ref` storage, and the single-branch always-query refusal text in `src/error-purge.ts`; the stale JSDoc wording in `src/pruner.ts` claiming shrunk arguments carry a recovery ref; outdated XML-emission and unconditional-hint assertions in `src/error-purge.test.ts`, `src/error-purge.transport.test.ts`, `src/pruner.test.ts`, `src/query-tool.test.ts`, and `src/reload-rearm.integration.test.ts`; outdated XML format and unconditional-recovery wording in `PRUNING.md`.
- **Add:** `formatSummarizedPlaceholder` and `formatErroredPlaceholder` helpers, per-target `summarized` boolean derived via `summarizedRefs.has(key)`, and whole-string trimming/matching (new non-tag + legacy XML) in `collectMarkerLeaves` in `src/error-purge.ts`; `hasRef: (ref: string) => boolean` parameter and three-branch refusal formatting in `purgeMarkerBlockReason`; `(ref) => indexer.getRecordsForId(ref).length > 0` wiring in `index.ts`'s `tool_call` hook; comment-only JSDoc update in `src/pruner.ts` noting the paired result stub carries the recovery ref; unit, transport, pruner, query-tool, and hook integration tests covering all new and legacy cases; updated Argument Purge documentation in `PRUNING.md`; and a user-visible `(#46)` entry under `## [Unreleased]` in `CHANGELOG.md`.

### Paid and external verification actions

- **Paid behavioral eval:** `npm run eval -- --change "non-tag purge placeholders and index-aware guard"` (runner: `bun eval/run.ts`; inputs: checked-in seven-case fixtures and committed Haiku/Luna baselines in `eval/baseline/`). Require a baseline-compatible Pi SDK environment (1.5.0 matching the committed baselines) before spending on the paid run; keep baseline recapture out of scope, and report the comparison blocked if SDK alignment is unavailable rather than claiming a controlled comparison from a mismatched checkout. Use the controlled run for general retention stability only (the seven-case fixtures do not exercise argument purge or the guard directly): if it reports `REGRESSION CANDIDATE`, re-run the same comparison once and preserve both temporary run directories, treating two consecutive drops as a regression, and record the controlled result in the commit body's `eval: run - <comparison result>` line.
- **Isolated end-to-end smoke check:** `pi -e ./index.ts --no-extensions --no-session --tools bash --mode json -p 'Call the bash tool exactly once with command set literally to: [Argument omitted from context (250 chars); see paired tool result for recovery ref]'` against an isolated temporary `$PI_CODING_AGENT_DIR` (runner: `pi` CLI; inputs: local `./index.ts` and that literal prompt). Inspect the JSON-mode event stream to verify the `bash` tool result ends with `isError: true` and the no-ref refusal message (no `context-prune-*` session entry is written by the `tool_call` guard; rendered-placeholder verification stays in `bun test src/`).

Approving this spec authorizes every named paid/external action above for the whole flow across seed, rows, repairs, and finish, without per-step permission prompts.

## Errors and edge cases

- **Whitespace and strict whole-string matching:** `collectMarkerLeaves` trims leading and trailing whitespace before applying the whole-string matcher, so wrapped placeholders are blocked. Placeholders embedded inside longer text, two placeholders concatenated in one string, malformed placeholders (such as `<purged-args size="900"/>` missing `ref`, a legacy `ref="..."` containing a raw embedded double quote that fails `([^"]+)`, or `[Argument omitted from context]` missing the exact character count), and placeholder strings used as object keys are allowed.
- **Nested and mixed leaves:** Traversal recursively walks objects and arrays (`command`, `content`, `edits[0].newText`, `tasks[1].task`, deeper structures). When one tool call contains multiple matched leaves (for example, an indexed legacy ref `t6` in `tasks[0].task` and an unindexed legacy ref `t24` in `tasks[1].task`), each leaf is evaluated independently through `hasRef` so an indexed ref on one leaf never causes an unindexed ref on another leaf to suggest `context_tree_query` for the missing ref.
- **Safe ref serialization:** Interpolating `ref` via `JSON.stringify(ref)` in both indexed and unindexed refusal branches prevents matchable special characters inside a legacy `ref` attribute (such as backslashes or newlines captured by `([^"]+)`) from breaking the refusal text or example `toolCallIds` payload; a raw embedded double quote does not match `([^"]+)` and is treated as malformed and nonmatching.
- **Raw-ID fallbacks and multi-occurrence bare IDs:** `indexer.getRecordsForId(ref).length > 0` accepts short refs (`t6`), occurrence keys, dedup aliases, and raw-ID fallbacks (`call_abc`), including bare IDs shared by multiple occurrences (matching `context_tree_query`, which returns every occurrence labeled `id@timestamp`).
- **Disabled pruning and reconstructed sessions:** The `tool_call` guard runs even when `enabled: false`. After `/reload` or session switch, `reconstructFromSession` repopulates `indexer`, so `hasRef` immediately reflects restored refs; on an empty index, every ref-carrying marker takes the unindexed branch.
- **Shrink boundaries and state transitions:** `shrinkStrings` leaves strings of length `<= 200` verbatim, shrinks strings of length `>= 201`, preserves every key, JSON value type, and array length, and returns the identical object reference on a second pass. An aged unsummarized errored call displaying `[Errored argument omitted from context (<N> chars)]` transitions cleanly to `[Argument omitted from context (<N> chars); see paired tool result for recovery ref]` once summarized and indexed.

## Tests

- Summarized arguments shrink to `[Argument omitted from context (<N> chars); see paired tool result for recovery ref]` while preserving keys, JSON types, array lengths, and grammar-constrained `codemode` string `code`, and canonical-argument lookup via `context_tree_query` returns the original argument rather than the rendered placeholder (AC 1) - `src/error-purge.test.ts`, `src/error-purge.transport.test.ts`, `src/query-tool.test.ts`
- Summarized argument shrinking stays synchronized with Phase 1 result stubbing on the same render and emits byte-identical prefixes on repeated renders with fixed index and grace state (AC 2) - `src/pruner.test.ts`
- Pre-execution `tool_call` guard blocks whole-argument new non-tag and legacy XML placeholders across `command`, `content`, `edits[].newText`, and `tasks[].task` (including whitespace-padded and with `enabled: false`), while allowing embedded, concatenated, malformed, and key-position placeholders (AC 3) - `src/error-purge.test.ts`, `src/reload-rearm.integration.test.ts`
- Guard blocks legacy ref-carrying placeholders whose ref exists in the live/reconstructed index (short ref and raw-ID fallback) with `context_tree_query({ toolCallIds: [...] })` or rewrite guidance (AC 4) - `src/error-purge.test.ts`, `src/reload-rearm.integration.test.ts`
- Guard blocks unindexed legacy refs (e.g. `t24` when only `t22` is indexed), mixed indexed/unindexed leaves, and no-ref placeholders (both new non-tag formats and legacy `<purged-errored-args .../>`) without suggesting `context_tree_query` for a missing ref, stating the supplied ref is not in session history when given, instructing full argument rewrite, and noting how to look up real earlier calls via `context_tree_query` (AC 5) - `src/error-purge.test.ts`, `src/reload-rearm.integration.test.ts`
- `PRUNING.md` documents the non-tag placeholder formats and index-aware safety guard behavior (AC 6) - none: prose contract verified by reviewing `PRUNING.md`
- Shrink boundaries (`<= 200` vs `>= 201`, copy-free idempotent second pass, aged errored non-tag placeholder, aged-error to summarized transition, safe `JSON.stringify(ref)` escaping for matchable backslashes/newlines while rejecting raw embedded double quotes as malformed) - `src/error-purge.test.ts`, `src/pruner.test.ts`
- Live reduction in model fabrication rate on `bash`/`write`/`codemode`/`subagent` - none: standard behavioral eval activates only `context_tree_query`

## Documentation impact

Evaluated under `documentation-impact.md` (`README.md` dropped because it does not reference XML purge tags; `doc/configuration.md` dropped because no config key or default changes):

- Feature / user-facing docs introduced: none
- Materially amended existing docs: PRUNING.md (Argument Purge section - updated non-tag placeholder format and index-aware safety guard behavior; clears Communication contracts, Architecture, and Operations), CHANGELOG.md (add user-visible `(#46)` entry under `## [Unreleased]` with this change)
- Derived / memory docs invalidated: none

## Out of scope

- Adding a summarized-only cooldown window or delayed second-pass argument shrinking.
- Changing `PURGE_STRING_MIN_CHARS` (200), `minArgChars` (default 500), `cooldownTurns` (default 2), or adding new configuration keys.
- Modifying `src/pruner.ts` runtime logic or tool-result stub wording (only its stale argument-ref JSDoc comment is updated), or modifying `src/indexer.ts` or `src/query-tool.ts`.
- Updating `README.md` or `doc/configuration.md` (pre-existing failed-only wording in `doc/configuration.md` is adjacent and separate).
- Recapturing `eval/baseline/` on Pi SDK 1.8.0 or building a new multi-tool fabrication-rate eval harness.
