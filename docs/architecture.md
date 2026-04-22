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
  language plugins (typescript, tsx, go)
    │
    ▼
  tree-sitter grammars · git
```

Commands are language-agnostic. Language plugins are self-contained. The boundary is the `LanguagePlugin` interface ([ADR-001](decisions/001-language-plugin-system.md)).

## Package Map

```
src/
  commands/           CLI entry points — parse args, orchestrate, emit JSON
    outline.ts          symbol extraction for file or directory
    graph.ts            import + call graph across a project
    neighbors.ts        BFS subgraph around a symbol (feeds compass)
    metrics.ts          per-symbol complexity metrics (language-agnostic engine)
    churn.ts            per-symbol git history

  lang/                language plugin system
    plugin.ts            LanguagePlugin interface, ImportMap, MetricsConfig types
    registry.ts          registerPlugin(), pluginForFile(), supportedExtensions()
    index.ts             static registration + re-exports
    outline-helpers.ts   shared outline utilities (pushSymbol, toRange, Parent)

    typescript/          TypeScript + TSX plugin
      plugin.ts            plugin glue (typescriptPlugin, tsxPlugin)
      outline.ts           symbol extraction from TS AST
      calls.ts             call graph — includes JSX component resolution
      imports.ts           import edge extraction
      resolve.ts           module specifier resolution (.ts, .tsx, index.ts)
      metrics-config.ts    TS-specific AST node type sets

    go/                  Go plugin
      plugin.ts            plugin glue (goPlugin)
      outline.ts           two-pass symbol extraction (decls, then receiver methods)
      calls.ts             call graph — pkg.Func, obj.Method, chained selectors
      imports.ts           import edge extraction (all imports are namespace-style)
      resolve.ts           go.mod-aware module resolution
      metrics-config.ts    Go-specific AST node type sets
      ast.ts               shared Go AST helpers (extractTypeName)

  parse/
    parser.ts            tree-sitter parser cache (keyed by plugin.id)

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

## Language Plugin Contract

Each plugin provides five things:

| Method | Purpose |
|---|---|
| `extractSymbols` | Parse a file into outline symbols (functions, classes, methods, etc.) |
| `extractImports` | Walk import statements, resolve specifiers, build the import map |
| `extractCallEdges` | Walk function bodies, resolve call targets using the import map + type info |
| `resolveModuleSpecifier` | Map a raw import string to an absolute file path |
| `metricsConfig` | Declare which AST node types are branching, nesting, function-like, etc. |

The framework handles file listing, parser caching, module node creation, and the `resolveFile` callback that wraps `resolveModuleSpecifier` with file-set membership.

### Go-specific patterns

- **Package visibility**: Go files in the same directory share a namespace. The call resolver builds a `pkgByName` index across sibling files.
- **Receiver methods**: Two-pass outline — first pass collects types, second pass parents `method_declaration` nodes to their receiver struct.
- **Chained selectors**: `h.groups.ListGroups()` resolved via: receiver type → struct field types (from outline `signature` field) → method lookup.
- **Import resolution**: All Go imports are namespace-style (`imported: "*"`). Resolution strips the `go.mod` module prefix to find the local directory, then picks a representative `.go` file.

### TypeScript-specific patterns

- **Export detection**: Explicit `export_statement` wrapper in AST (vs Go's uppercase convention).
- **JSX as calls**: `<Component />` treated as a call edge from the enclosing function to the component symbol.
- **Type-based resolution**: Parameter type annotations and `new` expressions tracked to resolve `obj.method()` calls.
- **`this` resolution**: `this.method()` resolved within the enclosing class via parent_id.
