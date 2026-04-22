import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginForFile } from "../src/lang/index.js";
import { getParser } from "../src/parse/parser.js";
import type { OutlineSymbol } from "../src/types/schema.js";

const FIXTURE = join(import.meta.dirname, "fixtures/sample.go");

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

describe("Go outline extraction", () => {
	const symbols = parseFixture();

	it("detects Go plugin for .go files", () => {
		const plugin = pluginForFile(FIXTURE);
		expect(plugin).toBeDefined();
		expect(plugin!.id).toBe("go");
	});

	it("extracts exported constant", () => {
		const s = byName(symbols, "MaxSize");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("variable");
		expect(s!.exported).toBe(true);
	});

	it("extracts non-exported variable", () => {
		const s = byName(symbols, "globalVar");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("variable");
		expect(s!.exported).toBe(false);
	});

	it("extracts exported function with signature", () => {
		const s = byName(symbols, "Greeting");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(true);
		expect(s!.signature).toContain("name string");
		expect(s!.signature).toContain("string");
	});

	it("extracts non-exported function", () => {
		const s = byName(symbols, "internal");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(false);
	});

	it("extracts type alias", () => {
		const s = byName(symbols, "UserId");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("type");
		expect(s!.exported).toBe(true);
	});

	it("extracts struct as class with fields", () => {
		const cls = byName(symbols, "Config");
		expect(cls).toBeDefined();
		expect(cls!.kind).toBe("class");
		expect(cls!.exported).toBe(true);

		const host = symbols.find((s) => s.name === "Host" && s.parent_id === cls!.id);
		expect(host).toBeDefined();
		expect(host!.kind).toBe("property");

		const port = symbols.find((s) => s.name === "Port" && s.parent_id === cls!.id);
		expect(port).toBeDefined();
		expect(port!.kind).toBe("property");
	});

	it("parents methods to their receiver struct", () => {
		const cls = byName(symbols, "Config");
		expect(cls).toBeDefined();

		const validate = symbols.find((s) => s.name === "Validate" && s.parent_id === cls!.id);
		expect(validate).toBeDefined();
		expect(validate!.kind).toBe("method");
		expect(validate!.exported).toBe(true);

		const address = symbols.find((s) => s.name === "Address" && s.parent_id === cls!.id);
		expect(address).toBeDefined();
		expect(address!.kind).toBe("method");
	});

	it("extracts interface with method signatures", () => {
		const iface = byName(symbols, "Handler");
		expect(iface).toBeDefined();
		expect(iface!.kind).toBe("interface");
		expect(iface!.exported).toBe(true);

		const serve = symbols.find((s) => s.name === "ServeHTTP" && s.parent_id === iface!.id);
		expect(serve).toBeDefined();
		expect(serve!.kind).toBe("method");

		const close = symbols.find((s) => s.name === "Close" && s.parent_id === iface!.id);
		expect(close).toBeDefined();
		expect(close!.kind).toBe("method");
	});

	it("extracts iota const group", () => {
		const active = byName(symbols, "Active");
		expect(active).toBeDefined();
		expect(active!.kind).toBe("variable");
		expect(active!.exported).toBe(true);

		const inactive = byName(symbols, "Inactive");
		expect(inactive).toBeDefined();
		expect(inactive!.exported).toBe(true);
	});

	it("extracts docstrings from // comments", () => {
		const greet = byName(symbols, "Greeting");
		expect(greet!.docstring).toContain("Greeting says hello");
	});

	it("generates stable IDs", () => {
		const symbols2 = parseFixture();
		const g1 = byName(symbols, "Greeting");
		const g2 = byName(symbols2, "Greeting");
		expect(g1!.id).toBe(g2!.id);
	});

	it("all symbols have valid ranges", () => {
		for (const s of symbols) {
			expect(s.range.start.line).toBeLessThanOrEqual(s.range.end.line);
			expect(s.range.start.line).toBeGreaterThanOrEqual(0);
		}
	});
});
