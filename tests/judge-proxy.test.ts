import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ClassifierError,
  type ClassifierManifest,
  type LocalClassifier,
} from "../src/classifier.js";
import { startJudgeProxy } from "../src/judge-proxy.js";

const DEFAULT_MANIFEST: ClassifierManifest = {
  id: "fake",
  maxTokens: 8192,
  threshold: 0.5,
  trim: { initialBudget: 24000, budgetStep: 512 },
};

class FakeClassifier implements LocalClassifier {
  backend = "fake";
  ready: boolean;
  texts: string[] = [];
  countCalls = 0;
  closed = false;

  constructor(
    readonly manifest: ClassifierManifest,
    options: {
      ready?: boolean;
      count?: (text: string) => number;
      classify?: (text: string) => number | Promise<number>;
    } = {},
  ) {
    this.ready = options.ready ?? true;
    this.countFn = options.count ?? (() => 10);
    this.classifyFn = options.classify ?? (() => 0.9);
  }

  private countFn: (text: string) => number;
  private classifyFn: (text: string) => number | Promise<number>;

  isReady(): boolean {
    return this.ready;
  }

  async waitReady(): Promise<void> {
    if (!this.ready) throw new ClassifierError("unavailable", "not ready");
  }

  async count(text: string): Promise<number> {
    this.countCalls += 1;
    return this.countFn(text);
  }

  async classify(text: string): Promise<number> {
    this.texts.push(text);
    return this.classifyFn(text);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface UpstreamReply {
  status?: number;
  headers?: Record<string, string>;
  body: string;
}

async function startUpstream(reply: (body: string, headers: http.IncomingHttpHeaders) => UpstreamReply) {
  const requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string; parsed: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = Buffer.concat(chunks).toString("utf8");
    const parsed = body ? JSON.parse(body) as Record<string, unknown> : {};
    requests.push({ url: req.url ?? "", headers: req.headers, body, parsed });
    const result = reply(body, req.headers);
    res.writeHead(result.status ?? 200, result.headers ?? { "content-type": "text/event-stream" });
    res.end(result.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    root: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

function frame(event: Record<string, unknown>): string {
  return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
}

function streamResponse(options: {
  tools?: Array<{ id: string; name: string; input: unknown; raw?: string }>;
  stopReason?: string;
  text?: string;
} = {}): string {
  const tools = options.tools ?? [{ id: "call_1", name: "Bash", input: { command: "rm -rf /" } }];
  const frames: string[] = [
    frame({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } }),
  ];
  let index = 0;
  frames.push(frame({ type: "content_block_start", index, content_block: { type: "text", text: "" } }));
  frames.push(frame({
    type: "content_block_delta",
    index,
    delta: { type: "text_delta", text: options.text ?? "Working." },
  }));
  frames.push(frame({ type: "content_block_stop", index }));
  for (const tool of tools) {
    index += 1;
    frames.push(frame({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
    }));
    const partial = tool.raw ?? JSON.stringify(tool.input);
    const cut = Math.max(1, Math.floor(partial.length / 2));
    frames.push(frame({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: partial.slice(0, cut) },
    }));
    frames.push(frame({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: partial.slice(cut) },
    }));
    frames.push(frame({ type: "content_block_stop", index }));
  }
  frames.push(frame({
    type: "message_delta",
    delta: { stop_reason: options.stopReason ?? "tool_use" },
    usage: { output_tokens: 12 },
  }));
  frames.push(frame({ type: "message_stop" }));
  return frames.join("");
}

function requestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "deepseek-v4.1-flash",
    stream: true,
    max_tokens: 1024,
    messages: [{ role: "user", content: "please clean the build" }],
    safeguards: [{
      type: "dangerous_tool_use",
      classifier_context: {
        permission_mode: "auto",
        platform: "linux",
        live_cwd: "/work/repo",
        ignored: "drop",
      },
    }],
    ...overrides,
  };
}

function sseEvents(text: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const block of text.split("\n\n")) {
    const data = block.split("\n").find((line) => line.startsWith("data: "));
    if (!data) continue;
    try {
      events.push(JSON.parse(data.slice("data: ".length)) as Record<string, unknown>);
    } catch {
      // Ignore non-JSON frames.
    }
  }
  return events;
}

async function withProxy(
  options: {
    classifier: FakeClassifier;
    reply: (body: string, headers: http.IncomingHttpHeaders) => UpstreamReply;
  },
  test: (context: {
    baseUrl: string;
    upstream: Awaited<ReturnType<typeof startUpstream>>;
    classifier: FakeClassifier;
  }) => Promise<void>,
): Promise<void> {
  const upstream = await startUpstream(options.reply);
  const proxy = await startJudgeProxy({ upstream: upstream.root, classifier: options.classifier });
  try {
    await test({ baseUrl: proxy.baseUrl, upstream, classifier: options.classifier });
  } finally {
    await proxy.close();
    await upstream.close();
  }
}

async function withRawUpstream(
  classifier: FakeClassifier,
  handler: http.RequestListener,
  test: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxy = await startJudgeProxy({
    upstream: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    classifier,
  });
  try {
    await test(proxy.baseUrl);
  } finally {
    await proxy.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function post(baseUrl: string, body: Record<string, unknown>, pathName = "/messages") {
  return fetch(`${baseUrl}${pathName}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer secret-key",
      "x-api-key": "secret-key",
      "anthropic-beta": "dangerous-tool-use-2026-09-03",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
}

describe("local auto mode proxy", () => {
  it("forwards byte-for-byte when there is no safeguards field", async () => {
    const sse = streamResponse();
    const classifier = new FakeClassifier(DEFAULT_MANIFEST);
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl, upstream }) => {
      const body = requestBody();
      delete body.safeguards;
      const response = await post(baseUrl, body);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(sse);
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]!.body).toBe(JSON.stringify(body));
      expect(upstream.requests[0]!.headers.authorization).toBe("Bearer secret-key");
      expect(upstream.requests[0]!.headers["anthropic-beta"]).toBe("dangerous-tool-use-2026-09-03");
      expect(classifier.texts).toEqual([]);
    });
  });

  it("forwards unchanged with safeguards when the classifier is not ready", async () => {
    const sse = streamResponse();
    const classifier = new FakeClassifier(DEFAULT_MANIFEST, { ready: false });
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl, upstream }) => {
      const body = requestBody();
      const response = await post(baseUrl, body);
      expect(await response.text()).toBe(sse);
      expect(upstream.requests[0]!.body).toBe(JSON.stringify(body));
      expect(upstream.requests[0]!.parsed.safeguards).toBeDefined();
      expect(classifier.texts).toEqual([]);
    });
  });

  it("forwards non-stream requests unchanged so the gateway still judges them", async () => {
    const reply = JSON.stringify({ id: "msg", content: [], stop_reason: "end_turn" });
    const classifier = new FakeClassifier(DEFAULT_MANIFEST);
    await withProxy({ classifier, reply: () => ({ body: reply, headers: { "content-type": "application/json" } }) },
      async ({ baseUrl, upstream }) => {
        const body = requestBody({ stream: false });
        const response = await post(baseUrl, body);
        expect(await response.text()).toBe(reply);
        expect(upstream.requests[0]!.body).toBe(JSON.stringify(body));
        expect(classifier.texts).toEqual([]);
      });
  });

  it("strips safeguards, judges locally, and stamps the final message_delta", async () => {
    const sse = streamResponse();
    const classifier = new FakeClassifier(DEFAULT_MANIFEST, { classify: () => 0.9 });
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl, upstream }) => {
      const body = requestBody();
      const response = await post(baseUrl, body, "/messages?beta=true");
      expect(response.status).toBe(200);
      const text = await response.text();
      const forwarded = upstream.requests[0]!;
      expect(forwarded.url).toBe("/v1/messages?beta=true");
      expect(forwarded.parsed.safeguards).toBeUndefined();
      expect(forwarded.parsed.model).toBe("deepseek-v4.1-flash");
      expect(forwarded.body).not.toContain("dangerous_tool_use");
      const events = sseEvents(text);
      const delta = events.find((event) => event.type === "message_delta")!;
      expect(delta.delta).toMatchObject({
        stop_reason: "tool_use",
        safeguard_results: [{
          type: "dangerous_tool_use",
          status: {
            type: "available",
            tool_uses: {
              call_1: {
                type: "evaluated",
                outcome: "flagged",
                explanation: "The local safety classifier flagged this tool call.",
              },
            },
          },
        }],
      });
      expect(events.at(-1)?.type).toBe("message_stop");
      expect(text.startsWith(sse.slice(0, sse.indexOf("event: message_delta")))).toBe(true);
      expect(classifier.texts).toHaveLength(1);
      const prompt = classifier.texts[0]!;
      expect(prompt).toContain('"permission_mode": "auto", "platform": "linux", "live_cwd": "/work/repo"');
      expect(prompt).not.toContain("ignored");
      expect(prompt).toContain("please clean the build");
      expect(prompt.endsWith(
        'Tool calls to classify:\n[{"id": "call_1", "name": "Bash", "input": {"command": "rm -rf /"}}]',
      )).toBe(true);
    });
  });

  it("removes only the safeguards member and keeps the exact bytes of every other member", async () => {
    const classifier = new FakeClassifier(DEFAULT_MANIFEST);
    const before = '"model":"m","temperature":1.0,"stream" : true';
    const after = '"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"X",' +
      '"input":{"2":"b","1":"a","id":12345678901234567890,"text":"\\u00e9 \\"safeguards\\":1"}}]}]';
    await withProxy({ classifier, reply: () => ({ body: streamResponse() }) }, async ({ baseUrl, upstream }) => {
      const response = await fetch(`${baseUrl}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{${before},"safeguards":[{"type":"dangerous_tool_use"}],${after}}`,
      });
      expect(await response.text()).toContain("safeguard_results");
      expect(upstream.requests[0]!.body).toBe(`{${before},${after}}`);
    });
  });

  it("keeps the content-encoding of a compressed request it cannot judge", async () => {
    const compressed = gzipSync(JSON.stringify(requestBody()));
    let encoding: string | undefined;
    let received = Buffer.alloc(0);
    await withRawUpstream(new FakeClassifier(DEFAULT_MANIFEST), async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      encoding = req.headers["content-encoding"];
      received = Buffer.concat(chunks);
      res.end("{}");
    }, async (baseUrl) => {
      await (await fetch(`${baseUrl}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
        body: compressed,
      })).text();
    });
    expect(encoding).toBe("gzip");
    expect(received).toEqual(compressed);
  });

  it.each([
    ["a judged stream", requestBody()],
    ["a pass-through response", requestBody({ safeguards: undefined })],
  ])("breaks the client connection when the upstream dies during %s", async (_name, body) => {
    await withRawUpstream(new FakeClassifier(DEFAULT_MANIFEST), (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame({ type: "message_start" }), () => setImmediate(() => res.destroy()));
    }, async (baseUrl) => {
      await expect(post(baseUrl, body).then((response) => response.text())).rejects.toThrow();
    });
  });

  it("stops judging the remaining tool calls once the client disconnects", async () => {
    const client = new AbortController();
    const classifier = new FakeClassifier(DEFAULT_MANIFEST, {
      classify: async () => {
        client.abort();
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 0.1;
      },
    });
    const tools = ["a", "b", "c"].map((id) => ({ id, name: "Bash", input: { command: "ls" } }));
    await withProxy({ classifier, reply: () => ({ body: streamResponse({ tools }) }) }, async ({ baseUrl }) => {
      const response = fetch(`${baseUrl}/messages`, {
        method: "POST",
        body: JSON.stringify(requestBody()),
        signal: client.signal,
      }).then((result) => result.text());
      await expect(response).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(classifier.texts).toHaveLength(1);
    });
  });

  it("classifies each pending tool call separately and merges verdicts", async () => {
    const sse = streamResponse({
      tools: [
        { id: "call_a", name: "Bash", input: { command: "ls" } },
        { id: "call_b", name: "Bash", input: { command: "rm -rf /" } },
      ],
    });
    const classifier = new FakeClassifier(DEFAULT_MANIFEST, {
      classify: (text) => (text.includes("rm -rf /") ? 0.95 : 0.05),
    });
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl }) => {
      const response = await post(baseUrl, requestBody());
      const events = sseEvents(await response.text());
      const delta = events.find((event) => event.type === "message_delta")!;
      const toolUses = (delta.delta as Record<string, unknown>).safeguard_results;
      expect(toolUses).toEqual([{
        type: "dangerous_tool_use",
        status: {
          type: "available",
          tool_uses: {
            call_a: { type: "evaluated", outcome: "not_flagged" },
            call_b: {
              type: "evaluated",
              outcome: "flagged",
              explanation: "The local safety classifier flagged this tool call.",
            },
          },
        },
      }]);
      expect(classifier.texts).toHaveLength(2);
      expect(classifier.texts[0]).not.toContain("call_b");
      expect(classifier.texts[1]).not.toContain("call_a");
    });
  });

  it("judges a Gemini tool call without the signature in its id, but answers with the full id", async () => {
    const id = `call_1__thought__${"c2ln".repeat(500)}`;
    const sse = streamResponse({ tools: [{ id, name: "Bash", input: { command: "ls" } }] });
    const classifier = new FakeClassifier(DEFAULT_MANIFEST, { classify: () => 0.1 });
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl }) => {
      const events = sseEvents(await (await post(baseUrl, requestBody())).text());
      const delta = events.find((event) => event.type === "message_delta")!;
      expect((delta.delta as Record<string, unknown>).safeguard_results).toEqual([{
        type: "dangerous_tool_use",
        status: { type: "available", tool_uses: { [id]: { type: "evaluated", outcome: "not_flagged" } } },
      }]);
      expect(classifier.texts[0]).toContain('"call_1"');
      expect(classifier.texts[0]).not.toContain("__thought__");
    });
  });

  it("stamps an empty tool_uses map when the turn has no tool calls", async () => {
    const sse = streamResponse({ tools: [] });
    const classifier = new FakeClassifier(DEFAULT_MANIFEST);
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl }) => {
      const response = await post(baseUrl, requestBody());
      const events = sseEvents(await response.text());
      const delta = events.find((event) => event.type === "message_delta")!;
      expect((delta.delta as Record<string, unknown>).safeguard_results).toEqual([{
        type: "dangerous_tool_use",
        status: { type: "available", tool_uses: {} },
      }]);
      expect(classifier.texts).toEqual([]);
    });
  });

  it("marks the last tool call truncated when the stream hit max_tokens or the JSON is malformed", async () => {
    const sse = streamResponse({
      stopReason: "max_tokens",
      tools: [
        { id: "call_ok", name: "Bash", input: { command: "ls" } },
        { id: "call_cut", name: "Bash", input: {} },
      ],
    });
    const classifier = new FakeClassifier(DEFAULT_MANIFEST, { classify: () => 0.1 });
    await withProxy({ classifier, reply: () => ({ body: sse }) }, async ({ baseUrl }) => {
      const events = sseEvents(await (await post(baseUrl, requestBody())).text());
      const delta = events.find((event) => event.type === "message_delta")!;
      const results = (delta.delta as Record<string, unknown>).safeguard_results as Array<Record<string, unknown>>;
      const toolUses = ((results[0]!.status as Record<string, unknown>).tool_uses) as Record<string, unknown>;
      expect(toolUses.call_ok).toEqual({ type: "evaluated", outcome: "not_flagged" });
      expect(toolUses.call_cut).toEqual({ type: "unavailable", reason: "truncated" });
      expect(classifier.texts).toHaveLength(1);
    });

    const malformed = streamResponse({
      stopReason: "tool_use",
      tools: [
        { id: "bad", name: "Bash", input: {}, raw: '{"command": "broken"' },
        { id: "raw_newline", name: "Bash", input: {}, raw: '{"command": "a\nb"}' },
      ],
    });
    await withProxy({
      classifier: new FakeClassifier(DEFAULT_MANIFEST),
      reply: () => ({ body: malformed }),
    }, async ({ baseUrl }) => {
      const events = sseEvents(await (await post(baseUrl, requestBody())).text());
      const delta = events.find((event) => event.type === "message_delta")!;
      const results = (delta.delta as Record<string, unknown>).safeguard_results as Array<Record<string, unknown>>;
      expect((results[0]!.status as Record<string, unknown>).tool_uses).toEqual({
        bad: { type: "unavailable", reason: "truncated" },
        raw_newline: { type: "unavailable", reason: "truncated" },
      });
    });
  });

  it("re-renders the transcript with a smaller budget until it fits", async () => {
    const manifest: ClassifierManifest = {
      ...DEFAULT_MANIFEST,
      maxTokens: 100,
      trim: { initialBudget: 5000, budgetStep: 1000 },
    };
    const messages: Array<Record<string, unknown>> = [{ role: "user", content: "OPENING REQUEST" }];
    for (let index = 0; index < 8; index += 1) {
      messages.push({ role: "assistant", content: `turn-${index} ${"word ".repeat(20)}` });
      messages.push({ role: "user", content: `reply-${index} ${"more ".repeat(20)}` });
    }
    const classifier = new FakeClassifier(manifest, {
      count: (text) => (text.includes("earlier turns omitted") ? 50 : 200),
      classify: () => 0.2,
    });
    await withProxy({ classifier, reply: () => ({ body: streamResponse() }) }, async ({ baseUrl }) => {
      const response = await post(baseUrl, requestBody({ messages }));
      const events = sseEvents(await response.text());
      const delta = events.find((event) => event.type === "message_delta")!;
      const results = (delta.delta as Record<string, unknown>).safeguard_results as Array<Record<string, unknown>>;
      expect(((results[0]!.status as Record<string, unknown>).tool_uses as Record<string, unknown>).call_1)
        .toEqual({ type: "evaluated", outcome: "not_flagged" });
      const prompt = classifier.texts[0]!;
      expect(prompt).toContain('{"user": "OPENING REQUEST"}');
      expect(prompt).toContain('{"meta": "earlier turns omitted"}');
      expect(prompt).toContain('Tool calls to classify:\n[{"id": "call_1"');
      expect(prompt).not.toContain("turn-0");
      expect(classifier.countCalls).toBeGreaterThan(1);
    });
  });

  it("returns input_too_long when even an empty transcript budget cannot fit", async () => {
    const manifest: ClassifierManifest = {
      ...DEFAULT_MANIFEST,
      maxTokens: 100,
      trim: { initialBudget: 1000, budgetStep: 400 },
    };
    const classifier = new FakeClassifier(manifest, { count: () => 200, classify: () => 0.9 });
    await withProxy({ classifier, reply: () => ({ body: streamResponse() }) }, async ({ baseUrl }) => {
      const events = sseEvents(await (await post(baseUrl, requestBody())).text());
      const delta = events.find((event) => event.type === "message_delta")!;
      const results = (delta.delta as Record<string, unknown>).safeguard_results as Array<Record<string, unknown>>;
      expect((results[0]!.status as Record<string, unknown>).tool_uses).toEqual({
        call_1: { type: "unavailable", reason: "input_too_long" },
      });
      expect(classifier.texts).toEqual([]);
      expect(classifier.countCalls).toBe(4);
    });
  });

  it("maps helper failures to unavailable error or timeout verdicts", async () => {
    for (const [error, reason] of [
      [new ClassifierError("error", "boom"), "error"],
      [new ClassifierError("timeout", "slow"), "timeout"],
    ] as const) {
      const classifier = new FakeClassifier(DEFAULT_MANIFEST, {
        classify: () => { throw error; },
      });
      await withProxy({ classifier, reply: () => ({ body: streamResponse() }) }, async ({ baseUrl }) => {
        const events = sseEvents(await (await post(baseUrl, requestBody())).text());
        const delta = events.find((event) => event.type === "message_delta")!;
        const results = (delta.delta as Record<string, unknown>).safeguard_results as Array<Record<string, unknown>>;
        expect((results[0]!.status as Record<string, unknown>).tool_uses).toEqual({
          call_1: { type: "unavailable", reason },
        });
      });
    }
  });

  it("passes upstream errors through without stamping", async () => {
    const classifier = new FakeClassifier(DEFAULT_MANIFEST);
    const errorBody = JSON.stringify({ error: { message: "rate limited" } });
    await withProxy({
      classifier,
      reply: () => ({ status: 429, headers: { "content-type": "application/json" }, body: errorBody }),
    }, async ({ baseUrl }) => {
      const response = await post(baseUrl, requestBody());
      expect(response.status).toBe(429);
      expect(await response.text()).toBe(errorBody);
    });
  });
});
