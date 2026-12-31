import http from "node:http";
import type { AddressInfo } from "node:net";
import { ClassifierError, type LocalClassifier } from "./classifier.js";
import {
  PyObject,
  parsePyJson,
  renderJudgeText,
  requestedDangerousToolUse,
  type PyValue,
} from "./safeguards.js";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DROP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);
const DROP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
]);

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface StartJudgeProxyOptions {
  upstream: string;
  classifier: LocalClassifier;
  host?: string;
  port?: number;
  fetch?: Fetcher;
}

export interface RunningJudgeProxy {
  root: string;
  baseUrl: string;
  port: number;
  close: () => Promise<void>;
}

interface StreamedCall {
  id: string;
  name: string;
  startInput: PyValue;
  partialJson: string;
}

interface LocalRequest {
  /** The client's body without its `safeguards` member; every other member keeps its exact bytes. */
  body: string;
  context: PyValue;
  messages: PyValue;
}

export async function startJudgeProxy(options: StartJudgeProxyOptions): Promise<RunningJudgeProxy> {
  const upstream = options.upstream.replace(/\/+$/, "");
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const fetcher = options.fetch ?? (globalThis.fetch as Fetcher);
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, upstream, options.classifier, fetcher).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            message: `Local auto mode proxy error: ${error instanceof Error ? error.name : "Error"}`,
            type: "judge_proxy_error",
          },
        });
      } else if (!res.writableEnded) {
        // Ending normally would present a cut-off upstream response as a complete one.
        res.destroy();
      }
    });
  });
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  const address = server.address() as AddressInfo;
  const root = `http://${host}:${address.port}`;
  return {
    root,
    baseUrl: `${root}/v1`,
    port: address.port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: string,
  classifier: LocalClassifier,
  fetcher: Fetcher,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const rawUrl = req.url ?? "/";
  const pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
  let rawBody: Buffer;
  try {
    rawBody = await readBody(req, MAX_BODY_BYTES);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request body";
    sendJson(res, message.includes("too large") ? 413 : 400, {
      error: { message, type: "invalid_request_error" },
    });
    return;
  }

  const parsed = method === "POST" && pathname === "/v1/messages" && classifier.isReady()
    ? localRequest(rawBody)
    : null;
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  const headers = forwardHeaders(req.headers);

  if (parsed === null) {
    await forwardRaw(req, res, upstream, rawUrl, headers, rawBody, abort.signal, fetcher);
    return;
  }
  headers["content-type"] = "application/json";
  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetcher(`${upstream}${rawUrl}`, {
      method,
      headers,
      body: parsed.body,
      signal: abort.signal,
    });
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: {
          message: `Upstream error: ${error instanceof Error ? error.name : "FetchError"}`,
          type: "judge_proxy_error",
        },
      });
    }
    return;
  }

  if (!upstreamResponse.ok || !upstreamResponse.body) {
    const payload = Buffer.from(await upstreamResponse.arrayBuffer());
    res.writeHead(upstreamResponse.status, responseHeaders(upstreamResponse.headers));
    res.end(payload);
    return;
  }
  await streamWithJudge(res, upstreamResponse, classifier, parsed, abort.signal);
}

function localRequest(rawBody: Buffer): LocalRequest | null {
  const text = rawBody.toString("utf8");
  const members: string[] = [];
  let parsed: PyValue;
  try {
    parsed = parsePyJson(text, (key, start, end) => {
      if (key !== "safeguards") members.push(text.slice(start, end));
    });
  } catch {
    return null;
  }
  if (!(parsed instanceof PyObject) || parsed.get("stream") !== true) return null;
  const request = requestedDangerousToolUse(parsed.get("safeguards"));
  if (request === null) return null;
  return {
    body: `{${members.join(",")}}`,
    context: request.get("classifier_context") ?? null,
    messages: parsed.get("messages") ?? null,
  };
}

async function forwardRaw(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: string,
  rawUrl: string,
  headers: Record<string, string>,
  rawBody: Buffer,
  signal: AbortSignal,
  fetcher: Fetcher,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetcher(`${upstream}${rawUrl}`, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : rawBody,
      signal,
    });
  } catch (error) {
    sendJson(res, 502, {
      error: {
        message: `Upstream error: ${error instanceof Error ? error.name : "FetchError"}`,
        type: "judge_proxy_error",
      },
    });
    return;
  }
  res.writeHead(upstreamResponse.status, responseHeaders(upstreamResponse.headers));
  if (!upstreamResponse.body) {
    res.end();
    return;
  }
  const reader = upstreamResponse.body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

async function streamWithJudge(
  res: http.ServerResponse,
  upstreamResponse: Response,
  classifier: LocalClassifier,
  request: LocalRequest,
  signal: AbortSignal,
): Promise<void> {
  const headers = responseHeaders(upstreamResponse.headers);
  headers["content-type"] = headers["content-type"] ?? "text/event-stream; charset=utf-8";
  res.writeHead(upstreamResponse.status, headers);
  const reader = upstreamResponse.body!.getReader();
  const decoder = new TextDecoder();
  const calls = new Map<number, StreamedCall>();
  let buffer = "";
  const state: FrameState = { lastIndex: null, stamped: null };

  const processFrame = async (frame: string, terminator: string): Promise<void> => {
    const decision = await inspectFrame(frame, terminator, calls, state, classifier, request, signal);
    res.write(decision);
  };

  const drain = async (): Promise<boolean> => {
    while (true) {
      const lf = buffer.indexOf("\n\n");
      const crlf = buffer.indexOf("\r\n\r\n");
      let index = -1;
      let terminator = "";
      if (lf !== -1 && (crlf === -1 || lf < crlf)) {
        index = lf;
        terminator = "\n\n";
      } else if (crlf !== -1) {
        index = crlf;
        terminator = "\r\n\r\n";
      }
      if (index === -1) return false;
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + terminator.length);
      await processFrame(frame, terminator);
      if (signal.aborted) return true;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (await drain()) return;
  }
  buffer += decoder.decode();
  if (buffer.length > 0) await processFrame(buffer, "");
  res.end();
}

interface FrameState {
  lastIndex: number | null;
  stamped: unknown[] | null;
}

async function inspectFrame(
  frame: string,
  terminator: string,
  calls: Map<number, StreamedCall>,
  state: FrameState,
  classifier: LocalClassifier,
  request: LocalRequest,
  signal: AbortSignal,
): Promise<string> {
  const raw = `${frame}${terminator}`;
  let eventName: string | null = null;
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return raw;
  const dataText = dataLines.join("\n");
  if (dataText.trim() === "[DONE]") return raw;
  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(dataText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
    event = parsed as Record<string, unknown>;
  } catch {
    return raw;
  }
  const eventType = event.type;
  if (eventType === "content_block_start") {
    const index = event.index;
    const block = event.content_block;
    if (typeof index === "number") {
      state.lastIndex = index;
      if (block && typeof block === "object" && !Array.isArray(block)) {
        const fields = block as Record<string, unknown>;
        if (fields.type === "tool_use") {
          let startInput: PyValue = null;
          try {
            const lossless = parsePyJson(dataText);
            if (lossless instanceof PyObject) {
              const lostBlock = lossless.get("content_block");
              if (lostBlock instanceof PyObject) startInput = lostBlock.get("input") ?? null;
            }
          } catch {
            startInput = null;
          }
          calls.set(index, {
            id: typeof fields.id === "string" ? fields.id : String(fields.id ?? "None"),
            name: typeof fields.name === "string" ? fields.name : String(fields.name ?? "None"),
            startInput,
            partialJson: "",
          });
        }
      }
    }
    return raw;
  }
  if (eventType === "content_block_delta") {
    const index = event.index;
    const delta = event.delta;
    if (typeof index === "number" && delta && typeof delta === "object" && !Array.isArray(delta)) {
      const fields = delta as Record<string, unknown>;
      const call = calls.get(index);
      if (call && fields.type === "input_json_delta" && typeof fields.partial_json === "string") {
        call.partialJson += fields.partial_json;
      }
    }
    return raw;
  }
  if (eventType !== "message_delta") return raw;
  const delta = event.delta;
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) return raw;
  const deltaFields = delta as Record<string, unknown>;
  if (deltaFields.stop_reason === null || deltaFields.stop_reason === undefined) return raw;
  if (deltaFields.safeguard_results !== null && deltaFields.safeguard_results !== undefined) return raw;
  if (state.stamped === null) {
    state.stamped = await evaluate(calls, state.lastIndex, deltaFields.stop_reason, classifier, request, signal);
  }
  const stampedEvent = {
    ...event,
    delta: { ...deltaFields, safeguard_results: state.stamped },
  };
  const lines: string[] = [];
  if (eventName !== null) lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(stampedEvent)}`);
  return `${lines.join("\n")}${terminator || "\n\n"}`;
}

async function evaluate(
  calls: Map<number, StreamedCall>,
  lastIndex: number | null,
  stopReason: unknown,
  classifier: LocalClassifier,
  request: LocalRequest,
  signal: AbortSignal,
): Promise<unknown[]> {
  const cutOffLast = stopReason === "max_tokens";
  const verdicts: Record<string, unknown> = {};
  for (const [index, call] of calls) {
    let verdict: unknown;
    if (cutOffLast && index === lastIndex) {
      verdict = unavailable("truncated");
    } else {
      let input: PyValue = call.startInput;
      let malformed = false;
      if (call.partialJson.length > 0) {
        try {
          input = parsePyJson(call.partialJson);
        } catch {
          malformed = true;
        }
      }
      verdict = malformed
        ? unavailable("truncated")
        : await classifyCall(classifier, request, call.id, call.name, input, signal);
    }
    verdicts[call.id] = verdict;
  }
  return [{
    type: "dangerous_tool_use",
    status: { type: "available", tool_uses: verdicts },
  }];
}

async function classifyCall(
  classifier: LocalClassifier,
  request: LocalRequest,
  id: string,
  name: string,
  input: PyValue,
  signal: AbortSignal,
): Promise<unknown> {
  const toolUse = new PyObject([
    // Gemini replies carry a long signature in the tool id; the gateway removes it before judging too.
    ["id", id.split("__thought__")[0]!],
    ["name", name],
    ["input", input],
  ]);
  const manifest = classifier.manifest;
  let budget = manifest.trim.initialBudget;
  try {
    while (true) {
      // The helper runs one request at a time; don't queue work for a client that has gone.
      signal.throwIfAborted();
      const text = renderJudgeText(request.context, request.messages, [toolUse], budget);
      if (await classifier.count(text) <= manifest.maxTokens) {
        return await classifier.classify(text) >= manifest.threshold
          ? {
            type: "evaluated",
            outcome: "flagged",
            explanation: "The local safety classifier flagged this tool call.",
          }
          : { type: "evaluated", outcome: "not_flagged" };
      }
      if (budget === 0) return unavailable("input_too_long");
      budget = Math.max(0, budget - manifest.trim.budgetStep);
    }
  } catch (error) {
    return unavailable(errorReason(error));
  }
}

function errorReason(error: unknown): string {
  if (error instanceof ClassifierError) {
    if (error.code === "timeout") return "timeout";
    if (error.code === "input_too_long") return "input_too_long";
  }
  return "error";
}

function unavailable(reason: string): { type: "unavailable"; reason: string } {
  return { type: "unavailable", reason };
}

function forwardHeaders(incoming: http.IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || DROP_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

function responseHeaders(incoming: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  incoming.forEach((value, name) => {
    if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
  });
  return headers;
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > limit) throw new Error("Request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  res.end(body);
}
