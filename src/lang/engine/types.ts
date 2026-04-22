import type Parser from "tree-sitter";
import type { GraphEdge, OutlineSymbol, SymbolKind } from "../../types/schema.js";
import type { CaptureMap } from "../../parse/query.js";
import type { MetricsConfig, ModuleNodeIndex } from "../plugin.js";

type SyntaxNode = Parser.SyntaxNode;

// ── Language Definition ────────────────────────────────────────────

export interface LanguageDefinition {
	id: string;
	extensions: string[];
	grammar: unknown;
	metricsConfig: MetricsConfig;
	outline: OutlineConfig;
	calls: CallsConfig;
	imports: ImportsConfig;
	resolveModuleSpecifier(specifier: string, fromFile: string, rootDir: string): string | null;
}

// ── Outline Config ─────────────────────────────────────────────────

export interface OutlineConfig {
	declarations: DeclRule[];
	isExported(name: string, node: SyntaxNode): boolean;
	isDirectChild(scope: SyntaxNode, decl: SyntaxNode): boolean;
	docstring(node: SyntaxNode): string | null;
	extractSignature(node: SyntaxNode): string | null;
	postProcess?(symbols: OutlineSymbol[], filePath: string, rootNode: SyntaxNode): void;
}

export interface DeclRule {
	query: string;
	kind: SymbolKind;
	/** Capture name for the outer range node (default: uses decl) */
	outerCapture?: string;
	/** If the declaration has a body containing child members */
	body?: { fieldName: string; members: DeclRule[] };
	/** For variable declarations that might hold arrow functions */
	isVarDecl?: boolean;
	/** Refine kind based on captures (Go type_spec → struct/interface/alias) */
	refineKind?(captures: CaptureMap, lang: unknown): {
		kind: SymbolKind;
		body?: { node: SyntaxNode; members: DeclRule[] };
	} | null;
	/** Extract class/struct heritage signature */
	classSig?(node: SyntaxNode): string | null;
	/** Resolve parent from captures (Go: method receiver type → struct) */
	resolveParent?(captures: CaptureMap, symbols: OutlineSymbol[]): { fqn: string; id: string } | null;
}

// ── Calls Config ───────────────────────────────────────────────────

export interface CallsConfig {
	fnLikeTypes: Set<string>;
	memberAccess: {
		nodeType: string;
		objectField: string;
		propertyField: string;
	};
	typeMapQueries: {
		paramQueries: string[];
		bodyQueries: string[];
		receiverQuery?: string;
	};
	containerPropertyQueries: {
		containerQuery: string;
		fieldQueries: string[];
	};
	matchEnclosingSymbol?(node: SyntaxNode, fileSymbols: OutlineSymbol[]): OutlineSymbol | null;
	resolveSelfReference?(
		objectNode: SyntaxNode,
		caller: OutlineSymbol,
		fileSymbols: OutlineSymbol[],
	): OutlineSymbol | null;
	extraCallResolvers?: ExtraCallResolver[];
	buildExtraScope?(
		filePath: string,
		allSymbolsByFile: Map<string, OutlineSymbol[]>,
	): Map<string, OutlineSymbol[]>;
	extractTypeName?(typeNode: SyntaxNode): string | null;
}

export interface ExtraCallResolver {
	nodeTypes: Set<string>;
	resolve(
		node: SyntaxNode,
		caller: OutlineSymbol,
		localByName: Map<string, OutlineSymbol[]>,
		importMap: Map<string, { file: string; imported: string }>,
		allSymbolsByFile: Map<string, OutlineSymbol[]>,
		filePath: string,
	): OutlineSymbol | null;
}

// ── Imports Config ─────────────────────────────────────────────────

export interface ImportsConfig {
	importNodeType: string | string[];
	extractImportEdges(
		node: SyntaxNode,
		absFile: string,
		relFile: string,
		srcModuleId: string,
		resolveFile: (specifier: string, fromFile: string) => string | null,
		moduleNodes: ModuleNodeIndex,
		cwd: string,
		lang: unknown,
	): GraphEdge[];
}
