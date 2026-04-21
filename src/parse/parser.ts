import Parser from "tree-sitter";
import type { LanguagePlugin } from "../lang/plugin.js";

const cache = new Map<string, Parser>();

export function getParser(plugin: LanguagePlugin): Parser {
	const cached = cache.get(plugin.id);
	if (cached) return cached;

	const parser = new Parser();
	parser.setLanguage(plugin.grammar as any);
	cache.set(plugin.id, parser);
	return parser;
}

export { Parser };
export type SyntaxNode = Parser.SyntaxNode;
export type Tree = Parser.Tree;
