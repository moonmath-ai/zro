"use strict";
// Static fallback catalog mirroring zro/src/engine/constants.ts. The extension
// is CommonJS while the CLI is ESM, so we carry a copy. At runtime the provider
// fetches the live catalog from the control plane (`/api/cli/models`) and only
// falls back to this list when the endpoint is unreachable.
Object.defineProperty(exports, "__esModule", { value: true });
exports.EFFORT_DEFAULT = exports.SETTING_REASONING_EFFORT_BY_MODEL = exports.SETTING_REASONING_EFFORT = exports.CONFIG_SECTION = exports.DEFAULT_MODEL = exports.ZRO_MODELS = exports.PRICING_MULTIPLIER = exports.ZRO_STATUS_ICON_ID = exports.PROVIDER_NAME = exports.PROVIDER_ID = exports.ZRO_ENV_KEY = exports.STATUS_URL = exports.CATALOG_URL = exports.BASE_URL = exports.ENDPOINT_ROOT = void 0;
exports.getAuthRoot = getAuthRoot;
exports.browserApprovalUrl = browserApprovalUrl;
exports.ENDPOINT_ROOT = process.env.ZRO_ENDPOINT_ROOT ?? "https://zro.moonmath.ai";
exports.BASE_URL = `${exports.ENDPOINT_ROOT}/v1`;
exports.CATALOG_URL = `${exports.ENDPOINT_ROOT}/api/cli/models`;
exports.STATUS_URL = `${exports.ENDPOINT_ROOT}/api/cli/status`;
exports.ZRO_ENV_KEY = "ZRO_API_KEY";
/**
 * Auth endpoint root. Mirrors the CLI's `getAuthRoot()` resolution: an explicit
 * auth URL wins, then the deployment-specific endpoint root, then the default.
 * Used by the device-code OAuth login flow to reach the control-plane auth API.
 */
function getAuthRoot() {
    return (process.env.ZRO_AUTH_URL || process.env.ZRO_ENDPOINT_ROOT || exports.ENDPOINT_ROOT).replace(/\/+$/, "");
}
/**
 * Rewrite the server-provided approval URL onto a public root when present.
 * Mirrors the CLI's `browserApprovalUrl()`.
 */
function browserApprovalUrl(serverUrl) {
    const publicRoot = process.env.ZRO_PUBLIC_URL || process.env.ZRO_AUTH_URL;
    if (!publicRoot)
        return serverUrl;
    const url = new URL(serverUrl);
    return new URL(`${url.pathname}${url.search}${url.hash}`, new URL(publicRoot)).toString();
}
exports.PROVIDER_ID = "zro";
exports.PROVIDER_NAME = "ZRO";
/**
 * Icon id contributed by this extension through VS Code's `icons` extension
 * point (see `contributes.icons` in package.json; the glyph is built from
 * media/icon.svg by scripts/build-icon-font.py).
 *
 * VS Code renders a model's `statusIcon` as a theme icon — literally
 * `<span class="codicon codicon-<id>">` — so a bitmap or SVG can never appear
 * in the picker. Registering a one-glyph font is the only way a provider can
 * put its own mark next to its models; core then emits
 * `.codicon-zro-logo:before { content: ...; font-family: ... }` for us.
 */
exports.ZRO_STATUS_ICON_ID = "zro-logo";
/**
 * Value reported as `multiplierNumeric` on every priced model.
 *
 * For Copilot's own models the field is a premium-request multiplier. ZRO has
 * no equivalent, so this is a constant whose only job is to satisfy core's
 * defined-check — the renderer shows nothing else when the field is absent.
 * Deliberately 1 rather than a real cost ratio so core's "exceeds the current
 * model's cost tier" comparison never fires on our models.
 */
exports.PRICING_MULTIPLIER = 1;
/** Static fallback used when the live catalog cannot be fetched. */
exports.ZRO_MODELS = [
    {
        id: "deepseek-v4.1-flash",
        displayName: "DeepSeek V4.1 Flash",
        contextWindow: 1048576,
        maxOutputTokens: 384000,
        reasoning: {
            defaultLevel: "high",
            levels: [
                { id: "low", description: "Use DeepSeek low reasoning effort" },
                { id: "high", description: "Use DeepSeek high reasoning effort" },
                { id: "max", description: "Use DeepSeek maximum reasoning effort" }
            ]
        }
    },
    {
        id: "glm-5.3",
        displayName: "GLM-5.3",
        contextWindow: 1048576,
        maxOutputTokens: 131000,
        reasoning: {
            defaultLevel: "max",
            levels: [
                { id: "none", description: "Disable reasoning for the lowest latency" },
                { id: "high", description: "Use GLM High reasoning effort" },
                { id: "max", description: "Use GLM maximum reasoning effort" }
            ]
        }
    },
    {
        id: "glm-5.3-flash",
        displayName: "GLM-5.3 Flash",
        contextWindow: 1048576,
        maxOutputTokens: 64000,
        reasoning: {
            defaultLevel: "max",
            levels: [
                { id: "none", description: "Disable reasoning for the lowest latency" },
                { id: "high", description: "Use GLM High reasoning effort" },
                { id: "max", description: "Use GLM maximum reasoning effort" }
            ]
        }
    },
    {
        id: "dolly1-security",
        displayName: "Dolly 1 Security",
        contextWindow: 1048576,
        maxOutputTokens: 64000,
        reasoning: {
            defaultLevel: "max",
            levels: [
                { id: "none", description: "Disable reasoning for the lowest latency" },
                { id: "high", description: "Use GLM High reasoning effort" },
                { id: "max", description: "Use GLM maximum reasoning effort" }
            ]
        }
    },
    {
        id: "auto",
        displayName: "Auto",
        contextWindow: 1048576,
        maxOutputTokens: 131000,
        reasoning: {
            defaultLevel: "auto",
            levels: [{ id: "auto", description: "Let the Auto router pick the model per request" }]
        }
    },
    {
        id: "kimi-k3",
        displayName: "Kimi K3",
        contextWindow: 1048576,
        maxOutputTokens: 1048576,
        reasoning: {
            defaultLevel: "high",
            levels: [
                { id: "low", description: "Use Kimi low reasoning effort" },
                { id: "high", description: "Use Kimi high reasoning effort" },
                { id: "max", description: "Use Kimi maximum reasoning effort" }
            ]
        }
    }
];
exports.DEFAULT_MODEL = exports.ZRO_MODELS[0].id;
/** VS Code settings that control reasoning effort (see package.json configuration). */
exports.CONFIG_SECTION = "zro";
exports.SETTING_REASONING_EFFORT = "reasoningEffort";
exports.SETTING_REASONING_EFFORT_BY_MODEL = "reasoningEffortByModel";
/**
 * Sentinel for "no explicit effort": the proxy then applies the model's native
 * `defaultLevel`, and the extension omits `reasoning_effort` from the request.
 */
exports.EFFORT_DEFAULT = "default";
/**
 * Effort levels valid in `zro.reasoningEffort`, on top of `EFFORT_DEFAULT`.
 * The union of every level the catalog has ever advertised — a model only ever
 * sees levels from its own `.reasoning.levels`, so out-of-level values here are
 * simply ignored per model. "medium" and "xhigh" are reserved for future models.
 */
