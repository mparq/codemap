export type Format = "json" | "jsonl" | "text";

export function emit(data: unknown, format: Format, textFormatter?: (data: any) => string): void {
	if (format === "text") {
		process.stdout.write((textFormatter ? textFormatter(data) : JSON.stringify(data, null, 2)) + "\n");
	} else if (format === "jsonl" && Array.isArray(data)) {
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
