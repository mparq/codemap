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

// -- diff --

export const ChangeKind = Type.Union([
	Type.Literal("added"),
	Type.Literal("removed"),
	Type.Literal("renamed"),
	Type.Literal("signature_changed"),
	Type.Literal("body_changed"),
]);
export type ChangeKind = Static<typeof ChangeKind>;

export const LineHunk = Type.Object({
	old_start: Type.Number(),
	old_lines: Type.Number(),
	new_start: Type.Number(),
	new_lines: Type.Number(),
	content: Type.String(),
});
export type LineHunk = Static<typeof LineHunk>;

export const SymbolChange = Type.Object({
	id: Type.String(),
	name: Type.String(),
	file: Type.String(),
	change: ChangeKind,
	before: Type.Optional(OutlineSymbol),
	after: Type.Optional(OutlineSymbol),
	hunks: Type.Array(LineHunk),
});
export type SymbolChange = Static<typeof SymbolChange>;

export const SymbolDiff = Type.Object({
	ref1: Type.String(),
	ref2: Type.Union([Type.String(), Type.Null()]),
	changes: Type.Array(SymbolChange),
});
export type SymbolDiff = Static<typeof SymbolDiff>;

// -- impact --

export const CallerStatus = Type.Object({
	id: Type.String(),
	name: Type.String(),
	file: Type.String(),
	updated: Type.Boolean(),
});
export type CallerStatus = Static<typeof CallerStatus>;

export const SymbolImpact = Type.Object({
	id: Type.String(),
	name: Type.String(),
	file: Type.String(),
	change: ChangeKind,
	significance: Type.Number(),
	flags: Type.Array(Type.String()),
	callers: Type.Array(CallerStatus),
	callees: Type.Array(CallerStatus),
	range: Type.Optional(Range),
});
export type SymbolImpact = Static<typeof SymbolImpact>;

export const ImpactResult = Type.Object({
	ref1: Type.String(),
	ref2: Type.Union([Type.String(), Type.Null()]),
	impacts: Type.Array(SymbolImpact),
});
export type ImpactResult = Static<typeof ImpactResult>;

// -- verify --

export const VerifyLocation = Type.Object({
	file: Type.String(),
	line: Type.Number(),
});
export type VerifyLocation = Static<typeof VerifyLocation>;

export const VerifyIssue = Type.Object({
	kind: Type.String(),
	symbol_id: Type.String(),
	symbol_name: Type.String(),
	file: Type.String(),
	message: Type.String(),
	locations: Type.Array(VerifyLocation),
});
export type VerifyIssue = Static<typeof VerifyIssue>;

export const VerifyResult = Type.Object({
	ref1: Type.String(),
	ref2: Type.Union([Type.String(), Type.Null()]),
	issues: Type.Array(VerifyIssue),
	passed: Type.Boolean(),
});
export type VerifyResult = Static<typeof VerifyResult>;

// -- layout --

export const NodePosition = Type.Object({
	id: Type.String(),
	x: Type.Number(),
	y: Type.Number(),
});
export type NodePosition = Static<typeof NodePosition>;

export const LayoutResult = Type.Object({
	algo: Type.String(),
	positions: Type.Array(NodePosition),
});
export type LayoutResult = Static<typeof LayoutResult>;
