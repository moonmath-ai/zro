import type { ChildProcess } from "node:child_process";
import { constants, createHash, generateKeyPairSync, publicEncrypt, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CLAUDE_MODEL_ALIAS_SLOTS, claudeTool } from "../src/engine/tools/claude.js";
import { ENDPOINT_ROOT } from "../src/engine/constants.js";
import {
  MANIFEST_ALG,
  b64uEncode,
  keyFingerprint,
  signManifest,
  xwingPublicFromPrivate,
} from "../src/e2ee.js";
import { TEST_CATALOG_RESPONSE, TIER_MODELS } from "./fixtures.js";
import type { SpawnOptions, SpawnProcess } from "../src/engine/types.js";
import type { RunIo } from "../src/types.js";
import { run } from "../src/run.js";

async function lineupCatalogFetch(input: string | URL | Request): Promise<Response> {
  return String(input).endsWith("/api/cli/models")
    ? Response.json({ version: 1, default: "deepseek-v4.1-flash", models: TIER_MODELS })
    : Response.json({ data: [] });
}

describe("zro experience", () => {
  it("signs in through the website without exposing the generated key", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-web-login-"));
    const stdout = new PassThrough();
    let publicKey = "";
    let openedUrl = "";
    const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/api/cli/auth/start")) {
        const body = JSON.parse(String(init?.body)) as { publicKey: string };
        publicKey = body.publicKey;
        return Response.json({
          deviceCode: "device-secret",
          userCode: "ABCD-EFGH",
          verificationUri: "http://container:3000/cli/authorize",
          verificationUriComplete: "http://container:3000/cli/authorize?code=ABCD-EFGH",
          expiresIn: 600,
          interval: 2
        });
      }
      const encryptedToken = publicEncrypt({
        key: publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256"
      }, Buffer.from("sk-browser-secret")).toString("base64");
      return Response.json({ status: "approved", encryptedToken, algorithm: "RSA-OAEP-256" });
    };

    const code = await run(["login"], {
      ...io(home, stdout),
      env: {
        ZRO_AUTH_URL: "https://auth.zro.example",
        ZRO_PUBLIC_URL: "https://zro.example",
        ZRO_DEVICE_NAME: "test laptop",
      },
      fetch: fetcher,
      openBrowser: async (url) => { openedUrl = url; return true; },
      sleep: async () => undefined
    });

    expect(code).toBe(0);
    expect(openedUrl).toBe("https://zro.example/cli/authorize?code=ABCD-EFGH");
    expect(JSON.parse(
      await fs.readFile(path.join(home, ".config", "zro", "credentials.json"), "utf8")
    ).apiKey).toBe("sk-browser-secret");
    const output = await streamText(stdout);
    expect(output).toContain("ABCD-EFGH");
    expect(output).toContain("Logged in");
    expect(output).not.toContain("sk-browser-secret");
  });

  it("offers website and API key login choices in an interactive terminal", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-login-choice-"));
    const stdin = new PassThrough() as PassThrough & {
      isTTY: boolean;
      isRaw: boolean;
      setRawMode(mode: boolean): void;
    };
    const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
    const stderr = new PassThrough();
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (mode) => { stdin.isRaw = mode; };
    stdout.isTTY = true;

    const result = run(["login"], {
      ...io(home, stdout),
      stdin,
      stderr,
    });
    queueMicrotask(() => {
      stdin.write("\u001b[B\r");
      setImmediate(() => stdin.end("sk-chosen-manually\n"));
    });

    expect(await result).toBe(0);
    expect(JSON.parse(
      await fs.readFile(path.join(home, ".config", "zro", "credentials.json"), "utf8"),
    ).apiKey).toBe("sk-chosen-manually");
    const output = await streamText(stdout);
    expect(output).toContain("How do you want to log in?");
    expect(output).toContain("Login with website");
    expect(output).toContain("Login with API key");
    expect(output).not.toContain("sk-chosen-manually");
    expect(await streamText(stderr)).toBe("");
  });

  it("prompts for an API key when website login is unavailable", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-login-fallback-"));
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean };
    const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
    const stderr = new PassThrough();
    stdin.isTTY = true;
    stdout.isTTY = true;

    const result = run(["login", "--no-browser"], {
      ...io(home, stdout),
      stdin,
      stderr,
      fetch: async () => Response.json(
        { error: "not found" },
        { status: 404 },
      ),
    });
    queueMicrotask(() => stdin.end("sk-manual-fallback\n"));

    expect(await result).toBe(0);
    expect(JSON.parse(
      await fs.readFile(path.join(home, ".config", "zro", "credentials.json"), "utf8")
    ).apiKey).toBe("sk-manual-fallback");
    const output = await streamText(stdout);
    expect(output).toContain("Website sign-in is unavailable.");
    expect(output).toContain("Paste your Zro API key to continue.");
    expect(output).toContain("Logged in");
    expect(output).not.toContain("sk-manual-fallback");
    expect(await streamText(stderr)).toBe("");
  });

  it("shows the command palette as help when no TTY is available", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-home-"));
    const stdout = new PassThrough();
    const code = await run([], io(home, stdout));

    expect(code).toBe(0);
    expect(await streamText(stdout)).toContain("zro claude");
  });

  it("lists the authenticated control-plane model catalog", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-models-"));
    const stdout = new PassThrough();
    const catalog = dynamicCatalogResponse();

    const code = await run(["models", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-models-secret" },
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://zro.moonmath.ai/api/cli/models");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-models-secret");
        return Response.json(catalog);
      },
    });

    expect(code).toBe(0);
    expect(JSON.parse(await streamText(stdout))).toEqual({ ...catalog, source: "remote" });
  });

  it("accepts a remotely added model without a CLI release", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-dynamic-model-"));
    const stdout = new PassThrough();

    const code = await run(["codex", "-m", "future-model", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-dynamic-secret" },
      fetch: async () => Response.json(dynamicCatalogResponse()),
    });

    expect(code).toBe(0);
    expect(JSON.parse(await streamText(stdout))).toMatchObject({
      tool: "codex",
      model: "future-model",
    });
    await expect(fs.stat(path.join(home, ".cache", "zro")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("launches directly and remembers the session", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-launch-"));
    const stdout = new PassThrough();
    let sessionHome = "";
    const code = await run(["codex", "-m", "glm-5.3", "exec", "hello"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-new-secret" },
      fetch: async (input, init) => {
        if (String(input).endsWith("/api/cli/models")) {
          return Response.json(TEST_CATALOG_RESPONSE);
        }
        expect(String(input)).toBe("https://zro.moonmath.ai/v1/models");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-new-secret");
        return Response.json({ data: [] });
      },
      spawn: fakeExitSpawn((command, args, options) => {
        expect(command).toBe("codex");
        expect(args).toEqual(["exec", "-c", 'model="glm-5.3"', "hello"]);
        expect(options.env.ZRO_API_KEY).toBe("sk-new-secret");
        sessionHome = String(options.env.CODEX_HOME);
      })
    });

    expect(code).toBe(0);
    const preferences = JSON.parse(
      await fs.readFile(path.join(home, ".config", "zro", "preferences.json"), "utf8")
    );
    expect(preferences).toMatchObject({ lastTool: "codex", lastModel: "glm-5.3" });
    await expect(fs.stat(sessionHome)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not launch an agent when the API rejects the key", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-rejected-key-"));
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let spawned = false;

    const code = await run(["codex"], {
      ...io(home, stdout),
      stderr,
      env: { ZRO_API_KEY: "sk-rejected-secret" },
      fetch: async () => Response.json(
        { error: { message: "invalid key" } },
        { status: 401 },
      ),
      spawn: fakeExitSpawn(() => { spawned = true; }),
    });

    expect(code).toBe(1);
    expect(spawned).toBe(false);
    expect(await streamText(stderr)).toContain(
      "Authentication failed: Zro rejected the API key (HTTP 401).",
    );
    await expect(fs.stat(path.join(home, ".config", "zro", "preferences.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not launch an agent when authentication cannot be verified", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-auth-unavailable-"));
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let spawned = false;

    const code = await run(["claude"], {
      ...io(home, stdout),
      stderr,
      env: { ZRO_API_KEY: "sk-unverified-secret" },
      fetch: async (input) => String(input).endsWith("/api/cli/models")
        ? Response.json(dynamicCatalogResponse())
        : new Response(null, { status: 503 }),
      spawn: fakeExitSpawn(() => { spawned = true; }),
    });

    expect(code).toBe(1);
    expect(spawned).toBe(false);
    expect(await streamText(stderr)).toContain(
      "Could not verify Zro authentication: HTTP 503",
    );
  });

  it("does not allowlist a slot whose model is outside the launch catalog", async () => {
    const stderr = new PassThrough();
    const models = TIER_MODELS.filter((model) => model.id !== "glm-5.3");
    const plan = await claudeTool.launch({
      apiKey: "sk-boundary-secret",
      apiKeySource: "env",
      inferenceRoot: "https://zro.moonmath.ai",
      inferenceBaseUrl: "https://zro.moonmath.ai/v1",
      mcpUrl: "https://zro.moonmath.ai/mcp/zro",
      env: {},
      model: "kimi-k3",
      models,
      modelAliases: { OPUS: "glm-5.3" },
      extraArgs: [],
      homeDir: "/tmp",
      cwd: "/tmp",
      tempDir: "/tmp/zro-boundary-test",
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr
    });
    const managed = JSON.parse(plan.args![plan.args!.indexOf("--managed-settings") + 1]);
    expect(managed.availableModels).not.toContain("opus");
    expect(plan.env!.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    // The unrepresentable alias is dropped, not reassigned: the remaining
    // slots fill from the catalog and keep their exact deterministic values.
    expect(plan.env!.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("deepseek-v4.1-flash[1m]");
    expect(plan.env!.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("auto[1m]");
    expect(plan.env!.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("dolly1-security[1m]");
    // Every seated slot names a model the launch catalog actually carries —
    // not merely a string that happens to be allowlisted.
    const catalogIds = new Set(models.map((model) => model.id));
    const bare = (value: string) => value.replace(/\[1m\]$/i, "");
    for (const slot of CLAUDE_MODEL_ALIAS_SLOTS) {
      const value = plan.env![`ANTHROPIC_DEFAULT_${slot}_MODEL`];
      if (value) expect(catalogIds.has(bare(value)), slot).toBe(true);
    }
  });

  it("never injects a caller-supplied selection into managed settings", async () => {
    const stderr = new PassThrough();
    const models = TIER_MODELS.filter((model) => model.id !== "kimi-k3");
    const plan = await claudeTool.launch({
      apiKey: "sk-boundary-secret",
      apiKeySource: "env",
      inferenceRoot: "https://zro.moonmath.ai",
      inferenceBaseUrl: "https://zro.moonmath.ai/v1",
      mcpUrl: "https://zro.moonmath.ai/mcp/zro",
      env: {},
      model: "anthropic.injected",
      models,
      extraArgs: [],
      homeDir: "/tmp",
      cwd: "/tmp",
      tempDir: "/tmp/zro-boundary-select-test",
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr
    });
    const managedArg = plan.args![plan.args!.indexOf("--managed-settings") + 1];
    const managed = JSON.parse(managedArg);
    // The allowlist is derived only from the validated catalog and the fixed
    // alias set; a caller-supplied selection never reaches this document.
    expect(managedArg).not.toContain("anthropic.injected");
    expect(managed.availableModels).toEqual([
      ...models.map((model) => model.id),
      ...CLAUDE_MODEL_ALIAS_SLOTS.map((slot) => slot.toLowerCase())
    ]);
    // It still backs the custom option in the env, but is not allowlisted, so
    // Claude Code drops that row rather than trusting an unvalidated value.
    expect(plan.env!.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("anthropic.injected");
  });

  it("launches claude with persistent config files for background sessions", async () => {
    const stderr = new PassThrough();
    const plan = await claudeTool.launch({
      apiKey: "sk-stable-secret",
      apiKeySource: "env",
      inferenceRoot: "https://zro.moonmath.ai",
      inferenceBaseUrl: "https://zro.moonmath.ai/v1",
      mcpUrl: "https://zro.moonmath.ai/mcp/zro",
      env: {},
      model: "kimi-k3",
      models: TIER_MODELS,
      extraArgs: [],
      homeDir: "/tmp/zro-stable-home",
      cwd: "/tmp",
      tempDir: "/tmp/zro-stable-session",
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr
    });

    const settingsPath = plan.args![plan.args!.indexOf("--settings") + 1];
    expect(settingsPath).toBe(
      path.join("/tmp/zro-stable-home", ".cache", "zro", "claude", "settings.json")
    );
    expect(plan.args![plan.args!.indexOf("--mcp-config") + 1]).toBe(
      path.join("/tmp/zro-stable-home", ".cache", "zro", "claude", "mcp.json")
    );

    const settings = plan.files!.find((file) => file.path === settingsPath)!;
    expect(settings.persistent).toBe(true);
    expect(JSON.parse(settings.contents)).toEqual({
      env: {
        ANTHROPIC_BASE_URL: ENDPOINT_ROOT,
        ANTHROPIC_AUTH_TOKEN: "sk-stable-secret"
      }
    });

    const mcp = plan.files!.find((file) => file.path.endsWith("mcp.json"))!;
    expect(mcp.persistent).toBe(true);
    expect(JSON.parse(mcp.contents).mcpServers.zro.headers.Authorization)
      .toBe("Bearer sk-stable-secret");
  });

  it("forwards --alias overrides through zro again", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-again-alias-"));
    const stdout = new PassThrough();

    const launchCode = await run(["claude", "-m", "kimi-k3"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-again-secret" },
      fetch: lineupCatalogFetch,
      spawn: fakeExitSpawn(() => {})
    });
    expect(launchCode).toBe(0);

    const againStdout = new PassThrough();
    const againCode = await run(["again", "--alias", "opus=glm-5.3", "--dry-run", "--json"], {
      ...io(home, againStdout),
      env: { ZRO_API_KEY: "sk-again-secret" },
      fetch: lineupCatalogFetch,
    });
    expect(againCode).toBe(0);
    const result = JSON.parse(await streamText(againStdout));
    expect(result.tool).toBe("claude");
    expect(result.model).toBe("kimi-k3");
    expect(result.environment.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("glm-5.3[1m]");
  });

  it("warns and emits no [1m] marker or budget when the selected model is in no catalog", async () => {
    const stderr = new PassThrough();
    const plan = await claudeTool.launch({
      apiKey: "sk-warn-secret",
      apiKeySource: "env",
      inferenceRoot: "https://zro.moonmath.ai",
      inferenceBaseUrl: "https://zro.moonmath.ai/v1",
      mcpUrl: "https://zro.moonmath.ai/mcp/zro",
      env: {},
      model: "uncatalogued-model",
      models: [],
      extraArgs: [],
      homeDir: "/tmp",
      cwd: "/tmp",
      tempDir: "/tmp/zro-warn-test",
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr
    });
    expect(plan.args![plan.args!.indexOf("--model") + 1]).toBe("uncatalogued-model");
    expect(plan.env!.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("uncatalogued-model");
    expect(plan.env!.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(plan.env!.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    expect(await streamText(stderr)).toContain(
      'Warning: model "uncatalogued-model" is not in the Zro catalog'
    );
  });

  it("budgets the smallest context window across the selection and filled alias slots", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-claude-mixed-window-"));
    const stdout = new PassThrough();
    const cacheDir = path.join(home, ".cache", "zro");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, "model-catalog.json"), JSON.stringify({
      version: 1,
      default: "legacy-1m",
      models: [
        {
          id: "legacy-512k",
          displayName: "Legacy 512k",
          contextWindow: 524288,
          maxOutputTokens: 64000,
          reasoning: {
            defaultLevel: "high",
            levels: [{ id: "high", description: "Reason carefully", piLevel: "high", openCodeOptions: { reasoningEffort: "high" } }]
          }
        },
        {
          id: "legacy-1m",
          displayName: "Legacy 1M",
          contextWindow: 1048576,
          maxOutputTokens: 64000,
          reasoning: {
            defaultLevel: "high",
            levels: [{ id: "high", description: "Reason carefully", piLevel: "high", openCodeOptions: { reasoningEffort: "high" } }]
          }
        },
        {
          id: "legacy-1m-plus",
          displayName: "Legacy 1M Plus",
          contextWindow: 1048576,
          maxOutputTokens: 384000,
          reasoning: {
            defaultLevel: "high",
            levels: [{ id: "high", description: "Reason carefully", piLevel: "high", openCodeOptions: { reasoningEffort: "high" } }]
          }
        }
      ]
    }));

    // Dropping HAIKU makes legacy-512k reachable only through its filled slot
    // (SONNET), so the budget must account for slot models, not just the
    // selection's own window.
    const code = await run(["claude", "-m", "legacy-1m", "--alias", "haiku=", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-context-secret" },
      fetch: async () => new Response(null, { status: 503 }),
    });

    expect(code).toBe(0);
    const result = JSON.parse(await streamText(stdout));
    // The [1m] marker keys off the session budget (512k here), not each model's
    // own window, and comes from one predicate for both the id and the label —
    // so a 1M model in a mixed session carries no [1m] anywhere.
    expect(result.environment.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("legacy-1m-plus");
    expect(result.environment.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe("Zro Legacy 1M Plus");
    expect(result.environment.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("legacy-512k");
    expect(result.environment.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(result.environment.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBe("Zro Legacy 512k");
    expect(result.environment.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("legacy-1m");
    expect(result.environment.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe("Zro Legacy 1M");
    // The catalog fills two slots and FABLE reuses the selection; the dropped
    // HAIKU stays off the allowlist so Claude Code cannot surface its built-in row.
    expect(result.environment.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("legacy-1m");
    const managed = JSON.parse(result.args[result.args.indexOf("--managed-settings") + 1]);
    expect(managed.availableModels).toEqual(expect.arrayContaining(["opus", "sonnet", "fable"]));
    expect(managed.availableModels).not.toContain("haiku");
    expect(result.environment.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("524288");
    // Output budget minimises over the same session set: 64k across the two
    // seated slots and the selection, below opus's own 384k capacity.
    expect(result.environment.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("64000");
  });

  it("does not start an agent or ask a signed-in user to log in when the catalog is unreachable", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-down-"));
    const stderr = new PassThrough();
    let spawned = false;

    const code = await run(["claude"], {
      ...io(home, new PassThrough()),
      stderr,
      env: { ZRO_API_KEY: "sk-signed-in-secret" },
      fetch: async () => new Response(null, { status: 503 }),
      spawn: fakeExitSpawn(() => { spawned = true; }),
    });

    const message = await streamText(stderr);
    expect(code).toBe(1);
    expect(spawned).toBe(false);
    expect(message).toContain("Could not reach the Zro model catalog");
    expect(message).toContain("Agent was not started.");
    expect(message).not.toContain("zro login");
    expect(message).not.toContain("sk-signed-in-secret");
  });

  it("rejects alias overrides with unknown slots, unknown models, or other tools", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-claude-alias-bad-"));
    const stdout = new PassThrough();

    const slotStderr = new PassThrough();
    const slotCode = await run(["claude", "--alias", "turbo=glm-5.3", "--json"], {
      ...io(home, stdout),
      stderr: slotStderr,
      env: { ZRO_API_KEY: "sk-context-secret" },
      fetch: lineupCatalogFetch,
    });
    expect(slotCode).toBe(1);
    expect(await streamText(slotStderr)).toContain("Unknown alias slot");

    const modelStderr = new PassThrough();
    const modelCode = await run(["claude", "--alias", "opus=nope", "--json"], {
      ...io(home, stdout),
      stderr: modelStderr,
      env: { ZRO_API_KEY: "sk-context-secret" },
      fetch: lineupCatalogFetch,
    });
    expect(modelCode).toBe(1);
    expect(await streamText(modelStderr)).toContain('Unknown model "nope" for alias opus');

    const toolStderr = new PassThrough();
    const toolCode = await run(["codex", "--alias", "opus=glm-5.3", "--json"], {
      ...io(home, stdout),
      stderr: toolStderr,
      env: { ZRO_API_KEY: "sk-context-secret" },
      fetch: lineupCatalogFetch,
    });
    expect(toolCode).toBe(1);
    expect(await streamText(toolStderr)).toContain("--alias is only supported for the claude tool");
  });

  it("does not append [1m] for sub-1M-window models from the cached catalog", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-claude-no1m-"));
    const stdout = new PassThrough();
    const cacheDir = path.join(home, ".cache", "zro");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, "model-catalog.json"), JSON.stringify({
      version: 1,
      default: "glm-5.3",
      models: [{
        id: "glm-5.3",
        displayName: "GLM-5.2",
        contextWindow: 524288,
        maxOutputTokens: 64000,
        reasoning: {
          defaultLevel: "max",
          levels: [{
            id: "max",
            description: "Use GLM maximum reasoning effort",
            piLevel: "xhigh",
            openCodeOptions: { reasoningEffort: "max" }
          }]
        }
      }]
    }));

    const code = await run(["claude", "-m", "glm-5.3", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-context-secret" },
      fetch: async () => new Response(null, { status: 503 }),
    });

    expect(code).toBe(0);
    const result = JSON.parse(await streamText(stdout));
    const modelArg = result.args[result.args.indexOf("--model") + 1];
    expect(result.model).toBe("glm-5.3");
    expect(result.environment.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("524288");
    expect(modelArg).toBe("glm-5.3");
    expect(result.environment.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("glm-5.3");
    expect(result.environment.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe("Zro GLM-5.2");
    // A one-model catalog seats every slot on the selection.
    expect(result.environment.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("glm-5.3");
    const managed = JSON.parse(result.args[result.args.indexOf("--managed-settings") + 1]);
    expect(managed.availableModels).toEqual(["glm-5.3", "opus", "sonnet", "fable", "haiku"]);
  });

  it("produces a JSON preview without exposing or writing the key", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-preview-"));
    const stdout = new PassThrough();
    let spawned = false;
    const code = await run(["claude", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-preview-secret" },
      fetch: async (input) => String(input).endsWith("/api/cli/models")
        ? Response.json(dynamicCatalogResponse())
        : new Response(null, { status: 503 }),
      spawn: fakeExitSpawn(() => { spawned = true; })
    });

    expect(code).toBe(0);
    expect(spawned).toBe(false);
    const output = await streamText(stdout);
    expect(output).toContain('"tool": "claude"');
    expect(output).toContain("sk-****...cret");
    expect(output).not.toContain("sk-preview-secret");
    await expect(fs.stat(path.join(home, ".cache", "zro"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports the connection as JSON", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-status-"));
    const stdout = new PassThrough();
    const code = await run(["status", "--json"], {
      ...io(home, stdout),
      env: {
        ZRO_API_KEY: "sk-status-secret",
        ZRO_AUTH_URL: "https://auth.zro.example",
      },
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://auth.zro.example/api/cli/status");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-status-secret");
        return Response.json(accountStatusResponse());
      },
    });

    expect(code).toBe(0);
    const result = JSON.parse(await streamText(stdout));
    expect(result.connected).toBe(true);
    expect(result.credentialSource).toBe("environment");
    expect(result.inferenceUrl).toBeNull();
    expect(result.accountStatus).toBe("available");
    expect(result.account.billing.usagePacks.remaining).toBe(15);
    expect(result.account.activity30d.totalTokens).toBe(1250);
    expect(result.tools).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("sk-status-secret");
  });

  it("shows account usage and balances in human status", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-account-status-"));
    const stdout = new PassThrough();
    const code = await run(["status"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-status-secret" },
      fetch: async () => Response.json(accountStatusResponse()),
    });

    expect(code).toBe(0);
    const output = await streamText(stdout);
    expect(output).toContain("ACCOUNT");
    expect(output).toContain("Plan           Pro active");
    expect(output).toContain("███░░░░░░░░░░░░░░░░░░░░░  13% used");
    expect(output).toContain("Top-up credits $15.00 left · $20.00 total");
    expect(output).toContain("Activity       15 requests · 1.3K tokens (30d)");
  });

  it("shows a Free account its share of today's usage and when it resets, with no plan dollars", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-free-status-"));
    const stdout = new PassThrough();
    const free = accountStatusResponse();
    free.billing = {
      ...free.billing,
      status: "setup_required",
      plan: null,
      usagePacks: { total: 0, used: 0, remaining: 0 },
      totalRemaining: 0,
      free: { remainingPercent: 64, resetsAt: new Date(Date.now() + (5 * 60 + 12) * 60_000 - 30_000).toISOString() },
    } as typeof free.billing;
    const code = await run(["status"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-status-secret" },
      fetch: async () => Response.json(free),
    });

    expect(code).toBe(0);
    const output = await streamText(stdout);
    expect(output).toContain("Plan           Free");
    expect(output).toContain("64% left today · resets in 5h 12m");
    expect(output).not.toContain("none");
  });

  it("reports a rejected stored key as disconnected", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-rejected-status-"));
    const credentialDir = path.join(home, ".config", "zro");
    await fs.mkdir(credentialDir, { recursive: true });
    await fs.writeFile(
      path.join(credentialDir, "credentials.json"),
      JSON.stringify({ apiKey: "sk-rejected" }),
    );
    const stdout = new PassThrough();

    const code = await run(["status", "--json"], {
      ...io(home, stdout),
      fetch: async () => Response.json({ error: "invalid" }, { status: 401 }),
    });

    expect(code).toBe(0);
    expect(JSON.parse(await streamText(stdout))).toMatchObject({
      connected: false,
      credentialSource: "stored",
      accountStatus: "rejected",
      account: null,
    });
  });

  it("reports a fully disconnected state after removing the stored key", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-disconnect-"));
    const credentialDir = path.join(home, ".config", "zro");
    const codexAppDir = path.join(credentialDir, "codex-app");
    await fs.mkdir(credentialDir, { recursive: true });
    await fs.writeFile(path.join(credentialDir, "credentials.json"), JSON.stringify({ apiKey: "sk-stored" }));
    await fs.mkdir(codexAppDir);
    await fs.writeFile(path.join(codexAppDir, ".env"), "ZRO_API_KEY=sk-stored\n");
    await fs.writeFile(path.join(codexAppDir, "config.toml"), "model = \"glm-5.3\"\n");
    const catalogPath = path.join(home, ".cache", "zro", "model-catalog.json");
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    await fs.writeFile(catalogPath, JSON.stringify(dynamicCatalogResponse()));
    const claudeConfigDir = path.join(home, ".cache", "zro", "claude");
    await fs.mkdir(claudeConfigDir, { recursive: true });
    await fs.writeFile(path.join(claudeConfigDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-stored" } }));
    await fs.writeFile(path.join(claudeConfigDir, "mcp.json"), "{}");
    const stdout = new PassThrough();

    const code = await run(["logout", "--json"], io(home, stdout));

    expect(code).toBe(0);
    expect(JSON.parse(await streamText(stdout))).toEqual({
      connected: false,
      storedKeyRemoved: true,
      environmentKeySet: false
    });
    await expect(fs.stat(path.join(credentialDir, "credentials.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(codexAppDir, ".env")))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(catalogPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(codexAppDir, "config.toml"), "utf8"))
      .resolves.toBe("model = \"glm-5.3\"\n");
    await expect(fs.stat(path.join(claudeConfigDir, "settings.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(claudeConfigDir, "mcp.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the Codex App key when it is the only stored credential", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-codex-app-logout-"));
    const codexAppDir = path.join(home, ".config", "zro", "codex-app");
    await fs.mkdir(codexAppDir, { recursive: true });
    await fs.writeFile(path.join(codexAppDir, ".env"), "ZRO_API_KEY=sk-codex-app\n");
    const stdout = new PassThrough();

    const code = await run(["logout", "--json"], io(home, stdout));

    expect(code).toBe(0);
    expect(JSON.parse(await streamText(stdout))).toMatchObject({
      connected: false,
      storedKeyRemoved: true,
    });
    await expect(fs.stat(path.join(codexAppDir, ".env")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("sends feedback with the stored key and confirms in JSON", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-feedback-"));
    const credentialDir = path.join(home, ".config", "zro");
    await fs.mkdir(credentialDir, { recursive: true });
    await fs.writeFile(
      path.join(credentialDir, "credentials.json"),
      JSON.stringify({ apiKey: "sk-feedback" }),
    );
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let body: Record<string, unknown> | undefined;

    const code = await run(["feedback", "I love it", "--json"], {
      ...io(home, stdout),
      stderr,
      env: { ZRO_DEVICE_NAME: "work-laptop" },
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://zro.moonmath.ai/api/cli/feedback");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-feedback");
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ ok: true });
      },
    });

    expect(code).toBe(0);
    expect(body).toMatchObject({
      message: "I love it",
      version: "0.0.1",
      deviceName: "work-laptop",
      deviceType: "desktop",
      os: "linux",
    });
    expect(typeof body?.timestamp).toBe("string");
    expect(typeof body?.arch).toBe("string");
    expect(typeof body?.nodeVersion).toBe("string");
    expect(JSON.parse(await streamText(stdout))).toEqual({ sent: true });
    expect(JSON.stringify(body)).not.toContain("sk-feedback");
    expect(await streamText(stderr)).toBe("");
  });

  it("requires a credential before sending feedback", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-feedback-auth-"));
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let fetched = false;

    const code = await run(["feedback", "nice tool"], {
      ...io(home, stdout),
      stderr,
      fetch: async () => { fetched = true; return Response.json({ ok: true }); },
    });

    expect(code).toBe(1);
    expect(fetched).toBe(false);
    expect(await streamText(stderr)).toContain("Log in to send feedback");
  });

  it("reports a failure to send feedback without exiting silently", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-feedback-fail-"));
    const credentialDir = path.join(home, ".config", "zro");
    await fs.mkdir(credentialDir, { recursive: true });
    await fs.writeFile(
      path.join(credentialDir, "credentials.json"),
      JSON.stringify({ apiKey: "sk-feedback-fail" }),
    );
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    const code = await run(["feedback", "hello"], {
      ...io(home, stdout),
      stderr,
      fetch: async () => new Response(null, { status: 500 }),
    });

    expect(code).toBe(1);
    expect(await streamText(stderr)).toContain("Could not send feedback (HTTP 500)");
  });

  it("launches against a custom inference URL with a dedicated API key and routes MCP there", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-custom-launch-"));
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const calls: Array<{ url: string; authorization: string | null }> = [];
    let mcpPath = "";

    const code = await run(["claude", "--inference-url", "https://gateway.example/v1"], {
      ...io(home, stdout),
      stderr,
      env: { ZRO_API_KEY: "sk-dedicated-secret" },
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
        if (url === "https://zro.moonmath.ai/api/cli/models/public") {
          return Response.json(TEST_CATALOG_RESPONSE);
        }
        if (url === "https://gateway.example/v1/models") {
          return Response.json({ data: [{ id: "zro/kimi-k3" }] });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
      spawn: fakeExitSpawn((command, args, options) => {
        expect(command).toBe("claude");
        expect(options.env.ANTHROPIC_BASE_URL).toBe("https://gateway.example");
        expect(options.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-dedicated-secret");
        mcpPath = args[args.indexOf("--mcp-config") + 1];
      }),
    });

    expect(code).toBe(0);
    expect(await streamText(stderr)).toBe("");
    expect(calls).toEqual([
      { url: "https://zro.moonmath.ai/api/cli/models/public", authorization: null },
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-dedicated-secret" },
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-dedicated-secret" },
    ]);
    const mcpConfig = JSON.parse(await fs.readFile(mcpPath, "utf8"));
    expect(mcpConfig.mcpServers.zro.url).toBe("https://gateway.example/mcp/zro");
    expect(mcpConfig.mcpServers.zro.headers.Authorization).toBe("Bearer sk-dedicated-secret");
  });

  it("lists intersected gateway models for zro models --inference-url with an API key", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-custom-models-"));
    const stdout = new PassThrough();
    const calls: Array<{ url: string; authorization: string | null }> = [];

    const code = await run(["models", "--inference-url", "https://gateway.example", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-dedicated-models" },
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
        if (url === "https://zro.moonmath.ai/api/cli/models/public") {
          return Response.json(TEST_CATALOG_RESPONSE);
        }
        if (url === "https://gateway.example/v1/models") {
          return Response.json({ data: [{ id: "zro/kimi-k3" }] });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    expect(code).toBe(0);
    expect(calls).toEqual([
      { url: "https://zro.moonmath.ai/api/cli/models/public", authorization: null },
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-dedicated-models" },
    ]);
    const catalog = JSON.parse(await streamText(stdout));
    expect(catalog.source).toBe("remote");
    expect(catalog.default).toBe("kimi-k3");
    expect(catalog.models.map((model: { id: string }) => model.id)).toEqual(["kimi-k3"]);
  });

  it("probes the custom inference gateway in status instead of calling /api/cli/status", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-custom-status-"));
    const jsonStdout = new PassThrough();
    const humanStdout = new PassThrough();
    const rejectedStdout = new PassThrough();
    const unreachableJsonStdout = new PassThrough();
    const unreachableHumanStdout = new PassThrough();
    const networkFailJsonStdout = new PassThrough();
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const mainCachePath = path.join(home, ".cache", "zro", "model-catalog.json");
    const publicCachePath = path.join(home, ".cache", "zro", "model-catalog-public.json");
    await fs.mkdir(path.dirname(mainCachePath), { recursive: true });
    await fs.writeFile(mainCachePath, JSON.stringify(dynamicCatalogResponse()));
    await fs.writeFile(publicCachePath, JSON.stringify(dynamicCatalogResponse()));

    const okFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
      if (url === "https://gateway.example/v1/models") {
        return Response.json({ data: [{ id: "zro/kimi-k3" }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const jsonCode = await run(["status", "--inference-url", "https://gateway.example", "--json"], {
      ...io(home, jsonStdout),
      env: { ZRO_API_KEY: "sk-dedicated-status" },
      fetch: okFetch,
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(await streamText(jsonStdout))).toMatchObject({
      connected: true,
      credentialSource: "environment",
      inferenceUrl: "https://gateway.example",
      accountStatus: "unavailable",
      account: null,
    });

    const humanCode = await run(["status", "--inference-url", "https://gateway.example"], {
      ...io(home, humanStdout),
      env: { ZRO_API_KEY: "sk-dedicated-status" },
      fetch: okFetch,
    });
    expect(humanCode).toBe(0);
    const humanOutput = await streamText(humanStdout);
    expect(humanOutput).toContain("environment");
    expect(humanOutput).toContain("https://gateway.example");
    expect(humanOutput).not.toContain("API key rejected");

    const rejectedCode = await run(["status", "--inference-url", "https://gateway.example", "--json"], {
      ...io(home, rejectedStdout),
      env: { ZRO_API_KEY: "sk-bad-dedicated" },
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
        if (url === "https://gateway.example/v1/models") {
          return new Response(null, { status: 401 });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    expect(rejectedCode).toBe(0);
    expect(JSON.parse(await streamText(rejectedStdout))).toMatchObject({
      connected: false,
      credentialSource: "environment",
      inferenceUrl: "https://gateway.example",
      accountStatus: "rejected",
      account: null,
    });
    await expect(fs.stat(publicCachePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(mainCachePath)).resolves.toBeTruthy();

    const unreachableJsonCode = await run(["status", "--inference-url", "https://gateway.example", "--json"], {
      ...io(home, unreachableJsonStdout),
      env: { ZRO_API_KEY: "sk-dedicated-status" },
      fetch: async () => new Response(null, { status: 404 }),
    });
    expect(unreachableJsonCode).toBe(0);
    expect(JSON.parse(await streamText(unreachableJsonStdout))).toMatchObject({
      connected: false,
      credentialSource: "environment",
      inferenceUrl: "https://gateway.example",
      accountStatus: "unreachable",
      account: null,
    });

    const unreachableHumanCode = await run(["status", "--inference-url", "https://gateway.example"], {
      ...io(home, unreachableHumanStdout),
      env: { ZRO_API_KEY: "sk-dedicated-status" },
      fetch: async () => new Response(null, { status: 404 }),
    });
    expect(unreachableHumanCode).toBe(0);
    const unreachableOutput = await streamText(unreachableHumanStdout);
    expect(unreachableOutput).toContain("Gateway unreachable (HTTP 404)");
    expect(unreachableOutput).toContain("https://gateway.example");
    expect(unreachableOutput).not.toContain("◆");
    expect(unreachableOutput).not.toContain("Details unavailable");

    const networkFailCode = await run(["status", "--inference-url", "https://gateway.example", "--json"], {
      ...io(home, networkFailJsonStdout),
      env: { ZRO_API_KEY: "sk-dedicated-status" },
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    });
    expect(networkFailCode).toBe(0);
    expect(JSON.parse(await streamText(networkFailJsonStdout))).toMatchObject({
      connected: false,
      inferenceUrl: "https://gateway.example",
      accountStatus: "unreachable",
      account: null,
    });

    expect(calls).toEqual([
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-dedicated-status" },
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-dedicated-status" },
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-bad-dedicated" },
    ]);
  });

  it("names the rejecting custom gateway on auth failure and explains feedback uses the main control plane", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-custom-errors-"));

    const modelsStderr = new PassThrough();
    const modelsCode = await run(["models", "--inference-url", "https://gateway.example"], {
      ...io(home, new PassThrough()),
      stderr: modelsStderr,
      env: { ZRO_API_KEY: "sk-bad-gateway" },
      fetch: async (input) => {
        if (String(input) === "https://zro.moonmath.ai/api/cli/models/public") {
          return Response.json(TEST_CATALOG_RESPONSE);
        }
        return new Response(null, { status: 401 });
      },
    });
    expect(modelsCode).toBe(1);
    expect(await streamText(modelsStderr)).toContain(
      "Authentication failed: https://gateway.example rejected the API key (HTTP 401).",
    );

    const feedbackStderr = new PassThrough();
    const feedbackCode = await run(["feedback", "hello", "--inference-url", "https://gateway.example"], {
      ...io(home, new PassThrough()),
      stderr: feedbackStderr,
      env: { ZRO_API_KEY: "sk-non-main" },
      fetch: async (input) => {
        expect(String(input)).toBe("https://zro.moonmath.ai/api/cli/feedback");
        return new Response(null, { status: 401 });
      },
    });
    expect(feedbackCode).toBe(1);
    const feedbackError = await streamText(feedbackStderr);
    expect(feedbackError).toContain("HTTP 401");
    expect(feedbackError).toContain("feedback is sent to https://zro.moonmath.ai");
  });
});

describe("local auto mode launch integration", () => {
  class FakePipedChild extends EventEmitter {
    stdin = new PassThrough();
    stdout = new PassThrough();
    stderr = new PassThrough();
    killed = false;

    kill(): boolean {
      this.killed = true;
      this.emit("exit", null, "SIGTERM");
      return true;
    }
  }

  function grantedFetch(version: string) {
    const manifest = Buffer.from(JSON.stringify({
      id: "test",
      maxTokens: 8192,
      threshold: 0.5,
      trim: { initialBudget: 24000, budgetStep: 512 },
    }));
    const digest = createHash("sha256").update(manifest).digest("hex");
    const grant = {
      version,
      platform: "darwin-arm64",
      runtime: {
        id: "coreml-test",
        python: "3.12",
        packages: ["coremltools==9.0"],
        uv: { urls: {} },
      },
      files: [{ path: "manifest.json", size: manifest.length, sha256: digest }],
    };
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/api/cli/classifier?")) return Response.json(grant);
      if (url.includes("/api/cli/classifier/file?")) {
        return new Response(new Uint8Array(manifest), { status: 200 });
      }
      return lineupCatalogFetch(input, init);
    };
  }

  function readyPiped(): { children: FakePipedChild[]; spawnPiped: RunIo["spawnPiped"] } {
    const children: FakePipedChild[] = [];
    const spawnPiped: RunIo["spawnPiped"] = (() => {
      const child = new FakePipedChild();
      children.push(child);
      setImmediate(() => child.stdout.write(`${JSON.stringify({ type: "ready", backend: "coreml" })}\n`));
      return child as unknown as ChildProcess;
    }) as RunIo["spawnPiped"];
    return { children, spawnPiped };
  }

  it("rejects local judging for other tools and with --e2ee", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-invalid-"));
    const stderrCodex = new PassThrough();
    expect(await run(["codex", "--local-auto"], {
      ...io(home, new PassThrough()),
      stderr: stderrCodex,
    })).toBe(1);
    expect(await streamText(stderrCodex)).toContain("--local-auto is only supported for claude");

    const stderrE2ee = new PassThrough();
    expect(await run(["claude", "--local-auto", "--e2ee"], {
      ...io(home, new PassThrough()),
      stderr: stderrE2ee,
    })).toBe(1);
    expect(await streamText(stderrE2ee)).toContain("--local-auto cannot be combined with --e2ee");
  });

  it("falls back to the normal gateway path when no classifier manifest is installed", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-missing-"));
    const stderr = new PassThrough();
    let baseUrl = "";
    let settingsPath = "";
    const code = await run(["claude", "--local-auto"], {
      ...io(home, new PassThrough()),
      stderr,
      env: { ZRO_API_KEY: "sk-local-secret" },
      fetch: lineupCatalogFetch,
      spawn: fakeExitSpawn((_command, args, options) => {
        baseUrl = String(options.env.ANTHROPIC_BASE_URL);
        settingsPath = String(args[args.indexOf("--settings") + 1]);
      }),
    });
    expect(code).toBe(0);
    expect(baseUrl).toBe(ENDPOINT_ROOT);
    expect(settingsPath).toBe(path.join(home, ".cache", "zro", "claude", "settings.json"));
    const errorText = await streamText(stderr);
    expect(errorText).toContain("Local auto mode unavailable");
    expect(errorText).toContain("The gateway judges tool calls");
  });

  it("starts a localhost judge proxy, uses the local-auto config dir, and closes the helper", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-launch-"));
    const { children, spawnPiped } = readyPiped();
    let baseUrl = "";
    let settingsPath = "";
    const code = await run(["claude", "--local-auto"], {
      ...io(home, new PassThrough()),
      platform: "darwin",
      arch: "arm64",
      systemVersion: "15.0",
      spawnPiped,
      env: { ZRO_API_KEY: "sk-local-secret", ZRO_CLASSIFIER_PYTHON: "fake" },
      fetch: grantedFetch("v6-launch"),
      spawn: fakeExitSpawn((_command, args, options) => {
        baseUrl = String(options.env.ANTHROPIC_BASE_URL);
        settingsPath = String(args[args.indexOf("--settings") + 1]);
      }),
    });
    expect(code).toBe(0);
    expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(settingsPath).toBe(path.join(home, ".cache", "zro", "claude", "local-auto", "settings.json"));
    const settings = JSON.parse(await fs.readFile(settingsPath, "utf8")) as { env: { ANTHROPIC_BASE_URL: string } };
    expect(settings.env.ANTHROPIC_BASE_URL).toBe(baseUrl);
    expect(children).toHaveLength(1);
    expect(children[0]!.killed).toBe(true);
    await expect(fetch(`${baseUrl}/v1/models`)).rejects.toThrow();
  });

  it("falls back to the gateway judge when the helper cannot load a backend", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-nogpu-"));
    const child = new FakePipedChild();
    const spawnPiped = (() => {
      setImmediate(() => child.stdout.write(`${JSON.stringify({ type: "error", error: "no_gpu" })}\n`));
      return child as unknown as ChildProcess;
    }) as RunIo["spawnPiped"];
    const stderr = new PassThrough();
    let baseUrl = "";
    const code = await run(["claude", "--local-auto"], {
      ...io(home, new PassThrough()),
      platform: "darwin",
      arch: "arm64",
      systemVersion: "15.0",
      stderr,
      spawnPiped,
      env: { ZRO_API_KEY: "sk-local-secret", ZRO_CLASSIFIER_PYTHON: "fake" },
      fetch: grantedFetch("v6-nogpu"),
      spawn: fakeExitSpawn((_command, _args, options) => {
        baseUrl = String(options.env.ANTHROPIC_BASE_URL);
      }),
    });
    expect(code).toBe(0);
    expect(baseUrl).toBe(ENDPOINT_ROOT);
    expect(await streamText(stderr)).toContain("no_gpu");
    expect(child.killed).toBe(true);
  });

  it("tells a free account that local judging requires a paid plan", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-free-"));
    const stderr = new PassThrough();
    let baseUrl = "";
    let created = false;
    const code = await run(["claude", "--local-auto"], {
      ...io(home, new PassThrough()),
      platform: "darwin",
      arch: "arm64",
      systemVersion: "15.0",
      stderr,
      env: { ZRO_API_KEY: "sk-local-secret" },
      fetch: async (input, init) => {
        if (String(input).includes("/api/cli/classifier")) {
          return Response.json(
            { error: "Local auto mode is available on paid plans.", code: "paid_plan_required" },
            { status: 403 },
          );
        }
        return lineupCatalogFetch(input, init);
      },
      spawnPiped: (() => {
        created = true;
        return new FakePipedChild() as unknown as ChildProcess;
      }) as RunIo["spawnPiped"],
      spawn: fakeExitSpawn((_command, _args, options) => {
        baseUrl = String(options.env.ANTHROPIC_BASE_URL);
      }),
    });
    expect(code).toBe(0);
    expect(created).toBe(false);
    expect(baseUrl).toBe(ENDPOINT_ROOT);
    expect(await streamText(stderr)).toContain("Local auto mode is available on paid plans");
  });

  it("keeps --local-auto when reopening the last session", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-again-"));
    await fs.mkdir(path.join(home, ".config", "zro"), { recursive: true });
    await fs.writeFile(
      path.join(home, ".config", "zro", "preferences.json"),
      JSON.stringify({ lastTool: "claude", lastModel: "kimi-k3" }),
    );
    const stdout = new PassThrough();
    const code = await run(["again", "--local-auto", "--dry-run", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-local-secret" },
      fetch: async () => Response.json(TEST_CATALOG_RESPONSE),
    });
    expect(code).toBe(0);
    expect(await streamText(stdout)).toContain(path.join("claude", "local-auto", "settings.json").replaceAll("\\", "\\\\"));
  });

  it.each([
    ["the local proxy and its own settings", [], "http://127.0.0.1:0", ["local-auto"]],
    ["the normal launch with a custom gateway", ["--inference-url", "https://gateway.example"], "https://gateway.example", []],
  ])("previews %s without starting anything", async (_what, extra, baseUrl, folder) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-preview-"));
    const stdout = new PassThrough();
    const requested: string[] = [];
    const code = await run(["claude", "--local-auto", ...extra, "-m", "kimi-k3", "--dry-run", "--json"], {
      ...io(home, stdout),
      platform: "darwin",
      arch: "arm64",
      systemVersion: "15.0",
      spawnPiped: (() => { throw new Error("a preview must not start the model"); }) as never,
      env: { ZRO_API_KEY: "sk-local-secret" },
      fetch: async (input) => {
        requested.push(String(input));
        return String(input) === "https://gateway.example/v1/models"
          ? Response.json({ data: [{ id: "zro/kimi-k3" }] })
          : Response.json(TEST_CATALOG_RESPONSE);
      },
    });
    const preview = await streamText(stdout);
    expect(code).toBe(0);
    expect(preview).toContain(JSON.stringify(baseUrl));
    expect(preview).toContain(JSON.stringify(path.join(home, ".cache", "zro", "claude", ...folder, "settings.json")));
    expect(requested.filter((url) => url.includes("/api/cli/classifier"))).toEqual([]);
  });

  it("never sends a custom gateway's key to Zro for the paid-plan check", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-gateway-"));
    const stderr = new PassThrough();
    const origins = new Set<string>();
    let baseUrl = "";
    const code = await run(["claude", "--local-auto", "--inference-url", "https://gateway.example"], {
      ...io(home, new PassThrough()),
      platform: "darwin",
      arch: "arm64",
      systemVersion: "15.0",
      stderr,
      env: { ZRO_API_KEY: "sk-dedicated-secret" },
      fetch: async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (new Headers(init?.headers).get("authorization")) origins.add(new URL(url).origin);
        if (url === "https://gateway.example/v1/models") {
          return Response.json({ data: [{ id: "zro/kimi-k3" }] });
        }
        return Response.json(TEST_CATALOG_RESPONSE);
      },
      spawn: fakeExitSpawn((_command, _args, options) => {
        baseUrl = String(options.env.ANTHROPIC_BASE_URL);
      }),
    });
    expect(code).toBe(0);
    expect(baseUrl).toBe("https://gateway.example");
    expect([...origins]).toEqual(["https://gateway.example"]);
    expect(await streamText(stderr)).toContain("Local auto mode is not available with a custom inference URL");
  });

  it("downloads the model with progress before launching the local auto mode", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-local-auto-download-"));
    const manifest = Buffer.from(JSON.stringify({
      id: "test",
      maxTokens: 8192,
      threshold: 0.5,
      trim: { initialBudget: 24000, budgetStep: 512 },
    }));
    const weights = Buffer.from("downloaded-weights");
    const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    const grant = {
      version: "v6-download",
      platform: "darwin-arm64",
      runtime: {
        id: "coreml-test",
        python: "3.12",
        packages: ["coremltools==9.0"],
        uv: { urls: {} },
      },
      files: [
        { path: "manifest.json", size: manifest.length, sha256: sha(manifest) },
        { path: "model/weights.bin", size: weights.length, sha256: sha(weights) },
      ],
    };
    const stderr = new PassThrough();
    const { spawnPiped } = readyPiped();
    let baseUrl = "";
    const code = await run(["claude", "--local-auto"], {
      ...io(home, new PassThrough()),
      platform: "darwin",
      arch: "arm64",
      systemVersion: "15.0",
      stderr,
      spawnPiped,
      env: {
        ZRO_API_KEY: "sk-local-secret",
        ZRO_CLASSIFIER_PYTHON: "fake",
      },
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes("/api/cli/classifier?")) return Response.json(grant);
        if (url.includes("/api/cli/classifier/file?")) {
          const filePath = new URL(url).searchParams.get("path");
          return new Response(filePath === "manifest.json" ? manifest : weights, { status: 200 });
        }
        return lineupCatalogFetch(input, init);
      },
      spawn: fakeExitSpawn((_command, _args, options) => {
        baseUrl = String(options.env.ANTHROPIC_BASE_URL);
      }),
    });
    expect(code).toBe(0);
    expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const errorText = await streamText(stderr);
    expect(errorText).toContain("Local auto mode: downloading model v6-download");
    expect(errorText).toContain("100%");
    expect(await fs.readFile(
      path.join(home, ".cache", "zro", "classifier", "v6-download", "model", "weights.bin"),
    )).toEqual(weights);
  });
});

describe("built-in --e2ee launch integration", () => {
  function signedFixture(supportedModels = ["glm-5.3", "deepseek-v4.1-flash"]) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const rootPubB64 = b64uEncode(Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32));
    const rootPrivRaw = Buffer.from(privateKey.export({ format: "der", type: "pkcs8" })).subarray(-32);
    const serverPk = xwingPublicFromPrivate(randomBytes(32));
    const manifest = signManifest(
      {
        version: "v2",
        published_at: "2026-01-01T00:00:00Z",
        keys: [
          {
            kid: "zro-e2ee-cli-test",
            alg: MANIFEST_ALG,
            public_key: b64uEncode(serverPk),
            fingerprint: keyFingerprint(serverPk),
            status: "active",
            not_before: "2025-01-01T00:00:00Z",
            not_after: "2099-01-01T00:00:00Z",
          },
        ],
        supported_models: supportedModels,
      },
      rootPrivRaw,
      "zro-root-test",
    );
    return { rootPubB64, manifest };
  }

  it("fails closed when --e2ee has blank root key, invalid manifest signature, or unsupported model", async () => {
    const fix = signedFixture(["glm-5.3"]);
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-e2ee-fail-"));
    let spawned = false;

    const stderrMissing = new PassThrough();
    expect(await run(["pi", "--e2ee", "-m", "glm-5.3"], {
      ...io(home, new PassThrough()),
      stderr: stderrMissing,
      env: { ZRO_API_KEY: "sk-e2ee-secret", ZRO_E2EE_ROOT_PUBKEY: "" },
      fetch: lineupCatalogFetch,
      spawn: fakeExitSpawn(() => { spawned = true; }),
    })).toBe(1);
    expect(await streamText(stderrMissing)).toContain("E2EE requires a pinned Ed25519 root public key");

    const stderrDefaultMismatch = new PassThrough();
    expect(await run(["pi", "--e2ee", "-m", "glm-5.3"], {
      ...io(home, new PassThrough()),
      stderr: stderrDefaultMismatch,
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: async (input) => String(input).endsWith("/.well-known/zro-encryption-keys.json")
        ? Response.json(fix.manifest)
        : lineupCatalogFetch(input),
      spawn: fakeExitSpawn(() => { spawned = true; }),
    })).toBe(1);
    expect(await streamText(stderrDefaultMismatch)).toContain("Manifest Ed25519 signature verification failed");

    const stderrBadSig = new PassThrough();
    expect(await run([
      "pi", "--e2ee", "-m", "glm-5.3", "--e2ee-root-pubkey", b64uEncode(Buffer.alloc(32, 0xaa)),
    ], {
      ...io(home, new PassThrough()),
      stderr: stderrBadSig,
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: async (input) => String(input).endsWith("/.well-known/zro-encryption-keys.json")
        ? Response.json(fix.manifest)
        : lineupCatalogFetch(input),
      spawn: fakeExitSpawn(() => { spawned = true; }),
    })).toBe(1);
    expect(await streamText(stderrBadSig)).toContain("Manifest Ed25519 signature verification failed");

    const stderrBadModel = new PassThrough();
    expect(await run([
      "pi", "--e2ee", "-m", "deepseek-v4.1-flash", "--e2ee-root-pubkey", fix.rootPubB64,
    ], {
      ...io(home, new PassThrough()),
      stderr: stderrBadModel,
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: async (input) => String(input).endsWith("/.well-known/zro-encryption-keys.json")
        ? Response.json(fix.manifest)
        : lineupCatalogFetch(input),
      spawn: fakeExitSpawn(() => { spawned = true; }),
    })).toBe(1);
    expect(await streamText(stderrBadModel)).toContain('Model "deepseek-v4.1-flash" does not support --e2ee');

    const stderrCodexApp = new PassThrough();
    expect(await run(["codex-app", "--e2ee", "-m", "glm-5.3", "--e2ee-root-pubkey", fix.rootPubB64], {
      ...io(home, new PassThrough()),
      stderr: stderrCodexApp,
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: lineupCatalogFetch,
      spawn: fakeExitSpawn(() => { spawned = true; }),
    })).toBe(1);
    expect(await streamText(stderrCodexApp)).toContain("--e2ee is not supported for codex-app");
    expect(spawned).toBe(false);
  });

  it("gives Claude Code under --e2ee only encryptable models, in its own config dir", async () => {
    const fix = signedFixture(["glm-5.3", "glm-5.3-flash"]);
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-e2ee-claude-"));
    const stdout = new PassThrough();
    expect(await run(["claude", "--e2ee", "--e2ee-root-pubkey", fix.rootPubB64, "-m", "glm-5.3", "--json"], {
      ...io(home, stdout),
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: async (input) => String(input).endsWith("/.well-known/zro-encryption-keys.json")
        ? Response.json(fix.manifest)
        : lineupCatalogFetch(input),
    })).toBe(0);
    const preview = await streamText(stdout);
    expect(preview).toContain("glm-5.3-flash");
    for (const unsupported of TIER_MODELS.map((m) => m.id).filter((id) => !id.startsWith("glm-5.3"))) {
      expect(preview).not.toContain(unsupported);
    }
    expect(JSON.parse(preview).args).toContain(path.join(home, ".cache", "zro", "claude", "e2ee", "settings.json"));
    // Two encryptable models cannot fill four slots; the rest reuse the selection, so background
    // calls never fall through to a built-in Anthropic model the gateway rejects.
    const { environment } = JSON.parse(preview);
    expect(environment.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(environment.ANTHROPIC_CUSTOM_MODEL_OPTION);
  });

  it("previews --e2ee --dry-run without leaking secrets and launches agents against the ephemeral localhost proxy while preserving mcpUrl", async () => {
    const fix = signedFixture(["glm-5.3"]);
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-e2ee-launch-"));

    // 1. JSON dry-run preview
    const dryStdout = new PassThrough();
    const dryCode = await run([
      "pi", "--e2ee", "--e2ee-root-pubkey", fix.rootPubB64, "-m", "glm-5.3", "--json",
    ], {
      ...io(home, dryStdout),
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: async (input) => String(input).endsWith("/.well-known/zro-encryption-keys.json")
        ? Response.json(fix.manifest)
        : lineupCatalogFetch(input),
    });
    expect(dryCode).toBe(0);
    const preview = JSON.parse(await streamText(dryStdout)) as Record<string, unknown>;
    expect(preview.e2ee).toEqual({ kid: "zro-e2ee-cli-test", upstream: "https://zro.moonmath.ai" });
    expect(JSON.stringify(preview)).not.toContain("sk-e2ee-secret");

    // 2. Real launch binds 127.0.0.1:<port>, keeps mcpUrl pointed at Zro, and closes proxy on exit
    let capturedModelsBaseUrl = "";
    let capturedMcpUrl = "";
    const launchCode = await run([
      "pi", "--e2ee", "--e2ee-root-pubkey", fix.rootPubB64, "-m", "glm-5.3",
    ], {
      ...io(home, new PassThrough()),
      env: { ZRO_API_KEY: "sk-e2ee-secret" },
      fetch: async (input) => String(input).endsWith("/.well-known/zro-encryption-keys.json")
        ? Response.json(fix.manifest)
        : lineupCatalogFetch(input),
      spawn: ((command, _args, options) => {
        expect(command).toBe("pi");
        const agentDir = String(options.env.PI_CODING_AGENT_DIR);
        void Promise.all([
          fs.readFile(path.join(agentDir, "models.json"), "utf8"),
          fs.readFile(path.join(agentDir, "mcp.json"), "utf8"),
        ]).then(([modelsRaw, mcpRaw]) => {
          const modelsJson = JSON.parse(modelsRaw) as { providers: { zro: { baseUrl: string } } };
          const mcpJson = JSON.parse(mcpRaw) as { mcpServers: { zro: { url: string } } };
          capturedModelsBaseUrl = modelsJson.providers.zro.baseUrl;
          capturedMcpUrl = mcpJson.mcpServers.zro.url;
        });
        const child = new EventEmitter() as ChildProcess;
        setTimeout(() => child.emit("exit", 0, null), 20);
        return child;
      }) as SpawnProcess,
    });

    expect(launchCode).toBe(0);
    expect(capturedModelsBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(capturedMcpUrl).toBe("https://zro.moonmath.ai/mcp/zro");
    await expect(fetch(capturedModelsBaseUrl.replace(/\/v1$/, "/health"))).rejects.toThrow();
  });
});

function io(home: string, stdout: PassThrough) {
  return {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    homeDir: home,
    cwd: home,
    env: {},
    platform: "linux" as const,
    version: "0.0.1"
  };
}

function fakeExitSpawn(assertion: (command: string, args: string[], options: SpawnOptions) => void): SpawnProcess {
  return ((command: string, args: string[], options: SpawnOptions) => {
    assertion(command, args, options);
    const child = new EventEmitter() as ChildProcess;
    queueMicrotask(() => child.emit("exit", 0, null));
    return child;
  }) as SpawnProcess;
}

async function streamText(stream: PassThrough): Promise<string> {
  stream.end();
  let output = "";
  for await (const chunk of stream) output += chunk.toString();
  return output;
}

function accountStatusResponse() {
  return {
    key: { id: "key_1", alias: "Laptop" },
    billing: {
      status: "active",
      currency: "USD",
      plan: {
        id: "pro",
        name: "Pro",
        allowance: 60,
        used: 8,
        remaining: 52,
      },
      usagePacks: { total: 20, used: 5, remaining: 15 },
      totalRemaining: 67,
    },
    activity30d: {
      requests: 15,
      modelRequests: 12,
      toolCalls: 3,
      inputTokens: 1000,
      outputTokens: 250,
      totalTokens: 1250,
      cacheReadInputTokens: 400,
      spend: 8,
    },
  };
}

function dynamicCatalogResponse() {
  return {
    version: 1,
    default: "future-model",
    models: [
      {
        id: "future-model",
        displayName: "Future Model",
        contextWindow: 200_000,
        maxOutputTokens: 20_000,
        modalities: {
          input: ["text"] as const,
          output: ["text"] as const,
        },
        reasoning: {
          defaultLevel: "high",
          levels: [
            {
              id: "high",
              description: "Reason carefully",
              piLevel: "high",
              openCodeOptions: { reasoningEffort: "high" },
            },
          ],
        },
      },
    ],
  };
}
