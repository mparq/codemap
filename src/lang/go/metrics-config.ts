import type { MetricsConfig } from "../plugin.js";

export const metricsConfig: MetricsConfig = {
	branchingTypes: new Set([
		"if_statement",
		"for_statement",         // Go only has "for" (no while/do-while)
		"communication_case",    // select case (channel operations)
		"expression_case",       // type switch case
	]),
	caseTypes: new Set([
		"expression_case",       // switch case
		"type_case",             // type switch case
		"communication_case",    // select case
	]),
	nestingTypes: new Set([
		"if_statement",
		"for_statement",
		"switch_statement",
		"type_switch_statement",
		"select_statement",
	]),
	fnTypes: new Set([
		"function_declaration",
		"method_declaration",
		"func_literal",
	]),
	commentType: "comment",
	logicalOperators: new Set(["&&", "||"]),
	binaryExpressionType: "binary_expression",
};
