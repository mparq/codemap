import { createHash } from "node:crypto";

export function symbolId(file: string, fqn: string, kind: string): string {
	const input = `${file}:${fqn}:${kind}`;
	return createHash("sha256").update(input).digest("hex").slice(0, 12);
}
