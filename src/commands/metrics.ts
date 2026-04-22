import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pluginForFile } from "../lang/index.js";
import type { MetricsConfig } from "../lang/plugin.js";
import type { SyntaxNode } from "../parse/parser.js";
import { getParser } from "../parse/parser.js";
import { queryCaptures } from "../parse/query.js";
import type { SymbolMetrics } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { resolveCwd } from "../util/git.js";
import { emit, type Format } from "../util/output.js";

export async function metrics(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
		},
		allowPositionals: true,
	});

	const target = positionals[0];
	if (!target) {
		throw new Error("Usage: codemap metrics <path> [--format=json|jsonl]");
	}

	const path = resolve(target);
	const format = (values.format as Format) ?? "json";
	const cwd = resolveCwd(path);

	let files: string[];
	if (isDirectory(path)) {
		files = listFiles(path);
	} else {
		files = [path];
	}

	const results: SymbolMetrics[] = [];

	for (const file of files) {
		const plugin = pluginForFile(file);
		if (!plugin) continue;

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(plugin);
			const tree = parser.parse(source);
			const rel = relativePath(cwd, file);
			const symbols = plugin.extractSymbols(tree, source, rel);
			const lines = source.split("\n");
			const config = plugin.metricsConfig;
			const lang = plugin.grammar;

			// Pre-collect all comment nodes using a query
			const commentQuery = `(${config.commentType}) @c`;
			const allComments = lang ? queryCaptures(lang, commentQuery, tree.rootNode, "c") : [];

			for (const sym of symbols) {
				const startLine = sym.range.start.line;
				const endLine = sym.range.end.line;

				// Count lines
				const { sloc, blank, comment } = lang
					? countLinesQ(lines, startLine, endLine, allComments)
					: countLines(lines, startLine, endLine, tree.rootNode, config);
				const loc = endLine - startLine + 1;

				// Get AST subtree for complexity analysis
				const node = tree.rootNode.descendantForPosition(
					{ row: startLine, column: sym.range.start.column },
					{ row: endLine, column: sym.range.end.column },
				);

				const cyclomatic = node ? computeCyclomaticComplexity(node, config) : 1;
				const maxDepth = node ? computeMaxNestingDepth(node, config) : 0;

				results.push({
					id: sym.id,
					name: sym.name,
					file: rel,
					kind: sym.kind,
					loc,
					sloc,
					blank_lines: blank,
					comment_lines: comment,
					cyclomatic,
					max_depth: maxDepth,
				});
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(`Warning: metrics failed for ${file}: ${msg}\n`);
		}
	}

	results.sort((a, b) => b.cyclomatic - a.cyclomatic);
	emit(results, format, formatMetricsText);
}

function formatMetricsText(results: SymbolMetrics[]): string {
	const lines: string[] = [`${results.length} symbols by complexity`, ""];
	lines.push("  cc  depth  sloc  name");
	for (const r of results) {
		lines.push(`${String(r.cyclomatic).padStart(4)}  ${String(r.max_depth).padStart(5)}  ${String(r.sloc).padStart(4)}  ${r.name}  ${r.file}`);
	}
	return lines.join("\n").trimEnd();
}

/** Count lines using pre-collected comment nodes (query-based) */
export function countLinesQ(
	lines: string[],
	startLine: number,
	endLine: number,
	allComments: SyntaxNode[],
): { sloc: number; blank: number; comment: number } {
	let blank = 0;
	let comment = 0;
	let sloc = 0;

	const commentLines = new Set<number>();
	for (const c of allComments) {
		for (let line = c.startPosition.row; line <= c.endPosition.row; line++) {
			if (line >= startLine && line <= endLine) commentLines.add(line);
		}
	}

	for (let i = startLine; i <= endLine && i < lines.length; i++) {
		if (lines[i].trim().length === 0) blank++;
		else if (commentLines.has(i)) comment++;
		else sloc++;
	}

	return { sloc, blank, comment };
}

/** Count lines using recursive AST walk (fallback) */
function countLines(
	lines: string[],
	startLine: number,
	endLine: number,
	root: SyntaxNode,
	config: MetricsConfig,
): { sloc: number; blank: number; comment: number } {
	let blank = 0;
	let comment = 0;
	let sloc = 0;

	const commentLines = new Set<number>();
	collectCommentLines(root, startLine, endLine, commentLines, config);

	for (let i = startLine; i <= endLine && i < lines.length; i++) {
		if (lines[i].trim().length === 0) blank++;
		else if (commentLines.has(i)) comment++;
		else sloc++;
	}

	return { sloc, blank, comment };
}

function collectCommentLines(
	node: SyntaxNode,
	startLine: number,
	endLine: number,
	out: Set<number>,
	config: MetricsConfig,
): void {
	if (node.type === config.commentType) {
		for (let line = node.startPosition.row; line <= node.endPosition.row; line++) {
			if (line >= startLine && line <= endLine) out.add(line);
		}
		return;
	}
	for (let i = 0; i < node.childCount; i++) {
		const child = node.child(i)!;
		if (child.endPosition.row < startLine || child.startPosition.row > endLine) continue;
		collectCommentLines(child, startLine, endLine, out, config);
	}
}

export function computeCyclomaticComplexity(node: SyntaxNode, config: MetricsConfig): number {
	let complexity = 1;

	function walk(n: SyntaxNode): void {
		if (config.branchingTypes.has(n.type)) complexity++;
		if (config.caseTypes.has(n.type)) {
			const isDefault = n.namedChildren.length === 0 || n.text.trimStart().startsWith("default");
			if (!isDefault) complexity++;
		}
		if (n.type === config.binaryExpressionType) {
			const op = n.child(1)?.text;
			if (op && config.logicalOperators.has(op)) complexity++;
		}
		if (isNestedFunction(n, node, config)) return;
		for (let i = 0; i < n.childCount; i++) {
			walk(n.child(i)!);
		}
	}

	walk(node);
	return complexity;
}

export function computeMaxNestingDepth(node: SyntaxNode, config: MetricsConfig): number {
	let maxDepth = 0;

	function walk(n: SyntaxNode, depth: number): void {
		const isBlock = config.nestingTypes.has(n.type);
		const newDepth = isBlock ? depth + 1 : depth;
		if (newDepth > maxDepth) maxDepth = newDepth;
		if (isNestedFunction(n, node, config)) return;
		for (let i = 0; i < n.childCount; i++) {
			walk(n.child(i)!, newDepth);
		}
	}

	walk(node, 0);
	return maxDepth;
}

function isNestedFunction(n: SyntaxNode, root: SyntaxNode, config: MetricsConfig): boolean {
	if (n === root) return false;
	return config.fnTypes.has(n.type);
}
