import { extname } from "node:path";

export type Language = "typescript" | "tsx";

const EXT_MAP: Record<string, Language> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "tsx",
};

export function detectLanguage(filePath: string): Language | undefined {
	return EXT_MAP[extname(filePath)];
}

export function supportedExtensions(): string[] {
	return Object.keys(EXT_MAP);
}
