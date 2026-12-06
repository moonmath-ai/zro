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
exports.resolveApiKey = resolveApiKey;
exports.resolveCredential = resolveCredential;
exports.storeApiKey = storeApiKey;
exports.deleteApiKey = deleteApiKey;
exports.maskKey = maskKey;
const fs = __importStar(require("node:fs/promises"));
const path = __importStar(require("node:path"));
const os = __importStar(require("node:os"));
const constants_js_1 = require("./constants.js");
const SECRET_KEY = "zro.apiKey";
/**
 * Resolution order mirrors zro/src/engine/key.ts:
 *   1. ZRO_API_KEY env var
 *   2. VS Code SecretStorage (set via the management command)
 *   3. ~/.config/zro/credentials.json (written by `zro login`)
 */
async function resolveApiKey(context) {
    const envValue = process.env[constants_js_1.ZRO_ENV_KEY];
    if (envValue)
        return envValue;
    const stored = await context.secrets.get(SECRET_KEY);
    if (stored)
        return stored;
    return readCredentialsFile();
}
/** Return the resolved key together with which source provided it. */
async function resolveCredential(context) {
    const envValue = process.env[constants_js_1.ZRO_ENV_KEY];
    if (envValue)
        return { apiKey: envValue, source: "environment" };
    const stored = await context.secrets.get(SECRET_KEY);
    if (stored)
        return { apiKey: stored, source: "stored" };
    const fileKey = await readCredentialsFile();
    if (fileKey)
        return { apiKey: fileKey, source: "credentials-file" };
    return { apiKey: undefined, source: "none" };
}
async function storeApiKey(context, apiKey) {
    await context.secrets.store(SECRET_KEY, apiKey);
}
async function deleteApiKey(context) {
    await context.secrets.delete(SECRET_KEY);
}
/**
 * Read the API key written by `zro login`. Same path logic as the CLI's
 * credentialFilePath(): ~/.config/zro/credentials.json (respects XDG_CONFIG_HOME).
 */
async function readCredentialsFile() {
    const configRoot = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const filePath = path.join(configRoot, "zro", "credentials.json");
    try {
        const text = await fs.readFile(filePath, "utf8");
        const parsed = JSON.parse(text);
        return typeof parsed.apiKey === "string" && parsed.apiKey.trim() ? parsed.apiKey : undefined;
    }
    catch {
        return undefined;
    }
}
function maskKey(apiKey) {
    if (!apiKey)
        return "****";
    const prefix = apiKey.startsWith("sk-") ? "sk-" : apiKey.slice(0, Math.min(3, apiKey.length));
    const suffix = apiKey.length > 8 ? apiKey.slice(-4) : "";
    return suffix ? `${prefix}****...${suffix}` : `${prefix}****`;
}
