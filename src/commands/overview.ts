import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pluginForFile } from "../lang/index.js";
import { getParser } from "../parse/parser.js";
import { queryCaptures } from "../parse/query.js";
import type { OutlineSymbol } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { blame, tryGitRoot } from "../util/git.js";
import { emit, type Format } from "../util/output.js";
import { buildGraph } from "./graph-builder.js";
import { countLinesQ, computeCyclomaticComplexity, computeMaxNestingDepth } from "./metrics.js";

interface OverviewData {
	path: string;
	files: number;
	modules: ModuleSummary[];
	exports: ExportSummary[];
	hotspots: HotspotEntry[];
	churn: ChurnEntry[];
	connections: ConnectionEntry[];
}

interface ModuleSummary {
	dir: string;
	files: number;
	symbols: number;
	exported: number;
	sloc: number;
}

interface ExportSummary {
	name: string;
	kind: string;
	file: string;
	signature?: string;
}

interface HotspotEntry {
	name: string;
	file: string;
	cyclomatic: number;
	sloc: number;
	max_depth: number;
}

interface ChurnEntry {
	name: string;
	file: string;
	commits: number;
	authors: string[];
	last_touched: string;
}

interface ConnectionEntry {
	name: string;
	file: string;
	callers: number;
	callees: number;
}

export async function overview(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			limit: { type: "string", default: "10" },
		},
		allowPositionals: true,
	});

	const target = positionals[0];
	if (!target) {
		throw new Error("Usage: codemap overview <path> [--limit=N]");
	}

	const path = resolve(target);
	if (!isDirectory(path)) {
		throw new Error(`${path} is not a directory`);
	}

	const format = (values.format as Format) ?? "json";
	const limit = parseInt(values.limit as string, 10) || 10;
	const cwd = tryGitRoot(path) ?? path;

	const files = listFiles(path);
	const allSymbols: OutlineSymbol[] = [];
	const allHotspots: HotspotEntry[] = [];
	const fileSlocMap = new Map<string, number>();

	// Extract symbols + metrics in one pass
	for (const file of files) {
		const plugin = pluginForFile(file);
		if (!plugin) continue;

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(plugin);
			const tree = parser.parse(source);
			const rel = relativePath(cwd, file);
			const symbols = plugin.extractSymbols(tree, source, rel);
			allSymbols.push(...symbols);

			const lines = source.split("\n");
			const config = plugin.metricsConfig;
			const lang = plugin.grammar;
			const commentQuery = `(${config.commentType}) @c`;
			const allComments = lang ? queryCaptures(lang, commentQuery, tree.rootNode, "c") : [];

			let fileSloc = 0;
			for (const sym of symbols) {
				const startLine = sym.range.start.line;
				const endLine = sym.range.end.line;
				const { sloc } = countLinesQ(lines, startLine, endLine, allComments);

				const node = tree.rootNode.descendantForPosition(
					{ row: startLine, column: sym.range.start.column },
					{ row: endLine, column: sym.range.end.column },
				);
				const cyclomatic = node ? computeCyclomaticComplexity(node, config) : 1;
				const maxDepth = node ? computeMaxNestingDepth(node, config) : 0;

				if (cyclomatic > 1) {
					allHotspots.push({ name: sym.name, file: rel, cyclomatic, sloc, max_depth: maxDepth });
				}
				fileSloc += sloc;
			}
			fileSlocMap.set(rel, fileSloc);
		} catch {
			// skip unparseable
		}
	}

	// Module summaries — group by top-level directory
	const modules = buildModuleSummaries(allSymbols, fileSlocMap);

	// Top exports
	const exports = allSymbols
		.filter((s) => s.exported && s.kind !== "module")
		.map((s) => ({ name: s.name, kind: s.kind, file: s.file, signature: s.signature }));

	// Hotspots by complexity
	const hotspots = allHotspots
		.sort((a, b) => b.cyclomatic - a.cyclomatic)
		.slice(0, limit);

	// Churn — may fail if not a git repo
	const symbolsByFile = new Map<string, OutlineSymbol[]>();
	for (const sym of allSymbols) {
		if (sym.kind === "module") continue;
		if (!symbolsByFile.has(sym.file)) symbolsByFile.set(sym.file, []);
		symbolsByFile.get(sym.file)!.push(sym);
	}
	let churnEntries: ChurnEntry[] = [];
	try {
		churnEntries = computeChurn(files, symbolsByFile, cwd, limit);
	} catch {
		// not in a git repo or blame failed
	}

	// Connections — fan-in/fan-out from call graph
	let connections: ConnectionEntry[] = [];
	try {
		connections = computeConnections(path, limit);
	} catch {
		// graph build failed
	}

	const result: OverviewData = {
		path: relativePath(cwd, path),
		files: files.length,
		modules,
		exports,
		hotspots,
		churn: churnEntries,
		connections,
	};

	emit(result, format, (data) => formatOverviewText(data, limit));
}

function buildModuleSummaries(
	symbols: OutlineSymbol[],
	fileSlocMap: Map<string, number>,
): ModuleSummary[] {
	const dirs = new Map<string, { files: Set<string>; symbols: number; exported: number; sloc: number }>();

	for (const sym of symbols) {
		if (sym.kind === "module") continue;
		const dir = topDir(sym.file);
		if (!dirs.has(dir)) dirs.set(dir, { files: new Set(), symbols: 0, exported: 0, sloc: 0 });
		const entry = dirs.get(dir)!;
		entry.files.add(sym.file);
		entry.symbols++;
		if (sym.exported) entry.exported++;
	}

	// Add sloc from file-level totals
	for (const [file, sloc] of fileSlocMap) {
		const dir = topDir(file);
		const entry = dirs.get(dir);
		if (entry) entry.sloc += sloc;
	}

	return [...dirs.entries()]
		.sort((a, b) => b[1].symbols - a[1].symbols)
		.map(([dir, data]) => ({
			dir,
			files: data.files.size,
			symbols: data.symbols,
			exported: data.exported,
			sloc: data.sloc,
		}));
}

function topDir(filePath: string): string {
	const parts = filePath.split("/");
	// If file is at root level, use the filename's directory
	if (parts.length <= 1) return ".";
	// Use first two levels for monorepo-like structures, otherwise first level
	if (parts.length >= 3 && (parts[0] === "packages" || parts[0] === "apps" || parts[0] === "libs" || parts[0] === "src")) {
		return parts.slice(0, 2).join("/");
	}
	return parts[0];
}

function computeChurn(
	files: string[],
	symbolsByFile: Map<string, OutlineSymbol[]>,
	cwd: string,
	limit: number,
): ChurnEntry[] {
	const results: ChurnEntry[] = [];

	for (const file of files) {
		const plugin = pluginForFile(file);
		if (!plugin) continue;
		const rel = relativePath(cwd, file);
		const fileSyms = symbolsByFile.get(rel);
		if (!fileSyms || fileSyms.length === 0) continue;

		try {
			const blameData = blame(file);
			if (blameData.length === 0) continue;

			const lineBlame = new Map<number, { sha: string; author: string; timestamp: number }>();
			for (const b of blameData) {
				lineBlame.set(b.line, { sha: b.sha, author: b.author, timestamp: b.timestamp });
			}

			for (const sym of fileSyms) {
				const startLine = sym.range.start.line + 1; // tree-sitter 0-based, blame 1-based
				const endLine = sym.range.end.line + 1;

				const commits = new Set<string>();
				const authors = new Set<string>();
				let maxTimestamp = 0;

				for (let line = startLine; line <= endLine; line++) {
					const b = lineBlame.get(line);
					if (!b) continue;
					commits.add(b.sha);
					authors.add(b.author);
					if (b.timestamp > maxTimestamp) maxTimestamp = b.timestamp;
				}

				if (commits.size === 0) continue;

				results.push({
					name: sym.name,
					file: rel,
					commits: commits.size,
					authors: [...authors],
					last_touched: new Date(maxTimestamp * 1000).toISOString(),
				});
			}
		} catch {
			// skip files that can't be blamed
		}
	}

	return results
		.filter((r) => r.commits > 1)
		.sort((a, b) => b.commits - a.commits)
		.slice(0, limit);
}

function computeConnections(
	root: string,
	limit: number,
): ConnectionEntry[] {
	const graph = buildGraph({ root, kinds: ["call"] });

	const fanIn = new Map<string, number>();
	const fanOut = new Map<string, number>();
	const seen = new Set<string>();
	for (const edge of graph.edges) {
		if (edge.kind !== "call") continue;
		const key = `${edge.src_id}:${edge.dst_id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		fanIn.set(edge.dst_id, (fanIn.get(edge.dst_id) ?? 0) + 1);
		fanOut.set(edge.src_id, (fanOut.get(edge.src_id) ?? 0) + 1);
	}

	// Score by total connectivity
	const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
	const scored = [...new Set([...fanIn.keys(), ...fanOut.keys()])]
		.map((id) => {
			const node = nodeMap.get(id);
			if (!node || node.kind === "module") return null;
			return {
				name: node.name,
				file: node.file,
				callers: fanIn.get(id) ?? 0,
				callees: fanOut.get(id) ?? 0,
			};
		})
		.filter((x): x is ConnectionEntry => x !== null)
		.sort((a, b) => (b.callers + b.callees) - (a.callers + a.callees))
		.slice(0, limit);

	return scored;
}

function formatOverviewText(data: OverviewData, limit: number): string {
	const lines: string[] = [];

	lines.push(`${data.path}  ${data.files} files`);
	lines.push("");

	// Modules
	if (data.modules.length > 0) {
		lines.push("modules");
		for (const m of data.modules) {
			lines.push(`  ${m.dir.padEnd(40)} ${String(m.files).padStart(3)} files  ${String(m.symbols).padStart(4)} symbols  ${String(m.exported).padStart(3)} exported  ${String(m.sloc).padStart(5)} sloc`);
		}
		lines.push("");
	}

	// Exports — show full list for small codebases, summarize for large ones
	if (data.exports.length > 0) {
		if (data.exports.length <= 30) {
			lines.push(`exports (${data.exports.length})`);
			for (const e of data.exports) {
				const sig = e.signature ? `  ${truncate(e.signature, 60)}` : "";
				lines.push(`  ${e.kind.padEnd(10)} ${e.name}${sig}  ${e.file}`);
			}
		} else {
			// Summarize by module
			const byDir = new Map<string, ExportSummary[]>();
			for (const e of data.exports) {
				const dir = topDir(e.file);
				if (!byDir.has(dir)) byDir.set(dir, []);
				byDir.get(dir)!.push(e);
			}
			lines.push(`exports (${data.exports.length} — use 'codemap outline <path> -t' for full list)`);
			for (const [dir, exps] of [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)) {
				const kinds = new Map<string, number>();
				for (const e of exps) kinds.set(e.kind, (kinds.get(e.kind) ?? 0) + 1);
				const kindStr = [...kinds.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
				lines.push(`  ${dir.padEnd(40)} ${String(exps.length).padStart(4)}  ${kindStr}`);
			}
		}
		lines.push("");
	}

	// Hotspots
	if (data.hotspots.length > 0) {
		lines.push("hotspots (by complexity)");
		lines.push("    cc  depth  sloc  name");
		for (const h of data.hotspots) {
			lines.push(`  ${String(h.cyclomatic).padStart(4)}  ${String(h.max_depth).padStart(5)}  ${String(h.sloc).padStart(4)}  ${h.name}  ${h.file}`);
		}
		lines.push("");
	}

	// Churn
	if (data.churn.length > 0) {
		lines.push("churn (most changed)");
		for (const c of data.churn) {
			const authors = c.authors.length <= 2 ? c.authors.join(", ") : `${c.authors[0]} +${c.authors.length - 1}`;
			lines.push(`  ${String(c.commits).padStart(4)} commits  ${c.last_touched.slice(0, 10)}  ${c.name}  ${c.file}  [${authors}]`);
		}
		lines.push("");
	}

	// Connections
	if (data.connections.length > 0) {
		lines.push("connections (most connected)");
		for (const c of data.connections) {
			lines.push(`  ${String(c.callers).padStart(3)} in ${String(c.callees).padStart(3)} out  ${c.name}  ${c.file}`);
		}
		lines.push("");
	}

	return lines.join("\n").trimEnd();
}

function truncate(s: string, max: number): string {
	const collapsed = s.replace(/\s+/g, " ");
	return collapsed.length > max ? collapsed.slice(0, max - 1) + "…" : collapsed;
}
