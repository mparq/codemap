#!/usr/bin/env node
import { churn } from "./commands/churn.js";
import { graph } from "./commands/graph.js";
import { metrics } from "./commands/metrics.js";
import { neighbors } from "./commands/neighbors.js";
import { outline } from "./commands/outline.js";
import { emitError } from "./util/output.js";

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
	outline,
	graph,
	neighbors,
	churn,
	metrics,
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

	try {
		await handler(args.slice(1));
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

Options:
  --format=json|jsonl         Output format (default: json)
  --help, -h                  Show help
  --version, -v               Show version`);
}

main();
