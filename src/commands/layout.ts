import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Graph, NodePosition, LayoutResult } from "../types/schema.js";
import { emit, type Format } from "../util/output.js";

export async function layout(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			algo: { type: "string", default: "force" },
			iterations: { type: "string", default: "300" },
		},
		allowPositionals: true,
	});

	const format = (values.format as Format) ?? "json";
	const algo = (values.algo as string) ?? "force";
	const iterations = Number.parseInt(values.iterations as string, 10) || 300;

	// Read graph from file arg or stdin
	let graphJson: string;
	const graphFile = positionals[0];
	if (graphFile) {
		graphJson = readFileSync(resolve(graphFile), "utf-8");
	} else {
		graphJson = readFileSync("/dev/stdin", "utf-8");
	}

	const graph: Graph = JSON.parse(graphJson);

	let positions: NodePosition[];
	switch (algo) {
		case "layered":
			positions = layeredLayout(graph);
			break;
		case "force":
		default:
			positions = forceLayout(graph, iterations);
			break;
	}

	const result: LayoutResult = { algo, positions };
	emit(result, format, formatLayoutText);
}

function forceLayout(graph: Graph, iterations: number): NodePosition[] {
	const nodes = graph.nodes;
	if (nodes.length === 0) return [];

	// Initialize positions deterministically using node index
	const pos = new Map<string, { x: number; y: number }>();
	for (let i = 0; i < nodes.length; i++) {
		const angle = (2 * Math.PI * i) / nodes.length;
		const radius = Math.sqrt(nodes.length) * 50;
		pos.set(nodes[i].id, {
			x: Math.cos(angle) * radius,
			y: Math.sin(angle) * radius,
		});
	}

	// Build adjacency for edge forces
	const adj = new Map<string, Set<string>>();
	for (const node of nodes) adj.set(node.id, new Set());
	for (const edge of graph.edges) {
		adj.get(edge.src_id)?.add(edge.dst_id);
		adj.get(edge.dst_id)?.add(edge.src_id);
	}

	const k = Math.sqrt((800 * 800) / Math.max(nodes.length, 1)); // ideal distance
	let temp = 800 / 10;

	for (let iter = 0; iter < iterations; iter++) {
		const disp = new Map<string, { dx: number; dy: number }>();
		for (const n of nodes) disp.set(n.id, { dx: 0, dy: 0 });

		// Repulsive forces between all pairs
		for (let i = 0; i < nodes.length; i++) {
			for (let j = i + 1; j < nodes.length; j++) {
				const pi = pos.get(nodes[i].id)!;
				const pj = pos.get(nodes[j].id)!;
				let dx = pi.x - pj.x;
				let dy = pi.y - pj.y;
				const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 0.01);
				const force = (k * k) / dist;
				dx = (dx / dist) * force;
				dy = (dy / dist) * force;
				disp.get(nodes[i].id)!.dx += dx;
				disp.get(nodes[i].id)!.dy += dy;
				disp.get(nodes[j].id)!.dx -= dx;
				disp.get(nodes[j].id)!.dy -= dy;
			}
		}

		// Attractive forces along edges
		for (const edge of graph.edges) {
			const pi = pos.get(edge.src_id);
			const pj = pos.get(edge.dst_id);
			if (!pi || !pj) continue;
			let dx = pi.x - pj.x;
			let dy = pi.y - pj.y;
			const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 0.01);
			const force = (dist * dist) / k;
			dx = (dx / dist) * force;
			dy = (dy / dist) * force;
			disp.get(edge.src_id)!.dx -= dx;
			disp.get(edge.src_id)!.dy -= dy;
			disp.get(edge.dst_id)!.dx += dx;
			disp.get(edge.dst_id)!.dy += dy;
		}

		// Apply displacements with cooling
		for (const n of nodes) {
			const d = disp.get(n.id)!;
			const dist = Math.max(Math.sqrt(d.dx * d.dx + d.dy * d.dy), 0.01);
			const p = pos.get(n.id)!;
			const capped = Math.min(dist, temp);
			p.x += (d.dx / dist) * capped;
			p.y += (d.dy / dist) * capped;
		}

		temp *= 1 - iter / iterations; // linear cooling
	}

	// Normalize to center at origin
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const p of pos.values()) {
		minX = Math.min(minX, p.x);
		minY = Math.min(minY, p.y);
		maxX = Math.max(maxX, p.x);
		maxY = Math.max(maxY, p.y);
	}
	const cx = (minX + maxX) / 2;
	const cy = (minY + maxY) / 2;

	return nodes.map((n) => {
		const p = pos.get(n.id)!;
		return { id: n.id, x: Math.round((p.x - cx) * 100) / 100, y: Math.round((p.y - cy) * 100) / 100 };
	});
}

function layeredLayout(graph: Graph): NodePosition[] {
	const nodes = graph.nodes;
	if (nodes.length === 0) return [];

	// Build in-degree for topological layering
	const inDeg = new Map<string, number>();
	const children = new Map<string, string[]>();
	const nodeIds = new Set(nodes.map((n) => n.id));

	for (const n of nodes) {
		inDeg.set(n.id, 0);
		children.set(n.id, []);
	}

	for (const edge of graph.edges) {
		if (!nodeIds.has(edge.src_id) || !nodeIds.has(edge.dst_id)) continue;
		inDeg.set(edge.dst_id, (inDeg.get(edge.dst_id) ?? 0) + 1);
		children.get(edge.src_id)!.push(edge.dst_id);
	}

	// BFS layering (Kahn's algorithm)
	const layers: string[][] = [];
	const assigned = new Set<string>();
	let queue = nodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id);

	while (queue.length > 0) {
		layers.push(queue);
		for (const id of queue) assigned.add(id);
		const next: string[] = [];
		for (const id of queue) {
			for (const child of children.get(id) ?? []) {
				inDeg.set(child, (inDeg.get(child) ?? 0) - 1);
				if ((inDeg.get(child) ?? 0) <= 0 && !assigned.has(child)) {
					next.push(child);
					assigned.add(child);
				}
			}
		}
		queue = next;
	}

	// Assign any unassigned nodes (cycles) to last layer
	const unassigned = nodes.filter((n) => !assigned.has(n.id)).map((n) => n.id);
	if (unassigned.length > 0) {
		layers.push(unassigned);
	}

	const layerSpacing = 150;
	const nodeSpacing = 100;

	const positions: NodePosition[] = [];
	for (let li = 0; li < layers.length; li++) {
		const layer = layers[li];
		const width = (layer.length - 1) * nodeSpacing;
		for (let ni = 0; ni < layer.length; ni++) {
			positions.push({
				id: layer[ni],
				x: ni * nodeSpacing - width / 2,
				y: li * layerSpacing,
			});
		}
	}

	return positions;
}

function formatLayoutText(result: LayoutResult): string {
	const lines: string[] = [`layout (${result.algo})  ${result.positions.length} nodes`, ""];
	for (const p of result.positions) {
		lines.push(`${p.x.toFixed(1).padStart(8)}, ${p.y.toFixed(1).padStart(8)}  ${p.id}`);
	}
	return lines.join("\n").trimEnd();
}
