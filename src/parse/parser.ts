import Parser from "tree-sitter";
import TypeScriptLang from "tree-sitter-typescript";
import type { Language } from "../types/lang.js";

const { typescript: TypeScript, tsx: TSX } = TypeScriptLang;

const cache = new Map<Language, Parser>();

export function getParser(lang: Language): Parser {
	const cached = cache.get(lang);
	if (cached) return cached;

	const parser = new Parser();
	parser.setLanguage(lang === "tsx" ? (TSX as any) : (TypeScript as any));
	cache.set(lang, parser);
	return parser;
}

export { Parser };
export type SyntaxNode = Parser.SyntaxNode;
export type Tree = Parser.Tree;
