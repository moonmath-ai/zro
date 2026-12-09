/**
 * Zero-dependency RFC 9180 HPKE client (`zro-hpke-v2`) on Node 24.7+ `node:crypto`.
 *
 * Implements HPKE Base Mode (X-Wing KEM (ML-KEM-768 + X25519), HKDF-SHA256, AES-256-GCM),
 * Ed25519 manifest canonicalization & verification, outer shell builders, and
 * non-streaming + streaming SSE response decryptors for `/v1/chat/completions`,
 * `/v1/responses`, and `/v1/messages`.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

export const HPKE_MODE_BASE = 0x00;
export const KEM_XWING = 0x647a;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES_128_GCM = 0x0001;
export const AEAD_AES_256_GCM = 0x0002;

export const PROTOCOL_PREFIX = "zro-hpke:v2:";
export const MANIFEST_ALG = "HPKE-XWING-HKDF-SHA256-AES256GCM";
export const REQ_INFO_PREFIX = "zro-hpke-v2:";
export const REQ_AAD = Buffer.from("req", "utf8");
export const RESP_KEY_EXPORT_LABEL = Buffer.from("zro-hpke-v2/resp/key", "utf8");
export const RESP_IV_EXPORT_LABEL = Buffer.from("zro-hpke-v2/resp/iv", "utf8");

/**
 * Production HSM Ed25519 root public key (unpadded base64url, 32 bytes).
 * Mirrors the DNSSEC-protected TXT record at `_zro-e2ee.zro.moonmath.ai`.
 * Override for staging or testing via `--e2ee-root-pubkey` or `ZRO_E2EE_ROOT_PUBKEY`.
 */
export const DEFAULT_E2EE_ROOT_PUBKEY: string | undefined =
  "7qLRrP9MviWLHYg7pS9rFoHLsfXlxUK7GXUB7xX1MRY";

/**
 * Production HSM ML-DSA-65 root public key (unpadded base64url, 1952 bytes).
 * Enforced alongside DEFAULT_E2EE_ROOT_PUBKEY whenever the default Ed25519 root key is used.
 */
export const DEFAULT_E2EE_ROOT_PQ_PUBKEY =
  "MNfkVA-IFk8x-eSuM2hhfdVslPMHi4iAMdd2SX8H2jNubRsHJqtvuGEkPsFIocdHwzVDRQJwdNqEHj07Ru4NxeXWN_pSbSsHUqaqyXOtiRMcopNFrmTKsVKIhT7KGbR1PttOqlTequLq6hBR2nRQcsDut_q98CqTfc4VW3OmOkejCu_TRygv20qWgZ2ztTVcXMZdhuhcSA1cru2ZLOzw0beenzNdU4HQwNA6tkNGwgMrJF9gTmDENQLa95655ofx5tYtH21fhRxcgGBemNqrBWURqXSvtN3hP4FkrLP1LpOI9LUH0CFtyU-sdSF1BUIgITneDN-2VQhaLqFPZEWsN3ib7zRxyq8wNs8nnSd66RPGOIw76rn2ik4C_xYNy-dNiyy59ST_qeb-hQdcsrFpZgKJXt_a2ATgoxn61Nen2tm3yjXjZ-cyLVyg-azyCkhdxzerC38FFe3snIkru856PwJH4cL56aAi38mIKz7wynLZWbl3s69keNLMwBT1P0W8otldsbu5wz1ZkpOi6oUqyzuJBnPtw_mREpcR-UbuKgwWaa1dnwCA62YQ3DBMqkKMM9jZwYJIuhYhPmKCgCi8wfEPf08cPy7Wr9UI19v1-CUz2JunMFPB6Pxs8FKfZ15tmsujq_HHINse2hfhDiJaVLsL8zxIeClUpNX774oxJeAJgApxHRAGKxBH4JABfLxUpqvGCn4fwHJa6h8xiDtr3t0zbBSy0WFdXOJzHGk0-ZiaEezErOxTiNb3tylqVIFiuGGTdnDk4dBjFF6KElUs6ElH15WcyisL6TmQkK8R1_xGJ1Cc_eTsGBLRi0GmzrqacSet7DO-oR2je9LqLTEUVIX7iB8ZjsbUKid_kPRMdmnQaJOU5YpfvQX_Rt1DlbpUYwij4QGAEBTIMp6hx606l8ce6FfQph0SpxqnbtvIg3tIZY6EMoscbCp8QAimaiy-4fBzVTrpjkOb_jZ6L1KWR0oLFh1YFwgtMXY_2tCNKaCaHvGHa1ampjA6FgOV_2H5kuk85pIUR77LDPOAIgIle4XzuDBnd6CzLBvJXlGW-fPuT0kQfOPUwWWcZZAnDwaLcGY-SSd1AMc8BiiDqS23wSUWdYnbCiCwF1MhBzjzpSogWT9Ee7j72VqEAs9wFr5ZbH6ZdM2aGQnZGlWQQO7qr6HlhU18Z4FIIAa0_PDc6ubLv6_barLlKOiMHOSZ0K8uuHPDMEfoaKeApVZYoaS583QA_ZhXrIYv4QM-oxYGLu0EAxodQPu7C9PMeHI2wOcYZGROHX1U5HDw8i1D_jj8hiEBI5GI7dbUOGpuIUdhrxUUZMKGoLB1Ytk_Kwbj_1CChlj0LuBYvlFZNg2A5jT91ASpPt7cRKr3TqRBUBDXVqSBRUzU0DgYRaFgw1FBO40Kv1WfUfYpOoAQ-BhYZp5q9SVYWLAutPu5Q4QDodEAp2yfd0tCY3hesWf_RXhDH7ky6eILbl4R8Lb9AJH39EcJqkQYrcx3xzCJQHm1UH6klE0sTfzg_826j_Sgda7n6DRFQlu_Mb_7JlYY0wyzGTrwU-435gQhDSjLFKfZ97CAOrY-d-hAub4KeAVnqWowL7MNvo5GPLyOLHaSoGGweU53wMufQD739CibsNS1EIJ14iS8sWQou2p8keULmlmDCya5uEhgCBLz7G0qOuAnFnVzpvOZxTTQ-qNN2bJXTqYIXymq64-mODgg3IhdII3JttiW7lDu1Q5rQ0eBD_5K9vRYYF63BnpiAZnKiRWUYDx8NSe0bM-D-0nkh6dsfM5I5Yxfg_SJdOvCWOj3P2vIaFvRY8VQ1_9PqoKFDui9lBxPaCRZH0RqsZn5l1CXL237fBf9AS2gS1572Z-wuZvWw1sL4QDdrgOCCkR1xcukGMw4CoUQgtE3kle6I_ZwHCOyTmiIlNkTWwpXXDsE0HBjrVGLxPJQ92mbiPtjZBs7dhEePk68FBXU-dnvgr_kGFM4r6Y_tw7cYULv5QC9KFMHKdocchLuz48Es-T4UTzbP5vN6a1-hJ-8Z-ld3ugUNuWP_vXPKy-GbtiSsaav2cR3trHB9-BUIjecmDaqCU8RsqFSNyTXblFjC0DWYl5eewLQhhhZworLnN4E28rkyqOBKGjhS9QC3V4EpaFfeLWVT5jlzOJc084zTlqmddguo2BFkuFpK_2O9iYUKznXhyYp33dnCJimIZWAKkMJpzXgMxL2KH-YAnngSIDFEQbtVGUw_bwSRK3ublTlsrBZbQkjyzN-1jktzONkrht3mnCGhkXmvGeAKE8VarZjbArUu5uVJQsn5lUBKG5YwtQxBH0DbCN-alw6hBBh3C1Fy_5VcG4I2gfFHJppBXYjoItXfwV-B-zybNRefxYVvh7_3UEspv-MABiIXGqJG4bH3lHmlFIyWmowF2G-yhu7WDu7FRBsHNehnHTch9Ij7ygPL-2DEOeYc58BfEJvXULL5YDP60dFU7b94CjMc0f1tna0m4lE4e9BPrTTNGLh1d6zGqXR3hXecJek04ZhN264tDmbEWubQv5gVUvig0fIj3FB6EB5i3oLYsX7ogYS-4NuFY80BFZccfsE5VIDNuKrOce9LL04_cw";

export type ZroEndpoint = "chat_completions" | "responses" | "messages";
export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const HPKE_VERSION = Buffer.from("HPKE-v1", "ascii");
const NN = 12;
const NH = 32;
const NSK = 32;
const TAG_LEN = 16;

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
// ML-KEM-768 keys: PKCS#8 with the 64-byte seed, SPKI with the 1184-byte encapsulation key.
const MLKEM768_PKCS8_SEED_PREFIX = Buffer.from("3054020100300b060960864801650304040204428040", "hex");
const MLKEM768_SPKI_PREFIX = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");
const MLKEM768_PK_LEN = 1184;
const MLKEM768_CT_LEN = 1088;
/** X-Wing public key: ML-KEM-768 encapsulation key || X25519 public key. */
export const PUBLIC_KEY_LEN = MLKEM768_PK_LEN + 32;
/** X-Wing ciphertext (`enc`): ML-KEM-768 ciphertext || X25519 ephemeral public key. */
export const ENC_LEN = MLKEM768_CT_LEN + 32;
const XWING_LABEL = Buffer.from("5c2e2f2f5e5c", "hex"); // \.//^\
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MLDSA65_SPKI_PREFIX = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
export const MLDSA65_PK_LEN = 1952;
export const MLDSA65_SIG_LEN = 3309;

const CANONICAL_UINT_RE = /^(?:0|[1-9][0-9]*)$/;
const B64U_RE = /^[A-Za-z0-9_-]+$/;

export class E2EEError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "E2EEError";
  }
}

export class ManifestVerificationError extends E2EEError {
  constructor(message: string) {
    super(message);
    this.name = "ManifestVerificationError";
  }
}

export class DecryptionError extends E2EEError {
  constructor(message: string) {
    super(message);
    this.name = "DecryptionError";
  }
}

export class StreamTruncationError extends E2EEError {
  constructor(message: string) {
    super(message);
    this.name = "StreamTruncationError";
  }
}

export interface ManifestKeyEntry {
  kid: string;
  alg: string;
  public_key: string;
  fingerprint: string;
  status: string;
  not_before?: string;
  not_after?: string;
}

export interface KeyManifest {
  version: string;
  published_at?: string;
  keys: ManifestKeyEntry[];
  supported_models?: string[];
  signature: {
    alg: string;
    root_kid?: string;
    sig: string;
  };
  [key: string]: unknown;
}

export interface DecryptedStreamResult {
  endpoint: ZroEndpoint;
  items: unknown[];
  finishReason: string | null;
  framesCount: number;
  model: string | null;
  usage: Record<string, unknown> | null;
}

export function resolveE2eeRootPubkey(
  flagValue?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const value = (flagValue ?? env.ZRO_E2EE_ROOT_PUBKEY ?? DEFAULT_E2EE_ROOT_PUBKEY)?.trim();
  if (!value) {
    throw new E2EEError(
      "E2EE requires a pinned Ed25519 root public key. Pass --e2ee-root-pubkey or set ZRO_E2EE_ROOT_PUBKEY.",
    );
  }
  return value;
}

export function b64uEncode(data: Uint8Array): string {
  return Buffer.from(data).toString("base64url");
}

export function b64uDecode(text: string): Buffer {
  if (!text || !B64U_RE.test(text) || text.length % 4 === 1) {
    throw new DecryptionError("Invalid unpadded base64url encoding");
  }
  const raw = Buffer.from(text, "base64url");
  if (raw.toString("base64url") !== text) {
    throw new DecryptionError("Non-canonical base64url encoding");
  }
  return raw;
}

function i2osp2(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}

function u64Be(seq: bigint): Buffer {
  if (seq < 0n || seq > 0xffffffffffffffffn) {
    throw new RangeError("seq must be an unsigned 64-bit integer");
  }
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(seq, 0);
  return b;
}

function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Buffer {
  const key = salt.length > 0 ? Buffer.from(salt) : Buffer.alloc(NH, 0);
  return createHmac("sha256", key).update(ikm).digest();
}

function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  if (length < 0 || length > 255 * NH) {
    throw new RangeError("Invalid HKDF-Expand output length");
  }
  const blocks: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(0);
  let counter = 1;
  let total = 0;
  while (total < length) {
    const h = createHmac("sha256", prk);
    h.update(prev);
    h.update(info);
    h.update(Buffer.from([counter]));
    prev = h.digest();
    blocks.push(prev);
    total += prev.length;
    counter += 1;
  }
  return Buffer.concat(blocks, total).subarray(0, length);
}

function labeledExtract(
  salt: Uint8Array,
  label: string,
  ikm: Uint8Array,
  suiteId: Uint8Array,
): Buffer {
  const labeledIkm = Buffer.concat([
    HPKE_VERSION,
    suiteId,
    Buffer.from(label, "ascii"),
    ikm,
  ]);
  return hkdfExtract(salt, labeledIkm);
}

function labeledExpand(
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
  suiteId: Uint8Array,
): Buffer {
  const labeledInfo = Buffer.concat([
    i2osp2(length),
    HPKE_VERSION,
    suiteId,
    Buffer.from(label, "ascii"),
    info,
  ]);
  return hkdfExpand(prk, labeledInfo, length);
}

function suiteIdHpke(aeadId: number): Buffer {
  if (aeadId !== AEAD_AES_128_GCM && aeadId !== AEAD_AES_256_GCM) {
    throw new RangeError(`Unsupported AEAD id: ${aeadId}`);
  }
  return Buffer.concat([
    Buffer.from("HPKE", "ascii"),
    i2osp2(KEM_XWING),
    i2osp2(KDF_HKDF_SHA256),
    i2osp2(aeadId),
  ]);
}

function aeadKeyLen(aeadId: number): number {
  return aeadId === AEAD_AES_128_GCM ? 16 : 32;
}

function aeadAlgoName(aeadId: number): "aes-128-gcm" | "aes-256-gcm" {
  return aeadId === AEAD_AES_128_GCM ? "aes-128-gcm" : "aes-256-gcm";
}

function x25519PrivateKeyObj(skBytes: Uint8Array) {
  if (skBytes.length !== NSK) {
    throw new RangeError("X25519 private key must be 32 bytes");
  }
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, skBytes]),
    format: "der",
    type: "pkcs8",
  });
}

function x25519PublicKeyObj(pkBytes: Uint8Array) {
  if (pkBytes.length !== NSK) {
    throw new RangeError("X25519 public key must be 32 bytes");
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, pkBytes]),
    format: "der",
    type: "spki",
  });
}

function x25519PublicFromPrivate(skBytes: Uint8Array): Buffer {
  const priv = x25519PrivateKeyObj(skBytes);
  const pubDer = createPublicKey(priv).export({ format: "der", type: "spki" });
  return Buffer.from(pubDer).subarray(-32);
}

function x25519Dh(skBytes: Uint8Array, pkBytes: Uint8Array): Buffer {
  const dh = diffieHellman({
    privateKey: x25519PrivateKeyObj(skBytes),
    publicKey: x25519PublicKeyObj(pkBytes),
  });
  let nonZero = 0;
  for (let i = 0; i < dh.length; i += 1) nonZero |= dh[i];
  if (dh.length !== 32 || nonZero === 0) {
    throw new DecryptionError("X25519 DH produced all-zero shared secret");
  }
  return dh;
}

// X-Wing (draft-connolly-cfrg-xwing-kem): ML-KEM-768 and X25519 combined with SHA3-256.
function xwingExpand(sk: Uint8Array) {
  if (sk.length !== NSK) {
    throw new RangeError("X-Wing private key must be 32 bytes");
  }
  const expanded = createHash("shake256", { outputLength: 96 }).update(sk).digest();
  const skM = createPrivateKey({
    key: Buffer.concat([MLKEM768_PKCS8_SEED_PREFIX, expanded.subarray(0, 64)]),
    format: "der",
    type: "pkcs8",
  });
  return { skM, skX: expanded.subarray(64) };
}

function xwingCombine(ssM: Uint8Array, ssX: Uint8Array, ctX: Uint8Array, pkX: Uint8Array): Buffer {
  return createHash("sha3-256").update(ssM).update(ssX).update(ctX).update(pkX).update(XWING_LABEL).digest();
}

export function xwingPublicFromPrivate(sk: Uint8Array): Buffer {
  const { skM, skX } = xwingExpand(sk);
  const pkM = Buffer.from(createPublicKey(skM).export({ format: "der", type: "spki" })).subarray(-MLKEM768_PK_LEN);
  return Buffer.concat([pkM, x25519PublicFromPrivate(skX)]);
}

function xwingEncap(pkR: Uint8Array): { sharedSecret: Buffer; enc: Buffer } {
  if (pkR.length !== PUBLIC_KEY_LEN) {
    throw new RangeError(`X-Wing public key must be ${PUBLIC_KEY_LEN} bytes`);
  }
  const pkX = pkR.subarray(MLKEM768_PK_LEN);
  const pkM = createPublicKey({
    key: Buffer.concat([MLKEM768_SPKI_PREFIX, pkR.subarray(0, MLKEM768_PK_LEN)]),
    format: "der",
    type: "spki",
  });
  const { sharedKey: ssM, ciphertext: ctM } = encapsulate(pkM);
  const skE = randomBytes(NSK);
  const ctX = x25519PublicFromPrivate(skE);
  const ssX = x25519Dh(skE, pkX);
  return { sharedSecret: xwingCombine(ssM, ssX, ctX, pkX), enc: Buffer.concat([ctM, ctX]) };
}

export function xwingDecap(enc: Uint8Array, skR: Uint8Array): Buffer {
  if (enc.length !== ENC_LEN) {
    throw new DecryptionError(`X-Wing enc must be ${ENC_LEN} bytes`);
  }
  const { skM, skX } = xwingExpand(skR);
  const ctX = enc.subarray(MLKEM768_CT_LEN);
  const ssM = decapsulate(skM, enc.subarray(0, MLKEM768_CT_LEN));
  const ssX = x25519Dh(skX, ctX);
  return xwingCombine(ssM, ssX, ctX, x25519PublicFromPrivate(skX));
}

function aesGcmEncrypt(
  aeadId: number,
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Buffer {
  const cipher = createCipheriv(aeadAlgoName(aeadId), key, nonce);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([enc, tag]);
}

function aesGcmDecrypt(
  aeadId: number,
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Buffer {
  if (ciphertext.length < TAG_LEN) {
    throw new DecryptionError("Ciphertext shorter than AES-GCM tag");
  }
  const ct = ciphertext.subarray(0, ciphertext.length - TAG_LEN);
  const tag = ciphertext.subarray(ciphertext.length - TAG_LEN);
  const decipher = createDecipheriv(aeadAlgoName(aeadId), key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new DecryptionError("AES-GCM authentication failed");
  }
}

function xorNonce(baseNonce: Uint8Array, seq: bigint): Buffer {
  if (baseNonce.length !== NN) {
    throw new RangeError("base_nonce must be 12 bytes");
  }
  const seqBuf = Buffer.alloc(NN, 0);
  u64Be(seq).copy(seqBuf, 4);
  const out = Buffer.alloc(NN);
  for (let i = 0; i < NN; i += 1) {
    out[i] = baseNonce[i] ^ seqBuf[i];
  }
  return out;
}

export class HpkeContext {
  private readonly key: Buffer;
  private readonly baseNonce: Buffer;
  private readonly exporterSecret: Buffer;
  private readonly suiteId: Buffer;
  private readonly aeadId: number;
  private readonly role: "sender" | "recipient";
  private seq = 0n;

  constructor(params: {
    key: Buffer;
    baseNonce: Buffer;
    exporterSecret: Buffer;
    suiteId: Buffer;
    aeadId: number;
    role: "sender" | "recipient";
  }) {
    this.key = params.key;
    this.baseNonce = params.baseNonce;
    this.exporterSecret = params.exporterSecret;
    this.suiteId = params.suiteId;
    this.aeadId = params.aeadId;
    this.role = params.role;
  }

  private nextNonce(): Buffer {
    const nonce = xorNonce(this.baseNonce, this.seq);
    this.seq += 1n;
    return nonce;
  }

  seal(aad: Uint8Array, plaintext: Uint8Array): Buffer {
    if (this.role !== "sender") {
      throw new E2EEError("seal() is only valid on a sender context");
    }
    return aesGcmEncrypt(this.aeadId, this.key, this.nextNonce(), aad, plaintext);
  }

  open(aad: Uint8Array, ciphertext: Uint8Array): Buffer {
    if (this.role !== "recipient") {
      throw new E2EEError("open() is only valid on a recipient context");
    }
    return aesGcmDecrypt(this.aeadId, this.key, this.nextNonce(), aad, ciphertext);
  }

  exportSecret(exporterContext: Uint8Array, length: number): Buffer {
    return labeledExpand(this.exporterSecret, "sec", exporterContext, length, this.suiteId);
  }
}

function keyScheduleBase(
  sharedSecret: Uint8Array,
  info: Uint8Array,
  aeadId: number,
  role: "sender" | "recipient",
): HpkeContext {
  const suiteId = suiteIdHpke(aeadId);
  const pskIdHash = labeledExtract(Buffer.alloc(0), "psk_id_hash", Buffer.alloc(0), suiteId);
  const infoHash = labeledExtract(Buffer.alloc(0), "info_hash", info, suiteId);
  const ksContext = Buffer.concat([Buffer.from([HPKE_MODE_BASE]), pskIdHash, infoHash]);

  const secret = labeledExtract(sharedSecret, "secret", Buffer.alloc(0), suiteId);
  const key = labeledExpand(secret, "key", ksContext, aeadKeyLen(aeadId), suiteId);
  const baseNonce = labeledExpand(secret, "base_nonce", ksContext, NN, suiteId);
  const exporterSecret = labeledExpand(secret, "exp", ksContext, NH, suiteId);

  return new HpkeContext({
    key,
    baseNonce,
    exporterSecret,
    suiteId,
    aeadId,
    role,
  });
}

export function setupBaseS(
  pkR: Uint8Array,
  info: Uint8Array,
  options?: { aeadId?: number },
): { enc: Buffer; ctx: HpkeContext } {
  const aeadId = options?.aeadId ?? AEAD_AES_256_GCM;
  const { sharedSecret, enc } = xwingEncap(pkR);
  const ctx = keyScheduleBase(sharedSecret, info, aeadId, "sender");
  return { enc, ctx };
}

export function setupBaseR(
  enc: Uint8Array,
  skR: Uint8Array,
  info: Uint8Array,
  options?: { aeadId?: number },
): HpkeContext {
  const aeadId = options?.aeadId ?? AEAD_AES_256_GCM;
  const sharedSecret = xwingDecap(enc, skR);
  return keyScheduleBase(sharedSecret, info, aeadId, "recipient");
}

function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeValue(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
  );
  const parts: string[] = [];
  for (const k of keys) {
    if (obj[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalizeValue(obj[k])}`);
  }
  return "{" + parts.join(",") + "}";
}

export function canonicalManifestBytes(manifest: Record<string, unknown>): Buffer {
  const unsigned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (k !== "signature" && k !== "pq_signature") unsigned[k] = v;
  }
  return Buffer.from(canonicalizeValue(unsigned), "utf8");
}

export function keyFingerprint(publicKeyBytes: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(publicKeyBytes).digest("hex");
}

export function signManifest(
  unsignedManifest: Record<string, unknown>,
  rootPrivateKeyBytes: Uint8Array,
  rootKid: string,
  pq?: { privateKey: ReturnType<typeof createPrivateKey>; rootKid: string },
): KeyManifest {
  if (rootPrivateKeyBytes.length !== 32) {
    throw new RangeError("Ed25519 private key seed must be 32 bytes");
  }
  const priv = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, rootPrivateKeyBytes]),
    format: "der",
    type: "pkcs8",
  });
  const payload = canonicalManifestBytes(unsignedManifest);
  const sig = cryptoSign(null, payload, priv);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(unsignedManifest)) {
    if (k !== "signature" && k !== "pq_signature") out[k] = v;
  }
  out.signature = {
    alg: "Ed25519",
    root_kid: rootKid,
    sig: b64uEncode(sig),
  };
  if (pq) {
    out.pq_signature = {
      alg: "ML-DSA-65",
      root_kid: pq.rootKid,
      sig: b64uEncode(cryptoSign(null, payload, pq.privateKey)),
    };
  }
  return out as KeyManifest;
}

export function verifyManifest(
  manifest: unknown,
  pinnedRootPublicKey: string | Uint8Array,
  pinnedRootPqPublicKey?: string | Uint8Array,
): KeyManifest {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new ManifestVerificationError("Manifest must be a JSON object");
  }
  const m = manifest as Record<string, unknown>;
  if (m.version !== "v2") {
    throw new ManifestVerificationError(`Unsupported manifest version: ${String(m.version)}`);
  }
  const sigObj = m.signature as Record<string, unknown> | undefined;
  if (!sigObj || typeof sigObj !== "object" || sigObj.alg !== "Ed25519" || typeof sigObj.sig !== "string") {
    throw new ManifestVerificationError("Manifest missing valid Ed25519 signature object");
  }
  let sigBytes: Buffer;
  try {
    sigBytes = b64uDecode(sigObj.sig);
  } catch {
    throw new ManifestVerificationError("Invalid base64url in signature.sig");
  }
  if (sigBytes.length !== 64) {
    throw new ManifestVerificationError("Ed25519 signature must be 64 bytes");
  }

  let rootRaw: Buffer;
  try {
    rootRaw =
      typeof pinnedRootPublicKey === "string"
        ? b64uDecode(pinnedRootPublicKey)
        : Buffer.from(pinnedRootPublicKey);
  } catch {
    throw new ManifestVerificationError("Pinned Ed25519 root public key is invalid base64url");
  }
  if (rootRaw.length !== 32) {
    throw new ManifestVerificationError("Pinned Ed25519 root public key must be 32 bytes");
  }
  const rootPub = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rootRaw]),
    format: "der",
    type: "spki",
  });

  const canonical = canonicalManifestBytes(m);
  if (!cryptoVerify(null, canonical, rootPub, sigBytes)) {
    throw new ManifestVerificationError("Manifest Ed25519 signature verification failed");
  }

  const effectivePqKey =
    pinnedRootPqPublicKey ??
    (pinnedRootPublicKey === DEFAULT_E2EE_ROOT_PUBKEY ? DEFAULT_E2EE_ROOT_PQ_PUBKEY : undefined);
  if (effectivePqKey !== undefined) {
    const pqSigObj = m.pq_signature as Record<string, unknown> | undefined;
    if (
      !pqSigObj ||
      typeof pqSigObj !== "object" ||
      pqSigObj.alg !== "ML-DSA-65" ||
      typeof pqSigObj.sig !== "string"
    ) {
      throw new ManifestVerificationError("Manifest missing valid ML-DSA-65 pq_signature object");
    }
    let pqSigBytes: Buffer;
    try {
      pqSigBytes = b64uDecode(pqSigObj.sig);
    } catch {
      throw new ManifestVerificationError("Invalid base64url in pq_signature.sig");
    }
    if (pqSigBytes.length !== MLDSA65_SIG_LEN) {
      throw new ManifestVerificationError(`ML-DSA-65 signature must be ${MLDSA65_SIG_LEN} bytes`);
    }
    let pqRaw: Buffer;
    try {
      pqRaw =
        typeof effectivePqKey === "string" ? b64uDecode(effectivePqKey) : Buffer.from(effectivePqKey);
    } catch {
      throw new ManifestVerificationError("Pinned ML-DSA-65 root public key is invalid base64url");
    }
    if (pqRaw.length !== MLDSA65_PK_LEN) {
      throw new ManifestVerificationError(
        `Pinned ML-DSA-65 root public key must be ${MLDSA65_PK_LEN} bytes`,
      );
    }
    const pqPub = createPublicKey({
      key: Buffer.concat([MLDSA65_SPKI_PREFIX, pqRaw]),
      format: "der",
      type: "spki",
    });
    if (!cryptoVerify(null, canonical, pqPub, pqSigBytes)) {
      throw new ManifestVerificationError("Manifest ML-DSA-65 signature verification failed");
    }
  }

  if (!Array.isArray(m.keys) || m.keys.length === 0) {
    throw new ManifestVerificationError("Manifest contains no keys");
  }
  for (const entry of m.keys as ManifestKeyEntry[]) {
    if (!entry || typeof entry !== "object") {
      throw new ManifestVerificationError("Manifest key entry must be an object");
    }
    if (entry.alg !== MANIFEST_ALG) {
      throw new ManifestVerificationError(`Unsupported key alg: ${entry.alg}`);
    }
    if (typeof entry.kid !== "string" || !entry.kid || entry.kid.includes(":") || entry.kid.includes(";")) {
      throw new ManifestVerificationError(`Invalid kid: ${String(entry.kid)}`);
    }
    let pkRaw: Buffer;
    try {
      pkRaw = b64uDecode(entry.public_key);
    } catch {
      throw new ManifestVerificationError("Invalid base64url public_key");
    }
    if (pkRaw.length !== PUBLIC_KEY_LEN) {
      throw new ManifestVerificationError(`X-Wing public_key must be ${PUBLIC_KEY_LEN} bytes`);
    }
    const expectedFp = keyFingerprint(pkRaw);
    if (entry.fingerprint !== expectedFp) {
      throw new ManifestVerificationError(`Fingerprint mismatch for ${entry.kid}`);
    }
  }
  return m as KeyManifest;
}

export function selectActiveKey(
  manifest: KeyManifest,
  options?: { now?: Date; checkTime?: boolean },
): { kid: string; publicKey: Buffer } {
  const checkTime = options?.checkTime ?? true;
  const nowMs = (options?.now ?? new Date()).getTime();
  for (const entry of manifest.keys) {
    if (entry.status !== "active") continue;
    if (checkTime) {
      if (entry.not_before && nowMs < Date.parse(entry.not_before)) continue;
      if (entry.not_after && nowMs > Date.parse(entry.not_after)) continue;
    }
    return { kid: entry.kid, publicKey: b64uDecode(entry.public_key) };
  }
  throw new ManifestVerificationError("No active valid key found in manifest");
}

export function supportedE2eeModels(manifest: KeyManifest): Set<string> {
  const out = new Set<string>();
  for (const entry of manifest.supported_models ?? []) {
    if (typeof entry === "string" && entry.trim()) {
      out.add(entry.trim().replace(/^zro\//, ""));
    }
  }
  return out;
}

export async function fetchAndVerifyManifest(
  baseUrl: string,
  pinnedRootPublicKey: string | Uint8Array,
  fetcher: FetchFn = globalThis.fetch,
): Promise<KeyManifest> {
  const url = `${baseUrl.replace(/\/+$/, "")}/.well-known/zro-encryption-keys.json`;
  const resp = await fetcher(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new ManifestVerificationError(`Failed to fetch key manifest: HTTP ${resp.status}`);
  }
  const manifest = await resp.json();
  return verifyManifest(manifest, pinnedRootPublicKey);
}

export function responseFrameNonce(respIv: Uint8Array, seq: number | bigint): Buffer {
  return xorNonce(respIv, BigInt(seq));
}

export function responseFrameAad(kid: string, seq: number | bigint, isEof = false): Buffer {
  const kidBuf = Buffer.from(kid, "utf8");
  const seqBuf = u64Be(BigInt(seq));
  if (isEof) {
    return Buffer.concat([Buffer.from("resp\0", "ascii"), kidBuf, Buffer.from("\0eof\0", "ascii"), seqBuf]);
  }
  return Buffer.concat([Buffer.from("resp\0", "ascii"), kidBuf, Buffer.from("\0", "ascii"), seqBuf]);
}

export function encryptResponseFrame(
  respKey: Uint8Array,
  respIv: Uint8Array,
  kid: string,
  seq: number | bigint,
  plaintext: Uint8Array,
  isEof = false,
): string {
  const nonce = responseFrameNonce(respIv, seq);
  const aad = responseFrameAad(kid, seq, isEof);
  const ct = aesGcmEncrypt(AEAD_AES_256_GCM, respKey, nonce, aad, plaintext);
  const seqStr = BigInt(seq).toString(10);
  return isEof
    ? `${PROTOCOL_PREFIX}${seqStr}:eof:${b64uEncode(ct)};`
    : `${PROTOCOL_PREFIX}${seqStr}:${b64uEncode(ct)};`;
}

export function parseWireFrame(rawFrameNoSemi: string): {
  seq: bigint;
  isEof: boolean;
  ct: Buffer;
} {
  if (!rawFrameNoSemi.startsWith(PROTOCOL_PREFIX)) {
    throw new DecryptionError("Frame missing zro-hpke:v2: prefix");
  }
  const parts = rawFrameNoSemi.slice(PROTOCOL_PREFIX.length).split(":");
  let seqStr: string;
  let ctB64: string;
  let isEof: boolean;
  if (parts.length === 2) {
    [seqStr, ctB64] = parts;
    isEof = false;
  } else if (parts.length === 3 && parts[1] === "eof") {
    seqStr = parts[0];
    ctB64 = parts[2];
    isEof = true;
  } else {
    throw new DecryptionError("Malformed response frame structure");
  }
  if (!CANONICAL_UINT_RE.test(seqStr)) {
    throw new DecryptionError(`Invalid frame sequence number: ${seqStr}`);
  }
  const seq = BigInt(seqStr);
  if (seq > 0xffffffffffffffffn) {
    throw new DecryptionError("Frame sequence number exceeds u64");
  }
  const ct = b64uDecode(ctB64);
  if (ct.length < TAG_LEN) {
    throw new DecryptionError("Frame ciphertext shorter than AES-GCM tag");
  }
  return { seq, isEof, ct };
}

export function decryptResponseFrame(
  respKey: Uint8Array,
  respIv: Uint8Array,
  kid: string,
  rawFrameNoSemi: string,
): { seq: bigint; isEof: boolean; plaintext: Buffer } {
  const { seq, isEof, ct } = parseWireFrame(rawFrameNoSemi);
  const nonce = responseFrameNonce(respIv, seq);
  const aad = responseFrameAad(kid, seq, isEof);
  const plaintext = aesGcmDecrypt(AEAD_AES_256_GCM, respKey, nonce, aad, ct);
  return { seq, isEof, plaintext };
}

export class StreamDecryptor {
  readonly endpoint: ZroEndpoint;
  readonly kid: string;
  private readonly respKey: Buffer;
  private readonly respIv: Buffer;
  private buf = "";
  private expectedSeq = 0n;
  private dataFrames = 0;
  eofReceived = false;
  finishReason: string | null = null;

  constructor(params: { endpoint: ZroEndpoint; kid: string; respKey: Buffer; respIv: Buffer }) {
    this.endpoint = params.endpoint;
    this.kid = params.kid;
    this.respKey = params.respKey;
    this.respIv = params.respIv;
  }

  feedText(chunk: string): unknown[] {
    if (!chunk) return [];
    this.buf += chunk;
    const emitted: unknown[] = [];
    let idx = this.buf.indexOf(";");
    while (idx !== -1) {
      const rawFrame = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (!rawFrame) {
        throw new DecryptionError("Empty frame before semicolon");
      }
      if (this.eofReceived) {
        throw new DecryptionError("Unexpected frame received after eof frame");
      }
      const { seq, isEof, plaintext } = decryptResponseFrame(
        this.respKey,
        this.respIv,
        this.kid,
        rawFrame,
      );
      if (seq !== this.expectedSeq) {
        throw new DecryptionError(`Out-of-order frame sequence: expected ${this.expectedSeq}, got ${seq}`);
      }
      this.expectedSeq += 1n;

      let payload: unknown;
      try {
        payload = JSON.parse(plaintext.toString("utf8"));
      } catch {
        throw new DecryptionError("Decrypted frame is not valid UTF-8 JSON");
      }

      if (isEof) {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new DecryptionError("eof frame payload must be a JSON object");
        }
        const obj = payload as Record<string, unknown>;
        if (typeof obj.frames !== "number" || !Number.isInteger(obj.frames) || obj.frames !== this.dataFrames) {
          throw new StreamTruncationError(
            `eof frame count mismatch: expected ${this.dataFrames}, got ${String(obj.frames)}`,
          );
        }
        this.finishReason = typeof obj.finish_reason === "string" ? obj.finish_reason : null;
        this.eofReceived = true;
      } else {
        this.dataFrames += 1;
        if (Array.isArray(payload)) {
          emitted.push(...payload);
        } else {
          emitted.push(payload);
        }
      }
      idx = this.buf.indexOf(";");
    }
    return emitted;
  }

  finish(): { finishReason: string | null; framesCount: number } {
    if (this.buf.length > 0) {
      throw new StreamTruncationError(`Trailing incomplete encrypted frame (${this.buf.length} chars)`);
    }
    if (!this.eofReceived) {
      throw new StreamTruncationError("Stream ended without authenticated eof frame");
    }
    return { finishReason: this.finishReason, framesCount: this.dataFrames };
  }
}

function extractNonStreamingText(outerResponse: Record<string, unknown>, endpoint: ZroEndpoint): string {
  const choices = outerResponse.choices as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(choices) && choices.length > 0) {
    const msg = choices[0]?.message as Record<string, unknown> | undefined;
    if (msg && typeof msg.content === "string") return msg.content;
  }

  const content = outerResponse.content as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(content) && content.length > 0) {
    const parts = content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string);
    if (parts.length > 0) return parts.join("");
  }

  const output = outerResponse.output as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(output) && output.length > 0) {
    const parts: string[] = [];
    for (const item of output) {
      const blocks = item?.content as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(blocks)) continue;
      for (const b of blocks) {
        if (b && typeof b.text === "string") parts.push(b.text);
      }
    }
    if (parts.length > 0) return parts.join("");
  }

  throw new DecryptionError(`Could not locate encrypted response text slot for ${endpoint}`);
}

export function* iterSseEvents(rawText: string): Generator<{ event: string | null; data: string }> {
  let eventName: string | null = null;
  let dataLines: string[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    if (rawLine === "") {
      if (dataLines.length > 0) {
        yield { event: eventName, data: dataLines.join("\n") };
      }
      eventName = null;
      dataLines = [];
      continue;
    }
    if (rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? "" : rawLine.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length > 0) {
    yield { event: eventName, data: dataLines.join("\n") };
  }
}

export function mergeUsage(
  base: Record<string, unknown> | null,
  update: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!update) return base;
  const merged: Record<string, unknown> = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(update)) {
    if (v !== undefined && v !== null) merged[k] = v;
  }
  return merged;
}

export class E2EESession {
  readonly endpoint: ZroEndpoint;
  readonly kid: string;
  readonly enc: Buffer;
  readonly respKey: Buffer;
  readonly respIv: Buffer;

  constructor(params: {
    endpoint: ZroEndpoint;
    kid: string;
    enc: Buffer;
    respKey: Buffer;
    respIv: Buffer;
  }) {
    this.endpoint = params.endpoint;
    this.kid = params.kid;
    this.enc = params.enc;
    this.respKey = params.respKey;
    this.respIv = params.respIv;
  }

  createStreamDecryptor(): StreamDecryptor {
    return new StreamDecryptor({
      endpoint: this.endpoint,
      kid: this.kid,
      respKey: this.respKey,
      respIv: this.respIv,
    });
  }

  decryptResponse(outerResponse: Record<string, unknown>): Record<string, unknown> {
    const text = extractNonStreamingText(outerResponse, this.endpoint);
    if (!text.endsWith(";")) {
      throw new DecryptionError("Non-streaming response frame missing trailing ';'");
    }
    const rawFrame = text.slice(0, -1);
    if (rawFrame.includes(";")) {
      throw new DecryptionError("Unexpected multiple frames in non-streaming response");
    }
    const { seq, isEof, plaintext } = decryptResponseFrame(
      this.respKey,
      this.respIv,
      this.kid,
      rawFrame,
    );
    if (seq !== 0n || isEof) {
      throw new DecryptionError(`Expected non-streaming seq=0 data frame, got seq=${seq} eof=${isEof}`);
    }
    let decrypted: unknown;
    try {
      decrypted = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new DecryptionError("Decrypted response is not valid UTF-8 JSON");
    }

    if (this.endpoint === "chat_completions") {
      if (!Array.isArray(decrypted)) {
        throw new DecryptionError("chat_completions decrypted payload must be a choices array");
      }
      return { ...outerResponse, choices: decrypted };
    }
    if (!decrypted || typeof decrypted !== "object" || Array.isArray(decrypted)) {
      throw new DecryptionError(`${this.endpoint} decrypted payload must be a JSON object`);
    }
    const out: Record<string, unknown> = { ...(decrypted as Record<string, unknown>) };
    if (outerResponse.model !== undefined && outerResponse.model !== null) {
      out.model = outerResponse.model;
    }
    if (out.usage == null && outerResponse.usage !== undefined && outerResponse.usage !== null) {
      out.usage = outerResponse.usage;
    }
    return out;
  }

  decryptSseStream(sseText: string): DecryptedStreamResult {
    const dec = this.createStreamDecryptor();
    const result: DecryptedStreamResult = {
      endpoint: this.endpoint,
      items: [],
      finishReason: null,
      framesCount: 0,
      model: null,
      usage: null,
    };

    for (const { event, data: dataStr } of iterSseEvents(sseText)) {
      if (dataStr.trim() === "[DONE]") continue;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        throw new DecryptionError("Invalid JSON in SSE event");
      }
      if (!data || typeof data !== "object") continue;

      if (this.endpoint === "chat_completions") {
        if (typeof data.model === "string") result.model = data.model;
        if (data.usage && typeof data.usage === "object") {
          result.usage = data.usage as Record<string, unknown>;
        }
        const choices = data.choices as Array<Record<string, unknown>> | undefined;
        const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
        if (delta && typeof delta.content === "string") {
          result.items.push(...dec.feedText(delta.content));
        }
      } else if (this.endpoint === "messages") {
        const evType = event ?? (typeof data.type === "string" ? data.type : null);
        if (evType === "message_start" && data.message && typeof data.message === "object") {
          const msg = data.message as Record<string, unknown>;
          if (typeof msg.model === "string") result.model = msg.model;
          if (msg.usage && typeof msg.usage === "object") {
            result.usage = mergeUsage(result.usage, msg.usage as Record<string, unknown>);
          }
        } else if (evType === "message_delta") {
          if (data.usage && typeof data.usage === "object") {
            result.usage = mergeUsage(result.usage, data.usage as Record<string, unknown>);
          }
        } else if (evType === "content_block_delta") {
          const delta = data.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            result.items.push(...dec.feedText(delta.text));
          }
        } else if (Array.isArray(data.choices) && data.choices.length > 0) {
          if (typeof data.model === "string") result.model = data.model;
          if (data.usage && typeof data.usage === "object") {
            result.usage = data.usage as Record<string, unknown>;
          }
          const delta = (data.choices[0] as Record<string, unknown>)?.delta as
            | Record<string, unknown>
            | undefined;
          if (delta && typeof delta.content === "string") {
            result.items.push(...dec.feedText(delta.content));
          }
        }
      } else if (this.endpoint === "responses") {
        const evType = event ?? (typeof data.type === "string" ? data.type : null);
        if (evType === "response.output_text.delta" && typeof data.delta === "string") {
          result.items.push(...dec.feedText(data.delta));
        } else if (
          evType === "response.created" ||
          evType === "response.completed" ||
          evType === "response.incomplete"
        ) {
          const respObj = data.response as Record<string, unknown> | undefined;
          if (respObj && typeof respObj === "object") {
            if (typeof respObj.model === "string") result.model = respObj.model;
            if (respObj.usage && typeof respObj.usage === "object") {
              result.usage = respObj.usage as Record<string, unknown>;
            }
          }
        } else if (Array.isArray(data.choices) && data.choices.length > 0) {
          if (typeof data.model === "string") result.model = data.model;
          if (data.usage && typeof data.usage === "object") {
            result.usage = data.usage as Record<string, unknown>;
          }
          const delta = (data.choices[0] as Record<string, unknown>)?.delta as
            | Record<string, unknown>
            | undefined;
          if (delta && typeof delta.content === "string") {
            result.items.push(...dec.feedText(delta.content));
          }
        }
      }
    }

    const done = dec.finish();
    result.finishReason = done.finishReason;
    result.framesCount = done.framesCount;
    return result;
  }
}

export function encryptRequest(
  endpoint: ZroEndpoint,
  innerRequest: Record<string, unknown>,
  options: {
    kid: string;
    publicKey: Uint8Array | string;
    outerReasoningEffort?: string;
    outerMaxTokens?: number;
  },
): { outerRequest: Record<string, unknown>; session: E2EESession } {
  const model = innerRequest.model;
  if (typeof model !== "string" || !model) {
    throw new E2EEError("innerRequest must contain a non-empty string 'model'");
  }
  const stream = Boolean(innerRequest.stream);
  const pkR =
    typeof options.publicKey === "string"
      ? b64uDecode(options.publicKey)
      : Buffer.from(options.publicKey);
  if (pkR.length !== PUBLIC_KEY_LEN) {
    throw new E2EEError(`Server X-Wing public key must be ${PUBLIC_KEY_LEN} bytes`);
  }

  const innerPayload: Record<string, unknown> = { ...innerRequest };
  if (endpoint === "responses" || endpoint === "messages") {
    innerPayload._zro_api = endpoint;
  } else if (innerPayload._zro_api === undefined) {
    innerPayload._zro_api = "chat_completions";
  }

  const pt = Buffer.from(JSON.stringify(innerPayload), "utf8");
  const info = Buffer.from(`${REQ_INFO_PREFIX}${options.kid}`, "utf8");
  const { enc, ctx } = setupBaseS(pkR, info, { aeadId: AEAD_AES_256_GCM });
  const ct = ctx.seal(REQ_AAD, pt);
  const envelope = `${PROTOCOL_PREFIX}${options.kid}:${b64uEncode(enc)}:${b64uEncode(ct)}`;

  const respKey = ctx.exportSecret(RESP_KEY_EXPORT_LABEL, 32);
  const respIv = ctx.exportSecret(RESP_IV_EXPORT_LABEL, 12);

  let outerRequest: Record<string, unknown>;
  if (endpoint === "chat_completions") {
    outerRequest = {
      model,
      stream,
      messages: [{ role: "user", content: envelope }],
    };
  } else if (endpoint === "responses") {
    outerRequest = {
      model,
      stream,
      input: envelope,
    };
  } else {
    outerRequest = {
      model,
      max_tokens: options.outerMaxTokens ?? 1,
      stream,
      messages: [{ role: "user", content: envelope }],
    };
  }
  if (options.outerReasoningEffort !== undefined) {
    outerRequest.reasoning_effort = options.outerReasoningEffort;
  }

  const session = new E2EESession({
    endpoint,
    kid: options.kid,
    enc,
    respKey,
    respIv,
  });
  return { outerRequest, session };
}
