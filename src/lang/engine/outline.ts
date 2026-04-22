import type Parser from "tree-sitter";
import type { OutlineSymbol, SymbolKind } from "../../types/schema.js";
import { symbolId } from "../../util/hash.js";
import { queryMatches, queryCaptures } from "../../parse/query.js";
import { pushSymbol, type Parent } from "../outline-helpers.js";
import type { LanguageDefinition, DeclRule } from "./types.js";

type SyntaxNode = Parser.SyntaxNode;

export function extractSymbols(
	tree: Parser.Tree,
	_source: string,
	filePath: string,
	def: LanguageDefinition,
): OutlineSymbol[] {
	const symbols: OutlineSymbol[] = [];
	walkScope(tree.rootNode, def, filePath, null, symbols);
	if (def.outline.postProcess) {
		def.outline.postProcess(symbols, filePath, tree.rootNode);
	}
	return symbols;
}

function walkScope(
	scope: SyntaxNode,
	def: LanguageDefinition,
	file: string,
	parent: Parent | null,
	out: OutlineSymbol[],
): void {
	const { outline } = def;
	const lang = def.grammar;

	// Two passes: first non-resolveParent rules (types/functions), then resolveParent rules (methods)
	// This ensures types exist before methods try to find their parent.
	const deferredRules: DeclRule[] = [];
	const immediateRules: DeclRule[] = [];
	for (const rule of outline.declarations) {
		if (rule.resolveParent) deferredRules.push(rule);
		else immediateRules.push(rule);
	}

	for (const rule of immediateRules) {
		processRule(rule, scope, def, file, parent, out);
	}

	for (const rule of deferredRules) {
		processRule(rule, scope, def, file, parent, out);
	}
}

function processRule(
	rule: DeclRule,
	scope: SyntaxNode,
	def: LanguageDefinition,
	file: string,
	parent: Parent | null,
	out: OutlineSymbol[],
): void {
	const { outline } = def;
	const lang = def.grammar;

	for (const captures of queryMatches(lang, rule.query, scope)) {
		const decl = captures.decl;
		const nameNode = captures.name;
		if (!decl) continue;

		if (!outline.isDirectChild(scope, decl)) continue;

		// Handle refineKind (Go type_spec → struct/interface/alias)
		if (rule.refineKind) {
			const refined = rule.refineKind(captures, lang);
			if (!refined) continue;

			const name = nameNode?.text ?? "anonymous";
			const exported = outline.isExported(name, decl);
			const outer = captures[rule.outerCapture ?? ""] ?? exportWrapper(decl);
			const fqn = parent ? `${parent.fqn}.${name}` : name;
			const id = symbolId(file, fqn, refined.kind);
			const sig = rule.classSig?.(decl) ?? null;

			pushSymbol(out, file, name, refined.kind, parent, outer, nameNode, sig, outline.docstring(outer), exported);

			if (refined.body) {
				walkMembers(refined.body.node, refined.body.members, def, file, { fqn, id }, out);
			}
			continue;
		}

		// Handle variable declarations (may contain arrow functions)
		if (rule.isVarDecl) {
			const exported = outline.isExported("_", decl);
			const outer = captures[rule.outerCapture ?? ""] ?? exportWrapper(decl);
			processVarDecl(decl, def, file, parent, out, exported, outer);
			continue;
		}

		// Resolve parent from captures (Go methods → receiver struct)
		const resolvedParent = rule.resolveParent?.(captures, out) ?? parent;

		const name = nameNode?.text ?? "anonymous";
		const exported = outline.isExported(name, decl);
		// Use explicit outer capture, or export wrapper, or decl itself
		const outer = captures[rule.outerCapture ?? ""] ?? exportWrapper(decl);
		const sig = rule.classSig?.(decl) ?? outline.extractSignature(decl);

		pushSymbol(out, file, name, rule.kind, resolvedParent, outer, nameNode, sig, outline.docstring(outer), exported);

		// Handle body with child members (class, interface, enum, namespace)
		if (rule.body) {
			const bodyNode = decl.childForFieldName(rule.body.fieldName);
			if (bodyNode) {
				const fqn = resolvedParent ? `${resolvedParent.fqn}.${name}` : name;
				const id = symbolId(file, fqn, rule.kind);

				if (rule.kind === "namespace") {
					walkScope(bodyNode, def, file, { fqn, id }, out);
				} else {
					walkMembers(bodyNode, rule.body.members, def, file, { fqn, id }, out);
				}
			}
		}
	}
}

function walkMembers(
	body: SyntaxNode,
	memberRules: DeclRule[],
	def: LanguageDefinition,
	file: string,
	parent: Parent,
	out: OutlineSymbol[],
): void {
	const { outline } = def;
	const lang = def.grammar;

	for (const rule of memberRules) {
		for (const captures of queryMatches(lang, rule.query, body)) {
			const decl = captures.decl ?? captures.name!;
			const nameNode = captures.name;

			// Only direct children of this body
			if (decl.parent !== body && nameNode?.parent !== body) continue;

			if (rule.isVarDecl) {
				processVarDecl(decl, def, file, parent, out, false, decl);
				continue;
			}

			const name = nameNode?.text ?? "anonymous";
			const exported = outline.isExported(name, decl);
			const kind = rule.refineKind ? (rule.refineKind(captures, lang)?.kind ?? rule.kind) : rule.kind;
			const sig = outline.extractSignature(decl);

			pushSymbol(out, file, name, kind, parent, decl, nameNode, sig, outline.docstring(decl), exported);
		}
	}
}

/** If node is inside an export_statement wrapper, return the wrapper. Otherwise return node. */
function exportWrapper(node: SyntaxNode): SyntaxNode {
	return node.parent?.type === "export_statement" ? node.parent : node;
}

function processVarDecl(
	node: SyntaxNode,
	def: LanguageDefinition,
	file: string,
	parent: Parent | null,
	out: OutlineSymbol[],
	exported: boolean,
	outer: SyntaxNode,
): void {
	for (let i = 0; i < node.namedChildCount; i++) {
		const d = node.namedChild(i)!;
		if (d.type !== "variable_declarator") continue;

		const nameNode = d.childForFieldName("name");
		if (!nameNode || nameNode.type === "object_pattern" || nameNode.type === "array_pattern") continue;

		const name = nameNode.text;
		const value = d.childForFieldName("value");
		const isFn = value && (value.type === "arrow_function" || value.type === "function_expression" || value.type === "generator_function");

		if (isFn) {
			pushSymbol(out, file, name, "function", parent, outer, nameNode, def.outline.extractSignature(value), def.outline.docstring(outer), exported);
		} else {
			pushSymbol(out, file, name, "variable", parent, outer, nameNode, null, def.outline.docstring(outer), exported);
		}
	}
}
