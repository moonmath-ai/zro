import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  E2EESession,
  encryptRequest,
  fetchAndVerifyManifest,
  mergeUsage,
  selectActiveKey,
  supportedE2eeModels,
  type FetchFn,
  type KeyManifest,
  type ZroEndpoint,
} from "./e2ee.js";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MANIFEST_TTL_MS = 300_000;
const STALE_RETRY_MS = 30_000;

const POST_ENDPOINTS: Record<string, ZroEndpoint> = {
  "/v1/chat/completions": "chat_completions",
  "/v1/messages": "messages",
  "/v1/responses": "responses",
};

export interface StartE2eeProxyOptions {
  upstream: string;
  rootPubkey: string;
  host?: string;
  port?: number;
  fetch?: FetchFn;
  manifestTtlMs?: number;
}

export interface RunningE2eeProxy {
  root: string;
  baseUrl: string;
  port: number;
  kid: string;
  supportedModels: ReadonlySet<string>;
  close: () => Promise<void>;
}

class ManifestCache {
  private readonly upstream: string;
  private readonly rootPubkey: string;
  private readonly fetcher: FetchFn;
  private readonly ttlMs: number;
  private cached: {
    kid: string;
    publicKey: Buffer;
    manifest: KeyManifest;
    supportedModels: Set<string>;
    expiresAt: number;
  } | null = null;
  private inflight: Promise<{
    kid: string;
    publicKey: Buffer;
    manifest: KeyManifest;
    supportedModels: Set<string>;
  }> | null = null;

  constructor(upstream: string, rootPubkey: string, fetcher: FetchFn, ttlMs: number) {
    this.upstream = upstream.replace(/\/+$/, "");
    this.rootPubkey = rootPubkey;
    this.fetcher = fetcher;
    this.ttlMs = ttlMs;
  }

  invalidate(): void {
    this.cached = null;
  }

  async getActive() {
    if (this.cached && Date.now() < this.cached.expiresAt) {
      return this.cached;
    }
    if (!this.inflight) {
      this.inflight = (async () => {
        let manifest: KeyManifest;
        try {
          manifest = await fetchAndVerifyManifest(this.upstream, this.rootPubkey, this.fetcher);
        } catch (error) {
          // A failed refresh keeps the last verified key while it is still in its validity window,
          // so a gateway blip doesn't fail live requests. invalidate() clears it for a hard refetch.
          const stale = this.cached;
          if (!stale) throw error;
          try {
            selectActiveKey(stale.manifest);
          } catch {
            throw error;
          }
          stale.expiresAt = Date.now() + STALE_RETRY_MS;
          return stale;
        }
        const { kid, publicKey } = selectActiveKey(manifest);
        const supportedModels = supportedE2eeModels(manifest);
        const entry = {
          kid,
          publicKey,
          manifest,
          supportedModels,
          expiresAt: Date.now() + this.ttlMs,
        };
        this.cached = entry;
        return entry;
      })().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }
}

export async function startE2eeProxy(options: StartE2eeProxyOptions): Promise<RunningE2eeProxy> {
  const upstream = options.upstream.replace(/\/+$/, "");
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const fetcher = options.fetch ?? globalThis.fetch;
  const cache = new ManifestCache(
    upstream,
    options.rootPubkey,
    fetcher,
    options.manifestTtlMs ?? MANIFEST_TTL_MS,
  );

  // Verify manifest eagerly so an invalid root key or unreachable manifest fails before launch.
  const initial = await cache.getActive();

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, upstream, cache, fetcher).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: { message: "Local E2EE proxy error", type: "e2ee_error" } });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address() as AddressInfo;
  const root = `http://${host}:${addr.port}`;

  return {
    root,
    baseUrl: `${root}/v1`,
    port: addr.port,
    kid: initial.kid,
    supportedModels: initial.supportedModels,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: string,
  cache: ManifestCache,
  fetcher: FetchFn,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const rawUrl = req.url ?? "/";
  const pathOnly = new URL(rawUrl, "http://127.0.0.1").pathname;

  if (method === "GET" && (pathOnly === "/health" || pathOnly === "/v1/models")) {
    await handleGetPassthrough(req, res, upstream, rawUrl, fetcher);
    return;
  }

  const endpoint = method === "POST" ? POST_ENDPOINTS[pathOnly] : undefined;
  if (!endpoint) {
    sendJson(res, 404, {
      error: { message: "Not found", type: "invalid_request_error", code: "not_found" },
    });
    return;
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBody(req, MAX_BODY_BYTES);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Invalid request body";
    const status = msg.includes("too large") ? 413 : 400;
    sendJson(res, status, { error: { message: msg, type: "invalid_request_error" } });
    return;
  }

  let innerRequest: unknown;
  try {
    innerRequest = JSON.parse(rawBody.toString("utf8"));
  } catch {
    sendJson(res, 400, {
      error: { message: "Request body must be valid JSON", type: "invalid_request_error" },
    });
    return;
  }
  if (!innerRequest || typeof innerRequest !== "object" || Array.isArray(innerRequest)) {
    sendJson(res, 400, {
      error: { message: "Request body must be a JSON object", type: "invalid_request_error" },
    });
    return;
  }

  const innerObj = innerRequest as Record<string, unknown>;
  if (typeof innerObj.model !== "string" || !innerObj.model) {
    sendJson(res, 400, {
      error: { message: "Request body must contain a non-empty string 'model'", type: "invalid_request_error" },
    });
    return;
  }
  const stream = Boolean(innerObj.stream);

  let activeKey: Awaited<ReturnType<ManifestCache["getActive"]>>;
  let outerRequest: Record<string, unknown>;
  let session: E2EESession;
  try {
    activeKey = await cache.getActive();
    const sealed = encryptRequest(endpoint, innerObj, {
      kid: activeKey.kid,
      publicKey: activeKey.publicKey,
    });
    outerRequest = sealed.outerRequest;
    session = sealed.session;
  } catch (error) {
    sendJson(res, 502, {
      error: {
        message: `E2EE encryption error: ${error instanceof Error ? error.name : "Error"}`,
        type: "e2ee_error",
      },
    });
    return;
  }

  const headers = forwardAuthHeaders(req.headers);
  headers["Content-Type"] = "application/json";
  headers.Accept = stream ? "text/event-stream" : "application/json";
  if (endpoint === "messages" && !headers["anthropic-version"]) {
    headers["anthropic-version"] = "2023-06-01";
  }

  // A client that disconnects (Esc in the agent, Ctrl-C) cancels the upstream generation too.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  let upstreamResp: Response;
  try {
    upstreamResp = await fetcher(`${upstream}${rawUrl}`, {
      method: "POST",
      headers,
      body: JSON.stringify(outerRequest),
      signal: abort.signal,
    });
  } catch (error) {
    sendJson(res, 502, {
      error: {
        message: `Upstream error: ${error instanceof Error ? error.name : "FetchError"}`,
        type: "e2ee_error",
      },
    });
    return;
  }

  if (!upstreamResp.ok) {
    const errBuf = Buffer.from(await upstreamResp.arrayBuffer());
    const ctype = upstreamResp.headers.get("content-type") ?? "application/json";
    if (extractErrorCode(errBuf) === "unknown_encryption_key_id") {
      cache.invalidate();
    }
    const retryAfter = upstreamResp.headers.get("retry-after");
    res.writeHead(upstreamResp.status, {
      "Content-Type": ctype,
      "Content-Length": String(errBuf.length),
      ...(retryAfter ? { "Retry-After": retryAfter } : {}),
    });
    res.end(errBuf);
    return;
  }

  if (!stream) {
    try {
      const respJson = (await upstreamResp.json()) as Record<string, unknown>;
      const decrypted = session.decryptResponse(respJson);
      sendJson(res, 200, decrypted);
    } catch (error) {
      sendJson(res, 502, {
        error: {
          message: `Response decryption failed: ${error instanceof Error ? error.name : "Error"}`,
          type: "e2ee_error",
        },
      });
    }
    return;
  }

  await handleStreamingResponse(res, upstreamResp, endpoint, String(innerObj.model), session);
}

async function handleGetPassthrough(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: string,
  rawUrl: string,
  fetcher: FetchFn,
): Promise<void> {
  const headers = forwardAuthHeaders(req.headers);
  headers.Accept = headerString(req.headers.accept) ?? "application/json";
  try {
    const upstreamResp = await fetcher(`${upstream}${rawUrl}`, { method: "GET", headers });
    const body = Buffer.from(await upstreamResp.arrayBuffer());
    const ctype = upstreamResp.headers.get("content-type") ?? "application/json";
    res.writeHead(upstreamResp.status, {
      "Content-Type": ctype,
      "Content-Length": String(body.length),
    });
    res.end(body);
  } catch (error) {
    sendJson(res, 502, {
      error: {
        message: `Upstream error: ${error instanceof Error ? error.name : "FetchError"}`,
        type: "proxy_error",
      },
    });
  }
}

async function handleStreamingResponse(
  res: http.ServerResponse,
  upstreamResp: Response,
  endpoint: ZroEndpoint,
  requestModel: string,
  session: E2EESession,
): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const dec = session.createStreamDecryptor();
  let outerId: string | null = null;
  let outerCreated: number | null = null;
  let outerModel = requestModel;
  let outerUsage: Record<string, unknown> | null = null;
  let deferredResponsesCompleted: Record<string, unknown> | null = null;

  const processEvent = (eventName: string | null, dataStr: string): void => {
    if (dataStr.trim() === "[DONE]") return;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return;

    if (endpoint === "chat_completions") {
      if (typeof data.id === "string") outerId = data.id;
      if (typeof data.created === "number") outerCreated = data.created;
      if (typeof data.model === "string") outerModel = data.model;
      if (data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)) {
        outerUsage = data.usage as Record<string, unknown>;
      }
      const choices = data.choices as Array<Record<string, unknown>> | undefined;
      const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
      if (delta && typeof delta.content === "string") {
        for (const choiceDelta of dec.feedText(delta.content)) {
          const chunkObj = {
            id: outerId ?? "chatcmpl-e2ee",
            object: "chat.completion.chunk",
            created: outerCreated ?? Math.floor(Date.now() / 1000),
            model: outerModel,
            choices: [choiceDelta],
          };
          res.write(`data: ${JSON.stringify(chunkObj)}\n\n`);
        }
      }
    } else if (endpoint === "messages") {
      const evType = eventName ?? (typeof data.type === "string" ? data.type : null);
      if (evType === "message_start" && data.message && typeof data.message === "object") {
        const msg = data.message as Record<string, unknown>;
        if (typeof msg.model === "string") outerModel = msg.model;
        if (msg.usage && typeof msg.usage === "object") {
          outerUsage = mergeUsage(outerUsage, msg.usage as Record<string, unknown>);
        }
      } else if (evType === "message_delta") {
        if (data.usage && typeof data.usage === "object") {
          outerUsage = mergeUsage(outerUsage, data.usage as Record<string, unknown>);
        }
      } else if (evType === "content_block_delta") {
        const delta = data.delta as Record<string, unknown> | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          for (const item of dec.feedText(delta.text)) {
            emitNamedSse(res, item);
          }
        }
      } else if (Array.isArray(data.choices) && data.choices.length > 0) {
        if (typeof data.model === "string") outerModel = data.model;
        if (data.usage && typeof data.usage === "object") {
          outerUsage = data.usage as Record<string, unknown>;
        }
        const delta = (data.choices[0] as Record<string, unknown>)?.delta as
          | Record<string, unknown>
          | undefined;
        if (delta && typeof delta.content === "string") {
          for (const item of dec.feedText(delta.content)) {
            emitNamedSse(res, item);
          }
        }
      }
    } else if (endpoint === "responses") {
      const evType = eventName ?? (typeof data.type === "string" ? data.type : null);
      if (evType === "response.output_text.delta" && typeof data.delta === "string") {
        for (const item of dec.feedText(data.delta)) {
          if (isResponsesCompleted(item)) {
            deferredResponsesCompleted = item;
          } else {
            emitNamedSse(res, item);
          }
        }
      } else if (
        evType === "response.created" ||
        evType === "response.completed" ||
        evType === "response.incomplete"
      ) {
        const respObj = data.response as Record<string, unknown> | undefined;
        if (respObj && typeof respObj === "object") {
          if (typeof respObj.model === "string") outerModel = respObj.model;
          if (respObj.usage && typeof respObj.usage === "object") {
            outerUsage = respObj.usage as Record<string, unknown>;
          }
        }
      } else if (Array.isArray(data.choices) && data.choices.length > 0) {
        if (typeof data.model === "string") outerModel = data.model;
        if (data.usage && typeof data.usage === "object") {
          outerUsage = data.usage as Record<string, unknown>;
        }
        const delta = (data.choices[0] as Record<string, unknown>)?.delta as
          | Record<string, unknown>
          | undefined;
        if (delta && typeof delta.content === "string") {
          for (const item of dec.feedText(delta.content)) {
            if (isResponsesCompleted(item)) {
              deferredResponsesCompleted = item;
            } else {
              emitNamedSse(res, item);
            }
          }
        }
      }
    }
  };

  try {
    const reader = upstreamResp.body?.getReader();
    if (!reader) throw new Error("Missing upstream stream body");

    const decoder = new TextDecoder();
    let buffer = "";
    let eventName: string | null = null;
    let dataLines: string[] = [];

    const flushLine = (line: string) => {
      if (line === "") {
        if (dataLines.length > 0) {
          processEvent(eventName, dataLines.join("\n"));
          dataLines = [];
        }
        eventName = null;
        return;
      }
      if (line.startsWith(":")) return;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") dataLines.push(value);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        flushLine(line);
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      flushLine(buffer.replace(/\r$/, ""));
    }
    flushLine("");

    dec.finish();

    if (endpoint === "chat_completions") {
      if (outerUsage !== null) {
        const usageChunk = {
          id: outerId ?? "chatcmpl-e2ee",
          object: "chat.completion.chunk",
          created: outerCreated ?? Math.floor(Date.now() / 1000),
          model: outerModel,
          choices: [],
          usage: outerUsage,
        };
        res.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
    } else if (endpoint === "responses") {
      const completed = deferredResponsesCompleted as Record<string, unknown> | null;
      if (completed) {
        const compData = { ...(completed.data as Record<string, unknown> | undefined) };
        if (compData.response && typeof compData.response === "object") {
          const respCopy = { ...(compData.response as Record<string, unknown>) };
          if (outerModel) respCopy.model = outerModel;
          if (outerUsage !== null && respCopy.usage == null) respCopy.usage = outerUsage;
          compData.response = respCopy;
        }
        emitNamedSse(res, { ...completed, data: compData });
      }
    }
    res.end();
  } catch (error) {
    const errName = error instanceof Error ? error.name : "Error";
    const payload =
      endpoint === "chat_completions"
        ? `data: ${JSON.stringify({
            error: {
              message: `E2EE stream verification failed: ${errName}`,
              type: "e2ee_error",
              code: "stream_verification_failed",
            },
          })}\n\n`
        : `event: error\ndata: ${JSON.stringify({
            type: "error",
            error: {
              type: "e2ee_error",
              message: `E2EE stream verification failed: ${errName}`,
            },
          })}\n\n`;
    if (!res.writableEnded) {
      res.write(payload);
      res.end();
    }
  }
}

function isResponsesCompleted(item: unknown): item is Record<string, unknown> {
  return Boolean(
    item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).event === "response.completed",
  );
}

function emitNamedSse(res: http.ServerResponse, item: unknown): void {
  if (!item || typeof item !== "object" || Array.isArray(item)) return;
  const obj = item as Record<string, unknown>;
  const dataJson = JSON.stringify(obj.data);
  if (typeof obj.event === "string" && obj.event) {
    res.write(`event: ${obj.event}\ndata: ${dataJson}\n\n`);
  } else {
    res.write(`data: ${dataJson}\n\n`);
  }
}

function forwardAuthHeaders(src: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["authorization", "x-api-key", "anthropic-version", "anthropic-beta"]) {
    const val = headerString(src[name]);
    if (val) out[name] = val;
  }
  return out;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

function extractErrorCode(buf: Buffer): string | null {
  try {
    const parsed = JSON.parse(buf.toString("utf8")) as { error?: { code?: unknown } };
    return typeof parsed?.error?.code === "string" ? parsed.error.code : null;
  } catch {
    return null;
  }
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}
