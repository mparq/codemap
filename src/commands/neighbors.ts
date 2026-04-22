import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Graph, Neighborhood, OutlineSymbol } from "../types/schema.js";
import { emit, type Format } from "../util/output.js";

export async function neighbors(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			depth: { type: "string", default: "1" },
			root: { type: "string" },
			graph: { type: "string" },
			kind: { type: "string", default: "import" },
			name: { type: "string" },
			file: { type: "string" },
		},
		allowPositionals: true,
	});

	const symbolIdOrName = positionals[0] ?? values.name;
	if (!symbolIdOrName) {
		throw new Error("Usage: codemap neighbors <symbol_id|name> --depth=N [--root=<dir>|--graph=<file>] [--name=<name>]");
	}

	const depth = parseInt(values.depth as string, 10);
	if (Number.isNaN(depth) || depth < 1) {
		throw new Error("--depth must be a positive integer");
	}

	const format = (values.format as Format) ?? "json";

	// Load graph from --graph file or stdin
	let graphData: Graph;

	if (values.graph) {
		const raw = readFileSync(resolve(values.graph as string), "utf-8");
		graphData = JSON.parse(raw) as Graph;
	} else if (values.root) {
		// Build graph on the fly — capture output
		graphData = await buildGraphInMemory(values.root as string, values.kind as string);
	} else if (!process.stdin.isTTY) {
		// Read from stdin
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) {
			chunks.push(chunk as Buffer);
		}
		graphData = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Graph;
	} else {
		throw new Error("Provide graph data via --graph=<file>, --root=<dir>, or stdin");
	}

	// Resolve name to ID if needed
	const symbolId = resolveSymbolId(symbolIdOrName as string, graphData, values.name !== undefined, values.file as string | undefined);

	// Build adjacency lists (bidirectional)
	const outgoing = new Map<string, Set<string>>();
	const incoming = new Map<string, Set<string>>();

	for (const edge of graphData.edges) {
		if (!outgoing.has(edge.src_id)) outgoing.set(edge.src_id, new Set());
		outgoing.get(edge.src_id)!.add(edge.dst_id);

		if (!incoming.has(edge.dst_id)) incoming.set(edge.dst_id, new Set());
		incoming.get(edge.dst_id)!.add(edge.src_id);
	}

	// BFS
	const visited = new Set<string>();
	let frontier = [symbolId];
	visited.add(symbolId);

	for (let d = 0; d < depth; d++) {
		const nextFrontier: string[] = [];
		for (const id of frontier) {
			for (const neighbor of outgoing.get(id) ?? []) {
				if (!visited.has(neighbor)) {
					visited.add(neighbor);
					nextFrontier.push(neighbor);
				}
			}
			for (const neighbor of incoming.get(id) ?? []) {
				if (!visited.has(neighbor)) {
					visited.add(neighbor);
					nextFrontier.push(neighbor);
				}
			}
		}
		frontier = nextFrontier;
	}

	// Filter nodes and edges
	const nodeIndex = new Map<string, OutlineSymbol>();
	for (const node of graphData.nodes) {
		nodeIndex.set(node.id, node);
	}

	const filteredNodes = [...visited].map((id) => nodeIndex.get(id)).filter((n): n is OutlineSymbol => n !== undefined);

	const filteredEdges = graphData.edges.filter((e) => visited.has(e.src_id) && visited.has(e.dst_id));

	const result: Neighborhood = {
		center: symbolId,
		nodes: filteredNodes,
		edges: filteredEdges,
		depth,
	};

	emit(result, format, formatNeighborsText);
}

function resolveSymbolId(input: string, graph: Graph, isNameFlag: boolean, fileFilter?: string): string {
	const matchesFile = (n: OutlineSymbol) => !fileFilter || n.file.includes(fileFilter);

	// If it looks like a hex hash ID and matches a node, use it directly
	if (!isNameFlag && /^[0-9a-f]+$/.test(input)) {
		const exact = graph.nodes.find((n) => n.id === input);
		if (exact) return input;
	}

	// Search by name (case-insensitive exact match)
	const lower = input.toLowerCase();
	const matches = graph.nodes.filter(
		(n) => n.kind !== "module" && n.name.toLowerCase() === lower && matchesFile(n),
	);

	if (matches.length === 1) return matches[0].id;

	if (matches.length === 0) {
		// Try substring match
		const fuzzy = graph.nodes.filter(
			(n) => n.kind !== "module" && n.name.toLowerCase().includes(lower) && matchesFile(n),
		);
		if (fuzzy.length === 1) return fuzzy[0].id;
		if (fuzzy.length > 1) {
			const names = fuzzy.slice(0, 10).map((n) => `  ${n.name}  ${n.file}`);
			throw new Error(`Multiple symbols match '${input}':\n${names.join("\n")}`);
		}
		throw new Error(`No symbol found matching '${input}'`);
	}

	if (matches.length > 1) {
		const names = matches.slice(0, 10).map((n) => `  ${n.name}  ${n.file}`);
		throw new Error(`Multiple symbols named '${input}':\n${names.join("\n")}\nUse --file=<path> to disambiguate`);
	}

	return input;
}

function formatNeighborsText(n: Neighborhood): string {
	const lines: string[] = [`neighborhood of ${n.center}  depth=${n.depth}  ${n.nodes.length} nodes, ${n.edges.length} edges`, ""];
	const nodeMap = new Map(n.nodes.map((nd) => [nd.id, nd]));

	for (const nd of n.nodes) {
		const marker = nd.id === n.center ? "* " : "  ";
		lines.push(`${marker}${nd.kind.padEnd(10)} ${nd.name}  ${nd.file}:${nd.range.start.line}`);
	}

	if (n.edges.length > 0) {
		lines.push("", "edges:");
		for (const e of n.edges) {
			const src = nodeMap.get(e.src_id);
			const dst = nodeMap.get(e.dst_id);
			if (src && dst) lines.push(`  ${src.name} -> ${dst.name}  (${e.kind})`);
		}
	}

	return lines.join("\n").trimEnd();
}

async function buildGraphInMemory(root: string, kind: string): Promise<Graph> {
	// Capture stdout by temporarily replacing process.stdout.write
	let captured = "";
	const origWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: any) => {
		captured += typeof chunk === "string" ? chunk : chunk.toString();
		return true;
	}) as any;

	try {
		const { graph: graphCmd } = await import("./graph.js");
		await graphCmd([root, `--kind=${kind}`]);
	} finally {
		process.stdout.write = origWrite;
	}

	return JSON.parse(captured) as Graph;
}
