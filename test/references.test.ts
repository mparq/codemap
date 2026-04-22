import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginForFile } from "../src/lang/index.js";
import { getParser } from "../src/parse/parser.js";
import type { GraphEdge, OutlineSymbol } from "../src/types/schema.js";
import { buildGraph } from "../src/commands/graph-builder.js";

const FIXTURE = join(import.meta.dirname, "fixtures/references.ts");
const FIXTURE_DIR = join(import.meta.dirname, "fixtures");

function parseFixture() {
	const plugin = pluginForFile(FIXTURE)!;
	const source = readFileSync(FIXTURE, "utf-8");
	const parser = getParser(plugin);
	const tree = parser.parse(source);
	const rel = relative(process.cwd(), FIXTURE);
	const symbols = plugin.extractSymbols(tree, source, rel);
	return { plugin, tree, symbols, rel, rootNode: tree.rootNode };
}

function refEdges(): GraphEdge[] {
	const graph = buildGraph({ root: FIXTURE_DIR, kinds: ["call", "reference"] });
	return graph.edges.filter((e) => e.kind === "reference");
}

function callEdges(): GraphEdge[] {
	const graph = buildGraph({ root: FIXTURE_DIR, kinds: ["call"] });
	return graph.edges.filter((e) => e.kind === "call");
}

function hasRef(edges: GraphEdge[], srcName: string, dstName: string, symbols: OutlineSymbol[]): boolean {
	const src = symbols.find((s) => s.name === srcName);
	const dst = symbols.find((s) => s.name === dstName);
	if (!src || !dst) return false;
	return edges.some((e) => e.src_id === src.id && e.dst_id === dst.id);
}

describe("reference edge extraction", () => {
	const { symbols } = parseFixture();
	const refs = refEdges();

	it("detects shorthand property references", () => {
		// config = { isExported, extractSig } → config references isExported and extractSig
		expect(hasRef(refs, "config", "isExported", symbols)).toBe(true);
		expect(hasRef(refs, "config", "extractSig", symbols)).toBe(true);
	});

	it("detects object property value references", () => {
		// queries = { func: Q_FUNC, cls: Q_CLASS }
		expect(hasRef(refs, "queries", "Q_FUNC", symbols)).toBe(true);
		expect(hasRef(refs, "queries", "Q_CLASS", symbols)).toBe(true);
	});

	it("detects function argument references (pass by reference)", () => {
		// process() calls items.forEach(extractSig)
		expect(hasRef(refs, "process", "extractSig", symbols)).toBe(true);
	});

	it("detects array element references", () => {
		// handlers = [isExported, extractSig]
		expect(hasRef(refs, "handlers", "isExported", symbols)).toBe(true);
		expect(hasRef(refs, "handlers", "extractSig", symbols)).toBe(true);
	});

	it("does not duplicate call edges as reference edges", () => {
		const calls = callEdges();
		// Any edge that exists as a call should not also be a reference
		for (const call of calls) {
			const dup = refs.find((r) => r.src_id === call.src_id && r.dst_id === call.dst_id);
			expect(dup).toBeUndefined();
		}
	});

	it("does not create self-references", () => {
		for (const ref of refs) {
			expect(ref.src_id).not.toBe(ref.dst_id);
		}
	});

	it("does not treat declarations as references", () => {
		// The function declaration of isExported should not create a reference to itself
		const selfRefs = refs.filter((r) => r.src_id === r.dst_id);
		expect(selfRefs).toHaveLength(0);
	});
});

describe("export { ... } re-export detection", () => {
	const { symbols } = parseFixture();

	it("marks re-exported symbols as exported", () => {
		const config = symbols.find((s) => s.name === "config");
		expect(config).toBeDefined();
		expect(config!.exported).toBe(true);
	});

	it("does not mark non-re-exported symbols as exported", () => {
		const isExp = symbols.find((s) => s.name === "isExported");
		expect(isExp).toBeDefined();
		expect(isExp!.exported).toBe(false);
	});
});

describe("impact orphan suppression", () => {
	it("does not flag referenced symbols as orphans", () => {
		// Q_FUNC is referenced by queries.func — it should not be flagged as orphan
		// This tests the full pipeline indirectly via buildGraph including references
		const graph = buildGraph({ root: FIXTURE_DIR, kinds: ["call", "reference"] });
		const { symbols } = parseFixture();
		const qFunc = symbols.find((s) => s.name === "Q_FUNC");
		expect(qFunc).toBeDefined();

		// Q_FUNC should have at least one incoming reference edge
		const incoming = graph.edges.filter((e) => e.dst_id === qFunc!.id && e.kind === "reference");
		expect(incoming.length).toBeGreaterThan(0);
	});

	it("reference edges have correct structure", () => {
		const graph = buildGraph({ root: FIXTURE_DIR, kinds: ["call", "reference"] });
		const refs = graph.edges.filter((e) => e.kind === "reference");
		for (const ref of refs) {
			expect(ref.src_id).toBeDefined();
			expect(ref.dst_id).toBeDefined();
			expect(ref.site.file).toBeDefined();
			expect(ref.site.range.start.line).toBeGreaterThanOrEqual(0);
		}
	});
});
