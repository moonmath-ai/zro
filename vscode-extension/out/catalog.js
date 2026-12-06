"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchModelCatalog = fetchModelCatalog;
exports.parseReasoning = parseReasoning;
exports.parsePricing = parsePricing;
const constants_js_1 = require("./constants.js");
/**
 * Result used whenever the live catalog is unreachable, errors, or comes back
 * empty, so the model picker is never left with nothing to show.
 */
const FALLBACK_CATALOG = { default: constants_js_1.ZRO_MODELS[0].id, models: constants_js_1.ZRO_MODELS };
/**
 * Fetch the live model catalog from the control plane, authenticated with the
 * same API key used for inference. Falls back to the static `ZRO_MODELS` list
 * when the endpoint is unreachable or returns an error, so the picker is never
 * empty.
 */
async function fetchModelCatalog(apiKey, signal) {
    try {
        const response = await fetch(constants_js_1.CATALOG_URL, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: signal ?? AbortSignal.timeout(10_000),
        });
        if (!response.ok)
            return FALLBACK_CATALOG;
        const catalog = (await response.json());
        const models = (catalog.models ?? [])
            .filter((model) => typeof model.id === "string" && model.id.length > 0)
            .map((model) => ({
            id: model.id,
            displayName: model.displayName ?? model.id,
            contextWindow: model.contextWindow ?? 128_000,
            maxOutputTokens: model.maxOutputTokens ?? 64_000,
            reasoning: parseReasoning(model.reasoning),
            pricing: parsePricing(model.pricing),
            imageInput: parseImageInput(model.modalities),
        }));
        if (models.length === 0)
            return FALLBACK_CATALOG;
        // `models` is non-empty here, so every branch yields a real id.
        const defaultId = catalog.default && models.some((model) => model.id === catalog.default)
            ? catalog.default
            : models[0].id;
        return { default: defaultId, models };
    }
    catch {
        return FALLBACK_CATALOG;
    }
}
/**
 * True when the model's catalog row advertises image input, e.g.
 * `"modalities":{"input":["text","image"]}`. Verified advertised for
 * glm-5.3-flash, deepseek-v4.1-flash, dolly1-security, and kimi-k3; text-only
 * models (glm-5.3, auto) and rows without a modalities block stay false.
 */
function parseImageInput(modalities) {
    return Array.isArray(modalities?.input) && modalities.input.includes("image");
}
/**
 * Normalize a catalog `reasoning` block. Returns undefined when the model has
 * no usable levels (reasoning control then stays hidden for that model).
 */
function parseReasoning(reasoning) {
    const levels = (reasoning?.levels ?? [])
        .filter((level) => typeof level?.id === "string" && level.id.length > 0)
        .map((level) => ({
        id: level.id,
        description: typeof level.description === "string" && level.description ? level.description : level.id,
    }));
    if (levels.length === 0)
        return undefined;
    const defaultLevel = reasoning?.defaultLevel;
    return {
        defaultLevel: levels.some((level) => level.id === defaultLevel) ? defaultLevel : levels[0].id,
        levels,
    };
}
/**
 * Normalize a catalog `pricing` block. Returns undefined unless both input and
 * output rates are present and sane, so a truncated or misconfigured block
 * hides the price entirely instead of showing a half-filled or `$NaN` one.
 * Cache-read is optional: not every model publishes a cache rate.
 */
function parsePricing(pricing) {
    if (!pricing || typeof pricing !== "object")
        return undefined;
    const { inputPer1M, outputPer1M, cacheReadPer1M } = pricing;
    if (!isRate(inputPer1M) || !isRate(outputPer1M))
        return undefined;
    return {
        inputPer1M,
        outputPer1M,
        ...(isRate(cacheReadPer1M) ? { cacheReadPer1M } : {}),
    };
}
function isRate(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
