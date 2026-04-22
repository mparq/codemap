#!/usr/bin/env npx tsx
/**
 * Dev tool for iterating on tree-sitter queries.
 *
 * Usage:
 *   npx tsx scripts/ts-query.ts dump <file>                  # dump AST
 *   npx tsx scripts/ts-query.ts dump <file> --depth=4        # limit depth
 *   npx tsx scripts/ts-query.ts query <file> '<pattern>'     # run query, show matches
 *   npx tsx scripts/ts-query.ts query <file> '<pattern>' -v  # verbose: show full match text
 *
 * Examples:
 *   npx tsx scripts/ts-query.ts dump src/lang/typescript/outline.ts --depth=3
 *   npx tsx scripts/ts-query.ts query src/lang/typescript/outline.ts '(function_declaration name: (identifier) @name) @decl'
 *   npx tsx scripts/ts-query.ts query test/fixtures/sample.go '(method_declaration name: (field_identifier) @name)'
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Parser from "tree-sitter";
import { pluginForFile } from "../src/lang/index.js";
import { getParser } from "../src/parse/parser.js";

const [, , command, filePath, ...rest] = process.argv;

if (!command || !filePath || (command !== "dump" && command !== "query")) {
	console.log("Usage:");
	console.log("  npx tsx scripts/ts-query.ts dump <file> [--depth=N]");
	console.log("  npx tsx scripts/ts-query.ts query <file> '<pattern>' [-v]");
	process.exit(1);
}

const absPath = resolve(filePath);
const plugin = pluginForFile(absPath);
if (!plugin) {
	console.error(`No language plugin for: ${filePath}`);
	process.exit(1);
}

const source = readFileSync(absPath, "utf-8");
const parser = getParser(plugin);
const tree = parser.parse(source);

if (command === "dump") {
	const maxDepth = Number.parseInt(rest.find((a) => a.startsWith("--depth="))?.split("=")[1] ?? "999", 10);
	dumpNode(tree.rootNode, 0, maxDepth);
} else if (command === "query") {
	const pattern = rest.find((a) => !a.startsWith("-"));
	if (!pattern) {
		console.error("Missing query pattern argument");
		process.exit(1);
	}
	const verbose = rest.includes("-v");
	runQuery(tree.rootNode, plugin.grammar, pattern, verbose);
}

function dumpNode(node: Parser.SyntaxNode, depth: number, maxDepth: number): void {
	if (depth > maxDepth) return;

	const indent = "  ".repeat(depth);
	const fieldName = node.parent
		? (() => {
				for (let i = 0; i < (node.parent?.childCount ?? 0); i++) {
					if (node.parent!.child(i)?.id === node.id) {
						const fname = node.parent!.fieldNameForChild(i);
						return fname ? `${fname}: ` : "";
					}
				}
				return "";
			})()
		: "";

	const isLeaf = node.childCount === 0;
	const text = isLeaf ? ` ${JSON.stringify(node.text)}` : "";
	const named = node.isNamed ? "" : " (anonymous)";
	const range = `[${node.startPosition.row}:${node.startPosition.column}..${node.endPosition.row}:${node.endPosition.column}]`;

	console.log(`${indent}${fieldName}${node.type}${named}${text}  ${range}`);

	for (let i = 0; i < node.childCount; i++) {
		dumpNode(node.child(i)!, depth + 1, maxDepth);
	}
}

function runQuery(root: Parser.SyntaxNode, lang: unknown, pattern: string, verbose: boolean): void {
	let query: Parser.Query;
	try {
		query = new Parser.Query(lang as any, pattern);
	} catch (err) {
		console.error("Query parse error:", (err as Error).message);
		console.error("");
		console.error("Common issues:");
		console.error("  - Wrong node type name (use 'dump' to check actual types)");
		console.error("  - Wrong field name (use 'dump' to see field: annotations)");
		console.error("  - class/interface names use type_identifier, not identifier");
		console.error("  - Go methods use field_identifier for name");
		process.exit(1);
	}

	const matches = query.matches(root);
	console.log(`${matches.length} match(es)\n`);

	for (let i = 0; i < matches.length; i++) {
		const match = matches[i];
		console.log(`── match ${i + 1} ──`);
		for (const capture of match.captures) {
			const node = capture.node;
			const loc = `${node.startPosition.row + 1}:${node.startPosition.column}`;
			const text = verbose ? node.text : truncate(node.text, 80);
			console.log(`  @${capture.name}  ${node.type}  ${loc}  ${text}`);
		}
		console.log();
	}
}

function truncate(text: string, max: number): string {
	const oneline = text.replace(/\n/g, "\\n");
	if (oneline.length <= max) return oneline;
	return `${oneline.slice(0, max - 3)}...`;
}
