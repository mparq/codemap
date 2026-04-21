import { type Static, Type } from "@sinclair/typebox";

// -- Primitives --

export const Range = Type.Object({
	start: Type.Object({ line: Type.Number(), column: Type.Number() }),
	end: Type.Object({ line: Type.Number(), column: Type.Number() }),
});
export type Range = Static<typeof Range>;

export const SymbolKind = Type.Union([
	Type.Literal("function"),
	Type.Literal("class"),
	Type.Literal("method"),
	Type.Literal("property"),
	Type.Literal("interface"),
	Type.Literal("type"),
	Type.Literal("enum"),
	Type.Literal("enum_member"),
	Type.Literal("variable"),
	Type.Literal("namespace"),
	Type.Literal("module"),
]);
export type SymbolKind = Static<typeof SymbolKind>;

// -- outline --

export const OutlineSymbol = Type.Object({
	id: Type.String(),
	name: Type.String(),
	kind: SymbolKind,
	file: Type.String(),
	range: Range,
	name_range: Range,
	parent_id: Type.Optional(Type.String()),
	signature: Type.Optional(Type.String()),
	docstring: Type.Optional(Type.String()),
	exported: Type.Boolean(),
});
export type OutlineSymbol = Static<typeof OutlineSymbol>;

// -- graph --

export const ImportSpecifier = Type.Object({
	local: Type.String(),
	imported: Type.String(),
});
export type ImportSpecifier = Static<typeof ImportSpecifier>;

export const GraphEdge = Type.Object({
	src_id: Type.String(),
	dst_id: Type.String(),
	kind: Type.String(),
	src_file: Type.String(),
	dst_file: Type.String(),
	specifiers: Type.Array(ImportSpecifier),
	site: Type.Object({ file: Type.String(), range: Range }),
});
export type GraphEdge = Static<typeof GraphEdge>;

export const Graph = Type.Object({
	nodes: Type.Array(OutlineSymbol),
	edges: Type.Array(GraphEdge),
});
export type Graph = Static<typeof Graph>;

// -- neighbors --

export const Neighborhood = Type.Object({
	center: Type.String(),
	nodes: Type.Array(OutlineSymbol),
	edges: Type.Array(GraphEdge),
	depth: Type.Number(),
});
export type Neighborhood = Static<typeof Neighborhood>;

// -- churn --

export const SymbolChurn = Type.Object({
	id: Type.String(),
	name: Type.String(),
	file: Type.String(),
	commits: Type.Number(),
	authors: Type.Array(Type.String()),
	last_touched: Type.String(),
	first_touched: Type.String(),
});
export type SymbolChurn = Static<typeof SymbolChurn>;

// -- metrics --

export const SymbolMetrics = Type.Object({
	id: Type.String(),
	name: Type.String(),
	file: Type.String(),
	kind: SymbolKind,
	loc: Type.Number(),
	sloc: Type.Number(),
	blank_lines: Type.Number(),
	comment_lines: Type.Number(),
	cyclomatic: Type.Number(),
	max_depth: Type.Number(),
});
export type SymbolMetrics = Static<typeof SymbolMetrics>;
