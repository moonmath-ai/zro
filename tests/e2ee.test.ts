import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MANIFEST_ALG,
  ManifestVerificationError,
  RESP_IV_EXPORT_LABEL,
  RESP_KEY_EXPORT_LABEL,
  b64uDecode,
  b64uEncode,
  encryptResponseFrame,
  keyFingerprint,
  setupBaseR,
  signManifest,
  verifyManifest,
  xwingDecap,
  xwingPublicFromPrivate,
} from "../src/e2ee.js";
import { startE2eeProxy } from "../src/e2ee-proxy.js";

const VECTORS = JSON.parse(readFileSync(new URL("./e2ee-vectors.json", import.meta.url), "utf8"));

function createSignedTestFixture(options?: { kid?: string; models?: string[] }) {
  const { publicKey: rootPubObj, privateKey: rootPrivObj } = generateKeyPairSync("ed25519");
  const rootPubRaw = Buffer.from(rootPubObj.export({ format: "der", type: "spki" })).subarray(-32);
  const rootPrivRaw = Buffer.from(rootPrivObj.export({ format: "der", type: "pkcs8" })).subarray(-32);
  const rootPubB64 = b64uEncode(rootPubRaw);

  const serverSk = randomBytes(32);
  const serverPk = xwingPublicFromPrivate(serverSk);
  const kid = options?.kid ?? "zro-e2ee-test-2026";
  const manifest = signManifest(
    {
      version: "v2",
      published_at: "2026-01-01T00:00:00Z",
      keys: [
        {
          kid,
          alg: MANIFEST_ALG,
          public_key: b64uEncode(serverPk),
          fingerprint: keyFingerprint(serverPk),
          status: "active",
          not_before: "2025-01-01T00:00:00Z",
          not_after: "2099-01-01T00:00:00Z",
        },
      ],
      supported_models: options?.models ?? ["glm-5.3", "deepseek-v4.1-flash"],
    },
    rootPrivRaw,
    "zro-root-test",
  );

  return { rootPubB64, rootPrivRaw, serverSk, serverPk, kid, manifest };
}

describe("zro-hpke-v2 cryptography", () => {
  it("matches the upstream X-Wing known-answer vector", () => {
    const v = VECTORS.xwing_kat;
    const sk = Buffer.from(v.skRm_hex, "hex");
    expect(xwingPublicFromPrivate(sk).toString("hex")).toBe(v.pkRm_hex);
    expect(xwingDecap(Buffer.from(v.enc_hex, "hex"), sk).toString("hex")).toBe(v.shared_secret_hex);
  });

  it("opens an envelope from the reference client and derives the same response keys", () => {
    const v = VECTORS.zro_hpke_v2;
    const sk = Buffer.from(v.sk_s_hex, "hex");
    expect(xwingPublicFromPrivate(sk).toString("hex")).toBe(v.pk_s_hex);
    const ctxR = setupBaseR(Buffer.from(v.enc_hex, "hex"), sk, Buffer.from(v.info_utf8));
    expect(ctxR.open(Buffer.from(v.aad_utf8), Buffer.from(v.ct_hex, "hex")).toString("utf8")).toBe(v.plaintext_utf8);
    expect(ctxR.exportSecret(RESP_KEY_EXPORT_LABEL, 32).toString("hex")).toBe(v.resp_key_hex);
    expect(ctxR.exportSecret(RESP_IV_EXPORT_LABEL, 12).toString("hex")).toBe(v.resp_iv_hex);
  });

  it("rejects tampered manifests and wrong root public keys", () => {
    const fix = createSignedTestFixture();
    expect(verifyManifest(fix.manifest, fix.rootPubB64).version).toBe("v2");

    const tampered = { ...fix.manifest, supported_models: ["evil-model"] };
    expect(() => verifyManifest(tampered, fix.rootPubB64)).toThrow(ManifestVerificationError);
    expect(() => verifyManifest(fix.manifest, b64uEncode(Buffer.alloc(32, 0xaa)))).toThrow(
      ManifestVerificationError,
    );
  });

  it("verifies hybrid Ed25519 + ML-DSA-65 manifests and rejects tampered pq_signature", () => {
    const { publicKey: edPub, privateKey: edPriv } = generateKeyPairSync("ed25519");
    const { publicKey: pqPub, privateKey: pqPriv } = generateKeyPairSync("ml-dsa-65");
    const edPubRaw = Buffer.from(edPub.export({ format: "der", type: "spki" })).subarray(-32);
    const edPrivRaw = Buffer.from(edPriv.export({ format: "der", type: "pkcs8" })).subarray(-32);
    const pqPubRaw = Buffer.from(pqPub.export({ format: "der", type: "spki" })).subarray(-1952);
    const fix = createSignedTestFixture();
    const hybrid = signManifest(
      fix.manifest as unknown as Record<string, unknown>,
      edPrivRaw,
      "test-ed",
      { privateKey: pqPriv, rootKid: "test-pq" },
    );
    expect(verifyManifest(hybrid, edPubRaw, pqPubRaw).version).toBe("v2");

    const tamperedPq = {
      ...hybrid,
      pq_signature: { alg: "ML-DSA-65", root_kid: "test-pq", sig: b64uEncode(Buffer.alloc(3309, 0)) },
    };
    expect(() => verifyManifest(tamperedPq, edPubRaw, pqPubRaw)).toThrow(ManifestVerificationError);
  });
});

describe("built-in local E2EE HTTP proxy", () => {
  it("keeps encrypting with the last verified key when a key refresh fails", async () => {
    const fix = createSignedTestFixture();
    let manifestUp = true;
    const sentKids: string[] = [];
    const proxy = await startE2eeProxy({
      upstream: "https://gateway.example",
      rootPubkey: fix.rootPubB64,
      manifestTtlMs: 0,
      fetch: async (input, init) => {
        if (String(input).endsWith("/.well-known/zro-encryption-keys.json")) {
          if (!manifestUp) throw new TypeError("fetch failed");
          return Response.json(fix.manifest);
        }
        const outer = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        sentKids.push(outer.messages[0].content.split(":")[2]);
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      },
    });
    try {
      manifestUp = false;
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(429);
      expect(sentKids).toEqual([fix.kid]);
    } finally {
      await proxy.close();
    }
  });

  it("encrypts requests and decrypts non-streaming & streaming responses across all 3 endpoints", async () => {
    const fix = createSignedTestFixture();
    const seenWireBodies: string[] = [];
    let forceUnknownKidOnce = false;

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/.well-known/zro-encryption-keys.json")) {
        return Response.json(fix.manifest);
      }
      if (url.endsWith("/v1/models")) {
        return Response.json({ object: "list", data: [{ id: "glm-5.3" }] });
      }

      const rawBody = String(init?.body ?? "");
      seenWireBodies.push(rawBody);
      if (forceUnknownKidOnce) {
        forceUnknownKidOnce = false;
        return Response.json(
          { error: { code: "unknown_encryption_key_id", message: "Unknown kid", type: "invalid_request_error" } },
          { status: 400 },
        );
      }

      const outer = JSON.parse(rawBody) as Record<string, unknown>;
      const isResp = url.endsWith("/v1/responses");
      const env = isResp
        ? (outer.input as string)
        : ((outer.messages as Array<{ content: string }>)[0]).content;
      expect(env.startsWith(`zro-hpke:v2:${fix.kid}:`)).toBe(true);
      const [, , kid, encB64, ctB64] = env.split(":");
      const ctxR = setupBaseR(b64uDecode(encB64), fix.serverSk, Buffer.from(`zro-hpke-v2:${kid}`));
      const inner = JSON.parse(ctxR.open(Buffer.from("req"), b64uDecode(ctB64)).toString("utf8")) as Record<string, unknown>;
      const respKey = ctxR.exportSecret(RESP_KEY_EXPORT_LABEL, 32);
      const respIv = ctxR.exportSecret(RESP_IV_EXPORT_LABEL, 12);

      if (!outer.stream) {
        if (inner._zro_api === "chat_completions") {
          const choices = [{ index: 0, message: { role: "assistant", content: "CHAT_SECRET_OK" }, finish_reason: "stop" }];
          const frame0 = encryptResponseFrame(respKey, respIv, kid, 0, Buffer.from(JSON.stringify(choices)));
          return Response.json({
            id: "chatcmpl-1",
            object: "chat.completion",
            model: outer.model,
            choices: [{ index: 0, message: { role: "assistant", content: frame0 } }],
            usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
          });
        }
        if (inner._zro_api === "messages") {
          const frame0 = encryptResponseFrame(
            respKey,
            respIv,
            kid,
            0,
            Buffer.from(JSON.stringify({ id: "msg-1", type: "message", role: "assistant", content: [{ type: "text", text: "MSG_SECRET_OK" }] })),
          );
          return Response.json({
            id: "msg-1",
            type: "message",
            model: outer.model,
            content: [{ type: "text", text: frame0 }],
            usage: { input_tokens: 8, output_tokens: 2 },
          });
        }
        const frame0 = encryptResponseFrame(
          respKey,
          respIv,
          kid,
          0,
          Buffer.from(JSON.stringify({ id: "resp-1", object: "response", output: [{ type: "message", content: [{ type: "output_text", text: "RESP_SECRET_OK" }] }] })),
        );
        return Response.json({
          id: "resp-1",
          object: "response",
          model: outer.model,
          output: [{ type: "message", content: [{ type: "output_text", text: frame0 }] }],
          usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
        });
      }

      // Streaming
      let sseBody = "";
      if (inner._zro_api === "chat_completions") {
        const f0 = encryptResponseFrame(respKey, respIv, kid, 0, Buffer.from(JSON.stringify([{ index: 0, delta: { content: "STREAM_CHAT" } }])));
        const fe = encryptResponseFrame(respKey, respIv, kid, 1, Buffer.from(JSON.stringify({ finish_reason: "stop", frames: 1 })), true);
        sseBody = [
          `data: ${JSON.stringify({ id: "chatcmpl-s1", created: 1, model: outer.model, choices: [{ delta: { content: f0.slice(0, 17) } }] })}`,
          "",
          `data: ${JSON.stringify({ id: "chatcmpl-s1", created: 1, model: outer.model, choices: [{ delta: { content: f0.slice(17) + fe } }] })}`,
          "",
          `data: ${JSON.stringify({ id: "chatcmpl-s1", created: 1, model: outer.model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n");
      } else if (inner._zro_api === "messages") {
        const f0 = encryptResponseFrame(
          respKey,
          respIv,
          kid,
          0,
          Buffer.from(JSON.stringify([{ event: "content_block_delta", data: { type: "content_block_delta", delta: { type: "text_delta", text: "STREAM_MSG" } } }])),
        );
        const fe = encryptResponseFrame(respKey, respIv, kid, 1, Buffer.from(JSON.stringify({ finish_reason: "end_turn", frames: 1 })), true);
        sseBody = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: outer.model, usage: { input_tokens: 6 } } })}`,
          "",
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: f0 + fe } })}`,
          "",
          'event: message_stop\ndata: {"type":"message_stop"}',
          "",
        ].join("\n");
      } else {
        const f0 = encryptResponseFrame(
          respKey,
          respIv,
          kid,
          0,
          Buffer.from(JSON.stringify([{ event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "STREAM_RESP" } }])),
        );
        const f1 = encryptResponseFrame(
          respKey,
          respIv,
          kid,
          1,
          Buffer.from(JSON.stringify([{ event: "response.completed", data: { type: "response.completed", response: { id: "resp-s1", status: "completed" } } }])),
        );
        const fe = encryptResponseFrame(respKey, respIv, kid, 2, Buffer.from(JSON.stringify({ finish_reason: "completed", frames: 2 })), true);
        sseBody = [
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: f0 + f1 + fe })}`,
          "",
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { model: outer.model, usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } })}`,
          "",
        ].join("\n");
      }
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };

    const proxy = await startE2eeProxy({
      upstream: "https://gateway.example",
      rootPubkey: fix.rootPubB64,
      fetch: fakeFetch,
    });

    const secret = "TOP_SECRET_USER_PROMPT_XYZ";
    try {
      const modelsRes = await fetch(`${proxy.baseUrl}/models`);
      expect(modelsRes.status).toBe(200);

      // Non-streaming all 3
      const chatRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer sk-test" },
        body: JSON.stringify({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: secret }] }),
      });
      const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }>; usage: { total_tokens: number } };
      expect(chatJson.choices[0].message.content).toBe("CHAT_SECRET_OK");
      expect(chatJson.usage.total_tokens).toBe(13);

      const msgRes = await fetch(`${proxy.baseUrl}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": "sk-test" },
        body: JSON.stringify({ model: "glm-5.3", max_tokens: 16, messages: [{ role: "user", content: secret }] }),
      });
      const msgJson = (await msgRes.json()) as { content: Array<{ text: string }> };
      expect(msgJson.content[0].text).toBe("MSG_SECRET_OK");

      const respRes = await fetch(`${proxy.baseUrl}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "glm-5.3", input: secret }),
      });
      const respJson = (await respRes.json()) as { output: Array<{ content: Array<{ text: string }> }> };
      expect(respJson.output[0].content[0].text).toBe("RESP_SECRET_OK");

      // Streaming all 3
      const sChat = await (await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "glm-5.3", stream: true, messages: [{ role: "user", content: secret }] }),
      })).text();
      expect(sChat).toContain("STREAM_CHAT");
      expect(sChat).toContain("data: [DONE]");

      const sMsg = await (await fetch(`${proxy.baseUrl}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "glm-5.3", max_tokens: 16, stream: true, messages: [{ role: "user", content: secret }] }),
      })).text();
      expect(sMsg).toContain("STREAM_MSG");

      const sResp = await (await fetch(`${proxy.baseUrl}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "glm-5.3", stream: true, input: secret }),
      })).text();
      expect(sResp).toContain("STREAM_RESP");
      expect(sResp).toContain("event: response.completed");
      expect(sResp).toContain('"total_tokens":6');

      // unknown_encryption_key_id invalidates cache cleanly
      forceUnknownKidOnce = true;
      const errRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: secret }] }),
      });
      expect(errRes.status).toBe(400);

      for (const wire of seenWireBodies) {
        expect(wire).not.toContain(secret);
        expect(wire).toContain("zro-hpke:v2:");
      }
    } finally {
      await proxy.close();
    }
  });
});
