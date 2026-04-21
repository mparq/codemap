import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { supportedExtensions } from "../lang/index.js";

export function listFiles(root: string): string[] {
	if (isGitRepo(root)) {
		return gitFiles(root);
	}
	return walkDir(root);
}

function isGitRepo(dir: string): boolean {
	try {
		execFileSync("git", ["rev-parse", "--git-dir"], { cwd: dir, stdio: "pipe" });
		return true;
	} catch {
		return false;
	}
}

function gitFiles(root: string): string[] {
	const exts = supportedExtensions();
	const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
		cwd: root,
		encoding: "utf-8",
		maxBuffer: 50 * 1024 * 1024,
	});
	return out
		.split("\n")
		.filter((f) => f.length > 0 && exts.some((ext) => f.endsWith(ext)))
		.map((f) => join(root, f));
}

function walkDir(root: string): string[] {
	const exts = supportedExtensions();
	const results: string[] = [];
	const entries = readdirSync(root, { recursive: true, withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const full = join(entry.parentPath ?? entry.path, entry.name);
		if (exts.some((ext) => full.endsWith(ext))) {
			results.push(full);
		}
	}
	return results;
}

export function relativePath(from: string, to: string): string {
	return relative(from, to);
}

export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
