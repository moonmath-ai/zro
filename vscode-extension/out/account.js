"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchAccountStatus = fetchAccountStatus;
exports.parseAccountStatus = parseAccountStatus;
const constants_js_1 = require("./constants.js");
/**
 * Fetch the account/cost/usage dashboard for the given API key. Returns a
 * discriminated result so the UI can distinguish "bad key" from "network/5xx".
 */
async function fetchAccountStatus(apiKey, signal) {
    try {
        const response = await fetch(constants_js_1.STATUS_URL, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: signal ?? AbortSignal.timeout(5_000),
        });
        if (response.status === 401 || response.status === 403) {
            await response.body?.cancel().catch(() => { });
            return { state: "rejected" };
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => { });
            return { state: "unavailable" };
        }
        const account = parseAccountStatus(await response.json());
        return account ? { state: "available", account } : { state: "unavailable" };
    }
    catch {
        return { state: "unavailable" };
    }
}
function asRecord(value) {
    return typeof value === "object" && value !== null ? value : {};
}
function hasNumbers(value, keys) {
    return keys.every((key) => typeof value[key] === "number" && Number.isFinite(value[key]));
}
function parseAccountStatus(value) {
    const root = asRecord(value);
    const key = asRecord(root.key);
    const billing = asRecord(root.billing);
    const packs = asRecord(billing.usagePacks);
    const activity = asRecord(root.activity30d);
    const planValue = billing.plan;
    const plan = planValue === null ? null : asRecord(planValue);
    if (typeof key.id !== "string" ||
        typeof key.alias !== "string" ||
        typeof billing.status !== "string" ||
        typeof billing.currency !== "string" ||
        !hasNumbers(packs, ["total", "used", "remaining"]) ||
        !hasNumbers(billing, ["totalRemaining"]) ||
        !hasNumbers(activity, [
            "requests",
            "modelRequests",
            "toolCalls",
            "inputTokens",
            "outputTokens",
            "totalTokens",
            "cacheReadInputTokens",
            "spend",
        ]) ||
        (plan !== null &&
            (typeof plan.id !== "string" ||
                typeof plan.name !== "string" ||
                !hasNumbers(plan, ["allowance", "used", "remaining"])))) {
        return null;
    }
    return value;
}
