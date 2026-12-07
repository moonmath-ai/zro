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
  "signature": { "alg": "Ed25519", "root_kid": "<root key id>", "sig": "<unpadded base64url, 64 bytes>" },
  "pq_signature": { "alg": "ML-DSA-65", "root_kid": "<pq root key id>", "sig": "<unpadded base64url, 3309 bytes>" }
}
```

Before using any key:

1. Remove `signature` and `pq_signature`, serialize the rest as canonical JSON (object keys sorted
   by their UTF-8 bytes, no whitespace, strings and numbers as `JSON.stringify` writes them), and
   verify **both** `signature.sig` (Ed25519) and `pq_signature.sig` (ML-DSA-65) over those bytes
   with the pinned root public keys:

   - Ed25519 (32 bytes, unpadded base64url):

   ```text
   7qLRrP9MviWLHYg7pS9rFoHLsfXlxUK7GXUB7xX1MRY
   ```

   - ML-DSA-65 (1952 bytes, unpadded base64url; SHA-256 `5689a54f30e1e854f4afed2666dda3f87fb3ab796ac06058d5aa65528a767b99`):

   ```text
   MNfkVA-IFk8x-eSuM2hhfdVslPMHi4iAMdd2SX8H2jNubRsHJqtvuGEkPsFIocdHwzVDRQJwdNqEHj07Ru4NxeXWN_pSbSsHUqaqyXOtiRMcopNFrmTKsVKIhT7KGbR1PttOqlTequLq6hBR2nRQcsDut_q98CqTfc4VW3OmOkejCu_TRygv20qWgZ2ztTVcXMZdhuhcSA1cru2ZLOzw0beenzNdU4HQwNA6tkNGwgMrJF9gTmDENQLa95655ofx5tYtH21fhRxcgGBemNqrBWURqXSvtN3hP4FkrLP1LpOI9LUH0CFtyU-sdSF1BUIgITneDN-2VQhaLqFPZEWsN3ib7zRxyq8wNs8nnSd66RPGOIw76rn2ik4C_xYNy-dNiyy59ST_qeb-hQdcsrFpZgKJXt_a2ATgoxn61Nen2tm3yjXjZ-cyLVyg-azyCkhdxzerC38FFe3snIkru856PwJH4cL56aAi38mIKz7wynLZWbl3s69keNLMwBT1P0W8otldsbu5wz1ZkpOi6oUqyzuJBnPtw_mREpcR-UbuKgwWaa1dnwCA62YQ3DBMqkKMM9jZwYJIuhYhPmKCgCi8wfEPf08cPy7Wr9UI19v1-CUz2JunMFPB6Pxs8FKfZ15tmsujq_HHINse2hfhDiJaVLsL8zxIeClUpNX774oxJeAJgApxHRAGKxBH4JABfLxUpqvGCn4fwHJa6h8xiDtr3t0zbBSy0WFdXOJzHGk0-ZiaEezErOxTiNb3tylqVIFiuGGTdnDk4dBjFF6KElUs6ElH15WcyisL6TmQkK8R1_xGJ1Cc_eTsGBLRi0GmzrqacSet7DO-oR2je9LqLTEUVIX7iB8ZjsbUKid_kPRMdmnQaJOU5YpfvQX_Rt1DlbpUYwij4QGAEBTIMp6hx606l8ce6FfQph0SpxqnbtvIg3tIZY6EMoscbCp8QAimaiy-4fBzVTrpjkOb_jZ6L1KWR0oLFh1YFwgtMXY_2tCNKaCaHvGHa1ampjA6FgOV_2H5kuk85pIUR77LDPOAIgIle4XzuDBnd6CzLBvJXlGW-fPuT0kQfOPUwWWcZZAnDwaLcGY-SSd1AMc8BiiDqS23wSUWdYnbCiCwF1MhBzjzpSogWT9Ee7j72VqEAs9wFr5ZbH6ZdM2aGQnZGlWQQO7qr6HlhU18Z4FIIAa0_PDc6ubLv6_barLlKOiMHOSZ0K8uuHPDMEfoaKeApVZYoaS583QA_ZhXrIYv4QM-oxYGLu0EAxodQPu7C9PMeHI2wOcYZGROHX1U5HDw8i1D_jj8hiEBI5GI7dbUOGpuIUdhrxUUZMKGoLB1Ytk_Kwbj_1CChlj0LuBYvlFZNg2A5jT91ASpPt7cRKr3TqRBUBDXVqSBRUzU0DgYRaFgw1FBO40Kv1WfUfYpOoAQ-BhYZp5q9SVYWLAutPu5Q4QDodEAp2yfd0tCY3hesWf_RXhDH7ky6eILbl4R8Lb9AJH39EcJqkQYrcx3xzCJQHm1UH6klE0sTfzg_826j_Sgda7n6DRFQlu_Mb_7JlYY0wyzGTrwU-435gQhDSjLFKfZ97CAOrY-d-hAub4KeAVnqWowL7MNvo5GPLyOLHaSoGGweU53wMufQD739CibsNS1EIJ14iS8sWQou2p8keULmlmDCya5uEhgCBLz7G0qOuAnFnVzpvOZxTTQ-qNN2bJXTqYIXymq64-mODgg3IhdII3JttiW7lDu1Q5rQ0eBD_5K9vRYYF63BnpiAZnKiRWUYDx8NSe0bM-D-0nkh6dsfM5I5Yxfg_SJdOvCWOj3P2vIaFvRY8VQ1_9PqoKFDui9lBxPaCRZH0RqsZn5l1CXL237fBf9AS2gS1572Z-wuZvWw1sL4QDdrgOCCkR1xcukGMw4CoUQgtE3kle6I_ZwHCOyTmiIlNkTWwpXXDsE0HBjrVGLxPJQ92mbiPtjZBs7dhEePk68FBXU-dnvgr_kGFM4r6Y_tw7cYULv5QC9KFMHKdocchLuz48Es-T4UTzbP5vN6a1-hJ-8Z-ld3ugUNuWP_vXPKy-GbtiSsaav2cR3trHB9-BUIjecmDaqCU8RsqFSNyTXblFjC0DWYl5eewLQhhhZworLnN4E28rkyqOBKGjhS9QC3V4EpaFfeLWVT5jlzOJc084zTlqmddguo2BFkuFpK_2O9iYUKznXhyYp33dnCJimIZWAKkMJpzXgMxL2KH-YAnngSIDFEQbtVGUw_bwSRK3ublTlsrBZbQkjyzN-1jktzONkrht3mnCGhkXmvGeAKE8VarZjbArUu5uVJQsn5lUBKG5YwtQxBH0DbCN-alw6hBBh3C1Fy_5VcG4I2gfFHJppBXYjoItXfwV-B-zybNRefxYVvh7_3UEspv-MABiIXGqJG4bH3lHmlFIyWmowF2G-yhu7WDu7FRBsHNehnHTch9Ij7ygPL-2DEOeYc58BfEJvXULL5YDP60dFU7b94CjMc0f1tna0m4lE4e9BPrTTNGLh1d6zGqXR3hXecJek04ZhN264tDmbEWubQv5gVUvig0fIj3FB6EB5i3oLYsX7ogYS-4NuFY80BFZccfsE5VIDNuKrOce9LL04_cw
   ```

   Both are also referenced in the DNSSEC-signed TXT record `_zro-e2ee.zro.moonmath.ai`. Pin them
   in your client. Don't fetch them at runtime from the same host as the manifest.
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
