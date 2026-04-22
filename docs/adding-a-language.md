# Adding a Language Plugin

This guide walks through adding support for a new language. The Go plugin (`src/lang/go/`) is a good reference.

## 1. Install the tree-sitter grammar

```bash
npm install tree-sitter-<lang>
```

Check version compatibility with the existing `tree-sitter` dependency in `package.json`.

## 2. Create the plugin directory

```
src/lang/<lang>/
  plugin.ts           plugin glue — exports the LanguagePlugin object
  outline.ts          symbol extraction
  calls.ts            call graph edges
  imports.ts          import edge extraction
  resolve.ts          module specifier resolution
  metrics-config.ts   MetricsConfig for the metrics engine
```

## 3. Explore the AST

Dump the tree-sitter AST for a sample file to understand node types:

```javascript
const Parser = require('tree-sitter');
const Lang = require('tree-sitter-<lang>');
const parser = new Parser();
parser.setLanguage(Lang);
const tree = parser.parse(source);
// walk tree.rootNode recursively, log node.type and field names
```

Key things to identify:
- Function/method declaration node types
- Class/struct/interface node types and their body structure
- Import statement node types and how specifiers are structured
- Call expression node type and how the callee is represented
- Comment node type (for docstring extraction)
- Branching/nesting node types (for metrics)

## 4. Implement outline extraction

Map language constructs to `SymbolKind`:

| Kind | TypeScript | Go |
|---|---|---|
| `function` | `function_declaration`, arrow fn variable | `function_declaration` |
| `method` | `method_definition`, arrow fn on class | `method_declaration` |
| `class` | `class_declaration` | struct `type_spec` |
| `interface` | `interface_declaration` | interface `type_spec` |
| `type` | `type_alias_declaration` | non-struct/interface `type_spec` |
| `property` | `property_definition`, `property_signature` | `field_declaration` |
| `variable` | `variable_declarator` | `const_spec`, `var_spec` |
| `enum` | `enum_declaration` | — |
| `namespace` | `module`, `internal_module` | — |

Use `pushSymbol` and `toRange` from `../outline-helpers.js`.

Export detection is language-specific:
- **TypeScript**: wrapped in `export_statement`
- **Go**: name starts with uppercase letter

## 5. Implement import extraction

Return `{ edges: GraphEdge[], importMap: ImportMap }`.

The `ImportMap` maps local names to `{ file, imported }`:
- **TS named import**: `import { Foo } from "./x"` → `"Foo" → { file: "x.ts", imported: "Foo" }`
- **TS namespace**: `import * as X from "./x"` → `"X" → { file: "x.ts", imported: "*" }`
- **Go package**: `import "pkg/foo"` → `"foo" → { file: "foo/main.go", imported: "*" }`

The framework provides a `resolveFile` callback that wraps your `resolveModuleSpecifier` with file-set membership checking. Use it instead of checking the file set directly.

## 6. Implement call resolution

Walk function/method bodies for `call_expression` nodes. Resolution strategies:

1. **Simple calls**: `foo()` → look up in file-local symbols, then imports
2. **Member calls**: `obj.method()` → resolve `obj` type, find method on that type
3. **Imported calls**: `pkg.Func()` → look up in import map, find symbol in target file

Return `GraphEdge[]` with `kind: "call"`.

## 7. Implement module resolution

`resolveModuleSpecifier(specifier, fromFile, rootDir) → string | null`

Return an absolute file path, or null for external/stdlib imports.

## 8. Configure metrics

Export a `MetricsConfig` declaring AST node types:

```typescript
export const metricsConfig: MetricsConfig = {
  branchingTypes: new Set([...]),    // add to cyclomatic complexity
  caseTypes: new Set([...]),         // switch/select cases
  nestingTypes: new Set([...]),      // increase nesting depth
  fnTypes: new Set([...]),           // function boundaries (stop recursion)
  commentType: "comment",
  logicalOperators: new Set(["&&", "||"]),
  binaryExpressionType: "binary_expression",
};
```

## 9. Wire up and register

In `plugin.ts`, create the `LanguagePlugin` object wiring all the pieces together.

In `src/lang/index.ts`, import and register:

```typescript
import { myPlugin } from "./mylang/plugin.js";
registerPlugin(myPlugin);
```

## 10. Test

Create `test/fixtures/sample.<ext>` with representative code and a test file following `test/go-outline.test.ts` as a template. Verify:

```bash
npm run build && npm test
node dist/cli.js outline test/fixtures/sample.<ext>
node dist/cli.js metrics test/fixtures/sample.<ext>
```
