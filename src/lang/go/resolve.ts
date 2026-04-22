import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Resolve a Go import path to an absolute file path.
 *
 * Go imports reference packages (directories), not individual files.
 * We resolve project-local imports by stripping the go.mod module prefix
 * and mapping to a directory under rootDir, then picking the first non-test
 * .go file as a representative.
 *
 * Standard library and external module paths return null.
 */
export function resolveModuleSpecifier(specifier: string, fromFile: string, rootDir: string): string | null {
	// Relative imports (uncommon in Go but possible with replace directives)
	if (specifier.startsWith("./") || specifier.startsWith("../")) {
		const dir = resolve(dirname(fromFile), specifier);
		return findGoFileInDir(dir);
	}

	// Try to match against go.mod module path
	const goModModule = readGoModModule(rootDir);
	if (goModModule && specifier.startsWith(goModModule + "/")) {
		const relPath = specifier.slice(goModModule.length + 1);
		const resolved = join(rootDir, relPath);
		return findGoFileInDir(resolved);
	}

	// Also try direct subdirectory match (for projects without go.mod or unusual layouts)
	const candidate = join(rootDir, specifier);
	if (existsSync(candidate)) return findGoFileInDir(candidate);

	return null;
}

/**
 * Find the first non-test .go file in a directory to use as the "module node" file.
 * Returns null if no .go files exist or directory doesn't exist.
 */
function findGoFileInDir(dir: string): string | null {
	try {
		const entries = readdirSync(dir);
		const goFile = entries.find((e) => e.endsWith(".go") && !e.endsWith("_test.go"));
		return goFile ? join(dir, goFile) : null;
	} catch {
		return null;
	}
}

/** Cached go.mod module path per rootDir */
const goModCache = new Map<string, string | null>();

/**
 * Read the module path from go.mod if it exists.
 */
function readGoModModule(rootDir: string): string | null {
	const cached = goModCache.get(rootDir);
	if (cached !== undefined) return cached;

	try {
		const goMod = readFileSync(join(rootDir, "go.mod"), "utf-8");
		const match = goMod.match(/^module\s+(\S+)/m);
		const result = match ? match[1] : null;
		goModCache.set(rootDir, result);
		return result;
	} catch {
		goModCache.set(rootDir, null);
		return null;
	}
}
