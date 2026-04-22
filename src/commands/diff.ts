import { readFileSync } from "node:fs";
import { resolve, relative, extname } from "node:path";
import { parseArgs } from "node:util";
import { pluginForFile } from "../lang/index.js";
import { getParser } from "../parse/parser.js";
import type { OutlineSymbol, SymbolChange, SymbolDiff } from "../types/schema.js";
import { gitShow, gitDiffFiles, gitDiffHunks, gitRoot } from "../util/git.js";
import { emit, type Format } from "../util/output.js";

export async function diff(args: string[]): Promise<void> {
	// Split on -- before parseArgs so we can distinguish refs from paths
	const dashIdx = args.indexOf("--");
	const mainArgs = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
	const pathArgs = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];

	const { values, positionals } = parseArgs({
		args: mainArgs,
		options: {
			format: { type: "string", default: "json" },
			root: { type: "string" },
		},
		allowPositionals: true,
	});

	const parsed = parseRefSpec(positionals, pathArgs);
	const ref1 = parsed.ref1;
	const ref2 = parsed.ref2;
	const pathArg = parsed.pathArg;
	const scopePath = pathArg ? resolve(pathArg) : undefined;
	const rootFlag = values.root ? resolve(values.root as string) : undefined;
	const format = (values.format as Format) ?? "json";

	const cwd = rootFlag ? gitRoot(rootFlag) : scopePath ? gitRoot(scopePath) : process.cwd();
	const relScope = scopePath ? relative(cwd, scopePath) : undefined;

	const changedFiles = gitDiffFiles(ref1, ref2, cwd, relScope);
	const changes: SymbolChange[] = [];

	for (const file of changedFiles) {
		const ext = extname(file);
		// Create a dummy absolute path to check plugin support
		const absPath = resolve(cwd, file);
		const plugin = pluginForFile(absPath);
		if (!plugin) continue;

		const beforeSrc = gitShow(ref1, file, cwd);
		let afterSrc: string | null;
		if (ref2 === null) {
			try {
				afterSrc = readFileSync(resolve(cwd, file), "utf-8");
			} catch {
				afterSrc = null;
			}
		} else {
			afterSrc = gitShow(ref2, file, cwd);
		}
		const parser = getParser(plugin);

		const beforeSymbols: OutlineSymbol[] = [];
		const afterSymbols: OutlineSymbol[] = [];

		if (beforeSrc !== null) {
			const tree = parser.parse(beforeSrc);
			beforeSymbols.push(...plugin.extractSymbols(tree, beforeSrc, file));
		}

		if (afterSrc !== null) {
			const tree = parser.parse(afterSrc);
			afterSymbols.push(...plugin.extractSymbols(tree, afterSrc, file));
		}

		const beforeMap = new Map(beforeSymbols.map((s) => [s.id, s]));
		const afterMap = new Map(afterSymbols.map((s) => [s.id, s]));
		const hunks = gitDiffHunks(ref1, ref2, file, cwd);

		// Removed symbols
		for (const sym of beforeSymbols) {
			if (!afterMap.has(sym.id)) {
				changes.push({
					id: sym.id,
					name: sym.name,
					file,
					change: "removed",
					before: sym,
					hunks: hunksOverlapping(hunks, sym.range.start.line, sym.range.end.line, "old"),
				});
			}
		}

		// Added symbols
		for (const sym of afterSymbols) {
			if (!beforeMap.has(sym.id)) {
				changes.push({
					id: sym.id,
					name: sym.name,
					file,
					change: "added",
					after: sym,
					hunks: hunksOverlapping(hunks, sym.range.start.line, sym.range.end.line, "new"),
				});
			}
		}

		// Changed symbols (present in both)
		for (const after of afterSymbols) {
			const before = beforeMap.get(after.id);
			if (!before) continue;

			const sigChanged = before.signature !== after.signature;
			const bodyChanged =
				!sigChanged &&
				(before.range.end.line - before.range.start.line !==
					after.range.end.line - after.range.start.line ||
					bodyContent(beforeSrc!, before) !== bodyContent(afterSrc!, after));

			if (sigChanged) {
				changes.push({
					id: after.id,
					name: after.name,
					file,
					change: "signature_changed",
					before,
					after,
					hunks: hunksOverlapping(hunks, after.range.start.line, after.range.end.line, "new"),
				});
			} else if (bodyChanged) {
				changes.push({
					id: after.id,
					name: after.name,
					file,
					change: "body_changed",
					before,
					after,
					hunks: hunksOverlapping(hunks, after.range.start.line, after.range.end.line, "new"),
				});
			}
		}
	}

	// Rename detection: match removed+added pairs in the same file by kind + body similarity
	detectRenames(changes);

	const result: SymbolDiff = { ref1, ref2, changes };
	emit(result, format, formatDiffText);
}

function detectRenames(changes: SymbolChange[]): void {
	const removed = changes.filter((c) => c.change === "removed");
	const added = changes.filter((c) => c.change === "added");

	const matchedRemoved = new Set<number>();
	const matchedAdded = new Set<number>();

	for (let ri = 0; ri < removed.length; ri++) {
		const rem = removed[ri];
		let bestIdx = -1;
		let bestScore = 0;

		for (let ai = 0; ai < added.length; ai++) {
			if (matchedAdded.has(ai)) continue;
			const add = added[ai];

			// Must be same file and same kind
			if (rem.file !== add.file) continue;
			const remKind = rem.before?.kind;
			const addKind = add.after?.kind;
			if (remKind !== addKind) continue;

			// Compare signatures (stripped of name) and body similarity
			const remSig = rem.before?.signature?.replace(rem.name, "") ?? "";
			const addSig = add.after?.signature?.replace(add.name, "") ?? "";
			const sigMatch = remSig === addSig && remSig.length > 0 ? 0.5 : 0;

			// Body line count similarity
			const remLines = (rem.before?.range.end.line ?? 0) - (rem.before?.range.start.line ?? 0);
			const addLines = (add.after?.range.end.line ?? 0) - (add.after?.range.start.line ?? 0);
			const maxLines = Math.max(remLines, addLines, 1);
			const lineSim = 1 - Math.abs(remLines - addLines) / maxLines;
			const bodyScore = lineSim * 0.5;

			const score = sigMatch + bodyScore;
			if (score > bestScore) {
				bestScore = score;
				bestIdx = ai;
			}
		}

		// Threshold: need at least some similarity
		if (bestIdx >= 0 && bestScore >= 0.5) {
			matchedRemoved.add(ri);
			matchedAdded.add(bestIdx);

			const add = added[bestIdx];
			// Mutate both entries: convert removed→renamed, remove the added entry
			const idx = changes.indexOf(rem);
			changes[idx] = {
				id: add.id,
				name: add.name,
				file: rem.file,
				change: "renamed",
				before: rem.before,
				after: add.after,
				hunks: [...(rem.hunks ?? []), ...(add.hunks ?? [])],
			};

			// Remove the added entry
			const addIdx = changes.indexOf(add);
			changes.splice(addIdx, 1);
		}
	}
}

const CHANGE_SIGIL: Record<string, string> = {
	added: "+",
	removed: "-",
	renamed: "→",
	signature_changed: "~",
	body_changed: "Δ",
};

function formatDiffText(result: SymbolDiff): string {
	const ref2Label = result.ref2 ?? "working tree";

	// Count children per parent so we can collapse them
	const childCount = new Map<string, number>();
	const childIds = new Set<string>();
	for (const c of result.changes) {
		const parentId = (c.after ?? c.before)?.parent_id;
		if (parentId) {
			childCount.set(parentId, (childCount.get(parentId) ?? 0) + 1);
			childIds.add(c.id);
		}
	}

	const topLevel = result.changes.filter((c) => !childIds.has(c.id));
	const lines: string[] = [`diff ${result.ref1}..${ref2Label}  ${topLevel.length} symbols changed`, ""];

	// Group by file
	const byFile = new Map<string, SymbolChange[]>();
	for (const c of topLevel) {
		if (!byFile.has(c.file)) byFile.set(c.file, []);
		byFile.get(c.file)!.push(c);
	}

	for (const [file, changes] of byFile) {
		lines.push(file);
		for (const c of changes) {
			const sigil = CHANGE_SIGIL[c.change] ?? "?";
			const kind = (c.after ?? c.before)?.kind ?? "";
			const sig = c.after?.signature ?? c.before?.signature;
			const sigStr = sig ? `  ${sig}` : "";
			const nameStr = c.change === "renamed" && c.before ? `${c.before.name} → ${c.name}` : c.name;
			const children = childCount.get(c.id);
			const childStr = children ? `  (${children} members)` : "";
			lines.push(`  ${sigil} ${nameStr} (${kind})${sigStr}${childStr}`);
		}
		lines.push("");
	}

	return lines.join("\n").trimEnd();
}

/**
 * Parse git-style ref specs:
 *   codemap diff                          → HEAD~1..HEAD
 *   codemap diff HEAD~3                   → HEAD~3..HEAD
 *   codemap diff HEAD~3..HEAD             → HEAD~3..HEAD
 *   codemap diff HEAD~3 HEAD              → HEAD~3..HEAD
 *   codemap diff HEAD~3..HEAD -- src/     → HEAD~3..HEAD, path=src/
 *   codemap diff HEAD~3 HEAD -- src/      → HEAD~3..HEAD, path=src/
 *
 * pathArgs comes from splitting on -- before parseArgs.
 * ref2=null means "working tree" (uncommitted changes).
 */
export function parseRefSpec(positionals: string[], pathArgs: string[] = []): { ref1: string; ref2: string | null; pathArg?: string } {
	// No args: uncommitted changes vs HEAD
	if (positionals.length === 0) {
		return { ref1: "HEAD", ref2: null, pathArg: pathArgs[0] };
	}

	// Check if first arg contains ..
	if (positionals[0].includes("..")) {
		const [r1, r2] = positionals[0].split("..");
		const pathArg = pathArgs[0] ?? positionals[1];
		return { ref1: r1 || "HEAD", ref2: r2 || "HEAD", pathArg };
	}

	// Two separate refs
	if (positionals.length >= 2) {
		const pathArg = pathArgs[0] ?? positionals[2];
		return { ref1: positionals[0], ref2: positionals[1], pathArg };
	}

	// Single ref — treat as ref..HEAD
	return { ref1: positionals[0], ref2: "HEAD", pathArg: pathArgs[0] };
}

function bodyContent(source: string, sym: OutlineSymbol): string {
	const lines = source.split("\n");
	return lines.slice(sym.range.start.line, sym.range.end.line + 1).join("\n");
}

interface Hunk {
	old_start: number;
	old_lines: number;
	new_start: number;
	new_lines: number;
	content: string;
}

function hunksOverlapping(
	hunks: Hunk[],
	startLine: number,
	endLine: number,
	side: "old" | "new",
): Hunk[] {
	return hunks.filter((h) => {
		const hStart = side === "old" ? h.old_start : h.new_start;
		const hLines = side === "old" ? h.old_lines : h.new_lines;
		const hEnd = hStart + Math.max(hLines - 1, 0);
		return hEnd >= startLine && hStart <= endLine;
	});
}
