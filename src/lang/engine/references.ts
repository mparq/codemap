import type Parser from "tree-sitter";
import type { GraphEdge, OutlineSymbol, Range } from "../../types/schema.js";
import type { ImportMap } from "../plugin.js";
import type { LanguageDefinition } from "./types.js";

type SyntaxNode = Parser.SyntaxNode;

/**
 * Extract reference edges: identifiers that resolve to known symbols
 * but are NOT call expressions.
 *
 * This captures:
 * - Object property values: { key: someFunction }
 * - Shorthand properties: { someFunction }
 * - Variable assignments: const x = someFunction
 * - Array elements: [fn1, fn2]
 * - Function arguments passed by reference: foo(callback)
 * - Type references: param: SomeType
 *
 * Call edges are excluded — they're already handled by calls.ts.
 */
export function extractReferenceEdges(
	rootNode: SyntaxNode,
	fileSymbols: OutlineSymbol[],
	filePath: string,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	callEdges: GraphEdge[],
	def: LanguageDefinition,
): GraphEdge[] {
	const { calls } = def;
	const edges: GraphEdge[] = [];

	// Index local symbols by name (non-module, non-child)
	const localByName = new Map<string, OutlineSymbol>();
	for (const sym of fileSymbols) {
		if (sym.kind !== "module") {
			localByName.set(sym.name, sym);
		}
	}

	// Build a set of call edge pairs to avoid duplicating
	const callPairs = new Set<string>();
	for (const e of callEdges) {
		callPairs.add(`${e.src_id}:${e.dst_id}`);
	}

	// Build extra scope (Go: same-package symbols)
	const extraScope = calls.buildExtraScope?.(filePath, allSymbolsByFile) ?? new Map();

	walkForReferences(rootNode, null, {
		fileSymbols, localByName, importMap, allSymbolsByFile,
		extraScope, callPairs, filePath, edges, def,
	});

	return edges;
}

interface WalkCtx {
	fileSymbols: OutlineSymbol[];
	localByName: Map<string, OutlineSymbol>;
	importMap: Map<string, { file: string; imported: string }>;
	allSymbolsByFile: Map<string, OutlineSymbol[]>;
	extraScope: Map<string, OutlineSymbol[]>;
	callPairs: Set<string>;
	filePath: string;
	edges: GraphEdge[];
	def: LanguageDefinition;
}

function walkForReferences(
	node: SyntaxNode,
	enclosingSymbol: OutlineSymbol | null,
	ctx: WalkCtx,
): void {
	const { calls } = ctx.def;

	// Match enclosing symbol (same logic as calls engine)
	const newEnclosing = (calls.matchEnclosingSymbol
		? calls.matchEnclosingSymbol(node, ctx.fileSymbols)
		: defaultMatchEnclosing(node, ctx.fileSymbols, calls.fnLikeTypes)) ?? enclosingSymbol;

	// Check identifiers in non-call positions
	if (node.type === "identifier" || node.type === "type_identifier" || node.type === "shorthand_property_identifier") {
		const parent = node.parent;
		if (parent && !isCallTarget(node, parent, ctx.def) && !isDeclaration(node, parent)) {
			const referrer = newEnclosing ?? findEnclosingTopLevel(node, ctx);
			if (referrer) {
				const target = resolveReference(node.text, referrer, ctx);
				if (target && target.id !== referrer.id && !ctx.callPairs.has(`${referrer.id}:${target.id}`)) {
					ctx.edges.push(makeRefEdge(node, referrer, target, ctx.filePath));
					// Deduplicate: only emit one reference per (src, dst) pair
					ctx.callPairs.add(`${referrer.id}:${target.id}`);
				}
			}
		}
	}

	for (let i = 0; i < node.childCount; i++) {
		walkForReferences(node.child(i)!, newEnclosing, ctx);
	}
}

/**
 * Check if this identifier is the function being called in a call expression.
 * We don't want to emit reference edges for these — they're already call edges.
 */
function isCallTarget(node: SyntaxNode, parent: SyntaxNode, def: LanguageDefinition): boolean {
	// Direct call: foo()
	if (parent.type === "call_expression") {
		const fn = parent.childForFieldName("function");
		if (fn === node) return true;
	}
	// Member call: obj.foo() — the property identifier
	if (parent.type === def.calls.memberAccess.nodeType) {
		const grandparent = parent.parent;
		if (grandparent?.type === "call_expression") {
			const fn = grandparent.childForFieldName("function");
			if (fn === parent) return true;
		}
	}
	// Lua: function_call has identifier as first child
	if (parent.type === "function_call") {
		return parent.namedChild(0) === node;
	}
	return false;
}

/**
 * Check if this identifier is a declaration name (not a reference).
 * We don't want to count `function foo()` as a reference to `foo`.
 */
function isDeclaration(node: SyntaxNode, parent: SyntaxNode): boolean {
	// function_declaration name
	if (parent.type === "function_declaration" || parent.type === "method_declaration"
		|| parent.type === "method_definition" || parent.type === "class_declaration"
		|| parent.type === "abstract_class_declaration" || parent.type === "interface_declaration"
		|| parent.type === "type_alias_declaration" || parent.type === "enum_declaration") {
		const nameField = parent.childForFieldName("name");
		return nameField === node;
	}
	// variable_declarator name
	if (parent.type === "variable_declarator") {
		const nameField = parent.childForFieldName("name");
		return nameField === node;
	}
	// Import specifier
	if (parent.type === "import_specifier" || parent.type === "namespace_import") {
		return true;
	}
	// Function parameters
	if (parent.type === "required_parameter" || parent.type === "optional_parameter"
		|| parent.type === "formal_parameters" || parent.type === "parameter_declaration"
		|| parent.type === "parameters") {
		const pattern = parent.childForFieldName("pattern") ?? parent.childForFieldName("name");
		return pattern === node;
	}
	// Lua: variable_list in assignment (declaration side)
	if (parent.type === "variable_list") {
		return true;
	}
	// Go: type_spec, const_spec, var_spec
	if (parent.type === "type_spec" || parent.type === "const_spec" || parent.type === "var_spec") {
		const nameField = parent.childForFieldName("name");
		return nameField === node;
	}
	return false;
}

function defaultMatchEnclosing(
	node: SyntaxNode,
	fileSymbols: OutlineSymbol[],
	fnLikeTypes: Set<string>,
): OutlineSymbol | null {
	if (!fnLikeTypes.has(node.type)) return null;
	const nameNode = node.childForFieldName("name");
	if (!nameNode) return null;
	const name = nameNode.text;
	const line = node.startPosition.row;
	return fileSymbols.find(
		(s) => s.name === name && (s.kind === "function" || s.kind === "method") &&
			s.range.start.line <= line && s.range.end.line >= line,
	) ?? null;
}

/**
 * For top-level code (no enclosing function), find the top-level symbol
 * whose range contains this node. This handles cases like:
 *   const luaDef = { isExported, docstring, ... }
 * where luaDef is the enclosing symbol referencing isExported.
 */
function findEnclosingTopLevel(node: SyntaxNode, ctx: WalkCtx): OutlineSymbol | null {
	const line = node.startPosition.row;
	let best: OutlineSymbol | null = null;
	let bestSpan = Infinity;
	for (const sym of ctx.fileSymbols) {
		if (sym.parent_id) continue; // skip children
		if (sym.kind === "module") continue;
		const s = sym.range.start.line;
		const e = sym.range.end.line;
		if (line >= s && line <= e) {
			const span = e - s;
			if (span < bestSpan) {
				best = sym;
				bestSpan = span;
			}
		}
	}
	return best;
}

function resolveReference(name: string, referrer: OutlineSymbol, ctx: WalkCtx): OutlineSymbol | null {
	// Local symbol (skip self)
	const local = ctx.localByName.get(name);
	if (local && local.id !== referrer.id) return local;

	// Extra scope (Go package-level)
	const extra = ctx.extraScope.get(name);
	if (extra) {
		const match = extra.find((s) => s.id !== referrer.id);
		if (match) return match;
	}

	// Imported symbol
	const imp = ctx.importMap.get(name);
	if (imp) {
		const targetSyms = ctx.allSymbolsByFile.get(imp.file);
		if (targetSyms) {
			const importedName = imp.imported === "default" ? name : imp.imported;
			if (imp.imported === "*") return null; // namespace import, need member access
			return targetSyms.find((s) => s.name === importedName && s.exported) ?? null;
		}
	}

	return null;
}

function makeRefEdge(node: SyntaxNode, src: OutlineSymbol, dst: OutlineSymbol, filePath: string): GraphEdge {
	const range: Range = {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};
	return {
		src_id: src.id, dst_id: dst.id, kind: "reference",
		src_file: src.file, dst_file: dst.file, specifiers: [],
		site: { file: filePath, range },
	};
}
