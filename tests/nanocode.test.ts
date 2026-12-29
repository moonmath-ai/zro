import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { BASE_URL, MCP_URL } from "../src/engine/constants.js";
import { nanocodeTool } from "../src/engine/tools/nanocode.js";
import type { LaunchContext } from "../src/engine/types.js";
import { TEST_MODELS } from "./fixtures.js";

describe("Nanocode adapter", () => {
  const home = path.join("/tmp/zro-nanocode-test", "session", "nanocode");

  it("points an isolated Nanocode at Zro with the MCP server", async () => {
    const plan = await nanocodeTool.launch(context({ model: "deepseek-v4.1-flash" }));

    expect(plan.command).toBe("nanocode");
    expect(plan.args.slice(0, 4)).toEqual(["--harness", "codex", "--model", "deepseek-v4.1-flash"]);
    expect(plan.env).toMatchObject({
      NANOCODE_HOME: home,
      CODEX_HOME: path.join(home, "codex"),
      NANOCODE_OPENAI_BASE_URL: BASE_URL,
      NANOCODE_OPENAI_API_KEY: "sk-nanocode-secret",
      NANOCODE_NO_TEMPO_TOOLS: "true",
    });
    expect(plan.files?.[0].path).toBe(path.join(home, "mcp.json"));
    expect(JSON.parse(String(plan.files?.[0].contents)).mcpServers.zro).toEqual({
      type: "http",
      url: MCP_URL,
      headers: { Authorization: "Bearer sk-nanocode-secret" },
    });
  });

  it("sends glm-5.3 under its zro/ alias and passes its context window", async () => {
    const plan = await nanocodeTool.launch(context({ model: "glm-5.3" }));
    const window = String(TEST_MODELS.find((model) => model.id === "glm-5.3")!.contextWindow);

    expect(plan.model).toBe("glm-5.3");
    expect(plan.args).toEqual([
      "--harness", "codex", "--model", "zro/glm-5.3", "--context-window", window,
    ]);
  });

  it("writes no MCP server when web tools are off", async () => {
    const plan = await nanocodeTool.launch(context({ mcpUrl: null }));

    expect(plan.files).toEqual([]);
  });
});

function context(overrides: Partial<LaunchContext>): LaunchContext {
  return {
    apiKey: "sk-nanocode-secret",
    apiKeySource: "stored",
    inferenceRoot: "https://zro.moonmath.ai",
    inferenceBaseUrl: BASE_URL,
    mcpUrl: MCP_URL,
    env: {},
    model: "glm-5.3",
    models: TEST_MODELS,
    extraArgs: [],
    homeDir: "/tmp/zro-nanocode-test",
    cwd: "/tmp/zro-nanocode-test",
    tempDir: path.join("/tmp/zro-nanocode-test", "session"),
    platform: "linux",
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    ...overrides,
  };
}
