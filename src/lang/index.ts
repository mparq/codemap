// Static plugin registration.
// Replace with dynamic scan (e.g., require("codemap-lang-*")) later.

import { registerPlugin } from "./registry.js";
import { typescriptPlugin, tsxPlugin } from "./typescript/plugin.js";
import { goPlugin } from "./go/plugin.js";

registerPlugin(typescriptPlugin);
registerPlugin(tsxPlugin);
registerPlugin(goPlugin);

export { pluginForFile, pluginForId, supportedExtensions, allPlugins } from "./registry.js";
export type { LanguagePlugin, ImportMap, MetricsConfig, ModuleNodeIndex } from "./plugin.js";
