import { readFileSync } from "node:fs";
import { pluginForFile } from "../lang/index.js";
import type { LanguagePlugin } from "../lang/plugin.js";
import type { SyntaxNode } from "../parse/parser.js";
import { getParser } from "../parse/parser.js";
import type { Graph, GraphEdge, OutlineSymbol } from "../types/schema.js";
import { listFiles, relativePath } from "../util/fs.js";
import { tryGitRoot } from "../util/git.js";
import { symbolId } from "../util/hash.js";

export interface BuildGraphOptions {
	root: string;
	cwd?: string;
	kinds: string[];
}

export function buildGraph(opts: BuildGraphOptions): Graph {
	const { root, cwd = tryGitRoot(root) ?? root, kinds } = opts;
	const files = listFiles(root);
	const fileSet = new Set(files);

	const moduleNodes: Map<string, OutlineSymbol> = new Map();
	const allSymbols: OutlineSymbol[] = [];
	const symbolsByFile: Map<string, OutlineSymbol[]> = new Map();
	const parsedTrees: Map<string, SyntaxNode> = new Map();
	const pluginsByFile: Map<string, LanguagePlugin> = new Map();

	for (const file of files) {
		const plugin = pluginForFile(file);
		if (!plugin) continue;

		pluginsByFile.set(file, plugin);

		const rel = relativePath(cwd, file);
		const modId = symbolId(rel, rel, "module");
		moduleNodes.set(file, {
			id: modId,
			name: rel,
			kind: "module",
			file: rel,
			range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
			name_range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
			exported: true,
		});

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(plugin);
			const tree = parser.parse(source);
			const fileSyms = plugin.extractSymbols(tree, source, rel);
			allSymbols.push(...fileSyms);
			symbolsByFile.set(rel, fileSyms);
			parsedTrees.set(file, tree.rootNode);
		} catch {
			// skip unparseable files
		}
	}

	const edges: GraphEdge[] = [];

	const moduleNodeIndex = new Map<string, { id: string; relFile: string }>();
	for (const [absPath, mod] of moduleNodes) {
		moduleNodeIndex.set(absPath, { id: mod.id, relFile: mod.file });
	}

	const importEdges: GraphEdge[] = [];
	const importMaps: Map<string, Map<string, { file: string; imported: string }>> = new Map();

	if (kinds.includes("import") || kinds.includes("call")) {
		for (const file of files) {
			const plugin = pluginsByFile.get(file);
			if (!plugin) continue;

			const rel = relativePath(cwd, file);
			const srcNode = moduleNodes.get(file);
			if (!srcNode) continue;

			const rootNode = parsedTrees.get(file);
			if (!rootNode) continue;

			const resolveFile = (specifier: string, fromFile: string): string | null => {
				const abs = plugin.resolveModuleSpecifier(specifier, fromFile, root);
				return abs && fileSet.has(abs) ? abs : null;
			};

			const { edges: fileImportEdges, importMap } = plugin.extractImports(
				rootNode,
				file,
				rel,
				srcNode.id,
				resolveFile,
				moduleNodeIndex,
			);

			importEdges.push(...fileImportEdges);
			importMaps.set(rel, importMap);
		}
	}

	if (kinds.includes("import")) {
		edges.push(...importEdges);
	}

	const callEdgesByFile = new Map<string, GraphEdge[]>();

	if (kinds.includes("call") || kinds.includes("reference")) {
		for (const file of files) {
			const plugin = pluginsByFile.get(file);
			if (!plugin) continue;

			const rel = relativePath(cwd, file);
			const rootNode = parsedTrees.get(file);
			const fileSyms = symbolsByFile.get(rel);
			if (!rootNode || !fileSyms) continue;

			const fileImportMap = importMaps.get(rel) ?? new Map();
			const fileCallEdges = plugin.extractCallEdges(rootNode, fileSyms, rel, fileImportMap, symbolsByFile);
			callEdgesByFile.set(rel, fileCallEdges);

			if (kinds.includes("call")) {
				edges.push(...fileCallEdges);
			}
		}
	}

	if (kinds.includes("reference")) {
		for (const file of files) {
			const plugin = pluginsByFile.get(file);
			if (!plugin) continue;

			const rel = relativePath(cwd, file);
			const rootNode = parsedTrees.get(file);
			const fileSyms = symbolsByFile.get(rel);
			if (!rootNode || !fileSyms) continue;

			const fileImportMap = importMaps.get(rel) ?? new Map();
			const fileCallEdges = callEdgesByFile.get(rel) ?? [];
			const refEdges = plugin.extractReferenceEdges(rootNode, fileSyms, rel, fileImportMap, symbolsByFile, fileCallEdges);
			edges.push(...refEdges);
		}
	}

	const nodes = [...moduleNodes.values(), ...allSymbols];
	return { nodes, edges };
}
