import type Parser from "tree-sitter";
import type { GraphEdge } from "../../types/schema.js";
import type { ImportMap, ModuleNodeIndex } from "../plugin.js";
import type { LanguageDefinition } from "./types.js";

type SyntaxNode = Parser.SyntaxNode;

export function extractImports(
	rootNode: SyntaxNode,
	absFile: string,
	relFile: string,
	srcModuleId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	def: LanguageDefinition,
): { edges: GraphEdge[]; importMap: ImportMap } {
	const edges: GraphEdge[] = [];
	const importMap: ImportMap = new Map();
	const cwd = process.cwd();

	const nodeTypes = Array.isArray(def.imports.importNodeType)
		? new Set(def.imports.importNodeType)
		: new Set([def.imports.importNodeType]);

	for (let i = 0; i < rootNode.childCount; i++) {
		const child = rootNode.child(i)!;
		if (!nodeTypes.has(child.type)) continue;

		const newEdges = def.imports.extractImportEdges(
			child, absFile, relFile, srcModuleId, resolveFile, moduleNodes, cwd, def.grammar,
		);

		for (const edge of newEdges) {
			edges.push(edge);
			for (const spec of edge.specifiers) {
				importMap.set(spec.local, { file: edge.dst_file, imported: spec.imported });
			}
		}
	}

	return { edges, importMap };
}
