import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pluginForFile } from "../lang/index.js";
import { getParser } from "../parse/parser.js";
import type { OutlineSymbol } from "../types/schema.js";
import { isDirectory, listFiles, relativePath } from "../util/fs.js";
import { resolveCwd } from "../util/git.js";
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
	const cwd = resolveCwd(path);

	let files: string[];
	if (isDirectory(path)) {
		files = listFiles(path);
	} else {
		files = [path];
	}

	const symbols: OutlineSymbol[] = [];
	for (const file of files) {
		const plugin = pluginForFile(file);
		if (!plugin) continue;

		try {
			const source = readFileSync(file, "utf-8");
			const parser = getParser(plugin);
			const tree = parser.parse(source);
			const rel = relativePath(cwd, file);
			symbols.push(...plugin.extractSymbols(tree, source, rel));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(`Warning: failed to parse ${file}: ${msg}\n`);
		}
	}

	emit(symbols, format, formatOutlineText);
}

function formatOutlineText(symbols: OutlineSymbol[]): string {
	const lines: string[] = [];
	const byFile = new Map<string, OutlineSymbol[]>();
	for (const s of symbols) {
		if (!byFile.has(s.file)) byFile.set(s.file, []);
		byFile.get(s.file)!.push(s);
	}

	for (const [file, syms] of byFile) {
		lines.push(file);
		for (const s of syms) {
			const exported = s.exported ? "+" : " ";
			const sig = s.signature ? `  ${s.signature}` : "";
			const indent = s.parent_id ? "    " : "  ";
			lines.push(`${indent}${exported}${s.kind.padEnd(10)} ${s.name}${sig}  :${s.range.start.line}`);
		}
		lines.push("");
	}

	return lines.join("\n").trimEnd();
}
