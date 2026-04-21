import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

export function resolveModuleSpecifier(specifier: string, fromFile: string, _rootDir: string): string | null {
	// Only resolve relative imports
	if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
		return null; // bare specifier (node_modules) — skip
	}

	const dir = dirname(fromFile);
	const base = resolve(dir, specifier);

	// Direct match
	if (existsSync(base) && !isDir(base)) return base;

	// Strip .js/.mjs/.cjs and try .ts equivalents (ESM convention)
	const stripped = stripJsExt(base);
	if (stripped !== base) {
		for (const ext of TS_EXTENSIONS) {
			const candidate = stripped + ext;
			if (existsSync(candidate)) return candidate;
		}
	}

	// Try adding TS extensions
	for (const ext of TS_EXTENSIONS) {
		const candidate = base + ext;
		if (existsSync(candidate)) return candidate;
	}

	// Try index files
	for (const ext of TS_EXTENSIONS) {
		const candidate = join(base, `index${ext}`);
		if (existsSync(candidate)) return candidate;
	}

	return null;
}

function stripJsExt(path: string): string {
	if (path.endsWith(".js")) return path.slice(0, -3);
	if (path.endsWith(".mjs")) return path.slice(0, -4);
	if (path.endsWith(".cjs")) return path.slice(0, -4);
	return path;
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
