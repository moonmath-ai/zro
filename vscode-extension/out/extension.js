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
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const provider_js_1 = require("./provider.js");
const credentials_js_1 = require("./credentials.js");
const constants_js_1 = require("./constants.js");
const catalog_js_1 = require("./catalog.js");
const reasoning_js_1 = require("./reasoning.js");
const extensions_js_1 = require("./extensions.js");
const dashboard_js_1 = require("./dashboard.js");
function activate(context) {
    const provider = new provider_js_1.ZroModelProvider(context);
    const disposable = vscode.lm.registerLanguageModelChatProvider("zro", provider);
    context.subscriptions.push(disposable);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(dashboard_js_1.ZroDashboardViewProvider.viewType, new dashboard_js_1.ZroDashboardViewProvider(context, context.subscriptions)));
    context.subscriptions.push(vscode.commands.registerCommand("zro.manage", () => promptForApiKey(context)), vscode.commands.registerCommand("zro.setReasoningEffort", () => setReasoningEffort(context)), vscode.commands.registerCommand("zro.login", () => {
        dashboard_js_1.ZroDashboard.show(context, context.subscriptions, true);
    }), vscode.commands.registerCommand("zro.dashboard", () => {
        dashboard_js_1.ZroDashboard.show(context, context.subscriptions);
    }), vscode.commands.registerCommand("zro.configureExtensions", () => (0, extensions_js_1.configureInExtensions)(context)));
}
function deactivate() {
    // Nothing to clean up beyond the disposables in context.subscriptions.
}
/**
 * Interactive reasoning-effort picker. Fetches the live catalog so the level
 * choices come from the models' advertised reasoning blocks, then writes
 * `zro.reasoningEffort` / `zro.reasoningEffortByModel` for the next request.
 */
async function setReasoningEffort(context) {
    const apiKey = await (0, credentials_js_1.resolveApiKey)(context);
    if (!apiKey) {
        const pick = "[ZRO: Enter API key]";
        vscode.window.showInformationMessage("Set an API key first so the model catalog (with reasoning levels) can be fetched.", pick).then((chosen) => {
            if (chosen === pick)
                void vscode.commands.executeCommand("zro.manage");
        });
        return;
    }
    const { models } = await (0, catalog_js_1.fetchModelCatalog)(apiKey);
    await (0, reasoning_js_1.promptForEffort)(models);
}
async function promptForApiKey(context) {
    const envValue = process.env[constants_js_1.ZRO_ENV_KEY];
    if (envValue) {
        const clear = await vscode.window.showInformationMessage(`${constants_js_1.ZRO_ENV_KEY} is set in the environment (${(0, credentials_js_1.maskKey)(envValue)}). Clear the stored key instead?`, "Keep env key", "Clear stored key");
        if (clear === "Clear stored key") {
            await (0, credentials_js_1.deleteApiKey)(context);
            vscode.window.showInformationMessage("Removed the stored ZRO key from VS Code. The env var is still set.");
        }
        return;
    }
    const existing = await (0, credentials_js_1.resolveApiKey)(context);
    const placeholder = existing ? `Current key: ${(0, credentials_js_1.maskKey)(existing)}` : "Paste your ZRO API key (sk-…)";
    const entered = await vscode.window.showInputBox({
        prompt: "Enter your ZRO API key",
        placeHolder: placeholder,
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim() ? undefined : "API key cannot be empty.")
    });
    if (entered) {
        await (0, credentials_js_1.storeApiKey)(context, entered.trim());
        vscode.window.showInformationMessage("ZRO API key stored. ZRO models will appear in the Copilot Chat model picker.");
    }
}
