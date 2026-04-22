import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Graph, ImpactResult, SymbolChange, SymbolDiff, SymbolImpact } from "../types/schema.js";
import { emit, type Format } from "../util/output.js";
import { buildGraph } from "./graph-builder.js";

export async function impact(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			root: { type: "string" },
		},
		allowPositionals: true,
	});

	const format = (values.format as Format) ?? "json";

	// Read diff from file arg or stdin
	let diffJson: string;
	const diffFile = positionals[0];
	if (diffFile) {
		diffJson = readFileSync(resolve(diffFile), "utf-8");
	} else {
		diffJson = readFileSync("/dev/stdin", "utf-8");
	}

	const diffResult: SymbolDiff = JSON.parse(diffJson);

	// Build graph of current state
	const root = values.root ? resolve(values.root as string) : process.cwd();
	const graph = buildGraph({ root, kinds: ["call", "import", "reference"] });

	const impacts = analyzeImpact(diffResult, graph);
	const result: ImpactResult = {
		ref1: diffResult.ref1,
		ref2: diffResult.ref2,
		impacts,
	};

	emit(result, format, formatImpactText);
}

function formatImpactText(result: ImpactResult): string {
	const sorted = [...result.impacts].sort((a, b) => b.significance - a.significance);
	const ref2Label = result.ref2 ?? "working tree";
	const lines: string[] = [`impact ${result.ref1}..${ref2Label}  ${sorted.length} symbols`, ""];

	for (const imp of sorted) {
		const score = imp.significance.toFixed(2);
		const flags = imp.flags.length > 0 ? `  [${imp.flags.join(", ")}]` : "";
		lines.push(`${score}  ${imp.change.padEnd(18)} ${imp.name}  ${imp.file}${flags}`);

		// Show caller status for changes where callers matter
		if (imp.change === "signature_changed" || imp.change === "renamed" || imp.change === "removed") {
			const staleCalls = imp.callers.filter((c) => !c.updated);
			if (staleCalls.length > 0) {
				lines.push(`       ${staleCalls.length}/${imp.callers.length} caller(s) not updated: ${staleCalls.map((c) => `${c.name} (${c.file})`).join(", ")}`);
			} else if (imp.callers.length > 0) {
				lines.push(`       ${imp.callers.length} caller(s) — all updated`);
			} else {
				lines.push(`       no callers found`);
			}
		} else if (imp.change === "body_changed") {
			const staleCalls = imp.callers.filter((c) => !c.updated);
			if (staleCalls.length > 0) {
				lines.push(`       ${staleCalls.length} stale caller(s): ${staleCalls.map((c) => `${c.name} (${c.file})`).join(", ")}`);
			}
		}
	}

	return lines.join("\n").trimEnd();
}

function analyzeImpact(diff: SymbolDiff, graph: Graph): SymbolImpact[] {
	// Build caller/callee indexes from call edges
	const callerIndex = new Map<string, { id: string; name: string; file: string }[]>();
	const calleeIndex = new Map<string, { id: string; name: string; file: string }[]>();

	const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));

	// Deduplicate: multiple call sites from the same caller count as one relationship
	const callerSeen = new Set<string>();
	const calleeSeen = new Set<string>();

	for (const edge of graph.edges) {
		if (edge.kind !== "call") continue;

		const src = nodeMap.get(edge.src_id);
		const dst = nodeMap.get(edge.dst_id);
		if (!src || !dst) continue;

		const callerKey = `${edge.dst_id}:${edge.src_id}`;
		if (!callerSeen.has(callerKey)) {
			callerSeen.add(callerKey);
			if (!callerIndex.has(edge.dst_id)) callerIndex.set(edge.dst_id, []);
			callerIndex.get(edge.dst_id)!.push({ id: src.id, name: src.name, file: src.file });
		}

		const calleeKey = `${edge.src_id}:${edge.dst_id}`;
		if (!calleeSeen.has(calleeKey)) {
			calleeSeen.add(calleeKey);
			if (!calleeIndex.has(edge.src_id)) calleeIndex.set(edge.src_id, []);
			calleeIndex.get(edge.src_id)!.push({ id: dst.id, name: dst.name, file: dst.file });
		}
	}

	// Build set of symbols that have incoming reference edges
	const hasReferences = new Set<string>();
	for (const edge of graph.edges) {
		if (edge.kind === "reference") {
			hasReferences.add(edge.dst_id);
		}
	}

	const changedIds = new Set(diff.changes.map((c) => c.id));

	// Filter out child symbols (properties/members) — they roll up into their parent
	const topLevel = diff.changes.filter((c) => {
		const parentId = (c.after ?? c.before)?.parent_id;
		return !parentId;
	});

	return topLevel.map((change) => {
		const callers = (callerIndex.get(change.id) ?? []).map((c) => ({
			...c,
			updated: changedIds.has(c.id),
		}));

		const callees = (calleeIndex.get(change.id) ?? []).map((c) => ({
			...c,
			updated: changedIds.has(c.id),
		}));

		const flags = computeFlags(change, callers, callees, graph, changedIds, hasReferences);
		const significance = computeSignificance(change, callers, flags);

		// Carry forward the range from the "after" symbol (or "before" for deletions)
		const sym = change.after ?? change.before;
		const range = sym?.range;

		return {
			id: change.id,
			name: change.name,
			file: change.file,
			change: change.change,
			significance,
			flags,
			callers,
			callees,
			...(range ? { range } : {}),
		};
	});
}

function computeFlags(
	change: SymbolChange,
	callers: { id: string; updated: boolean }[],
	callees: { id: string; updated: boolean }[],
	graph: Graph,
	changedIds: Set<string>,
	hasReferences: Set<string>,
): string[] {
	const flags: string[] = [];

	// Signature changed or renamed but some callers weren't updated
	if (change.change === "signature_changed" || change.change === "renamed") {
		const staleCallers = callers.filter((c) => !c.updated);
		if (staleCallers.length > 0) {
			flags.push("unchanged_caller_of_changed_signature");
		}
	}

	// Removed symbol with live references (callers that still exist and weren't removed)
	if (change.change === "removed") {
		const liveCallers = callers.filter((c) => !changedIds.has(c.id));
		if (liveCallers.length > 0) {
			flags.push("deleted_symbol_with_live_refs");
		}
	}

	// Added symbol with no callers, no references, not exported, and not in a test — orphan
	if (change.change === "added") {
		const sym = change.after;
		const hasCallers = callers.length > 0;
		const hasRefs = hasReferences.has(change.id);
		const isTest = change.file.includes("test") || change.file.includes("spec");
		const isExported = sym?.exported ?? false;
		if (!hasCallers && !hasRefs && !isTest && !isExported) {
			flags.push("orphan_addition");
		}
	}

	// Body changed on a public function — check if any test file references it
	if (change.change === "body_changed" || change.change === "signature_changed") {
		const sym = change.after ?? change.before;
		if (sym?.exported) {
			const hasTestCaller = callers.some(
				(c) => c.id && graph.nodes.find((n) => n.id === c.id)?.file.match(/test|spec/),
			);
			if (!hasTestCaller) {
				flags.push("body_changed_no_tests");
			}
		}
	}

	return flags;
}

function computeSignificance(
	change: SymbolChange,
	callers: { id: string; updated: boolean }[],
	flags: string[],
): number {
	const BASE: Record<string, number> = {
		signature_changed: 1.0,
		renamed: 0.9,
		added: 0.7,
		removed: 0.8,
		body_changed: 0.4,
	};

	let score = BASE[change.change] ?? 0.3;

	// Boost for having callers (more impact surface)
	if (callers.length > 0) {
		score = Math.min(1.0, score + callers.length * 0.05);
	}

	// Boost for flags
	if (flags.includes("unchanged_caller_of_changed_signature")) score = 1.0;
	if (flags.includes("deleted_symbol_with_live_refs")) score = 1.0;

	return Math.round(score * 100) / 100;
}
