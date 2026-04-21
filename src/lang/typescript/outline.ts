import type { OutlineSymbol, Range, SymbolKind } from "../../types/schema.js";
import { symbolId } from "../../util/hash.js";
import type Parser from "tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

interface Parent {
	fqn: string;
	id: string;
}

export function extractSymbols(tree: Parser.Tree, _source: string, filePath: string): OutlineSymbol[] {
	const symbols: OutlineSymbol[] = [];
	walkChildren(tree.rootNode, filePath, null, symbols);
	return symbols;
}

function walkChildren(node: SyntaxNode, file: string, parent: Parent | null, out: OutlineSymbol[]): void {
	for (let i = 0; i < node.childCount; i++) {
		const child = node.child(i)!;
		visitNode(child, file, parent, out);
	}
}

function visitNode(node: SyntaxNode, file: string, parent: Parent | null, out: OutlineSymbol[]): void {
	if (node.type === "export_statement") {
		const decl = node.namedChildren.find(
			(c) => c.type !== "export_clause" && c.type !== "string" && c.type !== "comment" && c.type !== "decorator",
		);
		if (decl) {
			handleDecl(decl, file, parent, out, true, node);
		}
		return;
	}
	handleDecl(node, file, parent, out, false, null);
}

function handleDecl(
	node: SyntaxNode,
	file: string,
	parent: Parent | null,
	out: OutlineSymbol[],
	exported: boolean,
	exportWrapper: SyntaxNode | null,
): void {
	const outer = exportWrapper ?? node;

	switch (node.type) {
		case "function_declaration":
		case "generator_function_declaration": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			pushSymbol(
				out,
				file,
				name,
				"function",
				parent,
				outer,
				node.childForFieldName("name"),
				extractFnSig(node),
				docstring(outer),
				exported,
			);
			break;
		}

		case "class_declaration":
		case "abstract_class_declaration": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			const fqn = fqnJoin(parent, name);
			const id = symbolId(file, fqn, "class");
			pushSymbol(
				out,
				file,
				name,
				"class",
				parent,
				outer,
				node.childForFieldName("name"),
				classSig(node),
				docstring(outer),
				exported,
			);
			const body = node.childForFieldName("body");
			if (body) walkClassBody(body, file, { fqn, id }, out);
			break;
		}

		case "interface_declaration": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			const fqn = fqnJoin(parent, name);
			const id = symbolId(file, fqn, "interface");
			pushSymbol(
				out,
				file,
				name,
				"interface",
				parent,
				outer,
				node.childForFieldName("name"),
				null,
				docstring(outer),
				exported,
			);
			const body = node.childForFieldName("body");
			if (body) walkInterfaceBody(body, file, { fqn, id }, out);
			break;
		}

		case "type_alias_declaration": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			pushSymbol(
				out,
				file,
				name,
				"type",
				parent,
				outer,
				node.childForFieldName("name"),
				null,
				docstring(outer),
				exported,
			);
			break;
		}

		case "enum_declaration": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			const fqn = fqnJoin(parent, name);
			const id = symbolId(file, fqn, "enum");
			pushSymbol(
				out,
				file,
				name,
				"enum",
				parent,
				outer,
				node.childForFieldName("name"),
				null,
				docstring(outer),
				exported,
			);
			const body = node.childForFieldName("body");
			if (body) walkEnumBody(body, file, { fqn, id }, out);
			break;
		}

		case "lexical_declaration":
		case "variable_declaration": {
			for (const d of node.namedChildren) {
				if (d.type === "variable_declarator") {
					handleVarDeclarator(d, file, parent, out, exported, outer);
				}
			}
			break;
		}

		case "module":
		case "internal_module": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			const fqn = fqnJoin(parent, name);
			const id = symbolId(file, fqn, "namespace");
			pushSymbol(
				out,
				file,
				name,
				"namespace",
				parent,
				outer,
				node.childForFieldName("name"),
				null,
				docstring(outer),
				exported,
			);
			const body = node.childForFieldName("body");
			if (body) walkChildren(body, file, { fqn, id }, out);
			break;
		}
	}
}

function handleVarDeclarator(
	node: SyntaxNode,
	file: string,
	parent: Parent | null,
	out: OutlineSymbol[],
	exported: boolean,
	outer: SyntaxNode,
): void {
	const nameNode = node.childForFieldName("name");
	if (!nameNode || nameNode.type === "object_pattern" || nameNode.type === "array_pattern") return;

	const name = nameNode.text;
	const value = node.childForFieldName("value");

	if (value && isFnNode(value)) {
		pushSymbol(out, file, name, "function", parent, outer, nameNode, extractFnSig(value), docstring(outer), exported);
	} else {
		pushSymbol(out, file, name, "variable", parent, outer, nameNode, null, docstring(outer), exported);
	}
}

function walkClassBody(body: SyntaxNode, file: string, parent: Parent, out: OutlineSymbol[]): void {
	for (let i = 0; i < body.namedChildCount; i++) {
		const m = body.namedChild(i)!;
		switch (m.type) {
			case "method_definition": {
				const name = m.childForFieldName("name")?.text ?? "anonymous";
				const kind: SymbolKind = isAccessor(m) ? "property" : "method";
				pushSymbol(
					out,
					file,
					name,
					kind,
					parent,
					m,
					m.childForFieldName("name"),
					extractFnSig(m),
					docstring(m),
					false,
				);
				break;
			}
			case "public_field_definition":
			case "property_definition": {
				const name = m.childForFieldName("name")?.text;
				if (!name) break;
				const value = m.childForFieldName("value");
				if (value && isFnNode(value)) {
					pushSymbol(
						out,
						file,
						name,
						"method",
						parent,
						m,
						m.childForFieldName("name"),
						extractFnSig(value),
						docstring(m),
						false,
					);
				} else {
					pushSymbol(
						out,
						file,
						name,
						"property",
						parent,
						m,
						m.childForFieldName("name"),
						null,
						docstring(m),
						false,
					);
				}
				break;
			}
		}
	}
}

function walkInterfaceBody(body: SyntaxNode, file: string, parent: Parent, out: OutlineSymbol[]): void {
	for (let i = 0; i < body.namedChildCount; i++) {
		const m = body.namedChild(i)!;
		if (m.type === "property_signature" || m.type === "method_signature") {
			const name = m.childForFieldName("name")?.text;
			if (!name) continue;
			const kind: SymbolKind = m.type === "method_signature" ? "method" : "property";
			pushSymbol(out, file, name, kind, parent, m, m.childForFieldName("name"), null, null, false);
		}
	}
}

function walkEnumBody(body: SyntaxNode, file: string, parent: Parent, out: OutlineSymbol[]): void {
	for (let i = 0; i < body.namedChildCount; i++) {
		const m = body.namedChild(i)!;
		if (m.type === "enum_assignment" || m.type === "property_identifier") {
			const name =
				m.type === "enum_assignment"
					? (m.childForFieldName("name")?.text ?? m.namedChild(0)?.text ?? m.text)
					: m.text;
			const nameNode = m.type === "enum_assignment" ? (m.childForFieldName("name") ?? m.namedChild(0) ?? m) : m;
			pushSymbol(out, file, name, "enum_member", parent, m, nameNode, null, null, false);
		}
	}
}

// -- helpers --

function pushSymbol(
	out: OutlineSymbol[],
	file: string,
	name: string,
	kind: SymbolKind,
	parent: Parent | null,
	rangeNode: SyntaxNode,
	nameNode: SyntaxNode | null | undefined,
	signature: string | null,
	doc: string | null,
	exported: boolean,
): void {
	const fqn = fqnJoin(parent, name);
	out.push({
		id: symbolId(file, fqn, kind),
		name,
		kind,
		file,
		range: toRange(rangeNode),
		name_range: nameNode ? toRange(nameNode) : toRange(rangeNode),
		parent_id: parent?.id,
		signature: signature ?? undefined,
		docstring: doc ?? undefined,
		exported,
	});
}

function isFnNode(node: SyntaxNode): boolean {
	return node.type === "arrow_function" || node.type === "function_expression" || node.type === "generator_function";
}

function isAccessor(node: SyntaxNode): boolean {
	for (let i = 0; i < node.childCount; i++) {
		const t = node.child(i)!.type;
		if (t === "get" || t === "set") return true;
	}
	return false;
}

function extractFnSig(node: SyntaxNode): string | null {
	const params = node.childForFieldName("parameters");
	if (!params) return null;
	const ret = node.childForFieldName("return_type");
	let sig = params.text;
	if (ret) sig += `: ${ret.text.replace(/^:\s*/, "")}`;
	return sig;
}

function classSig(node: SyntaxNode): string | null {
	const parts: string[] = [];
	for (let i = 0; i < node.namedChildCount; i++) {
		const c = node.namedChild(i)!;
		if (c.type === "class_heritage") parts.push(c.text);
	}
	return parts.length > 0 ? parts.join(" ") : null;
}

function docstring(node: SyntaxNode): string | null {
	const prev = node.previousNamedSibling;
	if (prev?.type === "comment" && prev.text.startsWith("/**")) return prev.text;
	return null;
}

function toRange(node: SyntaxNode): Range {
	return {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};
}

function fqnJoin(parent: Parent | null, name: string): string {
	return parent ? `${parent.fqn}.${name}` : name;
}
