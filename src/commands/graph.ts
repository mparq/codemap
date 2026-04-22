import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Graph } from "../types/schema.js";
import { isDirectory } from "../util/fs.js";
import { emit, type Format } from "../util/output.js";
import { buildGraph } from "./graph-builder.js";

const SUPPORTED_KINDS = new Set(["import", "call", "reference"]);

export async function graph(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			format: { type: "string", default: "json" },
			kind: { type: "string", default: "import" },
		},
		allowPositionals: true,
	});

	const target = positionals[0];
	if (!target) {
		throw new Error("Usage: codemap graph <root> --kind=import|call [--format=json|jsonl]");
	}

	const kinds = (values.kind as string).split(",");
	for (const k of kinds) {
		if (!SUPPORTED_KINDS.has(k)) {
			throw new Error(`Unsupported graph kind: ${k}. Supported: ${[...SUPPORTED_KINDS].join(", ")}`);
		}
	}

	const root = resolve(target);
	if (!isDirectory(root)) {
		throw new Error(`${root} is not a directory`);
	}

	const format = (values.format as Format) ?? "json";

	const result = buildGraph({ root, kinds });
	emit(result, format, formatGraphText);
}

function formatGraphText(g: Graph): string {
	const nonModule = g.nodes.filter((n) => n.kind !== "module");
	const lines: string[] = [`${nonModule.length} symbols, ${g.edges.length} edges`, ""];

	for (const e of g.edges) {
		const src = g.nodes.find((n) => n.id === e.src_id);
		const dst = g.nodes.find((n) => n.id === e.dst_id);
		if (!src || !dst) continue;
		if (e.kind === "call") {
			lines.push(`${src.name} -> ${dst.name}  (${e.src_file})`);
		} else if (e.kind === "reference") {
			lines.push(`${src.name} ~> ${dst.name}  (${e.src_file})`);
		} else {
			const specs = (e as any).specifiers;
			const names = Array.isArray(specs) ? specs.map((s: any) => s.imported).join(", ") : "";
			const what = names ? ` { ${names} }` : "";
			lines.push(`${src.name} => ${dst.name}${what}`);
		}
	}

	return lines.join("\n").trimEnd();
}
