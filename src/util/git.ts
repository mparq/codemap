import { execFileSync } from "node:child_process";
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
	});
	return parseBlamePorcelain(raw);
}

function gitRoot(filePath: string): string {
	return execFileSync("git", ["rev-parse", "--show-toplevel"], {
		cwd: dirname(filePath),
		encoding: "utf-8",
	}).trim();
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

export function logCommits(filePath: string, cwd: string, since?: string): string[] {
	const args = ["log", "--format=%H"];
	if (since) args.push(`--since=${since}`);
	args.push("--", filePath);
	const out = execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
	return out.split("\n").filter((l) => l.length > 0);
}
