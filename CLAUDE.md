# CLAUDE.md

## Build & Test

```bash
npx tsc --noEmit          # type check
npx vitest --run           # run all tests
npx vitest --run test/outline.test.ts  # single suite
npx tsx src/cli.ts <command> [args]    # run CLI without building
```

## Tree-Sitter Query Development

All AST extraction uses tree-sitter queries via `src/parse/query.ts`. When writing or modifying queries, use the dev script to iterate:

```bash
# Dump AST to see node types and field names
npx tsx scripts/ts-query.ts dump src/foo.ts
npx tsx scripts/ts-query.ts dump src/foo.ts --depth=3

# Test a query against a file
npx tsx scripts/ts-query.ts query src/foo.ts '(function_declaration name: (identifier) @name)'
npx tsx scripts/ts-query.ts query test/fixtures/sample.go '(method_declaration name: (field_identifier) @name)' -v
```

### Common gotchas

- Class/interface/type alias names are `type_identifier`, not `identifier`
- Go method names are `field_identifier`, not `identifier`
- Go struct field names are `field_identifier`
- `property_definition` doesn't exist in the TS grammar — it's `public_field_definition`
- Queries match recursively by default — filter with `node.parent === expectedParent` to restrict to direct children
- The `dump` command shows field names inline (e.g., `name: type_identifier`) — use this to discover field names before writing queries
- Query captures must use `@decl` for the declaration node and `@name` for the name node (engine convention)

## Adding a New Language

Each language is a single file in `src/lang/definitions/`. A `LanguageDefinition` is a config object with:

- **Declarative**: query strings, metrics config, extensions, grammar
- **Small hooks**: `isExported`, `isDirectChild`, `docstring`, `extractSignature`, `resolveModuleSpecifier`
- **Optional hooks**: `resolveParent` (Go method→receiver), `refineKind` (Go type_spec→struct/interface), `matchEnclosingSymbol` (TS arrow fns), `resolveSelfReference` (TS `this`), `extraCallResolvers` (JSX), `buildExtraScope` (Go package), `extractTypeName` (Go pointer unwrapping)

Three generic engines in `src/lang/engine/` consume the definition: `outline.ts`, `calls.ts`, `imports.ts`.

See `src/lang/definitions/typescript.ts` (~350 lines) and `go.ts` (~300 lines) as examples.

## Reviewing Code Changes

Use codemap's own commands to review changes before committing. Always use `-t` (text mode) — it's far more token-efficient than JSON output.

```bash
# What symbols changed? (additions, removals, body changes)
npx tsx src/cli.ts diff -t                    # uncommitted changes
npx tsx src/cli.ts diff HEAD~1 -t             # last commit
npx tsx src/cli.ts diff HEAD~3 -t -- src/     # last 3 commits in src/

# Pass/fail check: dead refs, orphan symbols, missing test coverage
npx tsx src/cli.ts verify -t                  # uncommitted vs HEAD
npx tsx src/cli.ts verify HEAD~1 -t           # last commit

# Orientation: hotspots, exports, connections in a directory
npx tsx src/cli.ts overview src/lang/ -t
```

Review workflow after making changes:
1. `diff -t` — scan the symbol-level changeset, confirm it matches intent
2. `verify -t` — check for graph issues (pass/fail, actionable diagnostics)
3. `overview <dir> -t` — spot complexity hotspots introduced by the change

## Project Scope

- `codemap verify` owns graph-aware, diff-aware, cross-file checks only. Per-file structural lint belongs to ast-grep / `sg scan`.
- See VISION.md for full rationale and the verify/understand split.
