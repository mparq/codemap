import PythonLang from "tree-sitter-python";
import type Parser from "tree-sitter";
import type { GraphEdge, ImportSpecifier, OutlineSymbol, Range } from "../../types/schema.js";
import type { MetricsConfig, ModuleNodeIndex } from "../plugin.js";
import { relativePath } from "../../util/fs.js";
import type { LanguageDefinition } from "../engine/types.js";
import { dirname, join, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";

type SyntaxNode = Parser.SyntaxNode;

// ── Outline queries ────────────────────────────────────────────────

const Q_FN = "(function_definition name: (identifier) @name) @decl";
const Q_DECORATED_FN = "(decorated_definition definition: (function_definition name: (identifier) @name) @inner) @decl";
const Q_CLASS = "(class_definition name: (identifier) @name) @decl";
const Q_DECORATED_CLASS = "(decorated_definition definition: (class_definition name: (identifier) @name) @inner) @decl";
const Q_ASSIGN = "(expression_statement (assignment left: (identifier) @name)) @decl";

// Class body members
const Q_METHOD = "(function_definition name: (identifier) @name) @decl";
const Q_DECORATED_METHOD = "(decorated_definition definition: (function_definition name: (identifier) @name) @inner) @decl";
const Q_CLASS_ATTR = "(expression_statement (assignment left: (identifier) @name)) @decl";

// ── Call queries ───────────────────────────────────────────────────

const Q_TYPED_PARAM = "(typed_parameter (identifier) @name type: (type) @type)";
const Q_TYPED_DEFAULT_PARAM = "(typed_default_parameter name: (identifier) @name type: (type) @type)";

// ── Metrics config ─────────────────────────────────────────────────

const metricsConfig: MetricsConfig = {
	branchingTypes: new Set(["if_statement", "for_statement", "while_statement", "except_clause", "conditional_expression"]),
	caseTypes: new Set(["case_clause"]),
	nestingTypes: new Set(["if_statement", "for_statement", "while_statement", "try_statement", "with_statement", "match_statement"]),
	fnTypes: new Set(["function_definition"]),
	commentType: "comment",
	logicalOperators: new Set(["and", "or"]),
	binaryExpressionType: "boolean_operator",
};

// ── Outline helpers ────────────────────────────────────────────────

function isExported(name: string, _node: SyntaxNode): boolean {
	return !name.startsWith("_");
}

function isDirectChild(scope: SyntaxNode, decl: SyntaxNode): boolean {
	if (decl.parent === scope) return true;
	// decorated_definition wraps the actual definition
	if (decl.type === "decorated_definition" && decl.parent === scope) return true;
	// expression_statement wraps assignment
	if (decl.type === "expression_statement" && decl.parent === scope) return true;
	return false;
}

function docstring(node: SyntaxNode): string | null {
	// Python docstrings: first expression_statement containing a string in the body block
	// For decorated definitions, look at the inner definition
	const target = node.type === "decorated_definition"
		? node.childForFieldName("definition")
		: node;
	if (!target) return null;

	const body = target.childForFieldName("body");
	if (!body) return null;

	const first = body.namedChild(0);
	if (first?.type === "expression_statement") {
		const str = first.namedChild(0);
		if (str?.type === "string") return str.text;
	}
	return null;
}

function extractSignature(node: SyntaxNode): string | null {
	// For decorated definitions, look at the inner function
	const target = node.type === "decorated_definition"
		? node.childForFieldName("definition")
		: node;
	if (!target) return null;

	const params = target.childForFieldName("parameters");
	if (!params) return null;

	let sig = params.text;
	// Find return type annotation
	const retType = target.childForFieldName("return_type");
	if (retType) sig += ` -> ${retType.text}`;
	return sig;
}

function classSig(node: SyntaxNode): string | null {
	// For decorated classes, look at the inner class
	const target = node.type === "decorated_definition"
		? node.childForFieldName("definition")
		: node;
	if (!target) return null;

	const superclasses = target.childForFieldName("superclasses");
	if (superclasses) return superclasses.text;
	return null;
}

// ── Call helpers ────────────────────────────────────────────────────

function matchEnclosingSymbol(node: SyntaxNode, fileSymbols: OutlineSymbol[]): OutlineSymbol | null {
	if (node.type !== "function_definition") return null;
	const nameNode = node.childForFieldName("name");
	if (!nameNode) return null;
	const name = nameNode.text;
	const line = node.startPosition.row;
	return fileSymbols.find(
		(s) => s.name === name && (s.kind === "function" || s.kind === "method") &&
			s.range.start.line <= line && s.range.end.line >= line,
	) ?? null;
}

function resolveSelfReference(obj: SyntaxNode, caller: OutlineSymbol, fileSymbols: OutlineSymbol[]): OutlineSymbol | null {
	if (obj.type !== "identifier" || obj.text !== "self") return null;
	return fileSymbols.find((s) => s.kind === "class" && s.id === caller.parent_id) ?? null;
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
	_lang: unknown,
): GraphEdge[] {
	if (node.type === "import_statement") {
		return processImportStatement(node, absFile, relFile, srcId, resolveFile, moduleNodes, cwd);
	}
	if (node.type === "import_from_statement") {
		return processFromImport(node, absFile, relFile, srcId, resolveFile, moduleNodes, cwd);
	}
	return [];
}

function processImportStatement(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
): GraphEdge[] {
	const edges: GraphEdge[] = [];

	for (let i = 0; i < node.namedChildCount; i++) {
		const child = node.namedChild(i)!;
		let specifier: string;
		let localName: string;

		if (child.type === "dotted_name") {
			specifier = child.text;
			// `import foo.bar` → local name is `foo`
			localName = child.namedChild(0)?.text ?? specifier;
		} else if (child.type === "aliased_import") {
			const name = child.childForFieldName("name");
			const alias = child.childForFieldName("alias");
			specifier = name?.text ?? "";
			localName = alias?.text ?? name?.namedChild(0)?.text ?? specifier;
		} else {
			continue;
		}

		const resolved = resolveFile(specifier, absFile);
		if (!resolved) continue;

		const dstRel = relativePath(cwd, resolved);
		const dstNode = moduleNodes.get(resolved);
		if (!dstNode) continue;

		const specifiers: ImportSpecifier[] = [{ local: localName, imported: "*" }];
		const range: Range = {
			start: { line: node.startPosition.row, column: node.startPosition.column },
			end: { line: node.endPosition.row, column: node.endPosition.column },
		};

		edges.push({
			src_id: srcId, dst_id: dstNode.id, kind: "import",
			src_file: relFile, dst_file: dstRel, specifiers,
			site: { file: relFile, range },
		});
	}

	return edges;
}

function processFromImport(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
): GraphEdge[] {
	// from <module> import <names>
	const moduleNode = node.childForFieldName("module_name");
	if (!moduleNode) return [];

	let specifier: string;
	if (moduleNode.type === "dotted_name") {
		specifier = moduleNode.text;
	} else if (moduleNode.type === "relative_import") {
		// Count dots for relative level
		const prefix = moduleNode.namedChildren.find((c) => c.type === "import_prefix");
		const dots = prefix?.text ?? "";
		const rest = moduleNode.namedChildren.find((c) => c.type === "dotted_name");
		specifier = dots + (rest?.text ?? "");
	} else {
		return [];
	}

	const resolved = resolveFile(specifier, absFile);
	if (!resolved) return [];

	const dstRel = relativePath(cwd, resolved);
	const dstNode = moduleNodes.get(resolved);
	if (!dstNode) return [];

	const specifiers: ImportSpecifier[] = [];
	for (let i = 0; i < node.namedChildCount; i++) {
		const child = node.namedChild(i)!;
		if (child.type === "dotted_name" && child !== moduleNode) {
			specifiers.push({ local: child.text, imported: child.text });
		} else if (child.type === "aliased_import") {
			const name = child.childForFieldName("name");
			const alias = child.childForFieldName("alias");
			const imported = name?.text ?? "";
			specifiers.push({ local: alias?.text ?? imported, imported });
		} else if (child.type === "wildcard_import") {
			specifiers.push({ local: "*", imported: "*" });
		}
	}

	if (specifiers.length === 0) return [];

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
	if (specifier.startsWith(".")) {
		return resolveRelative(specifier, fromFile);
	}
	return resolveAbsolute(specifier, rootDir);
}

function resolveRelative(specifier: string, fromFile: string): string | null {
	const dir = dirname(fromFile);
	// Count leading dots
	let dots = 0;
	while (dots < specifier.length && specifier[dots] === ".") dots++;
	const rest = specifier.slice(dots);

	// Go up (dots - 1) levels from current directory
	let base = dir;
	for (let i = 1; i < dots; i++) {
		base = dirname(base);
	}

	if (!rest) {
		// `from . import x` — resolve to package __init__.py
		return resolveAsPackageOrModule(base);
	}

	const relPath = rest.replace(/\./g, "/");
	return resolveAsPackageOrModule(join(base, relPath));
}

function resolveAbsolute(specifier: string, rootDir: string): string | null {
	const relPath = specifier.replace(/\./g, "/");
	return resolveAsPackageOrModule(join(rootDir, relPath));
}

function resolveAsPackageOrModule(basePath: string): string | null {
	// Try as a .py file
	const pyFile = basePath + ".py";
	if (existsSync(pyFile) && !isDir(pyFile)) return pyFile;
	// Try as a package (__init__.py)
	const initFile = join(basePath, "__init__.py");
	if (existsSync(initFile)) return initFile;
	return null;
}

function isDir(path: string): boolean {
	try { return statSync(path).isDirectory(); } catch { return false; }
}

// ── Shared class body member rules ─────────────────────────────────

import type { DeclRule } from "../engine/types.js";

function isPropertyDecorator(decl: SyntaxNode): boolean {
	for (let i = 0; i < decl.namedChildCount; i++) {
		const child = decl.namedChild(i)!;
		if (child.type === "decorator") {
			const expr = child.namedChild(0);
			if (expr?.text === "property") return true;
		}
	}
	return false;
}

const classBodyMembers: DeclRule[] = [
	{ query: Q_METHOD, kind: "method" },
	{
		query: Q_DECORATED_METHOD, kind: "method",
		refineKind(captures) {
			const decl = captures.decl!;
			return isPropertyDecorator(decl) ? { kind: "property" } : null;
		},
	},
	{ query: Q_CLASS_ATTR, kind: "property" },
];

// ── Definition ─────────────────────────────────────────────────────

export const pythonDef: LanguageDefinition = {
	id: "python",
	extensions: [".py"],
	grammar: PythonLang,
	metricsConfig,
	resolveModuleSpecifier,

	outline: {
		declarations: [
			{ query: Q_FN, kind: "function" },
			{
				query: Q_DECORATED_FN, kind: "function",
				refineKind(captures) {
					return isPropertyDecorator(captures.decl!) ? { kind: "property" } : null;
				},
			},
			{
				query: Q_CLASS, kind: "class",
				classSig,
				body: {
					fieldName: "body",
					members: classBodyMembers,
				},
			},
			{
				query: Q_DECORATED_CLASS, kind: "class",
				classSig,
				refineKind(captures) {
					const inner = captures.inner;
					if (!inner) return { kind: "class" };
					const bodyNode = inner.childForFieldName("body");
					return {
						kind: "class",
						body: bodyNode ? {
							node: bodyNode,
							members: classBodyMembers,
						} : undefined,
					};
				},
			},
			{ query: Q_ASSIGN, kind: "variable" },
		],
		isExported,
		isDirectChild,
		docstring,
		extractSignature,
	},

	calls: {
		fnLikeTypes: new Set(["function_definition"]),
		memberAccess: { nodeType: "attribute", objectField: "object", propertyField: "attribute" },
		typeMapQueries: {
			paramQueries: [Q_TYPED_PARAM, Q_TYPED_DEFAULT_PARAM],
			bodyQueries: [],
		},
		containerPropertyQueries: {
			containerQuery: "(class_definition name: (identifier) @name body: (block) @body) @decl",
			fieldQueries: [],
		},
		matchEnclosingSymbol,
		resolveSelfReference,
	},

	imports: {
		importNodeType: ["import_statement", "import_from_statement"],
		extractImportEdges,
	},
};
