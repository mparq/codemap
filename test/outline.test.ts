import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { extractSymbols } from "../src/parse/outline-ts.js";
import { getParser } from "../src/parse/parser.js";
import type { OutlineSymbol } from "../src/types/schema.js";

const FIXTURE = join(import.meta.dirname, "fixtures/sample.ts");

function parseFixture(): OutlineSymbol[] {
	const source = readFileSync(FIXTURE, "utf-8");
	const parser = getParser("typescript");
	const tree = parser.parse(source);
	const rel = relative(process.cwd(), FIXTURE);
	return extractSymbols(tree, source, rel);
}

function byName(symbols: OutlineSymbol[], name: string): OutlineSymbol | undefined {
	return symbols.find((s) => s.name === name);
}

describe("outline extraction", () => {
	const symbols = parseFixture();

	it("extracts exported constant", () => {
		const s = byName(symbols, "MAX_SIZE");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("variable");
		expect(s!.exported).toBe(true);
	});

	it("extracts exported function with signature", () => {
		const s = byName(symbols, "greet");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(true);
		expect(s!.signature).toContain("name: string");
		expect(s!.signature).toContain("string");
	});

	it("extracts arrow function as function kind", () => {
		const s = byName(symbols, "add");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(true);
	});

	it("extracts type alias", () => {
		const s = byName(symbols, "UserId");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("type");
		expect(s!.exported).toBe(true);
	});

	it("extracts interface with members", () => {
		const iface = byName(symbols, "Config");
		expect(iface).toBeDefined();
		expect(iface!.kind).toBe("interface");

		const host = symbols.find((s) => s.name === "host" && s.parent_id === iface!.id);
		expect(host).toBeDefined();
		expect(host!.kind).toBe("property");

		const validate = symbols.find((s) => s.name === "validate" && s.parent_id === iface!.id);
		expect(validate).toBeDefined();
		expect(validate!.kind).toBe("method");
	});

	it("extracts class with methods and properties", () => {
		const cls = byName(symbols, "Server");
		expect(cls).toBeDefined();
		expect(cls!.kind).toBe("class");
		expect(cls!.exported).toBe(true);

		const port = symbols.find((s) => s.name === "port" && s.parent_id === cls!.id);
		expect(port).toBeDefined();
		expect(port!.kind).toBe("property");

		const start = symbols.find((s) => s.name === "start" && s.parent_id === cls!.id);
		expect(start).toBeDefined();
		expect(start!.kind).toBe("method");

		const address = symbols.find((s) => s.name === "address" && s.parent_id === cls!.id);
		expect(address).toBeDefined();
		expect(address!.kind).toBe("property"); // getter is a property

		const stop = symbols.find((s) => s.name === "stop" && s.parent_id === cls!.id);
		expect(stop).toBeDefined();
		expect(stop!.kind).toBe("method"); // arrow function on class = method
	});

	it("extracts enum with members", () => {
		const e = byName(symbols, "Status");
		expect(e).toBeDefined();
		expect(e!.kind).toBe("enum");

		const active = symbols.find((s) => s.name === "Active" && s.parent_id === e!.id);
		expect(active).toBeDefined();
		expect(active!.kind).toBe("enum_member");
	});

	it("extracts non-exported function", () => {
		const s = byName(symbols, "internal");
		expect(s).toBeDefined();
		expect(s!.kind).toBe("function");
		expect(s!.exported).toBe(false);
	});

	it("skips destructured variables", () => {
		// a and b from destructuring should not produce symbols or produce fewer
		// The destructured const itself shouldn't create named symbols
		const destructuredA = symbols.filter((s) => s.name === "a" && !s.parent_id);
		// It's OK if they appear (from the object literal) but they shouldn't be top-level
		expect(destructuredA.length).toBe(0);
	});

	it("extracts namespace with members", () => {
		const ns = byName(symbols, "Utils");
		expect(ns).toBeDefined();
		expect(ns!.kind).toBe("namespace");

		const helper = symbols.find((s) => s.name === "helper" && s.parent_id);
		expect(helper).toBeDefined();
		expect(helper!.kind).toBe("function");
	});

	it("extracts docstrings from JSDoc comments", () => {
		const greetSym = byName(symbols, "greet");
		expect(greetSym!.docstring).toContain("A greeting function");

		const serverSym = byName(symbols, "Server");
		expect(serverSym!.docstring).toContain("A class with methods");
	});

	it("generates stable IDs", () => {
		// Re-parse and check IDs are the same
		const symbols2 = parseFixture();
		const greet1 = byName(symbols, "greet");
		const greet2 = byName(symbols2, "greet");
		expect(greet1!.id).toBe(greet2!.id);
	});

	it("all symbols have valid ranges", () => {
		for (const s of symbols) {
			expect(s.range.start.line).toBeLessThanOrEqual(s.range.end.line);
			expect(s.range.start.line).toBeGreaterThanOrEqual(0);
		}
	});
});
