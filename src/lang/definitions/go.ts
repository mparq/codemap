import GoLang from "tree-sitter-go";
import type Parser from "tree-sitter";
import type { GraphEdge, ImportSpecifier, OutlineSymbol, Range } from "../../types/schema.js";
import type { MetricsConfig, ModuleNodeIndex } from "../plugin.js";
import { relativePath } from "../../util/fs.js";
import { symbolId } from "../../util/hash.js";
import { queryMatches } from "../../parse/query.js";
import type { CaptureMap } from "../../parse/query.js";
import type { LanguageDefinition } from "../engine/types.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type SyntaxNode = Parser.SyntaxNode;

// ── Outline queries ────────────────────────────────────────────────

const Q_FN = "(function_declaration name: (identifier) @name) @decl";
const Q_METHOD = "(method_declaration receiver: (parameter_list (parameter_declaration type: (_) @recv_type)) name: (field_identifier) @name) @decl";
const Q_TYPE_SPEC = "(type_declaration (type_spec name: (type_identifier) @name type: (_) @type) @decl) @outer";
const Q_CONST = "(const_declaration (const_spec name: (identifier) @name) @decl) @outer";
const Q_VAR = "(var_declaration (var_spec name: (identifier) @name) @decl) @outer";

const Q_STRUCT_FIELD = "(field_declaration_list (field_declaration name: (field_identifier) @name type: (_) @type) @decl)";
const Q_IFACE_METHOD = "(interface_type (method_elem name: (field_identifier) @name) @decl)";

// ── Call queries ───────────────────────────────────────────────────

const Q_PARAM = "(parameter_list (parameter_declaration name: (identifier) @name type: (_) @type))";
const Q_STRUCT_FIELD_TYPES = "(type_declaration (type_spec name: (type_identifier) @name type: (struct_type (field_declaration_list (field_declaration name: (field_identifier) @field_name type: (_) @field_type)))))";
// For container property queries, we need a different shape
const Q_STRUCT_CONTAINER = "(type_declaration (type_spec name: (type_identifier) @name type: (struct_type (field_declaration_list) @body)))";
const Q_FIELD_DECL = "(field_declaration name: (field_identifier) @name type: (_) @type)";

// ── Metrics config ─────────────────────────────────────────────────

const metricsConfig: MetricsConfig = {
	branchingTypes: new Set(["if_statement", "for_statement", "communication_case", "expression_case"]),
	caseTypes: new Set(["expression_case", "type_case", "communication_case"]),
	nestingTypes: new Set(["if_statement", "for_statement", "switch_statement", "type_switch_statement", "select_statement"]),
	fnTypes: new Set(["function_declaration", "method_declaration", "func_literal"]),
	commentType: "comment",
	logicalOperators: new Set(["&&", "||"]),
	binaryExpressionType: "binary_expression",
};

// ── Helpers ────────────────────────────────────────────────────────

function isExported(name: string, _node: SyntaxNode): boolean {
	return name.length > 0 && name[0] === name[0].toUpperCase() && name[0] !== name[0].toLowerCase();
}

function isDirectChild(scope: SyntaxNode, decl: SyntaxNode): boolean {
	return decl.parent === scope;
}

function docstring(node: SyntaxNode): string | null {
	const prev = node.previousNamedSibling;
	if (prev?.type === "comment" && prev.text.startsWith("//")) return prev.text;
	return null;
}

function extractSignature(node: SyntaxNode): string | null {
	const params = node.childForFieldName("parameters");
	if (!params) return null;
	const result = node.childForFieldName("result");
	let sig = params.text;
	if (result) sig += ` ${result.text}`;
	return sig;
}

function extractTypeName(typeNode: SyntaxNode): string | null {
	if (typeNode.type === "type_identifier") return typeNode.text;
	if (typeNode.type === "pointer_type") {
		for (let i = 0; i < typeNode.namedChildCount; i++) {
			const name = extractTypeName(typeNode.namedChild(i)!);
			if (name) return name;
		}
	}
	if (typeNode.type === "qualified_type") {
		const nameNode = typeNode.namedChildren.find((c) => c.type === "type_identifier");
		return nameNode?.text ?? null;
	}
	return null;
}

// ── Type spec refinement ───────────────────────────────────────────

function refineTypeSpec(captures: CaptureMap, lang: unknown): {
	kind: "class" | "interface" | "type";
	body?: { node: SyntaxNode; members: import("../engine/types.js").DeclRule[] };
} | null {
	const typeNode = captures.type;
	if (!typeNode) return null;

	if (typeNode.type === "struct_type") {
		const fieldList = typeNode.namedChildren.find((c) => c.type === "field_declaration_list");
		return {
			kind: "class",
			body: fieldList ? { node: fieldList, members: [{ query: Q_STRUCT_FIELD, kind: "property" }] } : undefined,
		};
	}

	if (typeNode.type === "interface_type") {
		return {
			kind: "interface",
			body: { node: typeNode, members: [{ query: Q_IFACE_METHOD, kind: "method" }] },
		};
	}

	return { kind: "type" };
}

// ── Call helpers ────────────────────────────────────────────────────

function buildExtraScope(
	filePath: string,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): Map<string, OutlineSymbol[]> {
	const fileDir = dirname(filePath);
	const pkgByName = new Map<string, OutlineSymbol[]>();

	for (const [file, syms] of allSymbolsByFile) {
		if (dirname(file) !== fileDir) continue;
		for (const sym of syms) {
			if (!sym.parent_id && (sym.kind === "function" || sym.kind === "variable")) {
				const list = pkgByName.get(sym.name) ?? [];
				list.push(sym);
				pkgByName.set(sym.name, list);
			}
			if (sym.kind === "class" && sym.exported) {
				// Also make structs available for type-based resolution
				const list = pkgByName.get(sym.name) ?? [];
				list.push(sym);
				pkgByName.set(sym.name, list);
			}
		}
	}

	return pkgByName;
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
	const edges: GraphEdge[] = [];

	// Go import declarations can have a single import_spec or an import_spec_list
	for (let i = 0; i < node.namedChildCount; i++) {
		const specOrList = node.namedChild(i)!;

		if (specOrList.type === "import_spec") {
			const edge = processImportSpec(specOrList, absFile, relFile, srcId, resolveFile, moduleNodes, cwd);
			if (edge) edges.push(edge);
		} else if (specOrList.type === "import_spec_list") {
			for (let j = 0; j < specOrList.namedChildCount; j++) {
				const spec = specOrList.namedChild(j)!;
				if (spec.type === "import_spec") {
					const edge = processImportSpec(spec, absFile, relFile, srcId, resolveFile, moduleNodes, cwd);
					if (edge) edges.push(edge);
				}
			}
		}
	}

	return edges;
}

function processImportSpec(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
): GraphEdge | null {
	const pathNode = node.childForFieldName("path");
	if (!pathNode) return null;

	const raw = pathNode.text;
	const specifier = raw.replace(/^"|"$/g, "");
	const resolved = resolveFile(specifier, absFile);
	if (!resolved) return null;

	const dstRel = relativePath(cwd, resolved);
	const dstNode = moduleNodes.get(resolved);
	if (!dstNode) return null;

	const localName = extractLocalName(node, specifier);
	if (!localName) return null;

	const specifiers: ImportSpecifier[] = [{ local: localName, imported: "*" }];

	const range: Range = {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};

	return {
		src_id: srcId, dst_id: dstNode.id, kind: "import",
		src_file: relFile, dst_file: dstRel, specifiers,
		site: { file: relFile, range },
	};
}

function extractLocalName(importSpec: SyntaxNode, specifier: string): string | null {
	const nameNode = importSpec.childForFieldName("name");
	if (nameNode) {
		const alias = nameNode.text;
		if (alias === "." || alias === "_") return null;
		return alias;
	}
	const parts = specifier.split("/");
	return parts[parts.length - 1];
}

// ── Module resolution ──────────────────────────────────────────────

const goModCache = new Map<string, string | null>();

function resolveModuleSpecifier(specifier: string, fromFile: string, rootDir: string): string | null {
	if (specifier.startsWith("./") || specifier.startsWith("../")) {
		const dir = resolve(dirname(fromFile), specifier);
		return findGoFileInDir(dir);
	}

	const goModModule = readGoModModule(rootDir);
	if (goModModule && specifier.startsWith(`${goModModule}/`)) {
		const relPath = specifier.slice(goModModule.length + 1);
		const resolved = join(rootDir, relPath);
		return findGoFileInDir(resolved);
	}

	const candidate = join(rootDir, specifier);
	if (existsSync(candidate)) return findGoFileInDir(candidate);

	return null;
}

function findGoFileInDir(dir: string): string | null {
	try {
		const entries = readdirSync(dir);
		const goFile = entries.find((e) => e.endsWith(".go") && !e.endsWith("_test.go"));
		return goFile ? join(dir, goFile) : null;
	} catch { return null; }
}

function readGoModModule(rootDir: string): string | null {
	const cached = goModCache.get(rootDir);
	if (cached !== undefined) return cached;
	try {
		const goMod = readFileSync(join(rootDir, "go.mod"), "utf-8");
		const match = goMod.match(/^module\s+(\S+)/m);
		const result = match ? match[1] : null;
		goModCache.set(rootDir, result);
		return result;
	} catch {
		goModCache.set(rootDir, null);
		return null;
	}
}

// ── Definition ─────────────────────────────────────────────────────

export const goDef: LanguageDefinition = {
	id: "go",
	extensions: [".go"],
	grammar: GoLang,
	metricsConfig,
	resolveModuleSpecifier,

	outline: {
		declarations: [
			{ query: Q_FN, kind: "function" },
			{
				query: Q_METHOD, kind: "method",
				resolveParent(captures, symbols) {
					const recvType = captures.recv_type;
					if (!recvType) return null;
					const typeName = extractTypeName(recvType);
					if (!typeName) return null;
					const parent = symbols.find((s) => (s.kind === "class" || s.kind === "interface" || s.kind === "type") && s.name === typeName);
					return parent ? { fqn: parent.name, id: parent.id } : null;
				},
			},
			{
				query: Q_TYPE_SPEC, kind: "type",
				outerCapture: "outer",
				refineKind: refineTypeSpec,
			},
			{ query: Q_CONST, kind: "variable", outerCapture: "outer" },
			{ query: Q_VAR, kind: "variable", outerCapture: "outer" },
		],
		isExported,
		isDirectChild(scope, decl) {
			// type_spec's parent is type_declaration, check grandparent
			if (decl.parent === scope) return true;
			if (decl.type === "type_spec" && decl.parent?.parent === scope) return true;
			// const_spec/var_spec: parent is const/var_declaration
			if ((decl.type === "const_spec" || decl.type === "var_spec") && decl.parent?.parent === scope) return true;
			return false;
		},
		docstring,
		extractSignature,
	},

	calls: {
		fnLikeTypes: new Set(["function_declaration", "method_declaration", "func_literal"]),
		memberAccess: { nodeType: "selector_expression", objectField: "operand", propertyField: "field" },
		typeMapQueries: {
			paramQueries: [Q_PARAM],
			bodyQueries: [],
			receiverQuery: Q_PARAM,
		},
		containerPropertyQueries: {
			containerQuery: Q_STRUCT_CONTAINER,
			fieldQueries: [Q_FIELD_DECL],
		},
		buildExtraScope,
		extractTypeName,
	},

	imports: {
		importNodeType: "import_declaration",
		extractImportEdges,
	},
};
