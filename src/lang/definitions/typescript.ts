import TypeScriptLang from "tree-sitter-typescript";
import type Parser from "tree-sitter";
import type { GraphEdge, ImportSpecifier, OutlineSymbol, Range } from "../../types/schema.js";
import type { MetricsConfig, ModuleNodeIndex } from "../plugin.js";
import { relativePath } from "../../util/fs.js";
import { queryMatches, queryCaptures } from "../../parse/query.js";
import type { LanguageDefinition } from "../engine/types.js";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type SyntaxNode = Parser.SyntaxNode;
const { typescript: TypeScript, tsx: TSX } = TypeScriptLang;

// ── Outline queries ────────────────────────────────────────────────

const Q_FN = "(function_declaration name: (identifier) @name) @decl";
const Q_GEN_FN = "(generator_function_declaration name: (identifier) @name) @decl";
const Q_CLASS = "[(class_declaration name: (type_identifier) @name) (abstract_class_declaration name: (type_identifier) @name)] @decl";
const Q_IFACE = "(interface_declaration name: (type_identifier) @name) @decl";
const Q_TYPE_ALIAS = "(type_alias_declaration name: (type_identifier) @name) @decl";
const Q_ENUM = "(enum_declaration name: (identifier) @name) @decl";
const Q_VAR = "[(lexical_declaration) (variable_declaration)] @decl";
const Q_NS = "(internal_module name: (identifier) @name) @decl";

const Q_METHOD = "(method_definition name: (property_identifier) @name) @decl";
const Q_FIELD = "(public_field_definition name: (property_identifier) @name) @decl";
const Q_IFACE_PROP = "(property_signature name: (property_identifier) @name) @decl";
const Q_IFACE_METHOD = "(method_signature name: (property_identifier) @name) @decl";
const Q_ENUM_ASSIGN = "(enum_assignment name: (property_identifier) @name) @decl";
const Q_ENUM_BARE = "(property_identifier) @name";

// ── Call queries ───────────────────────────────────────────────────

const Q_TYPED_PARAM = "(required_parameter pattern: (identifier) @name type: (type_annotation (type_identifier) @type))";
const Q_OPT_TYPED_PARAM = "(optional_parameter pattern: (identifier) @name type: (type_annotation (type_identifier) @type))";
const Q_TYPED_VAR = "(variable_declarator name: (identifier) @name type: (type_annotation (type_identifier) @type))";
const Q_NEW_EXPR = "(variable_declarator name: (identifier) @name value: (new_expression constructor: (_) @ctor))";
const Q_CLASS_DECL = "[(class_declaration name: (type_identifier) @name body: (class_body) @body) (abstract_class_declaration name: (type_identifier) @name body: (class_body) @body)] @decl";
const Q_FIELD_TYPE = "(public_field_definition name: (property_identifier) @name type: (type_annotation (type_identifier) @type))";
const Q_GETTER_TYPE = "(method_definition name: (property_identifier) @name return_type: (type_annotation (type_identifier) @type))";

// ── Import queries ─────────────────────────────────────────────────

const Q_NAMED_IMPORT = "(import_specifier name: (identifier) @name) @spec";
const Q_NS_IMPORT = "(namespace_import (identifier) @name)";

// ── Metrics config ─────────────────────────────────────────────────

const metricsConfig: MetricsConfig = {
	branchingTypes: new Set(["if_statement", "for_statement", "for_in_statement", "while_statement", "do_statement", "catch_clause", "ternary_expression"]),
	caseTypes: new Set(["switch_case"]),
	nestingTypes: new Set(["if_statement", "for_statement", "for_in_statement", "while_statement", "do_statement", "switch_statement", "try_statement"]),
	fnTypes: new Set(["function_declaration", "arrow_function", "function_expression", "method_definition", "generator_function_declaration"]),
	commentType: "comment",
	logicalOperators: new Set(["&&", "||", "??"]),
	binaryExpressionType: "binary_expression",
};

// ── Outline helpers ────────────────────────────────────────────────

function isExported(_name: string, node: SyntaxNode): boolean {
	return node.parent?.type === "export_statement";
}

function isDirectChild(scope: SyntaxNode, decl: SyntaxNode): boolean {
	if (decl.parent === scope) return true;
	if (decl.parent?.type === "export_statement" && decl.parent.parent === scope) return true;
	return false;
}

function docstring(node: SyntaxNode): string | null {
	const prev = node.previousNamedSibling;
	if (prev?.type === "comment" && prev.text.startsWith("/**")) return prev.text;
	return null;
}

function extractSignature(node: SyntaxNode): string | null {
	const params = node.childForFieldName("parameters");
	if (!params) return null;
	const ret = node.childForFieldName("return_type");
	let sig = params.text;
	if (ret) sig += `: ${ret.text.replace(/^:\s*/, "")}`;
	return sig;
}

function classSig(node: SyntaxNode): string | null {
	for (let i = 0; i < node.namedChildCount; i++) {
		const c = node.namedChild(i)!;
		if (c.type === "class_heritage") return c.text;
	}
	return null;
}

function isAccessor(node: SyntaxNode): boolean {
	for (let i = 0; i < node.childCount; i++) {
		const t = node.child(i)!.type;
		if (t === "get" || t === "set") return true;
	}
	return false;
}

function isGetter(methodDef: SyntaxNode): boolean {
	for (let i = 0; i < methodDef.childCount; i++) {
		if (methodDef.child(i)!.type === "get") return true;
	}
	return false;
}

// ── Call helpers ────────────────────────────────────────────────────

function matchEnclosingSymbol(node: SyntaxNode, fileSymbols: OutlineSymbol[]): OutlineSymbol | null {
	const fnTypes = new Set([
		"function_declaration", "method_definition", "arrow_function",
		"function_expression", "generator_function_declaration",
	]);
	if (!fnTypes.has(node.type)) return null;

	const nameNode = node.childForFieldName("name");
	if (nameNode) {
		const name = nameNode.text;
		const line = node.startPosition.row;
		return fileSymbols.find(
			(s) => s.name === name && (s.kind === "function" || s.kind === "method") &&
				s.range.start.line <= line && s.range.end.line >= line,
		) ?? null;
	}

	if (node.type === "arrow_function" || node.type === "function_expression") {
		const parent = node.parent;
		if (parent?.type === "variable_declarator") {
			const varName = parent.childForFieldName("name")?.text;
			if (varName) return fileSymbols.find((s) => s.name === varName && (s.kind === "function" || s.kind === "method")) ?? null;
		}
		if (parent?.type === "public_field_definition") {
			const propName = parent.childForFieldName("name")?.text;
			if (propName) return fileSymbols.find((s) => s.name === propName && s.kind === "method") ?? null;
		}
	}
	return null;
}

function resolveSelfReference(obj: SyntaxNode, caller: OutlineSymbol, fileSymbols: OutlineSymbol[]): OutlineSymbol | null {
	if (obj.type !== "this") return null;
	return fileSymbols.find((s) => s.kind === "class" && s.id === caller.parent_id) ?? null;
}

// ── JSX resolver ───────────────────────────────────────────────────

function resolveJsxElement(
	node: SyntaxNode,
	caller: OutlineSymbol,
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	_filePath: string,
): OutlineSymbol | null {
	const nameNode = node.childForFieldName("name");
	if (!nameNode) return null;

	if (nameNode.type === "identifier") {
		const name = nameNode.text;
		if (name[0] !== name[0].toUpperCase()) return null;

		const locals = localByName.get(name);
		if (locals) {
			const match = locals.find((s) => (s.kind === "function" || s.kind === "class" || s.kind === "variable") && s.id !== caller.id);
			if (match) return match;
		}
		const imp = importMap.get(name);
		if (imp) {
			const targetSymbols = allSymbolsByFile.get(imp.file);
			if (targetSymbols) {
				if (imp.imported === "default") return targetSymbols.find((s) => s.exported && !s.parent_id) ?? null;
				return targetSymbols.find((s) => s.name === imp.imported && s.exported && (s.kind === "function" || s.kind === "method" || s.kind === "class")) ?? null;
			}
		}
	} else if (nameNode.type === "member_expression") {
		const obj = nameNode.childForFieldName("object");
		const prop = nameNode.childForFieldName("property");
		if (obj?.type === "identifier" && prop) {
			const imp = importMap.get(obj.text);
			if (imp && imp.imported === "*") {
				const targetSymbols = allSymbolsByFile.get(imp.file);
				if (targetSymbols) return targetSymbols.find((s) => s.name === prop.text && s.exported) ?? null;
			}
		}
	}
	return null;
}

// ── Import extraction ──────────────────────────────────────────────

function extractImportEdges(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
	lang: unknown,
): GraphEdge[] {
	const sourceNode = node.namedChildren.find((c) => c.type === "string" || c.type === "string_fragment");
	if (!sourceNode) return [];

	const raw = sourceNode.text;
	const specifier = raw.replace(/^['"]|['"]$/g, "");
	const resolved = resolveFile(specifier, absFile);
	if (!resolved) return [];

	const dstRel = relativePath(cwd, resolved);
	const dstNode = moduleNodes.get(resolved);
	if (!dstNode) return [];

	const specifiers = extractSpecifiers(node, lang);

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

function extractSpecifiers(importNode: SyntaxNode, lang: unknown): ImportSpecifier[] {
	const specifiers: ImportSpecifier[] = [];
	const clause = importNode.namedChildren.find((c) => c.type === "import_clause");
	if (!clause) return specifiers;

	for (let i = 0; i < clause.namedChildCount; i++) {
		const child = clause.namedChild(i)!;
		if (child.type === "identifier") {
			specifiers.push({ local: child.text, imported: "default" });
		}
	}

	for (const name of queryCaptures(lang, Q_NS_IMPORT, clause, "name")) {
		specifiers.push({ local: name.text, imported: "*" });
	}

	for (const m of queryMatches(lang, Q_NAMED_IMPORT, clause)) {
		const spec = m.spec!;
		const name = m.name!.text;
		const alias = spec.childForFieldName("alias")?.text;
		specifiers.push({ local: alias ?? name, imported: name });
	}

	return specifiers;
}

// ── Module resolution ──────────────────────────────────────────────

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

function resolveModuleSpecifier(specifier: string, fromFile: string, _rootDir: string): string | null {
	if (!specifier.startsWith(".") && !specifier.startsWith("/")) return null;
	const dir = dirname(fromFile);
	const base = resolve(dir, specifier);
	if (existsSync(base) && !isDir(base)) return base;

	const stripped = stripJsExt(base);
	if (stripped !== base) {
		for (const ext of TS_EXTENSIONS) {
			const candidate = stripped + ext;
			if (existsSync(candidate)) return candidate;
		}
	}
	for (const ext of TS_EXTENSIONS) {
		const candidate = base + ext;
		if (existsSync(candidate)) return candidate;
	}
	for (const ext of TS_EXTENSIONS) {
		const candidate = join(base, `index${ext}`);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

function stripJsExt(path: string): string {
	if (path.endsWith(".js")) return path.slice(0, -3);
	if (path.endsWith(".mjs")) return path.slice(0, -4);
	if (path.endsWith(".cjs")) return path.slice(0, -4);
	return path;
}

function isDir(path: string): boolean {
	try { return statSync(path).isDirectory(); } catch { return false; }
}

// ── Definition ─────────────────────────────────────────────────────

const tsDefinition: LanguageDefinition = {
	id: "typescript",
	extensions: [".ts", ".mts", ".cts"],
	grammar: TypeScript,
	metricsConfig,
	resolveModuleSpecifier,

	outline: {
		postProcess(symbols, _filePath, rootNode) {
			// Mark symbols that appear in `export { ... }` re-export statements.
			// isExported only checks if the declaration itself is inside export_statement,
			// but `export { foo, bar }` is a separate statement referencing local declarations.
			const reExportNames = new Set<string>();
			for (let i = 0; i < rootNode.namedChildCount; i++) {
				const child = rootNode.namedChild(i)!;
				if (child.type !== "export_statement") continue;
				// Skip `export { ... } from "..."` — those re-export from another module
				if (child.namedChildren.some((c) => c.type === "string" || c.type === "string_fragment")) continue;
				const clause = child.namedChildren.find((c) => c.type === "export_clause");
				if (!clause) continue;
				for (let j = 0; j < clause.namedChildCount; j++) {
					const spec = clause.namedChild(j)!;
					if (spec.type === "export_specifier") {
						const name = spec.childForFieldName("name");
						if (name) reExportNames.add(name.text);
					}
				}
			}
			for (const sym of symbols) {
				if (!sym.exported && reExportNames.has(sym.name)) {
					sym.exported = true;
				}
			}
		},
		declarations: [
			{ query: Q_FN, kind: "function" },
			{ query: Q_GEN_FN, kind: "function" },
			{
				query: Q_CLASS, kind: "class",
				classSig,
				body: {
					fieldName: "body",
					members: [
						{
							query: Q_METHOD, kind: "method",
							// Override kind for accessors
							refineKind(captures) {
								const decl = captures.decl!;
								return { kind: isAccessor(decl) ? "property" : "method" };
							},
						},
						{
							query: Q_FIELD, kind: "property",
							refineKind(captures) {
								const decl = captures.decl!;
								const value = decl.childForFieldName("value");
								const isFn = value && (value.type === "arrow_function" || value.type === "function_expression" || value.type === "generator_function");
								return { kind: isFn ? "method" : "property" };
							},
						},
					],
				},
			},
			{
				query: Q_IFACE, kind: "interface",
				body: {
					fieldName: "body",
					members: [
						{ query: Q_IFACE_PROP, kind: "property" },
						{ query: Q_IFACE_METHOD, kind: "method" },
					],
				},
			},
			{ query: Q_TYPE_ALIAS, kind: "type" },
			{
				query: Q_ENUM, kind: "enum",
				body: {
					fieldName: "body",
					members: [
						{ query: Q_ENUM_ASSIGN, kind: "enum_member" },
						{ query: Q_ENUM_BARE, kind: "enum_member" },
					],
				},
			},
			{ query: Q_VAR, kind: "variable", isVarDecl: true },
			{
				query: Q_NS, kind: "namespace",
				body: { fieldName: "body", members: [] },
			},
		],
		isExported,
		isDirectChild,
		docstring,
		extractSignature,
	},

	calls: {
		fnLikeTypes: new Set(["function_declaration", "method_definition", "arrow_function", "function_expression", "generator_function_declaration"]),
		memberAccess: { nodeType: "member_expression", objectField: "object", propertyField: "property" },
		typeMapQueries: {
			paramQueries: [Q_TYPED_PARAM, Q_OPT_TYPED_PARAM],
			bodyQueries: [Q_TYPED_VAR, Q_NEW_EXPR],
		},
		containerPropertyQueries: {
			containerQuery: Q_CLASS_DECL,
			fieldQueries: [Q_FIELD_TYPE, Q_GETTER_TYPE],
		},
		matchEnclosingSymbol,
		resolveSelfReference,
		extraCallResolvers: [
			{
				nodeTypes: new Set(["jsx_self_closing_element", "jsx_opening_element"]),
				resolve: resolveJsxElement,
			},
		],
	},

	imports: {
		importNodeType: "import_statement",
		extractImportEdges,
	},
};

export const typescriptDef = tsDefinition;
export const tsxDef: LanguageDefinition = { ...tsDefinition, id: "tsx", extensions: [".tsx"], grammar: TSX };
