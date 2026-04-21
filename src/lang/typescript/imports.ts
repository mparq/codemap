import type { GraphEdge, ImportSpecifier, Range } from "../../types/schema.js";
import type { ModuleNodeIndex } from "../plugin.js";
import { relativePath } from "../../util/fs.js";
import type Parser from "tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

/**
 * Extract a single import edge from an import_statement AST node.
 *
 * `resolveFile` is provided by the framework: it wraps module resolution
 * with file-set membership checking.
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
	// Find the module specifier (the string literal)
	const sourceNode = node.namedChildren.find((c) => c.type === "string" || c.type === "string_fragment");
	if (!sourceNode) return null;

	// Strip quotes from the string
	const raw = sourceNode.text;
	const specifier = raw.replace(/^['"]|['"]$/g, "");

	// Resolve to absolute path
	const resolved = resolveFile(specifier, absFile);
	if (!resolved) return null;

	const dstRel = relativePath(cwd, resolved);
	const dstNode = moduleNodes.get(resolved);
	if (!dstNode) return null;

	// Extract specifiers
	const specifiers = extractSpecifiers(node);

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

function extractSpecifiers(importNode: SyntaxNode): ImportSpecifier[] {
	const specifiers: ImportSpecifier[] = [];
	const clause = importNode.namedChildren.find((c) => c.type === "import_clause");
	if (!clause) return specifiers;

	for (let i = 0; i < clause.namedChildCount; i++) {
		const child = clause.namedChild(i)!;

		if (child.type === "identifier") {
			// Default import: import Foo from "..."
			specifiers.push({ local: child.text, imported: "default" });
		} else if (child.type === "namespace_import") {
			// Namespace import: import * as X from "..."
			const name = child.namedChildren.find((c) => c.type === "identifier");
			if (name) specifiers.push({ local: name.text, imported: "*" });
		} else if (child.type === "named_imports") {
			// Named imports: import { A, B as C } from "..."
			for (let j = 0; j < child.namedChildCount; j++) {
				const spec = child.namedChild(j)!;
				if (spec.type === "import_specifier") {
					const name = spec.childForFieldName("name")?.text ?? spec.text;
					const alias = spec.childForFieldName("alias")?.text;
					specifiers.push({ local: alias ?? name, imported: name });
				}
			}
		}
	}

	return specifiers;
}
