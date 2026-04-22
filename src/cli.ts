#!/usr/bin/env node
import { churn } from "./commands/churn.js";
import { diff } from "./commands/diff.js";
import { graph } from "./commands/graph.js";
import { impact } from "./commands/impact.js";
import { layout } from "./commands/layout.js";
import { metrics } from "./commands/metrics.js";
import { neighbors } from "./commands/neighbors.js";
import { outline } from "./commands/outline.js";
import { verify } from "./commands/verify.js";
import { emitError } from "./util/output.js";

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
	outline,
	graph,
	neighbors,
	churn,
	metrics,
	layout,
	diff,
	impact,
	verify,
};

async function main() {
	const args = process.argv.slice(2);
	const command = args[0];

	if (!command || command === "--help" || command === "-h") {
		printUsage();
		process.exit(0);
	}

	if (command === "--version" || command === "-v") {
		console.log("0.1.0");
		process.exit(0);
	}

	const handler = COMMANDS[command];
	if (!handler) {
		emitError(`Unknown command: ${command}. Available: ${Object.keys(COMMANDS).join(", ")}`);
		process.exit(1);
	}

	// Rewrite --text shorthand to --format=text
	const cmdArgs = args.slice(1).map((a) => (a === "--text" || a === "-t" ? "--format=text" : a));

	try {
		await handler(cmdArgs);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		emitError(message);
		process.exit(1);
	}
}

function printUsage() {
	console.log(`codemap — a reading-first code navigator

Usage: codemap <command> [options]

Commands:
  outline <path>              Extract symbol outline
  graph <root> --kind=import  Emit edges between symbols
  neighbors <id> --depth=N    Local subgraph around a symbol
  churn <path>                Per-symbol git history
  metrics <path>              Per-symbol static metrics
  layout [graph.json]         2D positions from graph (stdin or file)
  diff <ref1> <ref2> [path]   Symbol-level diff between refs
  impact [diff.json]          Score changes from diff (stdin or file)
  verify <ref1>..<ref2>       Headless pass/fail review checker

Options:
  --format=json|jsonl|text    Output format (default: json)
  --text, -t                  Shorthand for --format=text
  --help, -h                  Show help
  --version, -v               Show version`);
}

main();
