export type Format = "json" | "jsonl";

export function emit(data: unknown, format: Format): void {
	if (format === "jsonl" && Array.isArray(data)) {
		for (const item of data) {
			process.stdout.write(`${JSON.stringify(item)}\n`);
		}
	} else {
		process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
	}
}

export function emitError(message: string): void {
	process.stderr.write(`${JSON.stringify({ error: message })}\n`);
}
