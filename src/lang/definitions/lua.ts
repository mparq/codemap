import LuaLang from "@tree-sitter-grammars/tree-sitter-lua";
import type Parser from "tree-sitter";
import type { GraphEdge, ImportSpecifier, OutlineSymbol, Range } from "../../types/schema.js";
import type { MetricsConfig, ModuleNodeIndex } from "../plugin.js";
import { relativePath } from "../../util/fs.js";
import { queryMatches, queryCaptures } from "../../parse/query.js";
import type { LanguageDefinition } from "../engine/types.js";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";

type SyntaxNode = Parser.SyntaxNode;

// ── Outline queries ────────────────────────────────────────────────

// `local function foo()`
const Q_LOCAL_FN = "(variable_declaration (assignment_statement (variable_list (identifier) @name) (expression_list (function_definition) @decl))) @outer";
// `function foo()` (top-level named function)
const Q_FN = "(function_declaration name: (identifier) @name) @decl";
// `function M.foo()` (module method)
const Q_DOT_FN = "(function_declaration name: (dot_index_expression) @name) @decl";
// `local x = ...` (non-function)
const Q_LOCAL_VAR = "(variable_declaration (assignment_statement (variable_list (identifier) @name) (expression_list (_) @val))) @outer";

// ── Metrics config ─────────────────────────────────────────────────

const metricsConfig: MetricsConfig = {
	branchingTypes: new Set(["if_statement", "for_statement", "for_in_statement", "while_statement", "repeat_statement"]),
	caseTypes: new Set(["elseif_statement"]),
	nestingTypes: new Set(["if_statement", "for_statement", "for_in_statement", "while_statement", "repeat_statement"]),
	fnTypes: new Set(["function_declaration", "function_definition"]),
	commentType: "comment",
	logicalOperators: new Set(["and", "or"]),
	binaryExpressionType: "binary_expression",
};

// ── Outline helpers ────────────────────────────────────────────────

function isExported(name: string, node: SyntaxNode): boolean {
	// In Lua, "exported" means assigned on the module table (M.foo pattern)
	// or returned at module level. We treat M.xxx functions as exported.
	if (node.type === "function_declaration") {
		const nameNode = node.childForFieldName("name");
		if (nameNode?.type === "dot_index_expression") return true;
	}
	return false;
}

function isDirectChild(scope: SyntaxNode, decl: SyntaxNode): boolean {
	if (decl.parent === scope) return true;
	// variable_declaration wraps assignment_statement
	if (decl.parent?.type === "variable_declaration" && decl.parent.parent === scope) return true;
	if (decl.parent?.parent?.type === "variable_declaration" && decl.parent.parent.parent === scope) return true;
	return false;
}

function docstring(node: SyntaxNode): string | null {
	// Look for preceding ---@comment blocks or -- comment
	const prev = node.previousNamedSibling;
	if (prev?.type === "comment") {
		const text = prev.text;
		if (text.startsWith("---") || text.startsWith("--")) {
			// Collect consecutive comment lines above
			let comments = [text];
			let cur: SyntaxNode | null = prev;
			while (cur) {
				const p: SyntaxNode | null = cur.previousNamedSibling;
				if (p?.type === "comment" && p.endPosition.row === cur.startPosition.row - 1) {
					comments.unshift(p.text);
					cur = p;
				} else {
					break;
				}
			}
			return comments.join("\n");
		}
	}
	return null;
}

function extractSignature(node: SyntaxNode): string | null {
	const params = node.childForFieldName("parameters");
	if (params) return params.text;
	// For function_definition (anonymous assigned to local), find parameters
	if (node.type === "function_definition") {
		for (let i = 0; i < node.namedChildCount; i++) {
			const c = node.namedChild(i)!;
			if (c.type === "parameters") return c.text;
		}
	}
	return null;
}

/**
 * Extract the name from a dot_index_expression like M.open
 * Returns just "open" (the method name).
 */
function dotName(node: SyntaxNode): string {
	// dot_index_expression has two children: table and field
	const field = node.namedChild(node.namedChildCount - 1);
	return field?.text ?? node.text;
}

// ── Import helpers ─────────────────────────────────────────────────

/**
 * Find a require("...") call anywhere within a node tree.
 * Returns the string argument and the function_call node, or null.
 */
function findRequireCall(node: SyntaxNode): { specifier: string; callNode: SyntaxNode } | null {
	if (node.type === "function_call") {
		// Check if the function being called is "require"
		const fn = node.namedChild(0);
		if (fn?.type === "identifier" && fn.text === "require") {
			const args = node.childForFieldName("arguments");
			if (args) {
				for (let i = 0; i < args.namedChildCount; i++) {
					const arg = args.namedChild(i)!;
					if (arg.type === "string") {
						const content = arg.namedChild(0);
						const specifier = content?.text ?? arg.text.replace(/^['"]|['"]$/g, "");
						return { specifier, callNode: node };
					}
				}
			}
		}
	}
	// Recurse into children
	for (let i = 0; i < node.namedChildCount; i++) {
		const result = findRequireCall(node.namedChild(i)!);
		if (result) return result;
	}
	return null;
}

function extractImportEdges(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
	_lang: unknown,
): GraphEdge[] {
	// In Lua, imports are require() calls inside variable_declaration:
	//   local foo = require("bar")
	// The node we receive is the variable_declaration.
	const req = findRequireCall(node);
	if (!req) return [];

	const resolved = resolveFile(req.specifier, absFile);
	if (!resolved) return [];

	const dstRel = relativePath(cwd, resolved);
	const dstNode = moduleNodes.get(resolved);
	if (!dstNode) return [];

	// Figure out the local name from the assignment
	let localName = req.specifier.split(".").pop() ?? req.specifier;
	// Walk up from the function_call to find the variable name
	const assign = node.namedChild(0); // assignment_statement
	if (assign?.type === "assignment_statement") {
		const varList = assign.namedChild(0);
		if (varList?.type === "variable_list") {
			const firstVar = varList.namedChild(0);
			if (firstVar) localName = firstVar.text;
		}
	}

	const specifiers: ImportSpecifier[] = [{ local: localName, imported: "*" }];
	const range: Range = {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};

	return [{
		src_id: srcId, dst_id: dstNode.id, kind: "import",
		src_file: relFile, dst_file: dstRel, specifiers,
		site: { file: relFile, range },
	}];
}

// ── Module resolution ──────────────────────────────────────────────

function resolveModuleSpecifier(specifier: string, fromFile: string, rootDir: string): string | null {
	// Lua require uses dot-separated paths: require("codemap.outline")
	// Convert dots to path separators
	const relPath = specifier.replace(/\./g, "/");

	// Try relative to the file's directory first
	const fileDir = dirname(fromFile);
	const candidates = [
		join(fileDir, relPath + ".lua"),
		join(fileDir, relPath, "init.lua"),
		join(rootDir, relPath + ".lua"),
		join(rootDir, relPath, "init.lua"),
		// Try lua/ subdirectory (common for neovim plugins)
		join(rootDir, "lua", relPath + ".lua"),
		join(rootDir, "lua", relPath, "init.lua"),
	];

	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	return null;
}

// ── Definition ─────────────────────────────────────────────────────

export const luaDef: LanguageDefinition = {
	id: "lua",
	extensions: [".lua"],
	grammar: LuaLang as unknown,
	metricsConfig,
	resolveModuleSpecifier,

	outline: {
		declarations: [
			{ query: Q_FN, kind: "function" },
			{
				query: Q_DOT_FN, kind: "function",
				// For M.foo() style, extract just "foo" as the name
				refineKind(captures) {
					const nameNode = captures.name;
					if (nameNode?.type === "dot_index_expression") {
						// We just want to signal this is a method-like export
						return { kind: "method" as const };
					}
					return null;
				},
			},
			{
				query: Q_LOCAL_FN, kind: "function",
				outerCapture: "outer",
			},
			{
				query: Q_LOCAL_VAR, kind: "variable",
				outerCapture: "outer",
				refineKind(captures) {
					const val = captures.val;
					if (val?.type === "function_definition") {
						// This is actually `local fn = function()` — already caught by Q_LOCAL_FN
						return null;
					}
					return { kind: "variable" };
				},
			},
		],
		isExported,
		isDirectChild,
		docstring,
		extractSignature,
		postProcess(symbols: OutlineSymbol[]) {
			// Clean up dot_index_expression names: "M.open" → "open"
			for (const sym of symbols) {
				if (sym.name.includes(".")) {
					sym.name = sym.name.split(".").pop()!;
				}
			}
		},
	},

	calls: {
		fnLikeTypes: new Set(["function_declaration", "function_definition"]),
		memberAccess: { nodeType: "dot_index_expression", objectField: "object", propertyField: "field" },
		typeMapQueries: {
			// Lua is dynamically typed — no type annotations to extract
			paramQueries: [],
			bodyQueries: [],
		},
		containerPropertyQueries: {
			// No containers in Lua
			containerQuery: "(function_declaration) @never",
			fieldQueries: [],
		},
	},

	imports: {
		importNodeType: "variable_declaration",
		extractImportEdges,
	},
};
