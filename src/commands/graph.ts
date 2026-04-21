import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pluginForFile } from "../lang/index.js";
import type { LanguagePlugin } from "../lang/plugin.js";
import type { SyntaxNode } from "../parse/parser.js";
import { getParser } from "../parse/parser.js";
import type { Graph, GraphEdge, OutlineSymbol } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { symbolId } from "../util/hash.js";
import { emit, type Format } from "../util/output.js";

const SUPPORTED_KINDS = new Set(["import", "call"]);

export async function graph(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			kind: { type: "string", default: "import" },
		},
		allowPositionals: true,
	});

	const target = positionals[0];
	if (!target) {
		throw new Error("Usage: codemap graph <root> --kind=import|call [--format=json|jsonl]");
	}

	const kinds = (values.kind as string).split(",");
	for (const k of kinds) {
		if (!SUPPORTED_KINDS.has(k)) {
			throw new Error(`Unsupported graph kind: ${k}. Supported: ${[...SUPPORTED_KINDS].join(", ")}`);
		}
	}

	const root = resolve(target);
	if (!isDirectory(root)) {
		throw new Error(`${root} is not a directory`);
	}

	const format = (values.format as Format) ?? "json";
	const cwd = process.cwd();
	const files = listFiles(root);

	// Build file index: absolute path → relative path
	const fileSet = new Set(files);

	// Build module-level nodes (one per file) and parse all symbols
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

	// Build module node index for plugins (abs path → { id, relFile })
	const moduleNodeIndex = new Map<string, { id: string; relFile: string }>();
	for (const [absPath, mod] of moduleNodes) {
		moduleNodeIndex.set(absPath, { id: mod.id, relFile: mod.file });
	}

	// Extract import edges (needed for both --kind=import and for resolving calls across files)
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

			// Build the resolveFile callback: wraps plugin resolution + file-set check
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

	// Extract call edges
	if (kinds.includes("call")) {
		for (const file of files) {
			const plugin = pluginsByFile.get(file);
			if (!plugin) continue;

			const rel = relativePath(cwd, file);
			const rootNode = parsedTrees.get(file);
			const fileSyms = symbolsByFile.get(rel);
			if (!rootNode || !fileSyms) continue;

			const fileImportMap = importMaps.get(rel) ?? new Map();
			const callEdges = plugin.extractCallEdges(rootNode, fileSyms, rel, fileImportMap, symbolsByFile);
			edges.push(...callEdges);
		}
	}

	const nodes = [...moduleNodes.values(), ...allSymbols];
	const result: Graph = { nodes, edges };
	emit(result, format);
}
