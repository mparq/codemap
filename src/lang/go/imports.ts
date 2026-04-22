import type { GraphEdge, ImportSpecifier, Range } from "../../types/schema.js";
import type { ModuleNodeIndex } from "../plugin.js";
import { relativePath } from "../../util/fs.js";
import type Parser from "tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

/**
 * Extract a single import edge from a Go import_spec AST node.
 *
 * Go imports always bring in an entire package, equivalent to TS namespace imports.
 * All entries in the import map use `imported: "*"`.
 *
 * Forms:
 *   import "fmt"          → local name "fmt", imported "*"
 *   import f "fmt"        → local name "f", imported "*"
 *   import . "fmt"        → dot import (skip for now)
 *   import _ "fmt"        → blank import (skip for now)
 */
export function extractImportEdge(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
): GraphEdge | null {
	// Find the path string
	const pathNode = node.childForFieldName("path");
	if (!pathNode) return null;

	// Extract the import path from the string literal
	const raw = pathNode.text;
	const specifier = raw.replace(/^"|"$/g, "");

	// Resolve to absolute path
	const resolved = resolveFile(specifier, absFile);
	if (!resolved) return null;

	const dstRel = relativePath(cwd, resolved);
	const dstNode = moduleNodes.get(resolved);
	if (!dstNode) return null;

	// Determine local name
	const localName = extractLocalName(node, specifier);
	if (!localName) return null; // dot or blank import

	const specifiers: ImportSpecifier[] = [{ local: localName, imported: "*" }];

	const range: Range = {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};

	return {
		src_id: srcId,
		dst_id: dstNode.id,
		kind: "import",
		src_file: relFile,
		dst_file: dstRel,
		specifiers,
		site: { file: relFile, range },
	};
}

/**
 * Extract the local name for a Go import.
 * Returns null for dot imports and blank imports.
 */
function extractLocalName(importSpec: SyntaxNode, specifier: string): string | null {
	// Check for explicit alias: import f "fmt"
	const nameNode = importSpec.childForFieldName("name");
	if (nameNode) {
		const alias = nameNode.text;
		if (alias === ".") return null; // dot import
		if (alias === "_") return null; // blank import (side-effect only)
		return alias;
	}

	// Default: last segment of the import path
	// "fmt" → "fmt", "net/http" → "http", "github.com/foo/bar" → "bar"
	const parts = specifier.split("/");
	return parts[parts.length - 1];
}
