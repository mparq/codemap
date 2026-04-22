import type Parser from "tree-sitter";
import type { GraphEdge, OutlineSymbol } from "../types/schema.js";

// ── Import map ──────────────────────────────────────────────────────
// General-purpose import map shared across all language plugins.
//
// TS:  import { Foo as Bar } from "./x"  →  "Bar" => { file: "x.ts", imported: "Foo" }
// TS:  import * as X from "./x"          →  "X"   => { file: "x.ts", imported: "*" }
// Go:  import "fmt"                      →  "fmt" => { file: "<resolved>", imported: "*" }
// Go:  import f "fmt"                    →  "f"   => { file: "<resolved>", imported: "*" }

export type ImportMap = Map<string, { file: string; imported: string }>;

// ── Metrics config ──────────────────────────────────────────────────
// Declarative configuration for the language-agnostic metrics engine.

export interface MetricsConfig {
	/** AST node types that add to cyclomatic complexity (if, for, while, catch, etc.) */
	branchingTypes: Set<string>;
	/** AST node types for switch/select cases (non-default cases add complexity) */
	caseTypes: Set<string>;
	/** AST node types that increase nesting depth */
	nestingTypes: Set<string>;
	/** AST node types for function-like constructs (to stop recursion at nested fns) */
	fnTypes: Set<string>;
	/** AST node type for comments */
	commentType: string;
	/** Logical operators that add to cyclomatic complexity */
	logicalOperators: Set<string>;
	/** AST node type for binary expressions (container of operator) */
	binaryExpressionType: string;
}

// ── Module node index ───────────────────────────────────────────────
// Simplified view of module nodes passed to extractImports.

export type ModuleNodeIndex = Map<string, { id: string; relFile: string }>;

// ── Language plugin interface ───────────────────────────────────────

export interface LanguagePlugin {
	/** Unique language identifier, e.g. "typescript", "tsx", "go" */
	readonly id: string;

	/** File extensions this plugin handles, including the dot: [".ts", ".mts"] */
	readonly extensions: string[];

	/** The tree-sitter grammar object (passed to parser.setLanguage()) */
	readonly grammar: unknown;

	/** Extract outline symbols from a parsed tree (lang = grammar for query-based extraction) */
	extractSymbols(tree: Parser.Tree, source: string, filePath: string, lang?: unknown): OutlineSymbol[];

	/**
	 * Extract import edges and build the import map for a file.
	 *
	 * `resolveFile` is a callback provided by the framework that wraps the
	 * plugin's own `resolveModuleSpecifier` with file-set membership checking.
	 */
	extractImports(
		rootNode: Parser.SyntaxNode,
		absFile: string,
		relFile: string,
		srcModuleId: string,
		resolveFile: (specifier: string, fromFile: string) => string | null,
		moduleNodes: ModuleNodeIndex,
	): { edges: GraphEdge[]; importMap: ImportMap };

	/** Extract call edges from a parsed file */
	extractCallEdges(
		rootNode: Parser.SyntaxNode,
		fileSymbols: OutlineSymbol[],
		filePath: string,
		importMap: ImportMap,
		allSymbolsByFile: Map<string, OutlineSymbol[]>,
		lang?: unknown,
	): GraphEdge[];

	/** Extract reference edges (non-call identifier references to known symbols) */
	extractReferenceEdges(
		rootNode: Parser.SyntaxNode,
		fileSymbols: OutlineSymbol[],
		filePath: string,
		importMap: ImportMap,
		allSymbolsByFile: Map<string, OutlineSymbol[]>,
		callEdges: GraphEdge[],
	): GraphEdge[];

	/** Resolve a module specifier to an absolute file path */
	resolveModuleSpecifier(specifier: string, fromFile: string, rootDir: string): string | null;

	/** Declarative configuration for the language-agnostic metrics engine */
	readonly metricsConfig: MetricsConfig;
}
