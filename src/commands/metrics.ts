import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { extractSymbols } from "../parse/outline-ts.js";
import type { SyntaxNode } from "../parse/parser.js";
import { getParser } from "../parse/parser.js";
import { detectLanguage } from "../types/lang.js";
import type { SymbolMetrics } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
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
	const cwd = process.cwd();

	let files: string[];
	if (isDirectory(path)) {
		files = listFiles(path);
	} else {
		files = [path];
	}

	const results: SymbolMetrics[] = [];

	for (const file of files) {
		const lang = detectLanguage(file);
		if (!lang) continue;

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(lang);
			const tree = parser.parse(source);
			const rel = relativePath(cwd, file);
			const symbols = extractSymbols(tree, source, rel);
			const lines = source.split("\n");

			for (const sym of symbols) {
				// Find the AST node for this symbol's range
				const startLine = sym.range.start.line;
				const endLine = sym.range.end.line;

				// Count lines
				const { sloc, blank, comment } = countLines(lines, startLine, endLine, tree.rootNode);
				const loc = endLine - startLine + 1;

				// Get AST subtree for complexity analysis
				const node = tree.rootNode.descendantForPosition(
					{ row: startLine, column: sym.range.start.column },
					{ row: endLine, column: sym.range.end.column },
				);

				const cyclomatic = node ? computeCyclomaticComplexity(node) : 1;
				const maxDepth = node ? computeMaxNestingDepth(node) : 0;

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

	// Sort by cyclomatic complexity descending
	results.sort((a, b) => b.cyclomatic - a.cyclomatic);
	emit(results, format);
}

function countLines(
	lines: string[],
	startLine: number,
	endLine: number,
	root: SyntaxNode,
): { sloc: number; blank: number; comment: number } {
	let blank = 0;
	let comment = 0;
	let sloc = 0;

	// Build a set of lines that are entirely within comment nodes
	const commentLines = new Set<number>();
	collectCommentLines(root, startLine, endLine, commentLines);

	for (let i = startLine; i <= endLine && i < lines.length; i++) {
		const line = lines[i];
		if (line.trim().length === 0) {
			blank++;
		} else if (commentLines.has(i)) {
			comment++;
		} else {
			sloc++;
		}
	}

	return { sloc, blank, comment };
}

function collectCommentLines(node: SyntaxNode, startLine: number, endLine: number, out: Set<number>): void {
	if (node.type === "comment") {
		for (let line = node.startPosition.row; line <= node.endPosition.row; line++) {
			if (line >= startLine && line <= endLine) {
				out.add(line);
			}
		}
		return;
	}
	for (let i = 0; i < node.childCount; i++) {
		const child = node.child(i)!;
		if (child.endPosition.row < startLine || child.startPosition.row > endLine) continue;
		collectCommentLines(child, startLine, endLine, out);
	}
}

const BRANCHING_TYPES = new Set([
	"if_statement",
	"for_statement",
	"for_in_statement",
	"while_statement",
	"do_statement",
	"catch_clause",
	"ternary_expression",
]);

const CASE_TYPES = new Set(["switch_case"]);

function computeCyclomaticComplexity(node: SyntaxNode): number {
	let complexity = 1; // Base complexity

	function walk(n: SyntaxNode): void {
		if (BRANCHING_TYPES.has(n.type)) {
			complexity++;
		}
		if (CASE_TYPES.has(n.type)) {
			// Count non-default cases
			const isDefault = n.namedChildren.length === 0 || n.text.trimStart().startsWith("default");
			if (!isDefault) complexity++;
		}
		if (n.type === "binary_expression") {
			const op = n.child(1)?.text;
			if (op === "&&" || op === "||" || op === "??") {
				complexity++;
			}
		}

		// Don't recurse into nested functions — they get their own metrics
		if (isNestedFunction(n, node)) return;

		for (let i = 0; i < n.childCount; i++) {
			walk(n.child(i)!);
		}
	}

	walk(node);
	return complexity;
}

function computeMaxNestingDepth(node: SyntaxNode): number {
	let maxDepth = 0;

	function walk(n: SyntaxNode, depth: number): void {
		const isBlock = NESTING_TYPES.has(n.type);
		const newDepth = isBlock ? depth + 1 : depth;
		if (newDepth > maxDepth) maxDepth = newDepth;

		// Don't recurse into nested functions
		if (isNestedFunction(n, node)) return;

		for (let i = 0; i < n.childCount; i++) {
			walk(n.child(i)!, newDepth);
		}
	}

	walk(node, 0);
	return maxDepth;
}

const NESTING_TYPES = new Set([
	"if_statement",
	"for_statement",
	"for_in_statement",
	"while_statement",
	"do_statement",
	"switch_statement",
	"try_statement",
]);

function isNestedFunction(n: SyntaxNode, root: SyntaxNode): boolean {
	if (n === root) return false;
	return (
		n.type === "function_declaration" ||
		n.type === "arrow_function" ||
		n.type === "function_expression" ||
		n.type === "method_definition" ||
		n.type === "generator_function_declaration"
	);
}
