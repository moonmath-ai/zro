"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuthFlowController = void 0;
const node_crypto_1 = require("node:crypto");
const constants_js_1 = require("./constants.js");
/**
 * Holds the state for one device-code login attempt: the public/private keypair
 * and the device code required to poll the token endpoint.
 */
class AuthFlowController {
    privateKey;
    deviceCode;
    constructor(session, privateKey, deviceCode) {
        this.privateKey = privateKey;
        this.deviceCode = deviceCode;
        this.session = session;
    }
    /** Session details safe to send to the webview for display. */
    session;
    /**
     * Start a new device-code login. Returns a controller, or `null` if the auth
     * endpoint is unreachable.
     */
    static async start(deviceName) {
        const authRoot = (0, constants_js_1.getAuthRoot)();
        const { publicKey, privateKey } = (0, node_crypto_1.generateKeyPairSync)("rsa", {
            modulusLength: 2048,
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        try {
            const response = await fetch(`${authRoot}/api/cli/auth/start`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ publicKey, deviceName }),
                signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok)
                return null;
            const started = parseStart(await response.json());
            if (!started)
                return null;
            const session = {
                userCode: started.userCode,
                approvalUrl: (0, constants_js_1.browserApprovalUrl)(started.verificationUriComplete),
                expiresAt: new Date(Date.now() + started.expiresIn * 1000).toISOString(),
                intervalMs: Math.max(1, started.interval) * 1000,
                deviceName,
            };
            return new AuthFlowController(session, privateKey, started.deviceCode);
        }
        catch {
            return null;
        }
    }
    /** Poll the token endpoint once. */
    async poll() {
        const authRoot = (0, constants_js_1.getAuthRoot)();
        let response;
        try {
            response = await fetch(`${authRoot}/api/cli/auth/token`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ deviceCode: this.deviceCode }),
                signal: AbortSignal.timeout(10_000),
            });
        }
        catch {
            return { state: "failed", detail: "Could not reach the auth endpoint." };
        }
        if (response.status === 202)
            return { state: "pending" };
        if (response.status === 410)
            return { state: "expired" };
        if (!response.ok)
            return { state: "failed", detail: `Auth failed (HTTP ${response.status}).` };
        let payload;
        try {
            payload = await response.json();
        }
        catch {
            return { state: "failed", detail: "The server returned an invalid response." };
        }
        const encryptedToken = asRecord(payload).encryptedToken;
        if (typeof encryptedToken !== "string" || !encryptedToken) {
            return { state: "failed", detail: "The server returned an invalid credential." };
        }
        try {
            const apiKey = (0, node_crypto_1.privateDecrypt)({
                key: this.privateKey,
                padding: node_crypto_1.constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: "sha256",
            }, Buffer.from(encryptedToken, "base64")).toString("utf8");
            if (!apiKey.trim())
                return { state: "failed", detail: "Empty credential returned." };
            return { state: "approved", apiKey: apiKey.trim() };
        }
        catch {
            return { state: "failed", detail: "Could not decrypt the credential." };
        }
    }
}
exports.AuthFlowController = AuthFlowController;
function asRecord(value) {
    return typeof value === "object" && value !== null ? value : {};
}
function parseStart(value) {
    const root = asRecord(value);
    if (typeof root.deviceCode !== "string" ||
        typeof root.userCode !== "string" ||
        typeof root.verificationUriComplete !== "string" ||
        typeof root.expiresIn !== "number" ||
        typeof root.interval !== "number") {
        return null;
    }
    return {
        deviceCode: root.deviceCode,
        userCode: root.userCode,
        verificationUriComplete: root.verificationUriComplete,
        expiresIn: root.expiresIn,
        interval: root.interval,
    };
}
