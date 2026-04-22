import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginForFile } from "../src/lang/index.js";
import { getParser } from "../src/parse/parser.js";
import type { OutlineSymbol } from "../src/types/schema.js";

const FIXTURE = join(import.meta.dirname, "fixtures/sample.py");

function parseFixture(): OutlineSymbol[] {
	const plugin = pluginForFile(FIXTURE)!;
	const source = readFileSync(FIXTURE, "utf-8");
	const parser = getParser(plugin);
	const tree = parser.parse(source);
	const rel = relative(process.cwd(), FIXTURE);
	return plugin.extractSymbols(tree, source, rel);
}

function byName(symbols: OutlineSymbol[], name: string): OutlineSymbol | undefined {
	return symbols.find((s) => s.name === name);
}

function childrenOf(symbols: OutlineSymbol[], parentName: string): OutlineSymbol[] {
	const parent = byName(symbols, parentName);
	if (!parent) return [];
	return symbols.filter((s) => s.parent_id === parent.id);
}

describe("Python outline extraction", () => {
	const symbols = parseFixture();

	it("detects Python plugin for .py files", () => {
		const plugin = pluginForFile(FIXTURE);
		expect(plugin).toBeDefined();
		expect(plugin!.id).toBe("python");
	});

	it("extracts exported function with signature", () => {
		const s = byName(symbols, "greet");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(true);
		expect(s!.signature).toContain("name: str");
		expect(s!.signature).toContain("-> str");
	});

	it("extracts private function as non-exported", () => {
		const s = byName(symbols, "_internal");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(false);
	});

	it("extracts class", () => {
		const s = byName(symbols, "Config");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("class");
		expect(s!.exported).toBe(true);
	});

	it("extracts class methods", () => {
		const children = childrenOf(symbols, "Config");
		const names = children.map((s) => s.name);
		expect(names).toContain("__init__");
		expect(names).toContain("validate");
		expect(names).toContain("default_port");
	});

	it("extracts @property as property kind", () => {
		const children = childrenOf(symbols, "Config");
		const addr = children.find((s) => s.name === "address");
		expect(addr).toBeDefined();
		expect(addr!.kind).toBe("property");
	});

	it("extracts class attributes as properties", () => {
		const children = childrenOf(symbols, "Config");
		const host = children.find((s) => s.name === "host");
		expect(host).toBeDefined();
		expect(host!.kind).toBe("property");
	});

	it("extracts decorated class", () => {
		const s = byName(symbols, "Point");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("class");
		expect(s!.exported).toBe(true);
	});

	it("extracts methods from decorated class", () => {
		const children = childrenOf(symbols, "Point");
		const names = children.map((s) => s.name);
		expect(names).toContain("distance");
	});

	it("extracts decorated class attributes", () => {
		const children = childrenOf(symbols, "Point");
		const x = children.find((s) => s.name === "x");
		expect(x).toBeDefined();
		expect(x!.kind).toBe("property");
	});

	it("extracts top-level variable", () => {
		const s = byName(symbols, "MAX_SIZE");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("variable");
		expect(s!.exported).toBe(true);
	});

	it("marks _private_var as non-exported", () => {
		const s = byName(symbols, "_private_var");
		expect(s).toBeDefined();
		expect(s!.exported).toBe(false);
	});

	it("extracts docstrings", () => {
		const s = byName(symbols, "greet");
		expect(s!.docstring).toContain("Say hello");
	});

	it("extracts class docstring", () => {
		const s = byName(symbols, "Config");
		expect(s!.docstring).toContain("Configuration holder");
	});

	it("extracts class heritage signature", () => {
		const s = byName(symbols, "Config");
		// Config has no superclass
		expect(s!.signature).toBeFalsy();
	});
});
