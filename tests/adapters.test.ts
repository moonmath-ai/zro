import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { claudeTool } from "../src/engine/tools/claude.js";
import { codexAppTool, codexTool } from "../src/engine/tools/codex.js";
import { grokTool } from "../src/engine/tools/grok.js";
import { hermesTool } from "../src/engine/tools/hermes.js";
import { kiloTool } from "../src/engine/tools/kilo.js";
import { ompTool } from "../src/engine/tools/omp.js";
import { openClawTool } from "../src/engine/tools/openclaw.js";
import { opencodeTool } from "../src/engine/tools/opencode.js";
import { opencode2Tool } from "../src/engine/tools/opencode2.js";
import { piTool } from "../src/engine/tools/pi.js";
import { primeTool } from "../src/engine/tools/prime.js";
import type { ToolModule } from "../src/engine/types.js";
import { run } from "../src/run.js";
import { catalogFetch, TEST_MODELS } from "./fixtures.js";

const GATEWAY_ROOT = "https://gateway.example";
const GATEWAY_BASE_URL = `${GATEWAY_ROOT}/v1`;
const GATEWAY_MCP_URL = `${GATEWAY_ROOT}/mcp/zro`;

const allTools: readonly ToolModule[] = [
  claudeTool,
  codexTool,
  codexAppTool,
  grokTool,
  hermesTool,
  kiloTool,
  ompTool,
  openClawTool,
  opencodeTool,
  opencode2Tool,
  piTool,
  primeTool,
];

const adapters = [
  ["codex", "codex"],
  ["codex-app", "codex"],
  ["codex-security", "codex-security"],
  ["hermes", "hermes"],
  ["openclaw", "openclaw"],
  ["opencode", "opencode"],
  ["opencode2", "opencode2"],
  ["pi", "pi"],
  ["prime", "prime-agent"]
] as const;

describe("tool adapters", () => {
  it.each(adapters)("builds a secret-safe %s session plan", async (tool, executable) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), `zro-${tool}-`));
    const stdout = new PassThrough();
    const code = await run([tool, "--json"], {
      stdin: new PassThrough(),
      stdout,
      stderr: new PassThrough(),
      homeDir: home,
      cwd: home,
      env: { ZRO_API_KEY: "sk-adapter-secret", XDG_CONFIG_HOME: path.join(home, ".config") },
      platform: "linux",
      fetch: catalogFetch(503),
    });

    expect(code).toBe(0);
    const text = await streamText(stdout);
    const plan = JSON.parse(text) as {
      tool: string;
      command: string;
      model: string;
      environment: Record<string, string>;
    };
    expect(plan).toMatchObject({ tool, command: executable, model: "glm-5.3" });
    expect(text).not.toContain("sk-adapter-secret");
  });

  it.each(allTools.map((tool) => [tool.id, tool] as const))(
    "points %s at an authenticated custom gateway and its MCP endpoint",
    async (_id, tool) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), `zro-gateway-${tool.id}-`));
      const plan = await tool.launch({
        apiKey: "sk-gateway-secret",
        apiKeySource: "env",
        inferenceRoot: GATEWAY_ROOT,
        inferenceBaseUrl: GATEWAY_BASE_URL,
        mcpUrl: GATEWAY_MCP_URL,
        env: {},
        model: "glm-5.3",
        models: TEST_MODELS,
        extraArgs: [],
        homeDir: home,
        cwd: home,
        tempDir: path.join(home, "session"),
        platform: "linux",
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });

      const files = (plan.files ?? []).map((file) => String(file.contents)).join("\n");
      const envText = JSON.stringify(plan.env);
      if (tool.id === "claude") {
        expect(plan.env?.ANTHROPIC_BASE_URL).toBe(GATEWAY_ROOT);
        expect(plan.env?.ANTHROPIC_AUTH_TOKEN).toBe("sk-gateway-secret");
        expect(plan.args).toContain("--mcp-config");
      } else {
        expect(plan.env?.ZRO_API_KEY).toBe("sk-gateway-secret");
        expect(files + envText).toContain(GATEWAY_BASE_URL);
      }
      expect(files + envText).toContain(GATEWAY_MCP_URL);
      expect(files + envText).toMatch(/Authorization|bearer_token_env_var/);
    },
  );
});

async function streamText(stream: PassThrough): Promise<string> {
  stream.end();
  let output = "";
  for await (const chunk of stream) output += chunk.toString();
  return output;
}
