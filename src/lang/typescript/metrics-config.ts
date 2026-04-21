import type { MetricsConfig } from "../plugin.js";

export const metricsConfig: MetricsConfig = {
	branchingTypes: new Set([
		"if_statement",
		"for_statement",
		"for_in_statement",
		"while_statement",
		"do_statement",
		"catch_clause",
		"ternary_expression",
	]),
	caseTypes: new Set(["switch_case"]),
	nestingTypes: new Set([
		"if_statement",
		"for_statement",
		"for_in_statement",
		"while_statement",
		"do_statement",
		"switch_statement",
		"try_statement",
	]),
	fnTypes: new Set([
		"function_declaration",
		"arrow_function",
		"function_expression",
		"method_definition",
		"generator_function_declaration",
	]),
	commentType: "comment",
	logicalOperators: new Set(["&&", "||", "??"]),
	binaryExpressionType: "binary_expression",
};
