// Fixture for testing reference edge extraction.

type NodeType = string;

const Q_FUNC = "(function_declaration) @decl";
const Q_CLASS = "(class_declaration) @decl";

function isExported(name: string): boolean {
	return name[0] === name[0].toUpperCase();
}

function extractSig(node: NodeType): string {
	return node;
}

// Object with shorthand properties — should produce reference edges
const config = {
	isExported,
	extractSig,
};

// Object with explicit property values — should produce reference edges
const queries = {
	func: Q_FUNC,
	cls: Q_CLASS,
};

// Function that references other symbols by passing them
function process(items: NodeType[]): void {
	items.forEach(extractSig);
}

// Array containing references
const handlers = [isExported, extractSig];

// Type reference
function check(t: NodeType): boolean {
	return t.length > 0;
}

export { config, queries, process, handlers, check };
