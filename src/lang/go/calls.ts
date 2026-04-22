import type { GraphEdge, OutlineSymbol, Range } from "../../types/schema.js";
import type Parser from "tree-sitter";
import { dirname } from "node:path";
import { extractTypeName } from "./ast.js";

type SyntaxNode = Parser.SyntaxNode;

interface CallCtx {
	fileSymbols: OutlineSymbol[];
	localByName: Map<string, OutlineSymbol[]>;
	pkgByName: Map<string, OutlineSymbol[]>;
	importMap: Map<string, { file: string; imported: string }>;
	allSymbolsByFile: Map<string, OutlineSymbol[]>;
	structsByName: Map<string, OutlineSymbol>;
	structFieldTypes: Map<string, Map<string, string>>;
	filesByDir: Map<string, string[]>;
	filePath: string;
	edges: GraphEdge[];
}

export function extractCallEdges(
	rootNode: SyntaxNode,
	fileSymbols: OutlineSymbol[],
	filePath: string,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): GraphEdge[] {
	// Pre-compute dir → files index (avoids repeated dirname() in hot loops)
	const filesByDir = new Map<string, string[]>();
	for (const file of allSymbolsByFile.keys()) {
		const dir = dirname(file);
		const list = filesByDir.get(dir) ?? [];
		list.push(file);
		filesByDir.set(dir, list);
	}

	const fileDir = dirname(filePath);
	const pkgFiles = filesByDir.get(fileDir) ?? [];

	// Index local symbols by name
	const localByName = new Map<string, OutlineSymbol[]>();
	for (const sym of fileSymbols) {
		const list = localByName.get(sym.name) ?? [];
		list.push(sym);
		localByName.set(sym.name, list);
	}

	// Build same-package symbol index and struct index in one pass over sibling files.
	const pkgByName = new Map<string, OutlineSymbol[]>();
	const structsByName = new Map<string, OutlineSymbol>();
	for (const file of pkgFiles) {
		const syms = allSymbolsByFile.get(file)!;
		for (const sym of syms) {
			if (sym.kind === "class") structsByName.set(sym.name, sym);
			if (!sym.parent_id && (sym.kind === "function" || sym.kind === "variable")) {
				const list = pkgByName.get(sym.name) ?? [];
				list.push(sym);
				pkgByName.set(sym.name, list);
			}
		}
	}

	// Index exported structs from imported packages.
	for (const [, imp] of importMap) {
		const impDir = dirname(imp.file);
		const impFiles = filesByDir.get(impDir) ?? [];
		for (const file of impFiles) {
			const syms = allSymbolsByFile.get(file)!;
			for (const sym of syms) {
				if (sym.kind === "class" && sym.exported) {
					structsByName.set(sym.name, sym);
				}
			}
		}
	}

	// Build struct field type map from AST (current file) + outline symbols (sibling files).
	const structFieldTypes = buildStructFieldTypes(rootNode);
	for (const file of pkgFiles) {
		if (file === filePath) continue;
		const syms = allSymbolsByFile.get(file)!;
		for (const sym of syms) {
			if (sym.kind !== "class" || structFieldTypes.has(sym.name)) continue;
			const fieldMap = new Map<string, string>();
			for (const field of syms) {
				if (field.parent_id === sym.id && field.kind === "property" && field.signature) {
					fieldMap.set(field.name, field.signature);
				}
			}
			if (fieldMap.size > 0) structFieldTypes.set(sym.name, fieldMap);
		}
	}

	const ctx: CallCtx = {
		fileSymbols, localByName, pkgByName, importMap, allSymbolsByFile,
		structsByName, structFieldTypes, filesByDir, filePath, edges: [],
	};

	walkForCalls(rootNode, null, new Map(), ctx);
	return ctx.edges;
}

// ── AST walking ─────────────────────────────────────────────────────

function walkForCalls(
	node: SyntaxNode,
	enclosingSymbol: OutlineSymbol | null,
	typeMap: Map<string, string>,
	ctx: CallCtx,
): void {
	const newEnclosing = matchEnclosingSymbol(node, ctx.fileSymbols) ?? enclosingSymbol;

	let currentTypeMap = typeMap;
	if (newEnclosing && newEnclosing !== enclosingSymbol) {
		currentTypeMap = buildTypeMap(node);
	}

	if (node.type === "call_expression" && newEnclosing) {
		const callEdge = resolveCall(node, newEnclosing, currentTypeMap, ctx);
		if (callEdge) ctx.edges.push(callEdge);
	}

	for (let i = 0; i < node.childCount; i++) {
		walkForCalls(node.child(i)!, newEnclosing, currentTypeMap, ctx);
	}
}

function matchEnclosingSymbol(node: SyntaxNode, fileSymbols: OutlineSymbol[]): OutlineSymbol | null {
	if (node.type !== "function_declaration" && node.type !== "method_declaration") return null;

	const nameNode = node.childForFieldName("name");
	if (!nameNode) return null;
	const name = nameNode.text;
	const line = node.startPosition.row;

	return (
		fileSymbols.find(
			(s) =>
				s.name === name &&
				(s.kind === "function" || s.kind === "method") &&
				s.range.start.line <= line &&
				s.range.end.line >= line,
		) ?? null
	);
}

// ── Call resolution ─────────────────────────────────────────────────

function resolveCall(
	callNode: SyntaxNode,
	caller: OutlineSymbol,
	typeMap: Map<string, string>,
	ctx: CallCtx,
): GraphEdge | null {
	const fnNode = callNode.childForFieldName("function");
	if (!fnNode) return null;

	let callee: OutlineSymbol | null = null;

	if (fnNode.type === "identifier") {
		callee = resolveIdentifier(fnNode.text, caller, ctx);
	} else if (fnNode.type === "selector_expression") {
		callee = resolveSelectorExpression(fnNode, caller, typeMap, ctx);
	}

	if (!callee || callee.id === caller.id) return null;

	const range: Range = {
		start: { line: callNode.startPosition.row, column: callNode.startPosition.column },
		end: { line: callNode.endPosition.row, column: callNode.endPosition.column },
	};

	return {
		src_id: caller.id,
		dst_id: callee.id,
		kind: "call",
		src_file: caller.file,
		dst_file: callee.file,
		specifiers: [],
		site: { file: ctx.filePath, range },
	};
}

function resolveIdentifier(name: string, caller: OutlineSymbol, ctx: CallCtx): OutlineSymbol | null {
	const locals = ctx.localByName.get(name);
	if (locals) {
		const match = locals.find((s) => (s.kind === "function" || s.kind === "method") && s.id !== caller.id);
		if (match) return match;
	}
	const pkgSyms = ctx.pkgByName.get(name);
	if (pkgSyms) {
		const match = pkgSyms.find((s) => (s.kind === "function" || s.kind === "method") && s.id !== caller.id);
		if (match) return match;
	}
	return null;
}

function resolveSelectorExpression(
	node: SyntaxNode,
	caller: OutlineSymbol,
	typeMap: Map<string, string>,
	ctx: CallCtx,
): OutlineSymbol | null {
	const operand = node.childForFieldName("operand");
	const field = node.childForFieldName("field");
	if (!operand || !field) return null;

	const methodName = field.text;

	if (operand.type === "identifier") {
		const objName = operand.text;

		const imp = ctx.importMap.get(objName);
		if (imp && imp.imported === "*") {
			return resolveImportedSymbol(imp.file, methodName, ctx);
		}

		const typeName = typeMap.get(objName);
		if (typeName) {
			const struct = ctx.structsByName.get(typeName);
			if (struct) return findMethodOnStruct(struct, methodName, ctx);
		}

		const struct = ctx.structsByName.get(objName);
		if (struct) return findMethodOnStruct(struct, methodName, ctx);

		return null;
	}

	if (operand.type === "selector_expression") {
		const resolvedType = resolveExpressionType(operand, typeMap, ctx);
		if (resolvedType) {
			const struct = ctx.structsByName.get(resolvedType);
			if (struct) return findMethodOnStruct(struct, methodName, ctx);
		}
	}

	return null;
}

function resolveExpressionType(
	node: SyntaxNode,
	typeMap: Map<string, string>,
	ctx: CallCtx,
): string | null {
	if (node.type === "identifier") return typeMap.get(node.text) ?? null;

	if (node.type === "selector_expression") {
		const innerOperand = node.childForFieldName("operand");
		const innerField = node.childForFieldName("field");
		if (!innerOperand || !innerField) return null;

		const innerType = resolveExpressionType(innerOperand, typeMap, ctx);
		if (innerType) {
			const fieldTypes = ctx.structFieldTypes.get(innerType);
			return fieldTypes?.get(innerField.text) ?? null;
		}
	}

	return null;
}

// ── Type map construction ───────────────────────────────────────────

function buildTypeMap(fnNode: SyntaxNode): Map<string, string> {
	const map = new Map<string, string>();

	if (fnNode.type === "method_declaration") {
		const receiver = fnNode.childForFieldName("receiver");
		if (receiver) {
			for (let i = 0; i < receiver.namedChildCount; i++) {
				const param = receiver.namedChild(i)!;
				if (param.type !== "parameter_declaration") continue;
				const nameNode = param.childForFieldName("name");
				const typeNode = param.childForFieldName("type");
				if (nameNode && typeNode) {
					const typeName = extractTypeName(typeNode);
					if (typeName) map.set(nameNode.text, typeName);
				}
			}
		}
	}

	const params = fnNode.childForFieldName("parameters");
	if (params) {
		for (let i = 0; i < params.namedChildCount; i++) {
			const param = params.namedChild(i)!;
			if (param.type !== "parameter_declaration") continue;
			const nameNode = param.childForFieldName("name");
			const typeNode = param.childForFieldName("type");
			if (nameNode && typeNode) {
				const typeName = extractTypeName(typeNode);
				if (typeName) map.set(nameNode.text, typeName);
			}
		}
	}

	return map;
}

// ── Struct field types ──────────────────────────────────────────────

function buildStructFieldTypes(rootNode: SyntaxNode): Map<string, Map<string, string>> {
	const result = new Map<string, Map<string, string>>();
	scanForStructs(rootNode, result);
	return result;
}

function scanForStructs(node: SyntaxNode, result: Map<string, Map<string, string>>): void {
	if (node.type === "type_declaration") {
		for (let i = 0; i < node.namedChildCount; i++) {
			const spec = node.namedChild(i)!;
			if (spec.type !== "type_spec") continue;
			const nameNode = spec.childForFieldName("name");
			const typeNode = spec.childForFieldName("type");
			if (!nameNode || typeNode?.type !== "struct_type") continue;

			const fieldMap = new Map<string, string>();
			const fieldList = typeNode.namedChildren.find((c) => c.type === "field_declaration_list");
			if (fieldList) {
				for (let j = 0; j < fieldList.namedChildCount; j++) {
					const field = fieldList.namedChild(j)!;
					if (field.type !== "field_declaration") continue;
					const fName = field.childForFieldName("name");
					const fType = field.childForFieldName("type");
					if (fName && fType) {
						const typeName = extractTypeName(fType);
						if (typeName) fieldMap.set(fName.text, typeName);
					}
				}
			}
			if (fieldMap.size > 0) result.set(nameNode.text, fieldMap);
		}
	}

	for (let i = 0; i < node.childCount; i++) {
		scanForStructs(node.child(i)!, result);
	}
}

// ── Symbol lookup helpers ───────────────────────────────────────────

function findMethodOnStruct(struct: OutlineSymbol, methodName: string, ctx: CallCtx): OutlineSymbol | null {
	const local = ctx.fileSymbols.find(
		(s) => s.parent_id === struct.id && s.name === methodName && (s.kind === "method" || s.kind === "property"),
	);
	if (local) return local;

	const structDir = dirname(struct.file);
	const dirFiles = ctx.filesByDir.get(structDir) ?? [];
	for (const file of dirFiles) {
		if (file === ctx.filePath) continue;
		const syms = ctx.allSymbolsByFile.get(file);
		if (!syms) continue;
		const found = syms.find(
			(s) => s.parent_id === struct.id && s.name === methodName && (s.kind === "method" || s.kind === "property"),
		);
		if (found) return found;
	}

	return null;
}

function resolveImportedSymbol(file: string, name: string, ctx: CallCtx): OutlineSymbol | null {
	const pkgDir = dirname(file);
	const dirFiles = ctx.filesByDir.get(pkgDir) ?? [];
	for (const f of dirFiles) {
		const syms = ctx.allSymbolsByFile.get(f);
		if (!syms) continue;
		const match = syms.find(
			(s) => s.name === name && s.exported && (s.kind === "function" || s.kind === "method" || s.kind === "class"),
		);
		if (match) return match;
	}
	return null;
}
