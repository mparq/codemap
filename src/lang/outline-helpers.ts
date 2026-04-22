import type { OutlineSymbol, Range, SymbolKind } from "../types/schema.js";
import { symbolId } from "../util/hash.js";
import type Parser from "tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

export interface Parent {
	fqn: string;
	id: string;
}

export function toRange(node: SyntaxNode): Range {
	return {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};
}

export function pushSymbol(
	out: OutlineSymbol[],
	file: string,
	name: string,
	kind: SymbolKind,
	parent: Parent | null,
	rangeNode: SyntaxNode,
	nameNode: SyntaxNode | null | undefined,
	signature: string | null,
	doc: string | null,
	exported: boolean,
): void {
	const fqn = parent ? `${parent.fqn}.${name}` : name;
	out.push({
		id: symbolId(file, fqn, kind),
		name,
		kind,
		file,
		range: toRange(rangeNode),
		name_range: nameNode ? toRange(nameNode) : toRange(rangeNode),
		parent_id: parent?.id,
		signature: signature ?? undefined,
		docstring: doc ?? undefined,
		exported,
	});
}
