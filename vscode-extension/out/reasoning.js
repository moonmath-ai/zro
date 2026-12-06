"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.MODEL_CONFIG_REASONING_EFFORT = void 0;
exports.levelLabel = levelLabel;
exports.buildReasoningConfigurationSchema = buildReasoningConfigurationSchema;
exports.effortFromModelConfiguration = effortFromModelConfiguration;
exports.readEffortSettings = readEffortSettings;
exports.resolveEffort = resolveEffort;
exports.effortForRequest = effortForRequest;
exports.setEffort = setEffort;
exports.promptForEffort = promptForEffort;
exports.effortLabel = effortLabel;
const vscode = __importStar(require("vscode"));
const constants_js_1 = require("./constants.js");
/**
 * Reasoning-effort resolution.
 *
 * VS Code's `languageModelChatProviders` API has no reasoning surface — no
 * thinking response part, no per-request effort field, and `modelOptions` is
 * set by the *caller* (Copilot Chat), not the user. So the extension owns the
 * effort UI: a global setting (`zro.reasoningEffort`), an optional per-model
 * override map (`zro.reasoningEffortByModel`), and a picker command / dashboard
 * control that write those settings.
 *
 * On the wire the effort travels as `reasoning_effort: "<level id>"` on
 * /v1/chat/completions, using the native level ids the proxy advertises
 * ("none", "low", "high", "max", …) — the same token OpenAI-compatible
 * harnesses send through `openCodeOptions.reasoningEffort`. When the resolved
 * value is `default` (or no value is set at all), the key is omitted so the
 * proxy applies the model's native `defaultLevel`.
 *
 * Newer VS Code builds add the missing surface: a model can carry a
 * `configurationSchema` on its chat info, the workbench then renders a
 * "Thinking Effort" picker inside the model picker (group "navigation"), and
 * the chosen value comes back on the request as
 * `options.modelConfiguration.reasoningEffort`. `toChatInfo` attaches that
 * schema when a model advertises reasoning levels; the extension settings
 * remain as the fallback on builds without the surface.
 *
 * Levels live on the model's own row — no duplicated entries per level. The
 * row's dropdown sets `options.modelConfiguration.reasoningEffort`, and the
 * precedence for a request is: that choice → per-model override → global setting
 * → the model's native default. All of this is `default`-friendly: when nothing
 * applies, `reasoning_effort` is omitted from the request.
 */
/** Key of the reasoning-effort property in the model configuration schema. */
exports.MODEL_CONFIG_REASONING_EFFORT = "reasoningEffort";
/**
 * Short label for a level id, used as the dropdown item's label so the list
 * reads better than the raw id ("none" → "No thinking").
 */
function levelLabel(level) {
    if (level === "none")
        return "No thinking";
    return level.charAt(0).toUpperCase() + level.slice(1);
}
/**
 * The per-model configuration schema VS Code renders as the in-picker
 * "Thinking Effort" dropdown. Mirrors the shape Copilot Chat builds for its
 * own models: an enum of the model's level ids, defaulting to the catalog's
 * native default level. `group: "navigation"` promotes it from the
 * "Configure Model…" dialog to the quick dropdown beside the model picker.
 * Returns undefined for models without reasoning levels.
 */
function buildReasoningConfigurationSchema(reasoning) {
    if (!reasoning?.levels?.length)
        return undefined;
    return {
        properties: {
            [exports.MODEL_CONFIG_REASONING_EFFORT]: {
                type: "string",
                title: "Thinking Effort",
                enum: reasoning.levels.map((level) => level.id),
                // Labels + tooltips for each dropdown item, so the row's dropdown reads
                // "No thinking" rather than "none".
                enumItemLabels: reasoning.levels.map((level) => levelLabel(level.id)),
                enumDescriptions: reasoning.levels.map((level) => level.description),
                default: reasoning.defaultLevel,
                group: "navigation",
            },
        },
    };
}
/**
 * Extract the user's in-picker effort choice from the request options.
 * `modelConfiguration` mirrors back the values selected in the schema-driven
 * UI; anything that isn't a known level id for this model is ignored (the
 * extension settings then apply instead).
 */
function effortFromModelConfiguration(modelConfiguration, reasoning) {
    if (!reasoning?.levels?.length)
        return null;
    if (!modelConfiguration || typeof modelConfiguration !== "object")
        return null;
    const value = modelConfiguration[exports.MODEL_CONFIG_REASONING_EFFORT];
    if (typeof value !== "string" || !value)
        return null;
    return reasoning.levels.some((level) => level.id === value) ? value : null;
}
/** Read the raw configured values (global default + per-model overrides). */
function readEffortSettings() {
    const config = vscode.workspace.getConfiguration(constants_js_1.CONFIG_SECTION);
    const globalRaw = config.get(constants_js_1.SETTING_REASONING_EFFORT);
    const perModelRaw = config.get(constants_js_1.SETTING_REASONING_EFFORT_BY_MODEL);
    return {
        global: typeof globalRaw === "string" ? globalRaw : constants_js_1.EFFORT_DEFAULT,
        perModel: perModelRaw && typeof perModelRaw === "object" ? { ...perModelRaw } : {},
    };
}
/**
 * Resolve the effort to apply for a model. Per-model override beats the global
 * setting; anything not understood is treated as "unset". Returns the level to
 * send plus where it came from — `source: "server"` means omit the param and
 * let the proxy use the model's native default.
 */
function resolveEffort(modelId, reasoning, settings = readEffortSettings()) {
    // A model that advertises no levels can't reason at all: nothing is sent, so
    // report "server" rather than attributing it to a setting that has no effect.
    if (!reasoning?.levels?.length) {
        return { level: null, source: "server" };
    }
    const perModel = settings.perModel[modelId];
    if (perModel && perModel !== constants_js_1.EFFORT_DEFAULT) {
        return { level: clampToModel(reasoning, perModel), source: "model" };
    }
    if (settings.global && settings.global !== constants_js_1.EFFORT_DEFAULT) {
        return { level: clampToModel(reasoning, settings.global), source: "global" };
    }
    return { level: null, source: "server" };
}
/**
 * Nearest supported level to a user-configured value. Exact match first;
 * otherwise fall back to the block's default level, or null when there are no
 * reasoning levels.
 */
function clampToModel(reasoning, effort) {
    if (!reasoning?.levels?.length)
        return null;
    const levels = reasoning.levels;
    if (levels.some((level) => level.id === effort))
        return effort;
    // Tolerate reasonable aliases that come from other hosts' effort vocabularies.
    const aliases = {
        off: "none",
        disabled: "none",
        enabled: reasoning.defaultLevel,
    };
    const aliased = aliases[effort];
    if (aliased && levels.some((level) => level.id === aliased))
        return aliased;
    return reasoning.defaultLevel;
}
/**
 * What should be sent on the wire for a model, given the current settings.
 * Returns null when the parameter should be omitted.
 */
function effortForRequest(modelId, reasoning) {
    if (!reasoning?.levels.length)
        return null;
    return resolveEffort(modelId, reasoning).level;
}
/** Persist an effort value. `DEFAULT` value clears the key. */
async function setEffort(modelId, effort, target = vscode.ConfigurationTarget.Global) {
    const config = vscode.workspace.getConfiguration(constants_js_1.CONFIG_SECTION);
    if (modelId) {
        const perModel = config.get(constants_js_1.SETTING_REASONING_EFFORT_BY_MODEL) ?? {};
        const next = { ...perModel };
        if (effort === constants_js_1.EFFORT_DEFAULT)
            delete next[modelId];
        else
            next[modelId] = effort;
        await config.update(constants_js_1.SETTING_REASONING_EFFORT_BY_MODEL, next, target);
    }
    else {
        await config.update(constants_js_1.SETTING_REASONING_EFFORT, effort === constants_js_1.EFFORT_DEFAULT ? undefined : effort, target);
    }
}
/**
 * Interactive quick-pick: choose a model (only ones carrying reasoning levels),
 * then one of its levels (plus "Default"). Writes the per-model override.
 */
async function promptForEffort(models) {
    const withReasoning = models.filter((model) => model.reasoning?.levels?.length);
    if (withReasoning.length === 0) {
        vscode.window.showInformationMessage("No ZRO models advertise reasoning levels yet.");
        return;
    }
    const target = await vscode.window.showQuickPick([
        {
            label: "$(globe) Global default",
            description: "Apply one effort to every ZRO model",
            modelId: null,
        },
        ...withReasoning.map((model) => ({
            label: `$(symbol-misc) ${model.displayName}`,
            description: model.id,
            modelId: model.id,
        })),
    ], { placeHolder: "Set reasoning effort for…" });
    if (!target)
        return;
    const settings = readEffortSettings();
    const chosen = target.modelId === null
        ? await pickGlobalLevel(withReasoning, settings.global)
        : await pickModelLevel(withReasoning.find((m) => m.id === target.modelId), settings.perModel[target.modelId]);
    if (!chosen)
        return;
    await setEffort(target.modelId, chosen.effort);
    const scope = target.modelId ? (withReasoning.find((m) => m.id === target.modelId)?.displayName ?? target.modelId) : "ZRO models";
    vscode.window.showInformationMessage(chosen.effort === constants_js_1.EFFORT_DEFAULT
        ? `${scope}: reasoning effort reset to the server default.`
        : `${scope}: reasoning effort set to "${chosen.effort}".`);
}
/** Human-readable summary of the current effort for a model. */
function effortLabel(model) {
    const effective = resolveEffort(model.id, model.reasoning);
    const level = effective.level ?? model.reasoning?.defaultLevel ?? "default";
    const suffix = effective.source === "model" ? " (per-model)" : effective.source === "global" ? " (global)" : " (server default)";
    return `${level}${suffix}`;
}
/** Quick-pick for one model's reasoning levels. */
async function pickModelLevel(model, current) {
    const levels = model.reasoning?.levels ?? [];
    const satisfied = current ?? constants_js_1.EFFORT_DEFAULT;
    const defaultLevel = model.reasoning?.defaultLevel ?? levels[0]?.id;
    const picks = [
        {
            label: `$(server) Default${satisfied === constants_js_1.EFFORT_DEFAULT ? " (current)" : ""}`,
            description: `Use the server's native level (${defaultLevel})`,
            effort: constants_js_1.EFFORT_DEFAULT,
        },
        ...levels.map((level) => ({
            label: `${satisfied === level.id ? "$(check) " : "$(circle-dot) "}${level.id}`,
            description: level.description,
            effort: level.id,
        })),
    ];
    const selected = await vscode.window.showQuickPick(picks, {
        placeHolder: `Reasoning effort for ${model.displayName}`,
    });
    return selected;
}
/** Quick-pick for the global default (uses the union of all models' levels). */
async function pickGlobalLevel(models, current) {
    const known = new Map();
    for (const model of models) {
        for (const level of model.reasoning?.levels ?? []) {
            known.set(level.id, level.description);
        }
    }
    const picks = [
        {
            label: `$(server) Default${current === constants_js_1.EFFORT_DEFAULT ? " (current)" : ""}`,
            description: "Let each model use its native server default",
            effort: constants_js_1.EFFORT_DEFAULT,
        },
        ...[...known.entries()].map(([id, description]) => ({
            label: `${current === id ? "$(check) " : "$(circle-dot) "}${id}`,
            description,
            effort: id,
        })),
    ];
    return vscode.window.showQuickPick(picks, {
        placeHolder: "Default reasoning effort for all ZRO models",
    });
}
