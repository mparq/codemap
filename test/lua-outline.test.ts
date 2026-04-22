import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginForFile } from "../src/lang/index.js";
import { getParser } from "../src/parse/parser.js";
import type { OutlineSymbol } from "../src/types/schema.js";

const FIXTURE = join(import.meta.dirname, "fixtures/sample.lua");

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

describe("Lua outline extraction", () => {
	const symbols = parseFixture();

	it("detects Lua plugin for .lua files", () => {
		const plugin = pluginForFile(FIXTURE);
		expect(plugin).toBeDefined();
		expect(plugin!.id).toBe("lua");
	});

	it("extracts local function", () => {
		const s = byName(symbols, "helper");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(false);
	});

	it("extracts M.method as exported method", () => {
		const s = byName(symbols, "run");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("method");
		expect(s!.exported).toBe(true);
	});

	it("extracts M.stop as exported method", () => {
		const s = byName(symbols, "stop");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("method");
		expect(s!.exported).toBe(true);
	});

	it("extracts local variable", () => {
		const s = byName(symbols, "STATE");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("variable");
		expect(s!.exported).toBe(false);
	});

	it("extracts function signature", () => {
		const s = byName(symbols, "helper");
		expect(s).toBeDefined();
		expect(s!.signature).toBe("()");
	});

	it("extracts docstring from preceding comment", () => {
		const s = byName(symbols, "helper");
		expect(s).toBeDefined();
		expect(s!.docstring).toContain("A helper function");
	});

	it("strips table prefix from M.method names", () => {
		// Should be "run" not "M.run"
		const s = byName(symbols, "run");
		expect(s).toBeDefined();
		expect(s!.name).toBe("run");
		expect(symbols.find((s) => s.name === "M.run")).toBeUndefined();
	});
});
