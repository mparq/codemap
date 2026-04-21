import type { GraphEdge, OutlineSymbol, Range } from "../types/schema.js";
import type { SyntaxNode } from "./parser.js";

/**
 * Extract call-graph edges from a parsed file.
 *
 * Strategy: walk every function/method body, find call_expression nodes,
 * resolve the callee to a symbol ID using:
 *   1. File-local symbols (same file, same scope or top-level)
 *   2. Import specifiers → exported symbols in the target file
 *   3. this.method() → methods in the enclosing class
 */
export function extractCallEdges(
	rootNode: SyntaxNode,
	fileSymbols: OutlineSymbol[],
	filePath: string,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): GraphEdge[] {
	const edges: GraphEdge[] = [];

	// Index local symbols by name for quick lookup
	const localByName = new Map<string, OutlineSymbol[]>();
	for (const sym of fileSymbols) {
		const list = localByName.get(sym.name) ?? [];
		list.push(sym);
		localByName.set(sym.name, list);
	}

	// Index classes by name (file-local + imported) for type-based resolution
	const classesByName = new Map<string, OutlineSymbol>();
	for (const sym of fileSymbols) {
		if (sym.kind === "class") classesByName.set(sym.name, sym);
	}
	// Imported classes
	for (const [localName, imp] of importMap) {
		const targetSyms = allSymbolsByFile.get(imp.file);
		if (!targetSyms) continue;
		const importedName = imp.imported === "default" ? localName : imp.imported;
		const cls = targetSyms.find((s) => s.kind === "class" && s.name === importedName && s.exported);
		if (cls) classesByName.set(localName, cls);
	}

	// Build class property type map from the AST: classId → { propName → typeName }
	const rawClassPropTypes = buildClassPropertyTypes(rootNode);
	// Remap from className → classId
	const classPropertyTypes = new Map<string, Map<string, string>>();
	for (const [className, propTypes] of rawClassPropTypes) {
		const cls = classesByName.get(className);
		if (cls) classPropertyTypes.set(cls.id, propTypes);
	}

	// Walk all function-like bodies
	const emptyTypeMap = new Map<string, string>();
	walkForCalls(
		rootNode,
		null,
		emptyTypeMap,
		fileSymbols,
		localByName,
		importMap,
		allSymbolsByFile,
		classesByName,
		classPropertyTypes,
		filePath,
		edges,
	);
	return edges;
}

function walkForCalls(
	node: SyntaxNode,
	enclosingSymbol: OutlineSymbol | null,
	typeMap: Map<string, string>,
	fileSymbols: OutlineSymbol[],
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	classesByName: Map<string, OutlineSymbol>,
	classPropertyTypes: Map<string, Map<string, string>>,
	filePath: string,
	edges: GraphEdge[],
): void {
	// When entering a function/method body, update enclosingSymbol and build type map
	const newEnclosing = matchEnclosingSymbol(node, fileSymbols) ?? enclosingSymbol;
	let currentTypeMap = typeMap;
	if (newEnclosing && newEnclosing !== enclosingSymbol) {
		// New function scope — build a fresh type map from parameters + local vars
		currentTypeMap = buildTypeMap(node, typeMap);
	}

	if (node.type === "call_expression") {
		if (newEnclosing) {
			const callEdge = resolveCall(
				node,
				newEnclosing,
				fileSymbols,
				localByName,
				importMap,
				allSymbolsByFile,
				classesByName,
				classPropertyTypes,
				currentTypeMap,
				filePath,
			);
			if (callEdge) edges.push(callEdge);
		}
	}

	// JSX element usage: <Component /> and <Component>...</Component>
	// Treat as a call from the enclosing function to the component
	if (node.type === "jsx_self_closing_element" || node.type === "jsx_opening_element") {
		if (newEnclosing) {
			const jsxEdge = resolveJsxElement(
				node,
				newEnclosing,
				localByName,
				importMap,
				allSymbolsByFile,
				filePath,
			);
			if (jsxEdge) edges.push(jsxEdge);
		}
	}

	for (let i = 0; i < node.childCount; i++) {
		walkForCalls(
			node.child(i)!,
			newEnclosing,
			currentTypeMap,
			fileSymbols,
			localByName,
			importMap,
			allSymbolsByFile,
			classesByName,
			classPropertyTypes,
			filePath,
			edges,
		);
	}
}

/** Build a type map for a function scope: identifier → class name */
function buildTypeMap(fnNode: SyntaxNode, parentMap: Map<string, string>): Map<string, string> {
	const map = new Map(parentMap);

	// Scan parameters for type annotations
	const params = fnNode.childForFieldName("parameters");
	if (params) {
		for (let i = 0; i < params.namedChildCount; i++) {
			const param = params.namedChild(i)!;
			if (param.type === "required_parameter" || param.type === "optional_parameter") {
				const name = param.childForFieldName("pattern")?.text ?? param.childForFieldName("name")?.text;
				const typeNode = param.childForFieldName("type");
				if (name && typeNode) {
					const typeName = extractSimpleTypeName(typeNode);
					if (typeName) map.set(name, typeName);
				}
			}
		}
	}

	// Scan body for variable declarations with type annotations or new expressions
	const body = fnNode.childForFieldName("body");
	if (body) scanBodyForTypes(body, map);

	return map;
}

/** Scan a block for variable declarations that reveal types */
function scanBodyForTypes(node: SyntaxNode, map: Map<string, string>): void {
	for (let i = 0; i < node.childCount; i++) {
		const child = node.child(i)!;
		if (child.type === "lexical_declaration" || child.type === "variable_declaration") {
			for (let j = 0; j < child.namedChildCount; j++) {
				const decl = child.namedChild(j)!;
				if (decl.type === "variable_declarator") {
					const name = decl.childForFieldName("name")?.text;
					if (!name) continue;

					// Check type annotation: const x: Foo = ...
					const typeNode = decl.childForFieldName("type");
					if (typeNode) {
						const typeName = extractSimpleTypeName(typeNode);
						if (typeName) {
							map.set(name, typeName);
							continue;
						}
					}

					// Check new expression: const x = new Foo()
					const value = decl.childForFieldName("value");
					if (value?.type === "new_expression") {
						const ctor = value.childForFieldName("constructor")?.text;
						if (ctor) map.set(name, ctor);
					}
				}
			}
		}
		// Don't recurse into nested functions — they get their own scope
		if (!isFnLike(child)) {
			scanBodyForTypes(child, map);
		}
	}
}

/** Extract a simple type name from a type annotation node (e.g., `: Foo` → "Foo") */
function extractSimpleTypeName(typeNode: SyntaxNode): string | null {
	// type_annotation → ": TypeName"
	// The actual type is a child — look for type_identifier
	for (let i = 0; i < typeNode.namedChildCount; i++) {
		const child = typeNode.namedChild(i)!;
		if (child.type === "type_identifier") return child.text;
	}
	return null;
}

/**
 * Scan the AST for class declarations and extract property/getter return types.
 * Returns classId → Map<propertyName, typeName>
 */
function buildClassPropertyTypes(rootNode: SyntaxNode): Map<string, Map<string, string>> {
	const result = new Map<string, Map<string, string>>();
	scanForClasses(rootNode, result);
	return result;
}

function scanForClasses(node: SyntaxNode, result: Map<string, Map<string, string>>): void {
	if (node.type === "class_declaration" || node.type === "abstract_class_declaration") {
		const body = node.childForFieldName("body");
		if (body) {
			// We need the class symbol ID — compute it the same way outline does
			const nameNode = node.childForFieldName("name");
			if (nameNode) {
				// We'll key by class name since we don't have the symbol ID during AST scan.
				// The caller maps className → classId later.
				const propTypes = new Map<string, string>();
				scanClassBodyForTypes(body, propTypes);
				if (propTypes.size > 0) {
					// Store by class name temporarily — resolve to ID later
					result.set(nameNode.text, propTypes);
				}
			}
		}
	}
	for (let i = 0; i < node.childCount; i++) {
		scanForClasses(node.child(i)!, result);
	}
}

function scanClassBodyForTypes(body: SyntaxNode, propTypes: Map<string, string>): void {
	for (let i = 0; i < body.namedChildCount; i++) {
		const member = body.namedChild(i)!;

		// Property definitions: private _session: AgentSession;
		if (member.type === "public_field_definition" || member.type === "property_definition") {
			const name = member.childForFieldName("name")?.text;
			const typeNode = member.childForFieldName("type");
			if (name && typeNode) {
				const typeName = extractSimpleTypeName(typeNode);
				if (typeName) propTypes.set(name, typeName);
			}
		}

		// Getter return types: get session(): AgentSession { ... }
		if (member.type === "method_definition") {
			let isGetter = false;
			for (let j = 0; j < member.childCount; j++) {
				if (member.child(j)!.type === "get") {
					isGetter = true;
					break;
				}
			}
			if (isGetter) {
				const name = member.childForFieldName("name")?.text;
				const retType = member.childForFieldName("return_type");
				if (name && retType) {
					const typeName = extractSimpleTypeName(retType);
					if (typeName) propTypes.set(name, typeName);
				}
			}
		}
	}
}

function isFnLike(node: SyntaxNode): boolean {
	return (
		node.type === "function_declaration" ||
		node.type === "method_definition" ||
		node.type === "arrow_function" ||
		node.type === "function_expression" ||
		node.type === "generator_function_declaration"
	);
}

/** Match a node to an outline symbol if it's a function/method declaration */
function matchEnclosingSymbol(node: SyntaxNode, fileSymbols: OutlineSymbol[]): OutlineSymbol | null {
	const fnTypes = new Set([
		"function_declaration",
		"method_definition",
		"arrow_function",
		"function_expression",
		"generator_function_declaration",
	]);

	if (!fnTypes.has(node.type)) return null;

	// For named declarations, match by name + line
	const nameNode = node.childForFieldName("name");
	if (nameNode) {
		const name = nameNode.text;
		const line = node.startPosition.row;
		return (
			fileSymbols.find(
				(s) =>
					s.name === name &&
					(s.kind === "function" || s.kind === "method") &&
					s.range.start.line <= line &&
					s.range.end.line >= line,
			) ?? null
		);
	}

	// For arrow functions assigned to variables, the parent is variable_declarator
	if (node.type === "arrow_function" || node.type === "function_expression") {
		const parent = node.parent;
		if (parent?.type === "variable_declarator") {
			const varName = parent.childForFieldName("name")?.text;
			if (varName) {
				return (
					fileSymbols.find((s) => s.name === varName && (s.kind === "function" || s.kind === "method")) ?? null
				);
			}
		}
		// Arrow on class field
		if (parent?.type === "property_definition" || parent?.type === "public_field_definition") {
			const propName = parent.childForFieldName("name")?.text;
			if (propName) {
				return fileSymbols.find((s) => s.name === propName && s.kind === "method") ?? null;
			}
		}
	}

	return null;
}

function resolveCall(
	callNode: SyntaxNode,
	caller: OutlineSymbol,
	fileSymbols: OutlineSymbol[],
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	classesByName: Map<string, OutlineSymbol>,
	classPropertyTypes: Map<string, Map<string, string>>,
	typeMap: Map<string, string>,
	filePath: string,
): GraphEdge | null {
	const fnNode = callNode.childForFieldName("function");
	if (!fnNode) return null;

	let callee: OutlineSymbol | null = null;

	if (fnNode.type === "identifier") {
		callee = resolveIdentifier(fnNode.text, caller, localByName, importMap, allSymbolsByFile);
	} else if (fnNode.type === "member_expression") {
		callee = resolveMemberExpression(
			fnNode,
			caller,
			fileSymbols,
			localByName,
			importMap,
			allSymbolsByFile,
			classesByName,
			classPropertyTypes,
			typeMap,
		);
	}

	if (!callee || callee.id === caller.id) return null;

	const range: Range = {
		start: { line: callNode.startPosition.row, column: callNode.startPosition.column },
		end: { line: callNode.endPosition.row, column: callNode.endPosition.column },
	};

	return {
		src_id: caller.id,
		dst_id: callee.id,
		kind: "call",
		src_file: caller.file,
		dst_file: callee.file,
		specifiers: [],
		site: { file: filePath, range },
	};
}

/** Resolve a JSX element like <Component /> to a call edge */
function resolveJsxElement(
	node: SyntaxNode,
	caller: OutlineSymbol,
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	filePath: string,
): GraphEdge | null {
	const nameNode = node.childForFieldName("name");
	if (!nameNode) return null;

	let callee: OutlineSymbol | null = null;

	if (nameNode.type === "identifier") {
		// Skip native HTML elements (lowercase)
		const name = nameNode.text;
		if (name[0] !== name[0].toUpperCase()) return null;
		callee = resolveJsxIdentifier(name, caller, localByName, importMap, allSymbolsByFile);
	} else if (nameNode.type === "member_expression") {
		// <UI.Button /> — namespace import usage
		const obj = nameNode.childForFieldName("object");
		const prop = nameNode.childForFieldName("property");
		if (obj?.type === "identifier" && prop) {
			const imp = importMap.get(obj.text);
			if (imp && imp.imported === "*") {
				callee = resolveImportedSymbol(imp.file, prop.text, allSymbolsByFile);
			}
		}
	}

	if (!callee || callee.id === caller.id) return null;

	const range: Range = {
		start: { line: node.startPosition.row, column: node.startPosition.column },
		end: { line: node.endPosition.row, column: node.endPosition.column },
	};

	return {
		src_id: caller.id,
		dst_id: callee.id,
		kind: "call",
		src_file: caller.file,
		dst_file: callee.file,
		specifiers: [],
		site: { file: filePath, range },
	};
}

/** Resolve a JSX component name to a symbol (functions and classes, not just functions/methods) */
function resolveJsxIdentifier(
	name: string,
	caller: OutlineSymbol,
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): OutlineSymbol | null {
	// 1. Check local symbols — components can be functions, classes, or variables (arrow fn components)
	const locals = localByName.get(name);
	if (locals) {
		const match = locals.find(
			(s) => (s.kind === "function" || s.kind === "class" || s.kind === "variable") && s.id !== caller.id,
		);
		if (match) return match;
	}

	// 2. Check imports
	const imp = importMap.get(name);
	if (imp) {
		return resolveImportedSymbol(imp.file, imp.imported, allSymbolsByFile);
	}

	return null;
}

/** Resolve a simple identifier call: foo() */
function resolveIdentifier(
	name: string,
	caller: OutlineSymbol,
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): OutlineSymbol | null {
	// 1. Check local symbols (prefer functions/methods, skip the caller itself)
	const locals = localByName.get(name);
	if (locals) {
		const match = locals.find((s) => (s.kind === "function" || s.kind === "method") && s.id !== caller.id);
		if (match) return match;
	}

	// 2. Check imports
	const imp = importMap.get(name);
	if (imp) {
		return resolveImportedSymbol(imp.file, imp.imported, allSymbolsByFile);
	}

	return null;
}

/** Resolve a member expression call: obj.method() or this.method() */
function resolveMemberExpression(
	node: SyntaxNode,
	caller: OutlineSymbol,
	fileSymbols: OutlineSymbol[],
	localByName: Map<string, OutlineSymbol[]>,
	importMap: Map<string, { file: string; imported: string }>,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
	classesByName: Map<string, OutlineSymbol>,
	classPropertyTypes: Map<string, Map<string, string>>,
	typeMap: Map<string, string>,
): OutlineSymbol | null {
	const obj = node.childForFieldName("object");
	const prop = node.childForFieldName("property");
	if (!obj || !prop) return null;

	const methodName = prop.text;

	// this.method() → resolve within the same class
	if (obj.type === "this") {
		const classParent = fileSymbols.find((s) => s.kind === "class" && s.id === caller.parent_id);
		if (classParent) {
			return findMethodOnClass(classParent, methodName, fileSymbols, allSymbolsByFile);
		}
		return null;
	}

	// Chained member expression: this.foo.bar() or obj.foo.bar()
	// Resolve the intermediate type, then find the method on that type
	if (obj.type === "member_expression") {
		const resolvedType = resolveExpressionType(obj, caller, fileSymbols, classesByName, classPropertyTypes, typeMap);
		if (resolvedType) {
			const cls = classesByName.get(resolvedType);
			if (cls) {
				return findMethodOnClass(cls, methodName, fileSymbols, allSymbolsByFile);
			}
		}
		return null;
	}

	if (obj.type === "identifier") {
		const objName = obj.text;

		// Namespace import: import * as X from "..."; X.foo()
		const imp = importMap.get(objName);
		if (imp && imp.imported === "*") {
			return resolveImportedSymbol(imp.file, methodName, allSymbolsByFile);
		}

		// Type-based resolution: check if we know the type of this identifier
		const typeName = typeMap.get(objName);
		if (typeName) {
			const cls = classesByName.get(typeName);
			if (cls) {
				const method = findMethodOnClass(cls, methodName, fileSymbols, allSymbolsByFile);
				if (method) return method;
			}
		}

		// Direct class name reference: ClassName.staticMethod() or local class instance
		const locals = localByName.get(objName);
		if (locals) {
			const cls = locals.find((s) => s.kind === "class");
			if (cls) {
				return findMethodOnClass(cls, methodName, fileSymbols, allSymbolsByFile);
			}
		}
	}

	return null;
}

/**
 * Resolve the type of a member expression like `this.session` or `foo.bar`.
 * Returns the class name if it can be determined, null otherwise.
 */
function resolveExpressionType(
	node: SyntaxNode,
	caller: OutlineSymbol,
	fileSymbols: OutlineSymbol[],
	classesByName: Map<string, OutlineSymbol>,
	classPropertyTypes: Map<string, Map<string, string>>,
	typeMap: Map<string, string>,
): string | null {
	if (node.type === "this") return null; // `this` alone doesn't resolve to a named type here

	if (node.type === "identifier") {
		return typeMap.get(node.text) ?? null;
	}

	if (node.type === "member_expression") {
		const obj = node.childForFieldName("object");
		const prop = node.childForFieldName("property");
		if (!obj || !prop) return null;

		// this.property → look up property type from the class
		if (obj.type === "this") {
			const classParent = fileSymbols.find((s) => s.kind === "class" && s.id === caller.parent_id);
			if (classParent) {
				const propTypes = classPropertyTypes.get(classParent.id);
				if (propTypes) return propTypes.get(prop.text) ?? null;
			}
			return null;
		}

		// For deeper chains, resolve the object type first, then look up the property
		const objType = resolveExpressionType(obj, caller, fileSymbols, classesByName, classPropertyTypes, typeMap);
		if (objType) {
			const cls = classesByName.get(objType);
			if (cls) {
				const propTypes = classPropertyTypes.get(cls.id);
				if (propTypes) return propTypes.get(prop.text) ?? null;
			}
		}
	}

	return null;
}

/** Find a method or property on a class, checking both local symbols and the class's source file */
function findMethodOnClass(
	cls: OutlineSymbol,
	methodName: string,
	fileSymbols: OutlineSymbol[],
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): OutlineSymbol | null {
	// Check local symbols first (class defined in this file)
	const local = fileSymbols.find(
		(s) => s.parent_id === cls.id && s.name === methodName && (s.kind === "method" || s.kind === "property"),
	);
	if (local) return local;

	// Check the class's source file (imported class)
	const targetSyms = allSymbolsByFile.get(cls.file);
	if (targetSyms) {
		return (
			targetSyms.find(
				(s) => s.parent_id === cls.id && s.name === methodName && (s.kind === "method" || s.kind === "property"),
			) ?? null
		);
	}
	return null;
}

/** Resolve an imported symbol by file and exported name */
function resolveImportedSymbol(
	file: string,
	importedName: string,
	allSymbolsByFile: Map<string, OutlineSymbol[]>,
): OutlineSymbol | null {
	const targetSymbols = allSymbolsByFile.get(file);
	if (!targetSymbols) return null;

	if (importedName === "default") {
		// Find the default export — heuristic: the first exported symbol
		return targetSymbols.find((s) => s.exported && !s.parent_id) ?? null;
	}

	return (
		targetSymbols.find(
			(s) =>
				s.name === importedName &&
				s.exported &&
				(s.kind === "function" || s.kind === "method" || s.kind === "class"),
		) ?? null
	);
}
