import GoLang from "tree-sitter-go";
import type { LanguagePlugin, ImportMap, ModuleNodeIndex } from "../plugin.js";
import type { GraphEdge } from "../../types/schema.js";
import { extractSymbols } from "./outline.js";
import { extractCallEdges } from "./calls.js";
import { extractImportEdge } from "./imports.js";
import { resolveModuleSpecifier } from "./resolve.js";
import { metricsConfig } from "./metrics-config.js";
import type Parser from "tree-sitter";

export const goPlugin: LanguagePlugin = {
	id: "go",
	extensions: [".go"],
	grammar: GoLang,
	extractSymbols,
	extractCallEdges,

	extractImports(
		rootNode: Parser.SyntaxNode,
		absFile: string,
		relFile: string,
		srcModuleId: string,
		resolveFile: (specifier: string, fromFile: string) => string | null,
		moduleNodes: ModuleNodeIndex,
	): { edges: GraphEdge[]; importMap: ImportMap } {
		const edges: GraphEdge[] = [];
		const importMap: ImportMap = new Map();

		const cwd = process.cwd();

		for (let i = 0; i < rootNode.childCount; i++) {
			const child = rootNode.child(i)!;
			if (child.type !== "import_declaration") continue;

			// Go import declarations can have a single import_spec or an import_spec_list
			for (let j = 0; j < child.namedChildCount; j++) {
				const specOrList = child.namedChild(j)!;

				if (specOrList.type === "import_spec") {
					processImportSpec(specOrList, absFile, relFile, srcModuleId, resolveFile, moduleNodes, cwd, edges, importMap);
				} else if (specOrList.type === "import_spec_list") {
					for (let k = 0; k < specOrList.namedChildCount; k++) {
						const spec = specOrList.namedChild(k)!;
						if (spec.type === "import_spec") {
							processImportSpec(spec, absFile, relFile, srcModuleId, resolveFile, moduleNodes, cwd, edges, importMap);
						}
					}
				}
			}
		}

		return { edges, importMap };
	},

	resolveModuleSpecifier,
	metricsConfig,
};

function processImportSpec(
	spec: Parser.SyntaxNode,
	absFile: string,
	relFile: string,
	srcModuleId: string,
	resolveFile: (specifier: string, fromFile: string) => string | null,
	moduleNodes: ModuleNodeIndex,
	cwd: string,
	edges: GraphEdge[],
	importMap: ImportMap,
): void {
	const edge = extractImportEdge(spec, absFile, relFile, srcModuleId, resolveFile, moduleNodes, cwd);
	if (edge) {
		edges.push(edge);
		for (const s of edge.specifiers) {
			importMap.set(s.local, { file: edge.dst_file, imported: s.imported });
		}
	}
}
