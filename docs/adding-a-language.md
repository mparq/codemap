# Adding a Language

Adding a new language is one file: a `LanguageDefinition` config object with query strings, small hooks, and a metrics config.

See `src/lang/definitions/go.ts` (~300 lines) and `typescript.ts` (~350 lines) as references.

## 1. Install the tree-sitter grammar

```bash
npm install tree-sitter-<lang>
```

Check version compatibility with the existing `tree-sitter` dependency in `package.json`.

## 2. Explore the AST

Use the dev script to discover node types and field names:

```bash
# Dump AST structure
npx tsx scripts/ts-query.ts dump path/to/sample.<ext>
npx tsx scripts/ts-query.ts dump path/to/sample.<ext> --depth=3

# Test a query pattern
npx tsx scripts/ts-query.ts query path/to/sample.<ext> '(function_definition name: (identifier) @name) @decl'
```

Key things to identify:
- Function/method declaration node types and their `name` field types
- Class/struct/interface node types and their body structure
- Import statement node types and how specifiers are structured
- Call expression node type and how the callee is represented
- Comment node type (for docstring extraction)
- Branching/nesting node types (for metrics)

**Common gotcha**: class/type names often use `type_identifier`, not `identifier`. Always check with `dump`.

## 3. Create the definition file

Create `src/lang/definitions/<lang>.ts` and export a `LanguageDefinition` object. The definition has these parts:

### Outline: declaration queries

Each entry in `outline.declarations` is a `DeclRule` with a tree-sitter query. Queries must capture `@name` (the symbol name node) and `@decl` (the declaration node):

```typescript
declarations: [
  { query: '(function_definition name: (identifier) @name) @decl', kind: "function" },
  { query: '(class_definition name: (identifier) @name) @decl', kind: "class",
    body: { fieldName: "body", members: [
      { query: '(function_definition name: (identifier) @name) @decl', kind: "method" },
    ]},
  },
],
```

The `body` field makes the engine recurse into the body node to extract child members (methods, properties, etc.).

#### Optional DeclRule fields

| Field | Purpose | Example |
|---|---|---|
| `outerCapture` | Capture name for the outer range node | Go uses `@outer` for `type_declaration` wrapping `type_spec` |
| `isVarDecl` | Enable arrow-function-in-variable detection | TS `lexical_declaration` |
| `refineKind(captures, lang)` | Override kind based on captures | Go: `type_spec` → struct/interface/alias; TS: accessor → property |
| `resolveParent(captures, symbols)` | Parent symbol to another via captures | Go: method → receiver struct |
| `classSig(node)` | Extract class heritage/extends signature | TS: `extends Foo implements Bar` |

### Outline: hooks

```typescript
isExported(name, node)       // Is this symbol exported?
isDirectChild(scope, decl)   // Is this decl a direct child of the current scope?
docstring(node)              // Extract docstring from a declaration node
extractSignature(node)       // Extract function signature (params + return type)
```

### Calls config

```typescript
calls: {
  fnLikeTypes: new Set([...]),           // function-like node types
  memberAccess: {                         // how member/method calls look in the AST
    nodeType: "attribute",                // e.g., "member_expression" (TS) or "selector_expression" (Go)
    objectField: "object",                // field name for the object
    propertyField: "attribute",           // field name for the property/method name
  },
  typeMapQueries: {
    paramQueries: ['...'],                // queries to extract typed parameters
    bodyQueries: ['...'],                 // queries to extract typed variables in function bodies
    receiverQuery: '...',                 // optional: query for method receiver types
  },
  containerPropertyQueries: {
    containerQuery: '...',                // find class/struct declarations with bodies
    fieldQueries: ['...'],                // find typed fields within those bodies
  },
}
```

#### Optional calls hooks

| Hook | Purpose |
|---|---|
| `matchEnclosingSymbol(node, symbols)` | Override function-scope matching (e.g., TS arrow functions on class fields) |
| `resolveSelfReference(obj, caller, symbols)` | Resolve `this`/`self` in member calls |
| `extraCallResolvers` | Additional call-like patterns (e.g., JSX components) |
| `buildExtraScope(filePath, allSymbolsByFile)` | Additional symbol visibility beyond file + imports (e.g., Go package scope) |
| `extractTypeName(typeNode)` | Extract type name with language-specific unwrapping (e.g., Go pointers) |

### Imports config

```typescript
imports: {
  importNodeType: "import_statement",     // top-level import node type
  extractImportEdges(node, absFile, relFile, srcId, resolveFile, moduleNodes, cwd, lang) {
    // Parse the import AST node and return GraphEdge[]
    // Use resolveFile() callback to resolve specifiers to file paths
  },
},
```

### Module resolution

```typescript
resolveModuleSpecifier(specifier, fromFile, rootDir): string | null
```

Return an absolute file path, or null for external/stdlib imports. The framework wraps this with file-set membership checking.

### Metrics config

```typescript
metricsConfig: {
  branchingTypes: new Set([...]),     // add to cyclomatic complexity
  caseTypes: new Set([...]),          // switch/select cases
  nestingTypes: new Set([...]),       // increase nesting depth
  fnTypes: new Set([...]),            // function boundaries (stop recursion)
  commentType: "comment",
  logicalOperators: new Set(["&&", "||"]),
  binaryExpressionType: "binary_expression",
},
```

## 4. Register

In `src/lang/index.ts`:

```typescript
import { myLangDef } from "./definitions/mylang.js";
registerPlugin(makePluginFromDefinition(myLangDef));
```

## 5. Test

Create `test/fixtures/sample.<ext>` with representative code and a test file following `test/go-outline.test.ts` as a template:

```bash
npx vitest --run
npx tsx src/cli.ts outline test/fixtures/sample.<ext> -t
npx tsx src/cli.ts metrics test/fixtures/sample.<ext> -t
```
