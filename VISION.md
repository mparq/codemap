# codemap — a reading-first code navigator

A set of small CLIs and a thin neovim plugin for orienting, reading, and reviewing code in the agent era. Composable, terminal-native, externally stateful. Optimized for the ratio-flip where humans now consume far more code than they write.

## Why this exists

Every existing code tool optimizes for the cursor — for writing at a point. Syntax highlighting, autocomplete, go-to-def, inline diagnostics — all of it built to make the next keystroke better. That was the right optimization when humans were the bottleneck on code production.

That bottleneck moved. Agents generate code faster than humans can read it, and the reading happens under conditions existing tools handle badly: unfamiliar code, lots of it, across many files, with correctness questions that can't be answered by reading linearly. The dominant response from chat-native tools (Cursor, Antigravity, etc.) is to replace code with natural-language summaries. This trades the wrong thing. Readers still need the code. They need better primitives for *navigating* and *understanding* it, not a prose facsimile of what someone claims it does.

codemap is a different bet: keep the code as the primary artifact, and build better orientation, reading, and review primitives around it.

## Principles

**1. Data and UI are cleanly separated.**
The data layer is a set of small CLIs that emit structured JSON. The UI layer (starting with a neovim plugin) is thin — it composes CLI output into views and handles input. Any other UI — another editor, a TUI, a web app, a future spatial interface — can consume the same data layer with no coupling.

**2. Layout is a first-class data primitive.**
Given a graph, producing 2D coordinates for its nodes is a data operation, not a UI concern. Once this is a CLI, every spatial view — the call-graph constellation, the co-change galaxy, the import map — is the same renderer over different input data. This is where the leverage is.

**3. The unit of review is the symbol, not the hunk.**
Line hunks are a serialization format. Symbols are what a reviewer actually evaluates. All review-oriented data is keyed by symbol identity, with line hunks as children. This inverts the defaults of every existing diff tool and is non-negotiable.

**4. Review is reading-with-state.**
Not a separate mode or a separate app. The same views (fisheye outline, constellation, read pane) work in review mode with diff-filtered input and persistent mark-state. Building review as a distinct tool is a category error.

**5. External state over hidden state.**
Reading sessions, review marks, tour files, and user notes live as plain files in `.codemap/`. Inspectable, editable, version-controllable, pipeable into agents. Nothing important lives in memory or in an opaque database.

**6. Don't fight the language server.**
LSP and tree-sitter do the hard work of symbol extraction and cross-referencing. codemap is a harness around them, not a replacement.

## Architecture

```
 ┌─────────────────────────────────────────────┐
 │  UI layer (nvim plugin, initially)          │
 │  fisheye outline · constellation · review   │
 │  keybindings · window management · state    │
 └─────────────────────────────────────────────┘
                     │  JSON
                     ▼
 ┌─────────────────────────────────────────────┐
 │  codemap CLIs                               │
 │  outline · graph · neighbors · layout       │
 │  churn   · metrics · diff    · impact       │
 └─────────────────────────────────────────────┘
                     │
                     ▼
 ┌─────────────────────────────────────────────┐
 │  tree-sitter · LSP · git                    │
 └─────────────────────────────────────────────┘
```

Everything above the CLI line is UI. Everything below is the data substrate. The CLI line is a hard boundary: any structured info the UI needs, it gets by invoking a CLI and parsing JSON. No in-process library coupling between UI and data.

## Data layer

Each CLI takes flags, prints JSON to stdout, exits nonzero on error. All tools accept `--format=json|jsonl` (default json). Output schemas are stable across versions under semver.

### `codemap outline <path>`
Extract the symbol outline for a file or directory. One record per symbol:
`{id, name, kind, file, range, parent_id, signature, docstring}`.

`id` is a stable hash over `(file, fqn, kind)`. Stability across renames is an open question — see "open questions" below.

### `codemap graph <root> --kind=call|import|type|data`
Emit edges between symbols. One record per edge:
`{src_id, dst_id, kind, site: {file, range}}`.

Multiple kinds compose: `--kind=call,import` returns both. The `data` kind (dataflow edges) requires typed analysis and may be best-effort depending on language.

### `codemap neighbors <symbol_id> --depth=N --kind=...`
Local subgraph around a symbol. Fast, interactive. Returns `{nodes, edges}`. Feeds the compass HUD and live navigation.

### `codemap layout <graph.json> --algo=force|cluster|layered`
Consume a graph (stdin or file), emit `{id, x, y}` per node. Deterministic positions given the same input. This is the pivotal primitive: it turns graph data into something any spatial renderer can draw, without the renderer knowing anything about code.

### `codemap churn <path> [--since=<ref>]`
Per-symbol git history: `{id, commits, authors, last_touched, co_change: [{id, count}]}`. Joins blame data to outline ranges.

### `codemap metrics <path>`
Per-symbol static metrics: `{id, loc, cyclomatic, fan_in, fan_out, coverage?}`. Coverage populated only if a coverage file is present.

### `codemap diff <ref1> <ref2>`
Symbol-level diff between two refs. One record per changed symbol:
`{id, change: added|removed|renamed|moved|signature_changed|body_changed, before?, after?, hunks: [...]}`.

Rename and move detection is best-effort, using LSP where available and AST similarity as fallback. Line hunks are children of symbol changes, never the primary unit.

### `codemap impact <diff.json>`
Consume a diff, walk the call/import/type graph, emit per-symbol impact analysis:

```
{
  id,
  significance: 0.0-1.0,
  flags: [unchanged_caller_of_renamed_fn,
          body_changed_no_tests,
          deleted_symbol_with_live_refs,
          ...],
  callers: [{id, updated: bool}],
  callees: [{id, updated: bool}],
  ripple: [...]
}
```

`significance` is a deterministic score used as the default sort order for review views. `flags` are the mechanical heuristics a thorough reviewer would verify. The UI can re-sort or filter but does not compute any of this itself — `codemap impact` is the single source of truth for review signals.

## UI layer

The neovim plugin is the reference implementation. A senior user should be able to swap it out for another UI without touching the data layer.

### Fisheye outline — primary navigator
A list view of the project outline where information density falls off with distance from focus. Current symbol: expanded body. Neighbors: signatures. Far: names. Distant: collapsed to module headers. Moving focus re-centers the fisheye. Same keybinds as any list; the novelty is in what's visible, not how you move.

This is the default view when codemap opens. Most daily interaction happens here.

### Constellation — spatial map
Full-codebase spatial rendering. Nodes are symbols, positions from `codemap layout`, edges from the chosen graph kind (call by default). Pan, zoom, Enter to open in the read pane. Overlay modes reuse the same renderer: `:Constellation churn` tints by recency, `:Constellation diff <ref>` overlays a diff, `:Constellation cochange` swaps positions to co-change-derived layout.

### Neighborhood compass — graph HUD
Optional pane showing the graph neighborhood of the current symbol: callers up, callees down, siblings left, related types right. Arrow keys navigate the *graph*, not the text. The closest thing to directional motion in a non-spatial medium.

### File terrain — single-file micromap
One-column gutter beside the active buffer, showing per-symbol complexity as height and churn as color. The silhouette of a 2000-line file at a glance.

### Read pane
Standard buffer with the code being read. Explicitly not editable in review mode. Code is the primary artifact; the reading UX is built around finding, contextualizing, and traversing it — not typing into it.

### Review views

**Symbol-change list.** The review spine. A sorted list of changed symbols from `codemap diff | codemap impact`, with margin glyphs for change kind, flags inline, reviewed-state markers. Default sort is significance. Keybinds to mark reviewed, leave notes, jump to a ripple view. Persists to `.codemap/review/<ref>.md` as a human-readable file.

**Ripple view.** Invoked from a signature change. Split pane: changed symbol before/after on the left; every call site with local before/after on the right. Makes "agent refactored the def but missed a caller" visible in one screen.

All other views (fisheye, constellation, compass, terrain) accept a `--diff=<ref>` flag and switch to diff-filtered rendering. Review mode is not a new app — it is the existing views fed diff-shaped data, plus the symbol-change list as a spine and a persistent state file.

## Review mode in detail

Opening review for a branch:

```
:CodemapReview feat/session-auth..main
```

This runs `codemap diff` + `codemap impact` in the background, writes results to `.codemap/review/feat-session-auth.json`, opens the symbol-change list, auto-focuses the highest-significance change, and loads any existing mark state from `.codemap/review/feat-session-auth.md`.

The mark file is readable and writable by humans:

```markdown
# review: feat/session-auth → main

## reviewed
- db.models.authenticate (sig change, all callers OK)
- api.handlers.login (tests updated)

## flagged
- db.models.Token deleted but 3 references remain:
  - cli.debug_dump:142
  - tests.fixtures:88
  - docs/auth.md (non-code, probably fine)

## questions
- db.models.refresh has no callers yet — dead code, or planned use?

## notes
- overall: refactor looks complete, auth flow is cleaner
```

This file is both the review's state and its output. It can be committed, piped into an agent for follow-up, or pasted into a PR. The plugin reads and writes it; the user can too.

## Non-goals

- **Not an editor replacement.** Reading and navigation only. Editing happens in the user's editor; codemap layers on top.
- **Not a GUI.** Terminal-native, keyboard-first. The data layer doesn't preclude GUIs, but none are planned.
- **Not a code intelligence platform.** We don't build language understanding; we compose LSP and tree-sitter. If the language server is bad, codemap's output is limited. Fix the language server.
- **Not an agent harness.** codemap consumes agent output (diffs to review, tour files to follow) and produces agent input (review notes, reading state). It does not run agents.
- **Not a git UI.** We read git history. We don't manage branches, commits, or merges.
- **Not a replacement for grep.** ripgrep exists and is excellent. codemap complements it with structural queries; it does not compete on text search.

## Open questions

These are design tensions the implementer should resolve with judgment rather than prescription.

- **Symbol identity across renames and moves.** Content-hash IDs are stable across trivial changes but break on rename. LSP rename tracking helps but isn't always available. Fallback is probably AST-similarity + call-graph signature, but the exact heuristic is open.
- **Language support strategy.** Python and TypeScript via tree-sitter cover most real use cases. Rust and Go are next. LSP bridging for cross-reference data is ideal but complicates deployment. Tree-sitter-only is a defensible starting point.
- **Performance targets.** Fisheye needs to re-render in <50ms on a 100kLOC repo to feel right. Constellation can be slower (multi-second layout on startup is fine; interactive pan/zoom must be fast). These imply caching choices we haven't made — probably a persistent index under `.codemap/cache/` with incremental updates on file change.
- **The `.codemap/` directory.** Committed or gitignored? Tour files and review outputs are shareable; reading sessions and caches are personal. Likely needs splitting into `.codemap/shared/` (committed) and `.codemap/local/` (ignored).
- **Significance scoring.** The default weighting (signature change > new public > body change > private churn) is a first pass. Needs tuning against real review sessions and should probably be overridable via config.
- **Test linkage.** Linking tests to the code they test is valuable (for the sibling-view in the read pane, for the `body_changed_no_tests` flag) but painful. Naming conventions work for some codebases, coverage data works when present, explicit annotations are the most reliable and the least likely to be written.

## Closing

Build the data layer first and completely. Views can iterate; CLI contracts should be stable before any UI is written against them. If the data layer is right, most views fall out in a few days of UI work each — and the interesting ones are variations on two primitives (sorted list, spatial layout) fed different data.

The test of whether this works is simple: can a reviewer open a 500-line agent diff and, in under a minute, know what changed, whether the change is complete, and where to drill in? If yes, codemap is doing its job.
