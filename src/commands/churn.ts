import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pluginForFile } from "../lang/index.js";
import { getParser } from "../parse/parser.js";
import type { SymbolChurn } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { blame, resolveCwd } from "../util/git.js";
import { emit, type Format } from "../util/output.js";

export async function churn(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
		},
		allowPositionals: true,
	});

	const target = positionals[0];
	if (!target) {
		throw new Error("Usage: codemap churn <path> [--format=json|jsonl]");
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

	const results: SymbolChurn[] = [];

	for (const file of files) {
		const plugin = pluginForFile(file);
		if (!plugin) continue;

		const rel = relativePath(cwd, file);

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(plugin);
			const tree = parser.parse(source);
			const symbols = plugin.extractSymbols(tree, source, rel);

			if (symbols.length === 0) continue;

			// Get blame data for the file
			const blameData = blame(file);

			// Build a map: line number → blame info
			const lineBlame = new Map<number, { sha: string; author: string; timestamp: number }>();
			for (const b of blameData) {
				lineBlame.set(b.line, { sha: b.sha, author: b.author, timestamp: b.timestamp });
			}

			// For each symbol, collect blame data within its range
			for (const sym of symbols) {
				const startLine = sym.range.start.line + 1; // tree-sitter is 0-based, blame is 1-based
				const endLine = sym.range.end.line + 1;

				const commits = new Set<string>();
				const authors = new Set<string>();
				let minTimestamp = Infinity;
				let maxTimestamp = 0;

				for (let line = startLine; line <= endLine; line++) {
					const b = lineBlame.get(line);
					if (!b) continue;
					commits.add(b.sha);
					authors.add(b.author);
					if (b.timestamp < minTimestamp) minTimestamp = b.timestamp;
					if (b.timestamp > maxTimestamp) maxTimestamp = b.timestamp;
				}

				if (commits.size === 0) continue;

				results.push({
					id: sym.id,
					name: sym.name,
					file: rel,
					commits: commits.size,
					authors: [...authors],
					last_touched: new Date(maxTimestamp * 1000).toISOString(),
					first_touched: new Date(minTimestamp * 1000).toISOString(),
				});
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(`Warning: churn failed for ${file}: ${msg}\n`);
		}
	}

	// Sort by commit count descending (most-churned first)
	results.sort((a, b) => b.commits - a.commits);
	emit(results, format, formatChurnText);
}

function formatChurnText(results: SymbolChurn[]): string {
	const lines: string[] = [`${results.length} symbols by churn`, ""];
	for (const r of results) {
		const age = r.last_touched.slice(0, 10);
		lines.push(`${String(r.commits).padStart(4)} commits  ${age}  ${r.name}  ${r.file}  [${r.authors.join(", ")}]`);
	}
	return lines.join("\n").trimEnd();
}
