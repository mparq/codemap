import type { LanguagePlugin } from "./plugin.js";
import { extname } from "node:path";

const plugins: LanguagePlugin[] = [];
const byExtension = new Map<string, LanguagePlugin>();
const byId = new Map<string, LanguagePlugin>();

export function registerPlugin(plugin: LanguagePlugin): void {
	if (byId.has(plugin.id)) {
		throw new Error(`Language plugin "${plugin.id}" already registered`);
	}
	plugins.push(plugin);
	byId.set(plugin.id, plugin);
	for (const ext of plugin.extensions) {
		byExtension.set(ext, plugin);
	}
}

export function pluginForFile(filePath: string): LanguagePlugin | undefined {
	return byExtension.get(extname(filePath));
}

export function pluginForId(id: string): LanguagePlugin | undefined {
	return byId.get(id);
}

export function supportedExtensions(): string[] {
	return [...byExtension.keys()];
}

export function allPlugins(): readonly LanguagePlugin[] {
	return plugins;
}
