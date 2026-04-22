import type Parser from "tree-sitter";
import type { LanguagePlugin, ImportMap, ModuleNodeIndex } from "./plugin.js";
import type { GraphEdge } from "../types/schema.js";
import type { LanguageDefinition } from "./engine/types.js";
import { extractSymbols } from "./engine/outline.js";
import { extractCallEdges } from "./engine/calls.js";
import { extractImports } from "./engine/imports.js";

export function makePluginFromDefinition(def: LanguageDefinition): LanguagePlugin {
	return {
		id: def.id,
		extensions: def.extensions,
		grammar: def.grammar,
		metricsConfig: def.metricsConfig,

		extractSymbols(tree: Parser.Tree, source: string, filePath: string) {
			return extractSymbols(tree, source, filePath, def);
		},

		extractCallEdges(
			rootNode: Parser.SyntaxNode,
			fileSymbols,
			filePath: string,
			importMap: ImportMap,
			allSymbolsByFile,
		) {
			return extractCallEdges(rootNode, fileSymbols, filePath, importMap, allSymbolsByFile, def);
		},

		extractImports(
			rootNode: Parser.SyntaxNode,
			absFile: string,
			relFile: string,
			srcModuleId: string,
			resolveFile: (specifier: string, fromFile: string) => string | null,
			moduleNodes: ModuleNodeIndex,
		): { edges: GraphEdge[]; importMap: ImportMap } {
			return extractImports(rootNode, absFile, relFile, srcModuleId, resolveFile, moduleNodes, def);
		},

		resolveModuleSpecifier: def.resolveModuleSpecifier,
	};
}
