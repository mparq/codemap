import Parser from "tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

export interface CaptureMap {
	[name: string]: SyntaxNode | undefined;
}

// Cache compiled queries: key is "langPtr|querySource"
const queryCache = new Map<string, Parser.Query>();

function getQuery(lang: unknown, source: string): Parser.Query {
	// Use the lang object's identity as part of the key
	const key = `${(lang as any)?.name ?? "?"}|${source}`;
	let query = queryCache.get(key);
	if (!query) {
		query = new Parser.Query(lang as any, source);
		queryCache.set(key, query);
	}
	return query;
}

/**
 * Run a tree-sitter query and yield capture maps for each match.
 * Each match is an object mapping capture names to nodes.
 */
export function queryMatches(
	lang: unknown,
	source: string,
	node: SyntaxNode,
): CaptureMap[] {
	const query = getQuery(lang, source);
	const matches = query.matches(node);
	return matches.map((m) => {
		const map: CaptureMap = {};
		for (const c of m.captures) {
			map[c.name] = c.node;
		}
		return map;
	});
}

/**
 * Run a tree-sitter query and return all captured nodes for a given capture name.
 */
export function queryCaptures(
	lang: unknown,
	source: string,
	node: SyntaxNode,
	captureName: string,
): SyntaxNode[] {
	const query = getQuery(lang, source);
	const matches = query.matches(node);
	const results: SyntaxNode[] = [];
	for (const m of matches) {
		for (const c of m.captures) {
			if (c.name === captureName) results.push(c.node);
		}
	}
	return results;
}
