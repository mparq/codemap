#!/usr/bin/env node
import { churn } from "./commands/churn.js";
import { diff } from "./commands/diff.js";
import { graph } from "./commands/graph.js";
import { impact } from "./commands/impact.js";
import { layout } from "./commands/layout.js";
import { metrics } from "./commands/metrics.js";
import { neighbors } from "./commands/neighbors.js";
import { outline } from "./commands/outline.js";
import { overview } from "./commands/overview.js";
import { verify } from "./commands/verify.js";
import { emitError } from "./util/output.js";

interface CommandDef {
	handler: (args: string[]) => Promise<void>;
	usage: string;
	help: string;
}

const COMMANDS: Record<string, CommandDef> = {
	overview: {
		handler: overview,
		usage: "codemap overview <path>",
		help: `Orientation summary: modules, exports, hotspots, churn, connections.

Usage: codemap overview <path> [options]

Arguments:
  <path>                      Directory to analyze

Options:
  --limit=N                   Max entries per section (default: 10)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap overview src/ -t
  codemap overview packages/agent/ -t --limit=5`,
	},
	outline: {
		handler: outline,
		usage: "codemap outline <path>",
		help: `Extract the symbol outline for a file or directory.

Usage: codemap outline <path> [options]

Arguments:
  <path>                      File or directory to extract symbols from

Options:
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap outline src/
  codemap outline src/index.ts -t`,
	},
	graph: {
		handler: graph,
		usage: "codemap graph <root> --kind=import|call",
		help: `Emit edges between symbols (import or call graph).

Usage: codemap graph <root> [options]

Arguments:
  <root>                      Directory to scan

Options:
  --kind=import|call          Edge kind(s), comma-separated (default: import)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap graph src/ --kind=call -t
  codemap graph src/ --kind=call,import`,
	},
	neighbors: {
		handler: neighbors,
		usage: "codemap neighbors <name|id> --depth=N",
		help: `Local subgraph around a symbol.

Usage: codemap neighbors <name|id> [options]

Arguments:
  <name|id>                   Symbol name or hash ID

Options:
  --depth=N                   Traversal depth (default: 1)
  --kind=import|call          Edge kind (default: import)
  --root=<dir>                Directory to build graph from
  --graph=<file>              Pre-built graph JSON file
  --name=<name>               Explicit name lookup (alternative to positional)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap neighbors runLoop --depth=2 --root=src/ --kind=call -t
  codemap graph src/ --kind=call | codemap neighbors abc123 --depth=1`,
	},
	churn: {
		handler: churn,
		usage: "codemap churn <path>",
		help: `Per-symbol git history (commit count, authors, recency).

Usage: codemap churn <path> [options]

Arguments:
  <path>                      File or directory to analyze

Options:
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap churn src/ -t`,
	},
	metrics: {
		handler: metrics,
		usage: "codemap metrics <path>",
		help: `Per-symbol static metrics (complexity, nesting, line counts).

Usage: codemap metrics <path> [options]

Arguments:
  <path>                      File or directory to analyze

Options:
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap metrics src/ -t`,
	},
	layout: {
		handler: layout,
		usage: "codemap layout [graph.json]",
		help: `Compute 2D positions from a graph (for spatial rendering).

Usage: codemap layout [graph.json] [options]

Arguments:
  [graph.json]                Graph file (default: read from stdin)

Options:
  --algo=force|layered        Layout algorithm (default: force)
  --iterations=N              Force-directed iterations (default: 300)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap graph src/ --kind=call | codemap layout
  codemap layout graph.json --algo=layered`,
	},
	diff: {
		handler: diff,
		usage: "codemap diff [ref1] [ref2] [-- path]",
		help: `Symbol-level diff between git refs.

Usage: codemap diff [ref1..ref2] [-- path] [options]

Arguments:
  [ref1..ref2]                Git ref range (default: HEAD = uncommitted changes)
  [-- path]                   Restrict to path

Options:
  --root=<dir>                Git repository root (for running outside the repo)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap diff -t                          # uncommitted changes
  codemap diff HEAD~3 -t                   # last 3 commits
  codemap diff HEAD~3..HEAD -- src/ -t     # last 3 commits in src/
  codemap diff -t --root=/path/to/repo     # from outside the repo`,
	},
	impact: {
		handler: impact,
		usage: "codemap impact [diff.json]",
		help: `Score symbol changes by significance and flag issues.

Usage: codemap impact [diff.json] [options]

Arguments:
  [diff.json]                 Diff file (default: read from stdin)

Options:
  --root=<dir>                Directory to build current graph from (default: cwd)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap diff HEAD~3 | codemap impact -t
  codemap impact diff.json --root=src/ -t`,
	},
	verify: {
		handler: verify,
		usage: "codemap verify <ref1>..<ref2> [-- path]",
		help: `Headless pass/fail review checker (lint for agents).

Usage: codemap verify <ref1>..<ref2> [-- path] [options]

Checks: caller completeness, dead references, orphan additions, test coverage gaps.
Exit code 1 on failure.

Arguments:
  <ref1>..<ref2>              Git ref range
  [-- path]                   Restrict to path

Options:
  --root=<dir>                Git repository root (for running outside the repo)
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text

Examples:
  codemap verify HEAD~1..HEAD -t
  codemap verify HEAD~5..HEAD -t --root=/path/to/repo -- src/`,
	},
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

	const cmd = COMMANDS[command];
	if (!cmd) {
		printError(`Unknown command: ${command}. Run 'codemap --help' for usage.`);
		process.exit(1);
	}

	const cmdArgs = args.slice(1);

	// Intercept --help/-h before passing to the command
	if (cmdArgs.includes("--help") || cmdArgs.includes("-h")) {
		console.log(cmd.help);
		process.exit(0);
	}

	// Rewrite --text shorthand to --format=text
	const rewritten = cmdArgs.map((a) => (a === "--text" || a === "-t" ? "--format=text" : a));

	try {
		await cmd.handler(rewritten);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		printError(message);
		process.exit(1);
	}
}

function printError(message: string): void {
	if (process.stderr.isTTY) {
		process.stderr.write(`error: ${message}\n`);
	} else {
		emitError(message);
	}
}

function printUsage() {
	const cmdList = Object.entries(COMMANDS)
		.map(([name, def]) => `  ${name.padEnd(12)} ${def.usage}`)
		.join("\n");

	console.log(`codemap — a reading-first code navigator

Usage: codemap <command> [options]

Commands:
${cmdList}

Options:
  --format=json|jsonl|text    Output format (default: json)
  -t, --text                  Shorthand for --format=text
  -h, --help                  Show help (also works per-command)
  -v, --version               Show version

Run 'codemap <command> --help' for command-specific help.`);
}

main();
