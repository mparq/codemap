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

## Consequences

- Adding a new language is self-contained: create `src/lang/<lang>/`, implement the interface, register it. No changes to commands.
- The `MetricsConfig` approach keeps the metrics algorithm language-agnostic — plugins declare which AST node types are branching, nesting, etc.
- The `ImportMap` type (`Map<string, { file, imported }>`) generalizes across TS named/default/namespace imports and Go package imports (all `imported: "*"`).
- The `resolveFile` callback pattern keeps plugins unaware of the file set — the framework wraps `resolveModuleSpecifier` with membership checking.
- Trade-off: plugins can't share call-resolution logic easily because the strategies differ per language (TS has `this`, arrow functions, JSX; Go has receivers, package-scoped visibility, chained field access).
