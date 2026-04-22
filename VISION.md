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

## Current state (April 2025)

### What's built

All eight planned CLIs are implemented, including the full review pipeline. Two languages supported via data-driven definitions.

**Commands:** `outline`, `graph` (call + import edges), `neighbors`, `churn`, `metrics`, `layout` (force-directed and layered), `diff`, `impact`, `verify` — all working, JSON output, tested against real monorepos.

**Review pipeline:** `diff` produces symbol-level changes between git refs (including uncommitted vs HEAD). `impact` scores changes by significance and flags issues (stale callers, missing tests, orphan additions, dead references). `verify` runs headless pass/fail checks — the "lint for agents" workflow described below.

**Output formats:** All commands support `--format=json|jsonl|text`. Text format (`--text`/`-t`) is compact symbolic output optimized for agent context windows. Git-style ref parsing throughout: `codemap diff`, `codemap diff HEAD~3`, `codemap diff HEAD~3..HEAD -- src/`.

**Languages:** TypeScript (+ TSX) and Go, both with full outline extraction, call/import graph resolution, and metrics. Each language is a single definition file with tree-sitter query strings + small hooks, consumed by generic engines. Adding a new language requires one file (see `docs/adding-a-language.md`).

**Infrastructure:** Tree-sitter query-based AST extraction with compiled query caching, tree-sitter parser caching, stable symbol IDs via content hash, TypeBox schema validation on all output types, git-aware file listing, blame-based churn, reusable graph-builder for cross-command graph construction. 26 tests across both languages.

### What's not built

No UI layer in this repo yet (neovim plugin exists separately). No `.codemap/` state directory.

The review pipeline is functional but not yet feature-complete. Missing from `verify`: export surface change summaries. Missing from `diff`: cross-file move detection (same-file renames are detected). Missing from `impact`: transitive ripple analysis.

### Resolved questions

- **Language support strategy.** Tree-sitter-only works. TypeScript and Go are both fully functional without LSP. Cross-reference resolution via AST walking + import maps is sufficient for call graphs. Python is the obvious next language; Rust after that.
- **Plugin architecture.** Settled: `LanguageDefinition` config object per language, consumed by generic engines for outline, calls, and imports. Each definition is one file with tree-sitter query strings + small hooks. The `LanguagePlugin` interface is preserved as the public API consumed by commands, generated via `makePluginFromDefinition()`. See ADR 001.
- **Verify scope boundary.** `codemap verify` owns only cross-file, graph-aware, diff-aware checks (caller completeness, dead references, orphan additions, test coverage gaps). Per-file structural rules (docstring enforcement, import restrictions) are deferred to ast-grep / `sg scan`. No `.codemap/verify.toml` rule engine — the two tools compose at the CLI level.

## Two modes of review: verify and understand

The review problem splits cleanly into two tracks with different consumers, different design constraints, and different success criteria. Conflating them is the main risk to getting either right.

### Track 1: `codemap verify` — mechanical checking for agents

A headless CLI that an agent runs after completing work, like a linter. Returns structured pass/fail results. Zero UI. The consumer is the agent itself (or a CI pipeline), not a human.

What it checks — things that are deterministic and graph-structural:

- **Caller completeness.** A function signature changed — did every call site update? This is the `unchanged_caller_of_renamed_fn` flag from `codemap impact`, but surfaced as a concrete error with file:line locations.
- **Dead references.** A symbol was deleted but references remain. File:line list of each dangling reference.
- **Test coverage gaps.** A public function's body changed and no test file touches it. (Heuristic, not proof — but useful as a prompt.)
- **Export surface changes.** New public symbols, removed public symbols, signature changes to public symbols — a summary an agent can diff against its own intent.
- **Orphan additions.** New symbols that nothing calls and no test exercises. Likely dead code the agent forgot to wire up.

Per-file structural rules ("every exported function has a JSDoc comment", "no file in `src/` imports from `test/`") are deliberately out of scope. Tools like [ast-grep](https://ast-grep.github.io/) handle single-file structural linting well via tree-sitter pattern matching and YAML rule definitions. codemap verify focuses exclusively on what those tools cannot do: checks that require the cross-file call/import graph and diff-awareness. The two compose naturally — run `sg scan` for structural lint, run `codemap verify` for graph-aware checks.

The output is JSON (for agent consumption) and optionally a human-readable summary. An agent workflow looks like:

```
agent completes task
→ agent runs `codemap verify HEAD~1..HEAD`
→ codemap returns 3 issues
→ agent fixes them
→ agent runs `codemap verify` again
→ 0 issues, done
```

This is the lint-shaped use of the review pipeline. It's valuable and should be built first because it's the simplest consumer of `diff` + `impact` — no UI, no state management, no human workflow questions. It also directly reduces the burden on human review by eliminating the mechanical errors before a human ever looks at the diff.

### Track 2: UI for human review — what machines can't check

Once `codemap verify` exists and agents run it, the mechanical issues are gone before a human sees the diff. This changes what the UI needs to optimize for. The UI is *not* a visual wrapper around verify results — that's already handled. The UI exists to help humans evaluate the things that are structurally invisible:

1. **"Does this do what I asked?"** The agent produced working, internally consistent code. But does it implement the right thing? This requires the reviewer to *understand* the change, not just scan for red flags. The UI's job is to make understanding fast.

2. **"What decisions did the agent make?"** Every implementation embeds choices: which pattern to use, where to put the boundary, what to name things, how to handle edge cases. These choices are invisible in a line diff. They become visible when you can see the change in the context of the call graph, the module structure, the type relationships.

3. **"What *didn't* change that should have?"** Mechanical omissions (missed callers) are caught by verify. Semantic omissions — the agent didn't update the error handling strategy, didn't consider the race condition, didn't notice the existing pattern it should have followed — require a human who understands the codebase.

What this means for UI design:

- **The symbol-change list is still the spine**, but its value shifts from "checklist of things to verify" (verify handles that) to "table of contents for understanding." Sort by logical grouping, not mechanical significance.
- **Synthetic decomposition becomes critical.** A flat diff of 47 changed symbols is unusable for understanding. Grouping them into 4-5 logical units ("new auth middleware", "endpoint wiring", "test updates", "config") gives the reviewer a narrative. This is the feature that most directly compensates for the missing commit history in agent diffs.
- **The ripple view is the killer feature for semantic review.** Not "did the caller update?" (verify answers that) but "does the caller *make sense* given the new signature?" Split pane: definition on the left, every usage site on the right, in context. This is where a human catches the semantic bugs.
- **Graph navigation replaces scrolling.** In a 500-line agent diff, the reviewer's real question is "what does this connect to?" not "what's on the next line?" The compass and constellation views, fed diff-filtered data, let you navigate by *relationship* rather than by file position.
- **The review state file matters more for human review.** Marks, notes, questions — these are the human's working memory externalized. The file format needs to support iterative review across agent revisions (carrying forward prior notes), and it needs to be structured enough that a follow-up agent can consume flagged items as a task list.

### The relationship between the two tracks

Verify runs first, catches mechanical issues, agent fixes them. Then the human reviews what's left — the semantic, intentional, architectural questions. The UI never shows verify-class issues because they're already resolved. This keeps the human focused on judgment, not bookkeeping.

The data pipeline is shared: both tracks consume `codemap diff | codemap impact`. Verify reads the flags and caller-completeness data. The UI reads the same data but presents it for understanding rather than pass/fail checking. The investment in `diff` + `impact` pays off twice.

## Open questions

- **Symbol identity across renames and moves.** Content-hash IDs are stable across trivial changes but break on rename. LSP rename tracking helps but isn't always available. Fallback is probably AST-similarity + call-graph signature, but the exact heuristic is open.
- **Performance targets.** Fisheye needs to re-render in <50ms on a 100kLOC repo to feel right. Constellation can be slower (multi-second layout on startup is fine; interactive pan/zoom must be fast). These imply caching choices we haven't made — probably a persistent index under `.codemap/cache/` with incremental updates on file change.
- **The `.codemap/` directory.** Committed or gitignored? Tour files and review outputs are shareable; reading sessions and caches are personal. Likely needs splitting into `.codemap/shared/` (committed) and `.codemap/local/` (ignored).
- **Significance scoring.** The default weighting (signature change > new public > body change > private churn) is a first pass. Needs tuning against real review sessions and should probably be overridable via config.
- **Test linkage.** Linking tests to the code they test is valuable (for the sibling-view in the read pane, for the `body_changed_no_tests` flag) but painful. Naming conventions work for some codebases, coverage data works when present, explicit annotations are the most reliable and the least likely to be written.
- **Synthetic decomposition algorithm.** Grouping flat diff symbols into logical units requires heuristics: strongly-connected subgraphs in the call/import graph, file proximity, naming patterns. The right algorithm is unclear and probably needs iteration against real agent diffs.

## Closing

All eight data-layer CLIs are built and functional. The review pipeline (`diff` → `impact` → `verify`) handles symbol-level diffing with rename detection, graph-aware impact scoring, and headless verification. `layout` provides force-directed and layered spatial positioning for any graph. The next critical path is: cross-file move detection in `diff`, transitive ripple analysis in `impact`, then the UI work — synthetic decomposition, ripple views, graph-navigated review — the pieces that help humans judge what machines can't check.

Two tests of success. For verify: can an agent run `codemap verify` after completing a task and fix its own mechanical errors without human intervention? This is now possible for caller completeness, dead references, orphan additions, and test coverage gaps. For the UI: can a reviewer open a 500-line agent diff that already passes verify, and in under a minute understand *what decisions were made* and *whether they're right*? This remains the real goal and is not yet addressed.
