# ADR-001: Language Plugin System

## Context

All parsing logic (outline extraction, call graph, imports, metrics) was hardcoded for TypeScript/TSX. Adding Go support meant either scattering `if lang === "go"` branches everywhere, or introducing a plugin system where each language is a self-contained module.

## Decision

Introduce a `LanguagePlugin` interface that each language implements. All language-specific logic lives behind this interface. Commands (`outline`, `graph`, `metrics`, `churn`) dispatch through `pluginForFile()` based on file extension.

```typescript
interface LanguagePlugin {
  id: string;
  extensions: string[];
  grammar: unknown;                    // tree-sitter grammar object
  extractSymbols(tree, source, filePath): OutlineSymbol[];
  extractImports(rootNode, ...): { edges, importMap };
  extractCallEdges(rootNode, fileSymbols, filePath, importMap, allSymbolsByFile): GraphEdge[];
  resolveModuleSpecifier(specifier, fromFile, rootDir): string | null;
  metricsConfig: MetricsConfig;        // declarative config for the metrics engine
}
```

Static registration for now (`src/lang/index.ts` imports and registers each plugin). Same `registerPlugin()` API can be called by a future dynamic loader.

## Evolution: data-driven LanguageDefinition (April 2025)

After migrating from manual AST walking to tree-sitter queries, the per-language plugin files became mostly query strings + small hooks with duplicated structure. We replaced the per-language directory pattern (6 files each) with:

- **`LanguageDefinition`** — a config object with declarative query strings, metrics config, and small hook functions for language-specific behavior (export detection, docstrings, module resolution, import parsing).
- **Generic engines** (`src/lang/engine/`) — outline, calls, and imports extraction driven by the definition. Handle the shared algorithmic structure: scope walking, type-map building, call resolution, symbol indexing.
- **`makePluginFromDefinition(def)`** — adapter that produces a `LanguagePlugin` from a `LanguageDefinition`, preserving backward compatibility with all existing command code.

Each language is now a single file in `src/lang/definitions/`. The `LanguagePlugin` interface remains the public contract consumed by commands.

## Consequences

- Adding a new language is one file: a `LanguageDefinition` export with queries + hooks. No changes to commands or engines.
- The `MetricsConfig` approach keeps the metrics algorithm language-agnostic — definitions declare which AST node types are branching, nesting, etc.
- The `ImportMap` type (`Map<string, { file, imported }>`) generalizes across TS named/default/namespace imports and Go package imports (all `imported: "*"`).
- The `resolveFile` callback pattern keeps definitions unaware of the file set — the framework wraps `resolveModuleSpecifier` with membership checking.
- Call-resolution logic that was duplicated across languages is now shared in the calls engine. Language-specific behavior (TS `this`, Go receivers, JSX, package scope) is expressed via optional hooks.
