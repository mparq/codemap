import type Parser from "tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

/**
 * Extract a type name from a Go type AST node, stripping pointer/qualifier.
 *   type_identifier: "Config" → "Config"
 *   pointer_type: "*Config" → "Config"
 *   qualified_type: "groups.GroupService" → "GroupService"
 */
export function extractTypeName(typeNode: SyntaxNode): string | null {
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
