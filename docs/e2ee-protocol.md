# End-to-end encryption protocol (`zro-hpke-v2`, beta)

This page is for anyone writing their own client instead of using `zro proxy` or `zro <agent> --e2ee`.
It describes what goes over the wire. [`src/e2ee.ts`](../src/e2ee.ts) is the reference
implementation (Node 24.7+, no dependencies beyond `node:crypto`), and
[`tests/e2ee.test.ts`](../tests/e2ee.test.ts) checks it against the upstream X-Wing test vector
and an envelope produced by the Python reference client.

`v2` uses the post-quantum hybrid X-Wing KEM. `v1` (X25519 only) is retired: servers reject
`zro-hpke:v1:` envelopes and no longer publish a `v1` manifest.

Your client encrypts the prompt on your machine; only Zro's GPU nodes can decrypt it. The GPU node
encrypts the completion; only your client can decrypt it. The gateway in between authenticates,
routes and bills on `model` and `usage`, which stay readable.

## 1. Fetch and verify the key list

`GET https://zro.moonmath.ai/.well-known/zro-encryption-keys.json`

```json
{
  "version": "v2",
  "published_at": "2026-12-03T08:38:27Z",
  "keys": [
    {
      "kid": "zro-e2ee-prod-2026-12",
      "alg": "HPKE-XWING-HKDF-SHA256-AES256GCM",
      "kty": "XWING",
      "public_key": "<unpadded base64url, 1216-byte X-Wing public key>",
      "fingerprint": "sha256:<hex SHA-256 of the raw public key>",
      "status": "active",
      "not_before": "2026-12-03T08:38:27Z",
      "not_after": "2027-06-01T08:38:27Z"
    }
  ],
  "supported_models": ["deepseek-v4.1-flash", "glm-5.3"],
  "signature": { "alg": "Ed25519", "root_kid": "<root key id>", "sig": "<unpadded base64url, 64 bytes>" }
}
```

Before using any key:

1. Remove `signature`, serialize the rest as canonical JSON (object keys sorted by their UTF-8
   bytes, no whitespace, strings and numbers as `JSON.stringify` writes them), and verify
   `signature.sig` as an Ed25519 signature over those bytes with the pinned root public key:

   ```text
   7qLRrP9MviWLHYg7pS9rFoHLsfXlxUK7GXUB7xX1MRY
   ```

   This is unpadded base64url of the raw 32-byte key. It is also published in the DNSSEC-signed
   TXT record `_zro-e2ee.zro.moonmath.ai`. Pin it in your client. Don't fetch it at runtime from
   the same host as the manifest.
2. Require `version == "v2"`. For every key, require `alg` as above, a 1216-byte `public_key`, a
   matching `fingerprint`, and a `kid` with no `:` or `;`.
3. Use the first key with `status == "active"` whose `not_before`/`not_after` window includes now.
4. Only send encrypted requests for models in `supported_models`.

If any check fails, send nothing. The manifest is served with `Cache-Control: public, max-age=300`.
Refetch it when a request fails with `unknown_encryption_key_id` (the key was rotated).

## 2. Encrypt the request

Build the request you would normally send (OpenAI Chat Completions, OpenAI Responses or Anthropic
Messages), including `model`, `stream`, messages, system prompt, tools and sampling settings. Add
`"_zro_api"`, set to `"chat_completions"`, `"responses"` or `"messages"` to match the endpoint you
call. That object is the *inner request*.

Seal it with RFC 9180 HPKE in Base mode:

| Parameter | Value |
| --- | --- |
| KEM | X-Wing (ML-KEM-768 + X25519, [draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)), `0x647a`; `enc` is 1120 bytes |
| KDF | HKDF-SHA256, `0x0001` |
| AEAD | AES-256-GCM, `0x0002` |

```text
info        = utf8("zro-hpke-v2:" + kid)
(enc, ctx)  = SetupBaseS(pkR = public_key, info)
ct          = ctx.Seal(aad = utf8("req"), pt = utf8(JSON(inner_request)))
ENVELOPE    = "zro-hpke:v2:" + kid + ":" + b64u(enc) + ":" + b64u(ct)
```

`b64u` is base64url without padding, and it must be canonical. Use a fresh HPKE context for every
request.

Keep two values from the same context; you need them to decrypt the response:

```text
resp_key = ctx.Export(utf8("zro-hpke-v2/resp/key"), 32)
resp_iv  = ctx.Export(utf8("zro-hpke-v2/resp/iv"), 12)
```

## 3. Send the outer request

Send a minimal outer request to the matching endpoint with your usual headers
(`Authorization: Bearer <key>`, or `x-api-key` and `anthropic-version` for `/v1/messages`).
`model` and `stream` must equal the inner values.

| Endpoint | Outer body |
| --- | --- |
| `POST /v1/chat/completions` | `{"model": M, "stream": S, "messages": [{"role": "user", "content": ENVELOPE}]}` |
| `POST /v1/responses` | `{"model": M, "stream": S, "input": ENVELOPE}` |
| `POST /v1/messages` | `{"model": M, "max_tokens": 1, "stream": S, "messages": [{"role": "user", "content": ENVELOPE}]}` |

Everything else goes in the inner request. The gateway rejects an envelope sitting next to
plaintext `system`, `instructions` or `tools`, extra messages, or extra message fields. The outer
`max_tokens` on `/v1/messages` only satisfies the Anthropic schema; the inner `max_tokens` is the
one that's used. The model, `stream` and prompt-cache isolation are always taken from the outer
request.

## 4. Decrypt the response

Each encrypted piece of the response is a *frame*:

```text
data frame:  "zro-hpke:v2:" + seq + ":" + b64u(ct_and_tag) + ";"
eof frame:   "zro-hpke:v2:" + seq + ":eof:" + b64u(ct_and_tag) + ";"
```

`seq` is a decimal u64 counting from 0. Decrypt each frame with AES-256-GCM:

```text
key   = resp_key
nonce = resp_iv XOR (0x00000000 || u64_be(seq))
aad   = "resp" || 0x00 || utf8(kid) || 0x00 || u64_be(seq)                  (data frame)
aad   = "resp" || 0x00 || utf8(kid) || 0x00 || "eof" || 0x00 || u64_be(seq)  (eof frame)
```

The last 16 bytes of `ct_and_tag` are the GCM tag. Every plaintext is UTF-8 JSON.

The frame text sits in the response's normal text slot. For Chat Completions that is
`choices[0].message.content`, or `choices[0].delta.content` when streaming. For Messages it is the
text of the `content` blocks, or `content_block_delta` `text_delta` events when streaming. For
Responses it is the `output_text` of `output`, or `response.output_text.delta` events when
streaming. `id`, `model` and `usage` stay in plaintext in their usual places.

### Non-streaming

The text slot holds exactly one data frame with `seq = 0`. Its plaintext is:

- Chat Completions: the `choices` array. Put it in place of the outer `choices`.
- Responses and Messages: the complete response object. Use it in place of the outer one, keeping
  the outer `model`, and the outer `usage` if the decrypted object has none.

### Streaming

Concatenate the text from every text delta in arrival order, split it on `;`, and decrypt the
frames in order. SSE chunks may split or merge frames, so buffer up to each `;`. Each data frame
holds a JSON array, or occasionally a single item, of:

- Chat Completions: `choices[]` delta objects. Emit each as its own
  `chat.completion.chunk` with the outer `id`, `created` and `model`.
- Responses and Messages: `{"event": <SSE event name>, "data": <event JSON>}` objects. Emit them as
  SSE events in order.

The stream ends with one eof frame whose plaintext is
`{"finish_reason": "<reason>", "frames": <number of data frames>}`.

Treat the stream as failed, and discard what you showed if you can, when any of these happens:

- a frame doesn't decrypt;
- `seq` isn't exactly the next number;
- any frame arrives after `eof`;
- `frames` doesn't match the number of data frames you decrypted;
- the stream ends without an eof frame, or with text left over after the last `;`.

That's how a client detects a truncated or tampered stream.

The final usage chunk (Chat Completions), `message_delta` (Messages) or `response.completed`
(Responses) arrives in plaintext.

## Errors

Errors use the usual OpenAI `{"error": {"type": "invalid_request_error", "code": ...}}` body, or
the Anthropic error body on `/v1/messages`.

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_encryption_envelope` | The outer request isn't the exact shape above, uses the retired `v1` format, or `kid`, `enc`, `ct` or `_zro_api` is malformed. |
| 400 | `unknown_encryption_key_id` | `kid` is unknown or retired. Refetch the key list and retry. |
| 400 | `decryption_failed` | The envelope didn't decrypt, or the inner request isn't a JSON object. |
| 400 | `encryption_unsupported_model` | The model, or `auto`, doesn't support encryption. |
| 400 | `encryption_region_unavailable` | The model supports encryption, but not in the regions your key allows. |
| 400 | `encryption_unsupported_endpoint` | That endpoint isn't available for encrypted requests on the serving node. |
| 403 | `encryption_plan_required` | Encrypted requests need a paid plan or a usage pack. |

## Not hidden

`model`, `stream`, token usage, ciphertext length and timing are visible to the gateway and anyone
on the path between you and the GPU node. GPU nodes see plaintext and are trusted; there is no
hardware attestation yet.
