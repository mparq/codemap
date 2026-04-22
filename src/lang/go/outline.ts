import type { OutlineSymbol, SymbolKind } from "../../types/schema.js";
import { symbolId } from "../../util/hash.js";
import type Parser from "tree-sitter";
import { extractTypeName } from "./ast.js";
import { pushSymbol, type Parent } from "../outline-helpers.js";

type SyntaxNode = Parser.SyntaxNode;

/**
 * Extract outline symbols from a Go source file.
 *
 * Two-pass approach:
 *   1. Walk top-level declarations to collect types (structs, interfaces, etc.),
 *      functions, constants, variables.
 *   2. Walk method_declarations and parent them to receiver struct types.
 */
export function extractSymbols(tree: Parser.Tree, _source: string, filePath: string): OutlineSymbol[] {
	const symbols: OutlineSymbol[] = [];
	const root = tree.rootNode;

	// First pass: collect all type, function, const, var declarations
	for (let i = 0; i < root.childCount; i++) {
		const node = root.child(i)!;
		visitTopLevel(node, filePath, symbols);
	}

	// Build a map of type names → symbol info for method parenting
	const typesByName = new Map<string, Parent>();
	for (const sym of symbols) {
		if (sym.kind === "class" || sym.kind === "interface" || sym.kind === "type") {
			typesByName.set(sym.name, { fqn: sym.name, id: sym.id });
		}
	}

	// Second pass: attach methods to their receiver types
	for (let i = 0; i < root.childCount; i++) {
		const node = root.child(i)!;
		if (node.type === "method_declaration") {
			visitMethod(node, filePath, typesByName, symbols);
		}
	}

	return symbols;
}

function visitTopLevel(node: SyntaxNode, file: string, out: OutlineSymbol[]): void {
	switch (node.type) {
		case "function_declaration": {
			const name = node.childForFieldName("name")?.text ?? "anonymous";
			pushSymbol(out, file, name, "function", null, node, node.childForFieldName("name"), extractFnSig(node), docstring(node), isExported(name));
			break;
		}

		case "type_declaration": {
			// type_declaration contains one or more type_spec children
			for (let i = 0; i < node.namedChildCount; i++) {
				const spec = node.namedChild(i)!;
				if (spec.type !== "type_spec") continue;
				visitTypeSpec(spec, file, node, out);
			}
			break;
		}

		case "const_declaration": {
			visitConstOrVar(node, file, "variable", out);
			break;
		}

		case "var_declaration": {
			visitConstOrVar(node, file, "variable", out);
			break;
		}
	}
}

function visitTypeSpec(spec: SyntaxNode, file: string, outer: SyntaxNode, out: OutlineSymbol[]): void {
	const nameNode = spec.childForFieldName("name");
	const typeNode = spec.childForFieldName("type");
	const name = nameNode?.text ?? "anonymous";
	const exported = isExported(name);

	if (typeNode?.type === "struct_type") {
		const fqn = name;
		const id = symbolId(file, fqn, "class");
		pushSymbol(out, file, name, "class", null, outer, nameNode, null, docstring(outer), exported);
		// Extract struct fields
		const body = typeNode.namedChildren.find((c) => c.type === "field_declaration_list");
		if (body) {
			walkStructFields(body, file, { fqn, id }, out);
		}
	} else if (typeNode?.type === "interface_type") {
		const fqn = name;
		const id = symbolId(file, fqn, "interface");
		pushSymbol(out, file, name, "interface", null, outer, nameNode, null, docstring(outer), exported);
		// Extract interface methods
		walkInterfaceMethods(typeNode, file, { fqn, id }, out);
	} else {
		// Type alias: type UserId string, type Status int
		pushSymbol(out, file, name, "type", null, outer, nameNode, null, docstring(outer), exported);
	}
}

function walkStructFields(body: SyntaxNode, file: string, parent: Parent, out: OutlineSymbol[]): void {
	for (let i = 0; i < body.namedChildCount; i++) {
		const field = body.namedChild(i)!;
		if (field.type !== "field_declaration") continue;
		const nameNode = field.childForFieldName("name");
		if (!nameNode) continue; // embedded type, skip
		const name = nameNode.text;
		// Store the field's type name as the signature so call resolution can
		// extract struct field types from outline symbols across files.
		const typeNode = field.childForFieldName("type");
		const fieldTypeSig = typeNode ? extractTypeName(typeNode) : null;
		pushSymbol(out, file, name, "property", parent, field, nameNode, fieldTypeSig, docstring(field), isExported(name));
	}
}

function walkInterfaceMethods(iface: SyntaxNode, file: string, parent: Parent, out: OutlineSymbol[]): void {
	for (let i = 0; i < iface.namedChildCount; i++) {
		const member = iface.namedChild(i)!;
		if (member.type === "method_elem") {
			const nameNode = member.childForFieldName("name");
			if (!nameNode) continue;
			const name = nameNode.text;
			pushSymbol(out, file, name, "method", parent, member, nameNode, extractFnSig(member), null, isExported(name));
		}
	}
}

function visitMethod(node: SyntaxNode, file: string, typesByName: Map<string, Parent>, out: OutlineSymbol[]): void {
	const nameNode = node.childForFieldName("name");
	const name = nameNode?.text ?? "anonymous";

	// Extract receiver type name
	const receiver = node.childForFieldName("receiver");
	let receiverType: string | null = null;
	if (receiver) {
		receiverType = extractReceiverTypeName(receiver);
	}

	const parent = receiverType ? typesByName.get(receiverType) ?? null : null;
	pushSymbol(out, file, name, "method", parent, node, nameNode, extractFnSig(node), docstring(node), isExported(name));
}

function extractReceiverTypeName(receiver: SyntaxNode): string | null {
	for (let i = 0; i < receiver.namedChildCount; i++) {
		const param = receiver.namedChild(i)!;
		if (param.type !== "parameter_declaration") continue;
		const typeNode = param.childForFieldName("type");
		if (!typeNode) continue;
		return extractTypeName(typeNode);
	}
	return null;
}

function visitConstOrVar(node: SyntaxNode, file: string, kind: SymbolKind, out: OutlineSymbol[]): void {
	for (let i = 0; i < node.namedChildCount; i++) {
		const spec = node.namedChild(i)!;
		if (spec.type !== "const_spec" && spec.type !== "var_spec") continue;
		const nameNode = spec.childForFieldName("name");
		if (!nameNode) continue;
		const name = nameNode.text;
		pushSymbol(out, file, name, kind, null, spec, nameNode, null, docstring(node), isExported(name));
	}
}

// -- helpers --

/** In Go, exported names start with an uppercase letter */
function isExported(name: string): boolean {
	return name.length > 0 && name[0] === name[0].toUpperCase() && name[0] !== name[0].toLowerCase();
}

function extractFnSig(node: SyntaxNode): string | null {
	const params = node.childForFieldName("parameters");
	if (!params) return null;
	const result = node.childForFieldName("result");
	let sig = params.text;
	if (result) sig += ` ${result.text}`;
	return sig;
}

function docstring(node: SyntaxNode): string | null {
	const prev = node.previousNamedSibling;
	if (prev?.type === "comment" && prev.text.startsWith("//")) return prev.text;
	return null;
}
