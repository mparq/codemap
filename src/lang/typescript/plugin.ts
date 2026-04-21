import TypeScriptLang from "tree-sitter-typescript";
import type { LanguagePlugin, ImportMap, ModuleNodeIndex } from "../plugin.js";
import type { GraphEdge } from "../../types/schema.js";
import { extractSymbols } from "./outline.js";
import { extractCallEdges } from "./calls.js";
import { extractImportEdge } from "./imports.js";
import { resolveModuleSpecifier } from "./resolve.js";
import { metricsConfig } from "./metrics-config.js";
import type Parser from "tree-sitter";

const { typescript: TypeScript, tsx: TSX } = TypeScriptLang;

function makePlugin(id: string, extensions: string[], grammar: unknown): LanguagePlugin {
	return {
		id,
		extensions,
		grammar,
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

			// We need cwd for relativePath in import edge construction.
			// Derive it from relFile and absFile.
			const cwd = absFile.slice(0, absFile.length - relFile.length) || process.cwd();

			for (let i = 0; i < rootNode.childCount; i++) {
				const child = rootNode.child(i)!;
				if (child.type !== "import_statement") continue;

				const edge = extractImportEdge(child, absFile, relFile, srcModuleId, resolveFile, moduleNodes, cwd);
				if (edge) {
					edges.push(edge);
					for (const spec of edge.specifiers) {
						importMap.set(spec.local, { file: edge.dst_file, imported: spec.imported });
					}
				}
			}

			return { edges, importMap };
		},

		resolveModuleSpecifier,
		metricsConfig,
	};
}

export const typescriptPlugin = makePlugin("typescript", [".ts", ".mts", ".cts"], TypeScript);
export const tsxPlugin = makePlugin("tsx", [".tsx"], TSX);
