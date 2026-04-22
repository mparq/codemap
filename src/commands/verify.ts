import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { SymbolDiff, VerifyIssue, VerifyResult } from "../types/schema.js";
import { emit, type Format } from "../util/output.js";
import { diff as runDiff, parseRefSpec } from "./diff.js";
import { buildGraph } from "./graph-builder.js";

export async function verify(args: string[]): Promise<void> {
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

	const format = (values.format as Format) ?? "json";
	const { ref1, ref2, pathArg } = parseRefSpec(positionals, pathArgs);
	const root = values.root ? resolve(values.root as string) : process.cwd();
	const diffArgs: string[] = ref2 ? [ref1, ref2] : [ref1 + "..HEAD"];
	if (pathArg) diffArgs.push(pathArg);
	else diffArgs.push(root);
	diffArgs.push("--format=json", `--root=${root}`);

	// Capture diff output by intercepting stdout
	const diffResult = await captureDiff(diffArgs);
	const graph = buildGraph({ root, kinds: ["call", "import", "reference"] });

	// Build indexes
	const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
	const callerIndex = new Map<string, { id: string; name: string; file: string }[]>();

	for (const edge of graph.edges) {
		if (edge.kind !== "call") continue;
		const src = nodeMap.get(edge.src_id);
		if (!src) continue;
		if (!callerIndex.has(edge.dst_id)) callerIndex.set(edge.dst_id, []);
		callerIndex.get(edge.dst_id)!.push({ id: src.id, name: src.name, file: src.file });
	}

	// Build set of symbols with incoming reference edges
	const hasReferences = new Set<string>();
	for (const edge of graph.edges) {
		if (edge.kind === "reference") hasReferences.add(edge.dst_id);
	}

	const changedIds = new Set(diffResult.changes.map((c) => c.id));
	const issues: VerifyIssue[] = [];

	// Filter out child symbols — properties/members roll up into their parent
	const topLevel = diffResult.changes.filter((c) => !(c.after ?? c.before)?.parent_id);

	for (const change of topLevel) {
		const callers = callerIndex.get(change.id) ?? [];

		// Check: signature changed or renamed but callers not updated
		if (change.change === "signature_changed" || change.change === "renamed") {
			const staleCallers = callers.filter((c) => !changedIds.has(c.id));
			if (staleCallers.length > 0) {
				const verb = change.change === "renamed" ? "renamed" : "signature changed";
				issues.push({
					kind: "unchanged_caller",
					symbol_id: change.id,
					symbol_name: change.name,
					file: change.file,
					message: `'${change.name}' was ${verb} but ${staleCallers.length} caller(s) were not updated`,
					locations: staleCallers.map((c) => {
						const node = nodeMap.get(c.id);
						return { file: c.file, line: node?.range.start.line ?? 0 };
					}),
				});
			}
		}

		// Check: deleted symbol with live references
		if (change.change === "removed") {
			const liveCallers = callers.filter((c) => !changedIds.has(c.id));
			if (liveCallers.length > 0) {
				issues.push({
					kind: "dead_reference",
					symbol_id: change.id,
					symbol_name: change.name,
					file: change.file,
					message: `'${change.name}' was deleted but ${liveCallers.length} reference(s) remain`,
					locations: liveCallers.map((c) => {
						const node = nodeMap.get(c.id);
						return { file: c.file, line: node?.range.start.line ?? 0 };
					}),
				});
			}
		}

		// Check: orphan addition (new symbol, nothing calls or references it, not exported, not a test)
		if (change.change === "added") {
			const sym = change.after;
			const isTest = change.file.includes("test") || change.file.includes("spec");
			const isExported = sym?.exported ?? false;
			if (!isTest && !isExported && callers.length === 0 && !hasReferences.has(change.id)) {
				issues.push({
					kind: "orphan_addition",
					symbol_id: change.id,
					symbol_name: change.name,
					file: change.file,
					message: `'${change.name}' was added but nothing calls or references it`,
					locations: [],
				});
			}
		}

		// Check: body changed on exported function with no test coverage
		if (
			(change.change === "body_changed" || change.change === "signature_changed") &&
			(change.after?.exported ?? change.before?.exported)
		) {
			const hasTestCaller = callers.some((c) => c.file.match(/test|spec/));
			if (!hasTestCaller) {
				issues.push({
					kind: "no_test_coverage",
					symbol_id: change.id,
					symbol_name: change.name,
					file: change.file,
					message: `'${change.name}' was changed but no test references it`,
					locations: [],
				});
			}
		}
	}

	const result: VerifyResult = {
		ref1,
		ref2,
		issues,
		passed: issues.length === 0,
	};

	emit(result, format, formatVerifyText);

	if (!result.passed) {
		process.exitCode = 1;
	}
}

function formatVerifyText(result: VerifyResult): string {
	const ref2Label = result.ref2 ?? "working tree";
	const lines: string[] = [];

	if (result.passed) {
		lines.push(`verify ${result.ref1}..${ref2Label}  PASS  0 issues`);
		return lines.join("\n");
	}

	lines.push(`verify ${result.ref1}..${ref2Label}  FAIL  ${result.issues.length} issue(s)`, "");

	for (const issue of result.issues) {
		lines.push(`! ${issue.kind}  ${issue.symbol_name}  ${issue.file}`);
		lines.push(`  ${issue.message}`);
		for (const loc of issue.locations) {
			lines.push(`    ${loc.file}:${loc.line}`);
		}
	}

	return lines.join("\n").trimEnd();
}

// Run diff internally and capture the result as parsed JSON
async function captureDiff(args: string[]): Promise<SymbolDiff> {
	const originalWrite = process.stdout.write;
	let captured = "";
	process.stdout.write = ((chunk: string | Uint8Array) => {
		captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stdout.write;

	try {
		await runDiff(args);
	} finally {
		process.stdout.write = originalWrite;
	}

	return JSON.parse(captured);
}
