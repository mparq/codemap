# Architecture

codemap is a reading-first code navigator. The data layer is a set of CLIs that emit structured JSON. The UI layer (neovim plugin) is thin and consumes CLI output.

See [VISION.md](../VISION.md) for the full rationale.

## Dependency Direction

```
  nvim plugin (UI)
    │  JSON over stdout
    ▼
  commands (outline, graph, neighbors, metrics, churn)
    │
    ▼
  generic engines (outline, calls, imports)
    │
    ▼
  language definitions (typescript, tsx, go)
    │  queries + hooks
    ▼
  tree-sitter grammars · git
```

Commands are language-agnostic. They dispatch through `pluginForFile()` to a `LanguagePlugin` interface ([ADR-001](decisions/001-language-plugin-system.md)). Each plugin is generated from a `LanguageDefinition` via `makePluginFromDefinition()`.

## Package Map

```
src/
  commands/           CLI entry points — parse args, orchestrate, emit JSON
    outline.ts          symbol extraction for file or directory
    graph.ts            import + call graph across a project
    neighbors.ts        BFS subgraph around a symbol (feeds compass)
    metrics.ts          per-symbol complexity metrics (language-agnostic engine)
    churn.ts            per-symbol git history

  lang/                language system
    engine/              generic engines consuming LanguageDefinition
      types.ts             LanguageDefinition, OutlineConfig, CallsConfig, ImportsConfig
      outline.ts           generic outline extraction (query-driven)
      calls.ts             generic call-graph extraction
      imports.ts           generic import extraction
    definitions/         one file per language
      typescript.ts        TS + TSX definition (queries, hooks, resolve, metrics)
      go.ts                Go definition (queries, hooks, resolve, metrics)
    plugin.ts            LanguagePlugin interface, ImportMap, MetricsConfig types
    plugin-from-def.ts   makePluginFromDefinition(def) → LanguagePlugin adapter
    registry.ts          registerPlugin(), pluginForFile(), supportedExtensions()
    index.ts             registration via definitions + adapter
    outline-helpers.ts   shared outline utilities (pushSymbol, toRange, Parent)

  parse/
    parser.ts            tree-sitter parser cache (keyed by plugin.id)
    query.ts             tree-sitter query helpers with compiled query cache

  types/
    schema.ts            TypeBox schemas for all CLI output types

  util/
    fs.ts                file listing (git ls-files or walkDir)
    hash.ts              stable symbol ID generation (sha256 of file:fqn:kind)
    output.ts            JSON/JSONL emitter
```

## Control Flow

### Outline

```
codemap outline <path>
  for each file:
    plugin = pluginForFile(file)        ← extension-based dispatch
    parser = getParser(plugin)          ← cached tree-sitter parser
    tree = parser.parse(source)         ← language-specific grammar
    symbols = plugin.extractSymbols(tree, source, relPath)
  emit(symbols)
```

### Graph (call edges)

```
codemap graph <root> --kind=call
  Phase 1: parse all files → symbols, ASTs, module nodes
  Phase 2: extract import edges → import maps per file
    plugin.resolveModuleSpecifier() wrapped by framework file-set check
    plugin.extractImports() → { edges, importMap }
  Phase 3: extract call edges
    plugin.extractCallEdges(rootNode, fileSymbols, path, importMap, allSymbolsByFile)
  emit({ nodes, edges })
```

### Compass (neighbors)

```
codemap neighbors <symbol_id> --root=<dir> --kind=call --depth=N
  Build full graph (delegates to graph command)
  Build adjacency lists (bidirectional)
  BFS from symbol_id for N hops
  Filter nodes + edges to visited set
  emit({ center, nodes, edges, depth })
```

## Language Definition System

Each language is a single `LanguageDefinition` config object (one file in `src/lang/definitions/`). Three generic engines in `src/lang/engine/` consume these definitions.

### What's declarative (just data)

- Tree-sitter query strings for outline extraction, type-map building, container property extraction
- Metrics config (branching types, nesting types, function types, etc.)
- Member-access field names (`object`/`property` for TS, `operand`/`field` for Go)
- Function-like node types, import node types

### What's hooks (small per-language functions)

| Hook | Purpose | TS | Go |
|---|---|---|---|
| `isExported` | Is a symbol exported? | `export_statement` parent check | Uppercase first letter |
| `isDirectChild` | Filter query matches to scope | Allows export wrapping | Allows type/const/var wrapping |
| `docstring` | Extract doc comment | `/**` JSDoc | `//` comment |
| `extractSignature` | Function params + return | `parameters` + `return_type` | `parameters` + `result` |
| `resolveModuleSpecifier` | Import path → file | `.js→.ts`, index files | `go.mod` prefix stripping |
| `extractImportEdges` | Parse import AST nodes | 3 forms (default/named/namespace) | Always namespace, nested spec lists |

### Optional hooks

| Hook | Purpose | Used by |
|---|---|---|
| `resolveParent` | Parent symbols via captures (method→receiver) | Go |
| `refineKind` | Determine kind from captures (type_spec→struct/interface) | Go, TS (accessor/field) |
| `matchEnclosingSymbol` | Override function-scope matching | TS (arrow fns, class fields) |
| `resolveSelfReference` | Resolve `this`/receiver in calls | TS |
| `extraCallResolvers` | Additional call-like patterns | TS (JSX components) |
| `buildExtraScope` | Additional symbol visibility | Go (same-package) |
| `extractTypeName` | Type node → name with unwrapping | Go (pointer/qualified) |

### Adding a new language

1. Install the tree-sitter grammar: `npm install tree-sitter-python`
2. Create `src/lang/definitions/python.ts` with a `LanguageDefinition` export
3. Use `scripts/ts-query.ts dump` to discover node types and field names
4. Register in `src/lang/index.ts`: `registerPlugin(makePluginFromDefinition(pythonDef))`

Dev workflow: `npx tsx scripts/ts-query.ts dump <file>` to see AST structure, `npx tsx scripts/ts-query.ts query <file> '<pattern>'` to test queries. See CLAUDE.md for common gotchas.
