import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { extractSymbols } from "../parse/outline-ts.js";
import { getParser } from "../parse/parser.js";
import { detectLanguage } from "../types/lang.js";
import type { OutlineSymbol } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { emit, type Format } from "../util/output.js";

export async function outline(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			recursive: { type: "boolean", default: false },
		},
		allowPositionals: true,
	});

	const target = positionals[0];
	if (!target) {
		throw new Error("Usage: codemap outline <path> [--format=json|jsonl] [--recursive]");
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

	const symbols: OutlineSymbol[] = [];
	for (const file of files) {
		const lang = detectLanguage(file);
		if (!lang) continue;

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(lang);
			const tree = parser.parse(source);
			const rel = relativePath(cwd, file);
			symbols.push(...extractSymbols(tree, source, rel));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(`Warning: failed to parse ${file}: ${msg}\n`);
		}
	}

	emit(symbols, format);
}
