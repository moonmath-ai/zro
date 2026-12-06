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
exports.ZroModelProvider = void 0;
exports.toChatInfo = toChatInfo;
exports.buildRequestBody = buildRequestBody;
exports.applyReasoningEffort = applyReasoningEffort;
exports.toOpenAiMessages = toOpenAiMessages;
exports.streamChatResponse = streamChatResponse;
exports.reportUsage = reportUsage;
const vscode = __importStar(require("vscode"));
const constants_js_1 = require("./constants.js");
const catalog_js_1 = require("./catalog.js");
const credentials_js_1 = require("./credentials.js");
const pricing_js_1 = require("./pricing.js");
const reasoning_js_1 = require("./reasoning.js");
/**
 * Reasoning config per model id, from the last
 * `provideLanguageModelChatInformation` refresh. Feeds both the request's
 * `reasoning_effort` and validation of the picker's chosen level.
 */
const advertisedReasoning = new Map();
/**
 * Mime type of the data part that carries token usage back to the chat client.
 * This is the convention Copilot's own BYOK providers use (`CustomDataPartMimeTypes.Usage`
 * in github.copilot-chat) and the only channel that feeds the context-usage /
 * Session Info widget for extension-provided models.
 */
const USAGE_MIME_TYPE = "usage";
function resolveThinkingPartCtor() {
    return vscode.LanguageModelThinkingPart;
}
/**
 * Registers ZRO models with VS Code's Copilot Chat model picker and
 * streams chat completions from the Zro inference endpoint (OpenAI-compatible
 * /v1). The model list is discovered dynamically from the control plane.
 */
class ZroModelProvider {
    context;
    constructor(context) {
        this.context = context;
    }
    async provideLanguageModelChatInformation(options, _token) {
        let apiKey = await (0, credentials_js_1.resolveApiKey)(this.context);
        if (!apiKey) {
            // When silent (e.g. VS Code pre-populating the picker), don't prompt.
            if (!options.silent) {
                await vscode.commands.executeCommand("zro.manage");
            }
            // If a key was just entered, models will appear on the next refresh.
            apiKey = await (0, credentials_js_1.resolveApiKey)(this.context);
            if (!apiKey)
                return [];
        }
        const { models } = await (0, catalog_js_1.fetchModelCatalog)(apiKey);
        advertisedReasoning.clear();
        for (const model of models) {
            advertisedReasoning.set(model.id, model.reasoning);
        }
        return models.map((model) => toChatInfo(model));
    }
    async provideLanguageModelChatResponse(model, messages, options, progress, token) {
        const apiKey = await (0, credentials_js_1.resolveApiKey)(this.context);
        if (!apiKey) {
            progress.report(new vscode.LanguageModelTextPart("[ZRO: no API key. Run the 'ZRO: Enter API key' command or `zro login`.]"));
            return;
        }
        const reasoning = advertisedReasoning.get(model.id);
        const body = buildRequestBody(model, messages, options);
        // The model's row carries a "Thinking Effort" dropdown built from this
        // model's `configurationSchema`; the chosen level comes back here. The
        // field isn't in @types/vscode yet, hence the structural read.
        const pickerEffort = (0, reasoning_js_1.effortFromModelConfiguration)(options.modelConfiguration, reasoning);
        applyReasoningEffort(body, reasoning, pickerEffort);
        const response = await fetch(`${constants_js_1.BASE_URL}/chat/completions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify(body),
            signal: token.isCancellationRequested ? AbortSignal.abort() : undefined
        });
        if (!response.ok) {
            const detail = await safeReadText(response);
            progress.report(new vscode.LanguageModelTextPart(`[ZRO error ${response.status}: ${detail || response.statusText}]`));
            return;
        }
        await streamChatResponse(response, progress, token);
    }
    async provideTokenCount(_model, text, _token) {
        // Rough character-based estimate (~4 chars/token). Good enough for the
        // context-window indicator; a real tokenizer isn't available here.
        if (typeof text === "string") {
            return Math.ceil(text.length / 4);
        }
        const len = text.content.reduce((sum, part) => {
            if (part instanceof vscode.LanguageModelTextPart)
                return sum + part.value.length;
            return sum + JSON.stringify(part).length;
        }, 0);
        return Math.ceil(len / 4);
    }
}
exports.ZroModelProvider = ZroModelProvider;
function toChatInfo(model) {
    // A misconfigured catalog can advertise maxOutputTokens >= contextWindow
    // (kimi-k3 shipped with maxOutputTokens = contextWindow = 1_048_576). Copilot
    // forwards that verbatim as max_tokens, and the model rejects the request
    // because input + completion > context. Cap maxOutputTokens at half the
    // context window so input always has room; the true per-model cap (64k for
    // kimi, 384k for deepseek, …) is what the catalog should be serving.
    const cappedMaxOutput = Math.min(model.maxOutputTokens, Math.floor(model.contextWindow / 2));
    // VS Code's Copilot Chat picker groups models by `family`: if every model
    // shares one family value, the picker collapses them into a single selectable
    // entry. Use a per-model family so each ZRO model appears as its own entry.
    const family = `${constants_js_1.PROVIDER_ID}-${model.id}`;
    return {
        id: model.id,
        name: `${constants_js_1.PROVIDER_NAME} ${model.displayName}`,
        family,
        tooltip: `${constants_js_1.PROVIDER_NAME} model via ${constants_js_1.BASE_URL}`,
        detail: `${model.displayName} · ${constants_js_1.PROVIDER_ID}`,
        version: "1.0.0",
        maxOutputTokens: cappedMaxOutput,
        maxInputTokens: model.contextWindow - cappedMaxOutput,
        // The model picker renders this as the row's own "Thinking Effort"
        // dropdown (submenu + hover button + config menu), so each model carries its
        // levels without extra rows. Ignored by builds without the surface.
        configurationSchema: (0, reasoning_js_1.buildReasoningConfigurationSchema)(model.reasoning),
        // The glyph registered by `contributes.icons` (media/zro-logo.woff, built
        // from media/icon.svg). The picker renders statusIcon as a theme icon, so
        // this is the only way to show the ZRO mark there — without it, models of
        // an unknown vendor fall back to a stock placeholder codicon.
        statusIcon: { id: constants_js_1.ZRO_STATUS_ICON_ID },
        // Cost metadata for the picker's price line and hover cost badge. Spread
        // rather than set so models the control plane publishes no rates for (e.g.
        // `auto`) carry none of the three fields and render exactly as before.
        ...(0, pricing_js_1.pricingMetadata)(model.pricing),
        capabilities: {
            toolCalling: true,
            imageInput: model.imageInput === true
        }
    };
}
function buildRequestBody(model, messages, options) {
    const openaiMessages = messages.flatMap(toOpenAiMessages);
    const body = {
        model: model.id,
        messages: openaiMessages,
        stream: true,
        max_tokens: model.maxOutputTokens,
        // Ask for the final `usage` chunk explicitly. ZRO already emits one, but
        // OpenAI-compatible servers that follow the spec strictly only send it when
        // this is set — and without it Copilot Chat's context-usage / Session Info
        // widget has nothing to display.
        stream_options: { include_usage: true }
    };
    if (options.tools && options.tools.length > 0) {
        body.tools = options.tools.map((tool) => ({
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema ?? { type: "object", properties: {} }
            }
        }));
        body.tool_choice = options.toolMode === vscode.LanguageModelChatToolMode.Required
            ? "required"
            : "auto";
    }
    if (options.modelOptions) {
        for (const [key, value] of Object.entries(options.modelOptions)) {
            if (!(key in body))
                body[key] = value;
        }
    }
    return body;
}
/**
 * Add `reasoning_effort` to a chat request when the user has configured one.
 * Precedence, highest first:
 *  1. caller-supplied `modelOptions.reasoning_effort` (already on the body),
 *  2. `pickerEffort` — the level fixed by the selected picker entry
 *     (`"ZRO GLM-5.2 · High"`), or the in-picker "Thinking Effort" choice
 *     flowing back via `options.modelConfiguration` (validated against the
 *     model's levels either way),
 *  3. extension settings (`zro.reasoningEffortByModel` / `zro.reasoningEffort`),
 *  4. nothing — the proxy applies the model's native `defaultLevel`.
 */
function applyReasoningEffort(body, reasoning, pickerEffort) {
    if (body.reasoning_effort !== undefined)
        return;
    if (!reasoning?.levels.length)
        return;
    if (pickerEffort) {
        body.reasoning_effort = pickerEffort;
        return;
    }
    const effort = (0, reasoning_js_1.resolveEffort)(String(body.model ?? ""), reasoning);
    if (effort.level) {
        body.reasoning_effort = effort.level;
    }
}
/**
 * Convert a VS Code request message into one or more OpenAI messages.
 * A VS Code assistant message carrying tool-call parts becomes an OpenAI
 * assistant message with `tool_calls`; a user message carrying tool-result
 * parts becomes one OpenAI `role: "tool"` message per result.
 */
function toOpenAiMessages(msg) {
    const textParts = [];
    const toolCalls = [];
    const toolResults = [];
    for (const part of msg.content) {
        if (part instanceof vscode.LanguageModelTextPart) {
            textParts.push(part.value);
        }
        else if (part instanceof vscode.LanguageModelToolCallPart) {
            toolCalls.push({
                id: part.callId,
                type: "function",
                function: {
                    name: part.name,
                    arguments: JSON.stringify(part.input ?? {})
                }
            });
        }
        else if (part instanceof vscode.LanguageModelToolResultPart) {
            const content = part.content
                .map((item) => item instanceof vscode.LanguageModelTextPart
                ? item.value
                : typeof item === "string"
                    ? item
                    : JSON.stringify(item))
                .join("\n");
            toolResults.push({ callId: part.callId, content });
        }
    }
    const role = msg.role === vscode.LanguageModelChatMessageRole.Assistant
        ? "assistant"
        : msg.role === vscode.LanguageModelChatMessageRole.User
            ? "user"
            : "system";
    const result = [];
    // Tool results become individual role:tool messages.
    for (const tr of toolResults) {
        result.push({ role: "tool", tool_call_id: tr.callId, content: tr.content });
    }
    // If there were tool calls or text, emit the message itself.
    if (toolCalls.length > 0 || textParts.length > 0 || toolResults.length === 0) {
        const message = { role };
        if (toolCalls.length > 0) {
            message.tool_calls = toolCalls;
        }
        message.content = textParts.join("\n") || null;
        result.push(message);
    }
    return result;
}
async function streamChatResponse(response, progress, token) {
    const reader = response.body?.getReader();
    if (!reader)
        return;
    const decoder = new TextDecoder();
    let buffer = "";
    const toolCalls = new Map();
    // Kimi-K3 (and some other reasoning models) stream their whole reply in
    // `delta.reasoning_content` with `content` left empty. Track whether we've
    // seen real content so we fall back to reporting reasoning only when the
    // model never emits any — otherwise we'd double-show the same text on models
    // that produce both fields.
    let hasContent = false;
    // Token usage for this response, captured from the stream's final chunk.
    let usage;
    const cancellation = token.onCancellationRequested(() => reader.cancel().catch(() => { }));
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:"))
                    continue;
                const data = trimmed.slice(5).trim();
                if (data === "[DONE]") {
                    flushToolCalls(toolCalls, progress);
                    reportUsage(usage, progress);
                    return;
                }
                try {
                    const chunk = JSON.parse(data);
                    // Usage rides on its own final chunk. ZRO sends it with a placeholder
                    // `choices: [{index: 0, delta: {}}]`, but the OpenAI spec allows an
                    // empty `choices` array, so capture it before the choice guard.
                    if (chunk.usage)
                        usage = chunk.usage;
                    const choice = chunk.choices?.[0];
                    if (!choice)
                        continue;
                    const delta = choice.delta;
                    const { content, reasoning_content } = delta ?? {};
                    if (content) {
                        hasContent = true;
                        progress.report(new vscode.LanguageModelTextPart(content));
                    }
                    else if (reasoning_content && !hasContent) {
                        // Reasoning models like Kimi-K3 stream their whole reply in
                        // `reasoning_content` with `content` left empty; otherwise they'd
                        // render nothing in the chat. Only show the reasoning until real
                        // content begins, so models that emit both don't double-print.
                        // Report it as a thinking part so Copilot Chat can distinguish
                        // reasoning from the visible answer (collapsible thinking block)
                        // instead of mixing it into the reply text.
                        const ThinkingPart = resolveThinkingPartCtor();
                        progress.report(ThinkingPart
                            ? new ThinkingPart(reasoning_content)
                            : new vscode.LanguageModelTextPart(reasoning_content));
                    }
                    if (delta?.tool_calls) {
                        for (const tc of delta.tool_calls) {
                            const existing = toolCalls.get(tc.index);
                            if (!existing) {
                                toolCalls.set(tc.index, {
                                    id: tc.id ?? "",
                                    name: tc.function?.name ?? "",
                                    arguments: tc.function?.arguments ?? ""
                                });
                            }
                            else {
                                if (tc.id)
                                    existing.id = tc.id;
                                if (tc.function?.name)
                                    existing.name = tc.function.name;
                                if (tc.function?.arguments)
                                    existing.arguments += tc.function.arguments;
                            }
                        }
                    }
                    if (choice.finish_reason === "tool_calls") {
                        flushToolCalls(toolCalls, progress);
                    }
                }
                catch {
                    // Skip malformed SSE lines — partial JSON is expected mid-stream.
                }
            }
        }
        // Stream ended without [DONE]; flush any pending tool calls.
        flushToolCalls(toolCalls, progress);
        reportUsage(usage, progress);
    }
    finally {
        cancellation.dispose();
    }
}
/**
 * Report the response's token usage to VS Code.
 *
 * Copilot Chat's context-window meter and its "Session Info" popover are driven
 * entirely by the response's usage, which for extension-provided models is only
 * populated when the provider emits a `LanguageModelDataPart` with the `usage`
 * mime type carrying OpenAI-shaped counts. Copilot's own BYOK providers
 * (Anthropic, Gemini) end their streams the same way. Without this the widget
 * stays hidden and the context display is always empty.
 */
function reportUsage(usage, progress) {
    if (!usage)
        return;
    const promptTokens = usage.prompt_tokens ?? 0;
    const completionTokens = usage.completion_tokens ?? 0;
    const payload = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: usage.total_tokens ?? promptTokens + completionTokens
    };
    // Copilot surfaces cache hits in the Session Info breakdown as
    // `prompt_tokens_details.cached_tokens`; ZRO reports the same figure as
    // `cache_read_input_tokens`. Only forward a positive count, so a model that
    // reports no cache read never shows a zeroed line.
    if (typeof usage.cache_read_input_tokens === "number" && usage.cache_read_input_tokens > 0) {
        payload.prompt_tokens_details = { cached_tokens: usage.cache_read_input_tokens };
    }
    progress.report(new vscode.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify(payload)), USAGE_MIME_TYPE));
}
function flushToolCalls(toolCalls, progress) {
    if (toolCalls.size === 0)
        return;
    const entries = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]);
    toolCalls.clear();
    for (const [, tc] of entries) {
        let input;
        try {
            input = JSON.parse(tc.arguments || "{}");
        }
        catch {
            input = { raw: tc.arguments };
        }
        progress.report(new vscode.LanguageModelToolCallPart(tc.id || tc.name, tc.name, input));
    }
}
async function safeReadText(response) {
    try {
        const text = await response.text();
        return text.slice(0, 500);
    }
    catch {
        return "";
    }
}
