import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { extractCallEdges } from "../parse/calls-ts.js";
import { extractSymbols } from "../parse/outline-ts.js";
import type { SyntaxNode } from "../parse/parser.js";
import { getParser } from "../parse/parser.js";
import { detectLanguage } from "../types/lang.js";
import type { Graph, GraphEdge, ImportSpecifier, OutlineSymbol, Range } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { symbolId } from "../util/hash.js";
import { emit, type Format } from "../util/output.js";
import { resolveModuleSpecifier } from "../util/resolve.js";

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

	for (const file of files) {
		const lang = detectLanguage(file);
		if (!lang) continue;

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
			const parser = getParser(lang);
			const tree = parser.parse(source);
			const fileSyms = extractSymbols(tree, source, rel);
			allSymbols.push(...fileSyms);
			symbolsByFile.set(rel, fileSyms);
			parsedTrees.set(file, tree.rootNode);
		} catch {
			// skip unparseable files
		}
	}

	const edges: GraphEdge[] = [];

	// Extract import edges (needed for both --kind=import and for resolving calls across files)
	const importEdges: GraphEdge[] = [];
	// Per-file import map: local name → { file, imported }
	const importMaps: Map<string, Map<string, { file: string; imported: string }>> = new Map();

	if (kinds.includes("import") || kinds.includes("call")) {
		for (const file of files) {
			const lang = detectLanguage(file);
			if (!lang) continue;

			const rel = relativePath(cwd, file);
			const srcNode = moduleNodes.get(file);
			if (!srcNode) continue;

			const fileImportMap = new Map<string, { file: string; imported: string }>();
			importMaps.set(rel, fileImportMap);

			try {
				const source = readFileSync(file, "utf-8");
				const parser = getParser(lang);
				const tree = parser.parse(source);

				for (let i = 0; i < tree.rootNode.childCount; i++) {
					const child = tree.rootNode.child(i)!;
					if (child.type !== "import_statement") continue;

					const edge = extractImportEdge(child, file, rel, srcNode.id, root, cwd, fileSet, moduleNodes);
					if (edge) {
						importEdges.push(edge);
						// Build per-file import map for call resolution
						for (const spec of edge.specifiers) {
							fileImportMap.set(spec.local, { file: edge.dst_file, imported: spec.imported });
						}
					}
				}
			} catch {
				// skip
			}
		}
	}

	if (kinds.includes("import")) {
		edges.push(...importEdges);
	}

	// Extract call edges
	if (kinds.includes("call")) {
		for (const file of files) {
			const lang = detectLanguage(file);
			if (!lang) continue;

			const rel = relativePath(cwd, file);
			const rootNode = parsedTrees.get(file);
			const fileSyms = symbolsByFile.get(rel);
			if (!rootNode || !fileSyms) continue;

			const fileImportMap = importMaps.get(rel) ?? new Map();
			const callEdges = extractCallEdges(rootNode, fileSyms, rel, fileImportMap, symbolsByFile);
			edges.push(...callEdges);
		}
	}

	const nodes = [...moduleNodes.values(), ...allSymbols];
	const result: Graph = { nodes, edges };
	emit(result, format);
}

function extractImportEdge(
	node: SyntaxNode,
	absFile: string,
	relFile: string,
	srcId: string,
	rootDir: string,
	cwd: string,
	fileSet: Set<string>,
	moduleNodes: Map<string, OutlineSymbol>,
): GraphEdge | null {
	// Find the module specifier (the string literal)
	const sourceNode = node.namedChildren.find((c) => c.type === "string" || c.type === "string_fragment");
	if (!sourceNode) return null;

	// Strip quotes from the string
	const raw = sourceNode.text;
	const specifier = raw.replace(/^['"]|['"]$/g, "");

	// Resolve to absolute path
	const resolved = resolveModuleSpecifier(specifier, absFile, rootDir);
	if (!resolved || !fileSet.has(resolved)) return null;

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
