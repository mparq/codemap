import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname } from "node:path";

export interface BlameLine {
	sha: string;
	author: string;
	timestamp: number;
	line: number;
}

export function blame(filePath: string): BlameLine[] {
	const cwd = gitRoot(filePath);
	const raw = execFileSync("git", ["blame", "--porcelain", filePath], {
		cwd,
		encoding: "utf-8",
		maxBuffer: 50 * 1024 * 1024,
		stdio: ["pipe", "pipe", "pipe"],
	});
	return parseBlamePorcelain(raw);
}

function parseBlamePorcelain(raw: string): BlameLine[] {
	const lines = raw.split("\n");
	const results: BlameLine[] = [];
	let currentSha = "";
	let currentAuthor = "";
	let currentTimestamp = 0;
	let currentLine = 0;

	for (const line of lines) {
		// Header line: <sha> <orig_line> <final_line> [<num_lines>]
		const headerMatch = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/);
		if (headerMatch) {
			currentSha = headerMatch[1];
			currentLine = parseInt(headerMatch[2], 10);
			continue;
		}
		if (line.startsWith("author ")) {
			currentAuthor = line.slice(7);
		} else if (line.startsWith("author-time ")) {
			currentTimestamp = parseInt(line.slice(12), 10);
		} else if (line.startsWith("\t")) {
			// Content line — this marks the end of a blame entry
			results.push({
				sha: currentSha,
				author: currentAuthor,
				timestamp: currentTimestamp,
				line: currentLine,
			});
		}
	}
	return results;
}

export function gitRoot(path: string): string {
	const isDir = statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
	return execFileSync("git", ["rev-parse", "--show-toplevel"], {
		cwd: isDir ? path : dirname(path),
		encoding: "utf-8",
	}).trim();
}

/** Returns git root or null if not in a git repo. */
export function tryGitRoot(path: string): string | null {
	try {
		return gitRoot(path);
	} catch {
		return null;
	}
}

/** Resolve the base directory for relative paths: git root if available, otherwise the target directory. */
export function resolveCwd(path: string): string {
	const isDir = statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
	return tryGitRoot(path) ?? (isDir ? path : dirname(path));
}

export function gitShow(ref: string, filePath: string, cwd: string): string | null {
	try {
		return execFileSync("git", ["show", `${ref}:${filePath}`], {
			cwd,
			encoding: "utf-8",
			maxBuffer: 50 * 1024 * 1024,
			stdio: ["pipe", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
}

export function gitDiffFiles(ref1: string, ref2: string | null, cwd: string, path?: string): string[] {
	const args = ["diff", "--name-only", ref1];
	if (ref2) args.push(ref2);
	if (path) args.push("--", path);
	const out = execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
	const files = out.split("\n").filter((l) => l.length > 0);

	// When comparing against working tree, also include untracked files
	if (ref2 === null) {
		const untrackedArgs = ["ls-files", "--others", "--exclude-standard"];
		if (path) untrackedArgs.push("--", path);
		const untracked = execFileSync("git", untrackedArgs, { cwd, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
		for (const f of untracked.split("\n").filter((l) => l.length > 0)) {
			if (!files.includes(f)) files.push(f);
		}
	}

	return files;
}

export interface DiffHunk {
	old_start: number;
	old_lines: number;
	new_start: number;
	new_lines: number;
	content: string;
}

export function gitDiffHunks(ref1: string, ref2: string | null, filePath: string, cwd: string): DiffHunk[] {
	let raw: string;
	try {
		const args = ["diff", "-U0", ref1];
		if (ref2) args.push(ref2);
		args.push("--", filePath);
		raw = execFileSync("git", args, {
			cwd,
			encoding: "utf-8",
			maxBuffer: 50 * 1024 * 1024,
		});
	} catch {
		return [];
	}
	return parseDiffHunks(raw);
}

function parseDiffHunks(raw: string): DiffHunk[] {
	const hunks: DiffHunk[] = [];
	const lines = raw.split("\n");
	let current: DiffHunk | null = null;

	for (const line of lines) {
		const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
		if (hunkMatch) {
			if (current) hunks.push(current);
			current = {
				old_start: parseInt(hunkMatch[1], 10),
				old_lines: parseInt(hunkMatch[2] ?? "1", 10),
				new_start: parseInt(hunkMatch[3], 10),
				new_lines: parseInt(hunkMatch[4] ?? "1", 10),
				content: "",
			};
			continue;
		}
		if (current && (line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))) {
			current.content += line + "\n";
		}
	}
	if (current) hunks.push(current);
	return hunks;
}

export function logCommits(filePath: string, cwd: string, since?: string): string[] {
	const args = ["log", "--format=%H"];
	if (since) args.push(`--since=${since}`);
	args.push("--", filePath);
	const out = execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
	return out.split("\n").filter((l) => l.length > 0);
}
