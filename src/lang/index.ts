// Language definitions → plugins via the generic engine.

import { registerPlugin } from "./registry.js";
import { makePluginFromDefinition } from "./plugin-from-def.js";
import { typescriptDef, tsxDef } from "./definitions/typescript.js";
import { goDef } from "./definitions/go.js";
import { luaDef } from "./definitions/lua.js";
import { pythonDef } from "./definitions/python.js";

registerPlugin(makePluginFromDefinition(typescriptDef));
registerPlugin(makePluginFromDefinition(tsxDef));
registerPlugin(makePluginFromDefinition(goDef));
registerPlugin(makePluginFromDefinition(luaDef));
registerPlugin(makePluginFromDefinition(pythonDef));

export { pluginForFile, pluginForId, supportedExtensions, allPlugins } from "./registry.js";
export type { LanguagePlugin, ImportMap, MetricsConfig, ModuleNodeIndex } from "./plugin.js";
