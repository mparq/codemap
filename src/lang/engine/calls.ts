import type { GraphEdge, OutlineSymbol, Range } from "../../types/schema.js";
import type Parser from "tree-sitter";
import { queryMatches } from "../../parse/query.js";
import type { LanguageDefinition } from "./types.js";

type SyntaxNode = Parser.SyntaxNode;

export function extractCallEdges(
	rootNode: SyntaxNode,
	fileSymbols: OutlineSymbol[],
	filePath: string,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	def: LanguageDefinition,
): GraphEdge[] {
	const lang = def.grammar;
	const { calls } = def;
	const edges: GraphEdge[] = [];

	// Index local symbols by name
	const localByName = new Map<string, OutlineSymbol[]>();
	for (const sym of fileSymbols) {
		const list = localByName.get(sym.name) ?? [];
		list.push(sym);
		localByName.set(sym.name, list);
	}

	// Index classes/structs by name (local + imported)
	const classesByName = new Map<string, OutlineSymbol>();
	for (const sym of fileSymbols) {
		if (sym.kind === "class") classesByName.set(sym.name, sym);
	}
	for (const [localName, imp] of importMap) {
		const targetSyms = allSymbolsByFile.get(imp.file);
		if (!targetSyms) continue;
		const importedName = imp.imported === "default" ? localName : imp.imported;
		const cls = targetSyms.find((s) => s.kind === "class" && s.name === importedName && s.exported);
		if (cls) classesByName.set(localName, cls);
	}

	// Build extra scope (Go: same-package symbols)
	const extraScope = calls.buildExtraScope?.(filePath, allSymbolsByFile) ?? new Map();

	// Build container property type map
	const containerPropTypes = buildContainerPropertyTypes(rootNode, lang, calls, classesByName);

	// Walk for calls
	walkForCalls(rootNode, null, new Map(), {
		fileSymbols, localByName, importMap, allSymbolsByFile,
		classesByName, containerPropTypes, extraScope,
		filePath, edges, def,
	});

	return edges;
}

// ── Walk context ───────────────────────────────────────────────────

interface WalkCtx {
	fileSymbols: OutlineSymbol[];
	localByName: Map<string, OutlineSymbol[]>;
	importMap: Map<string, { file: string; imported: string }>;
	allSymbolsByFile: Map<string, OutlineSymbol[]>;
	classesByName: Map<string, OutlineSymbol>;
	containerPropTypes: Map<string, Map<string, string>>;
	extraScope: Map<string, OutlineSymbol[]>;
	filePath: string;
	edges: GraphEdge[];
	def: LanguageDefinition;
}

function walkForCalls(
	node: SyntaxNode,
	enclosingSymbol: OutlineSymbol | null,
	typeMap: Map<string, string>,
	ctx: WalkCtx,
): void {
	const { calls } = ctx.def;
	const lang = ctx.def.grammar;

	// Match enclosing symbol
	const newEnclosing = (calls.matchEnclosingSymbol
		? calls.matchEnclosingSymbol(node, ctx.fileSymbols)
		: defaultMatchEnclosing(node, ctx.fileSymbols, calls.fnLikeTypes)) ?? enclosingSymbol;

	// Build type map on scope entry
	let currentTypeMap = typeMap;
	if (newEnclosing && newEnclosing !== enclosingSymbol) {
		currentTypeMap = buildTypeMap(node, typeMap, lang, calls);
	}

	// Resolve call expressions
	if (node.type === "call_expression" && newEnclosing) {
		const edge = resolveCall(node, newEnclosing, currentTypeMap, ctx);
		if (edge) ctx.edges.push(edge);
	}

	// Extra call resolvers (JSX, etc.)
	if (calls.extraCallResolvers && newEnclosing) {
		for (const resolver of calls.extraCallResolvers) {
			if (resolver.nodeTypes.has(node.type)) {
				const callee = resolver.resolve(
					node, newEnclosing, ctx.localByName, ctx.importMap, ctx.allSymbolsByFile, ctx.filePath,
				);
				if (callee && callee.id !== newEnclosing.id) {
					ctx.edges.push(makeEdge(node, newEnclosing, callee, ctx.filePath));
				}
			}
		}
	}

	for (let i = 0; i < node.childCount; i++) {
		walkForCalls(node.child(i)!, newEnclosing, currentTypeMap, ctx);
	}
}

// ── Default enclosing symbol matcher ───────────────────────────────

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

	return (
		fileSymbols.find(
			(s) => s.name === name && (s.kind === "function" || s.kind === "method") &&
				s.range.start.line <= line && s.range.end.line >= line,
		) ?? null
	);
}

// ── Type map building ──────────────────────────────────────────────

function buildTypeMap(
	fnNode: SyntaxNode,
	parentMap: Map<string, string>,
	lang: unknown,
	calls: LanguageDefinition["calls"],
): Map<string, string> {
	const map = new Map(parentMap);
	const extractType = calls.extractTypeName ?? ((n: SyntaxNode) => n.text);

	// Receiver params (Go methods)
	if (calls.typeMapQueries.receiverQuery) {
		const receiver = fnNode.childForFieldName("receiver");
		if (receiver) {
			for (const m of queryMatches(lang, calls.typeMapQueries.receiverQuery, receiver)) {
				if (m.name && m.type) {
					const typeName = extractType(m.type);
					if (typeName) map.set(m.name.text, typeName);
				}
			}
		}
	}

	// Function parameters
	const params = fnNode.childForFieldName("parameters");
	if (params) {
		for (const q of calls.typeMapQueries.paramQueries) {
			for (const m of queryMatches(lang, q, params)) {
				if (m.name && m.type) {
					const typeName = extractType(m.type);
					if (typeName) map.set(m.name.text, typeName);
				}
			}
		}
	}

	// Body declarations (typed vars, new expressions)
	const body = fnNode.childForFieldName("body");
	if (body) {
		for (const q of calls.typeMapQueries.bodyQueries) {
			for (const m of queryMatches(lang, q, body)) {
				if (m.name) {
					const typeNode = m.type ?? m.ctor;
					if (typeNode) map.set(m.name.text, typeNode.text);
				}
			}
		}
	}

	return map;
}

// ── Container property type extraction ─────────────────────────────

function buildContainerPropertyTypes(
	rootNode: SyntaxNode,
	lang: unknown,
	calls: LanguageDefinition["calls"],
	classesByName: Map<string, OutlineSymbol>,
): Map<string, Map<string, string>> {
	const result = new Map<string, Map<string, string>>();
	const { containerQuery, fieldQueries } = calls.containerPropertyQueries;
	const extractType = calls.extractTypeName ?? ((n: SyntaxNode) => n.text);

	for (const m of queryMatches(lang, containerQuery, rootNode)) {
		const containerName = m.name?.text;
		const bodyNode = m.body;
		if (!containerName || !bodyNode) continue;

		const propTypes = new Map<string, string>();
		for (const fq of fieldQueries) {
			for (const fm of queryMatches(lang, fq, bodyNode)) {
				if (fm.name && fm.type) {
					const typeName = extractType(fm.type);
					if (typeName) propTypes.set(fm.name.text, typeName);
				}
			}
		}

		if (propTypes.size > 0) {
			const cls = classesByName.get(containerName);
			if (cls) result.set(cls.id, propTypes);
		}
	}

	return result;
}

// ── Call resolution ────────────────────────────────────────────────

function resolveCall(
	callNode: SyntaxNode,
	caller: OutlineSymbol,
	typeMap: Map<string, string>,
	ctx: WalkCtx,
): GraphEdge | null {
	const fnNode = callNode.childForFieldName("function");
	if (!fnNode) return null;

	let callee: OutlineSymbol | null = null;

	if (fnNode.type === "identifier") {
		callee = resolveIdentifier(fnNode.text, caller, ctx);
	} else if (fnNode.type === ctx.def.calls.memberAccess.nodeType) {
		callee = resolveMemberAccess(fnNode, caller, typeMap, ctx);
	}

	if (!callee || callee.id === caller.id) return null;
	return makeEdge(callNode, caller, callee, ctx.filePath);
}

function resolveIdentifier(name: string, caller: OutlineSymbol, ctx: WalkCtx): OutlineSymbol | null {
	// Local symbols
	const locals = ctx.localByName.get(name);
	if (locals) {
		const match = locals.find((s) => (s.kind === "function" || s.kind === "method") && s.id !== caller.id);
		if (match) return match;
	}

	// Extra scope (Go: same-package)
	const extra = ctx.extraScope.get(name);
	if (extra) {
		const match = extra.find((s) => (s.kind === "function" || s.kind === "method") && s.id !== caller.id);
		if (match) return match;
	}

	// Imports
	const imp = ctx.importMap.get(name);
	if (imp) return resolveImportedSymbol(imp.file, imp.imported, ctx.allSymbolsByFile);

	return null;
}

function resolveMemberAccess(
	node: SyntaxNode,
	caller: OutlineSymbol,
	typeMap: Map<string, string>,
	ctx: WalkCtx,
): OutlineSymbol | null {
	const { objectField, propertyField, nodeType } = ctx.def.calls.memberAccess;
	const obj = node.childForFieldName(objectField);
	const prop = node.childForFieldName(propertyField);
	if (!obj || !prop) return null;

	const methodName = prop.text;

	// Self reference (this/receiver)
	if (ctx.def.calls.resolveSelfReference) {
		const selfClass = ctx.def.calls.resolveSelfReference(obj, caller, ctx.fileSymbols);
		if (selfClass) return findMethodOnContainer(selfClass, methodName, ctx);
	}

	// Chained member access
	if (obj.type === nodeType) {
		const resolvedType = resolveExpressionType(obj, caller, typeMap, ctx);
		if (resolvedType) {
			const cls = ctx.classesByName.get(resolvedType);
			if (cls) return findMethodOnContainer(cls, methodName, ctx);
		}
		return null;
	}

	if (obj.type === "identifier") {
		const objName = obj.text;

		// Namespace import
		const imp = ctx.importMap.get(objName);
		if (imp && imp.imported === "*") {
			return resolveImportedSymbol(imp.file, methodName, ctx.allSymbolsByFile);
		}

		// Type-based resolution
		const typeName = typeMap.get(objName);
		if (typeName) {
			const cls = ctx.classesByName.get(typeName);
			if (cls) {
				const method = findMethodOnContainer(cls, methodName, ctx);
				if (method) return method;
			}
		}

		// Direct class/struct name
		const locals = ctx.localByName.get(objName);
		if (locals) {
			const cls = locals.find((s) => s.kind === "class");
			if (cls) return findMethodOnContainer(cls, methodName, ctx);
		}
	}

	return null;
}

function resolveExpressionType(
	node: SyntaxNode,
	caller: OutlineSymbol,
	typeMap: Map<string, string>,
	ctx: WalkCtx,
): string | null {
	if (node.type === "identifier") return typeMap.get(node.text) ?? null;

	const { nodeType, objectField, propertyField } = ctx.def.calls.memberAccess;
	if (node.type === nodeType) {
		const obj = node.childForFieldName(objectField);
		const prop = node.childForFieldName(propertyField);
		if (!obj || !prop) return null;

		// Self reference → look up property type
		if (ctx.def.calls.resolveSelfReference) {
			const selfClass = ctx.def.calls.resolveSelfReference(obj, caller, ctx.fileSymbols);
			if (selfClass) {
				const propTypes = ctx.containerPropTypes.get(selfClass.id);
				if (propTypes) return propTypes.get(prop.text) ?? null;
			}
		}

		const objType = resolveExpressionType(obj, caller, typeMap, ctx);
		if (objType) {
			const cls = ctx.classesByName.get(objType);
			if (cls) {
				const propTypes = ctx.containerPropTypes.get(cls.id);
				if (propTypes) return propTypes.get(prop.text) ?? null;
			}
		}
	}

	return null;
}

// ── Symbol lookup helpers ──────────────────────────────────────────

function findMethodOnContainer(cls: OutlineSymbol, methodName: string, ctx: WalkCtx): OutlineSymbol | null {
	// Check local file
	const local = ctx.fileSymbols.find(
		(s) => s.parent_id === cls.id && s.name === methodName && (s.kind === "method" || s.kind === "property"),
	);
	if (local) return local;

	// Check the container's source file
	const targetSyms = ctx.allSymbolsByFile.get(cls.file);
	if (targetSyms) {
		const found = targetSyms.find(
			(s) => s.parent_id === cls.id && s.name === methodName && (s.kind === "method" || s.kind === "property"),
		);
		if (found) return found;
	}

	return null;
}

function resolveImportedSymbol(
	file: string,
	importedName: string,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): OutlineSymbol | null {
	const targetSymbols = allSymbolsByFile.get(file);
	if (!targetSymbols) return null;

	if (importedName === "default") {
		return targetSymbols.find((s) => s.exported && !s.parent_id) ?? null;
	}

	return targetSymbols.find(
		(s) => s.name === importedName && s.exported &&
			(s.kind === "function" || s.kind === "method" || s.kind === "class"),
	) ?? null;
}

function makeEdge(callNode: SyntaxNode, caller: OutlineSymbol, callee: OutlineSymbol, filePath: string): GraphEdge {
	const range: Range = {
		start: { line: callNode.startPosition.row, column: callNode.startPosition.column },
		end: { line: callNode.endPosition.row, column: callNode.endPosition.column },
	};
	return {
		src_id: caller.id, dst_id: callee.id, kind: "call",
		src_file: caller.file, dst_file: callee.file, specifiers: [],
		site: { file: filePath, range },
	};
}
