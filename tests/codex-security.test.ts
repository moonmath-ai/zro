import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { codexSecurityTool } from "../src/engine/tools/codex.js";
import { TEST_MODELS } from "./fixtures.js";
import type { LaunchContext } from "../src/engine/types.js";

const HOME = "/home/tester";
const PROFILE = ["--codex", 'profile="zro"', "--model", "glm-5.3"];

describe("codex-security launch", () => {
  it("writes the Zro provider to both the scan profile and config.toml without the key", async () => {
    const plan = await codexSecurityTool.launch(context());
    const codexHome = path.join(HOME, "session", "codex-security");

    expect(plan.command).toBe("codex-security");
    const files = new Map((plan.files ?? []).map((file) => [file.path, String(file.contents)]));
    const profile = files.get(path.join(codexHome, "zro.config.toml"));
    expect(profile).toContain('model_provider = "zro"');
    expect(profile).toContain('base_url = "https://zro.moonmath.ai/v1"');
    expect(profile).toContain('env_key = "ZRO_API_KEY"');
    expect(files.get(path.join(codexHome, "config.toml"))).toBe(profile);
    expect(files.has(path.join(codexHome, "zro-models.json"))).toBe(true);
    expect([...files.values()].join("\n")).not.toContain("sk-cs-secret");
    expect(plan.files?.every((file) => !file.persistent)).toBe(true);
  });

  it("isolates CODEX_HOME, keeps scan state persistent and blanks OpenAI keys", async () => {
    const plan = await codexSecurityTool.launch(context());

    expect(plan.env).toEqual({
      CODEX_HOME: path.join(HOME, "session", "codex-security"),
      CODEX_SECURITY_STATE_DIR: path.join(HOME, ".config", "zro", "codex-security"),
      CODEX_SECURITY_NO_UPDATE_NOTICE: "1",
      ZRO_API_KEY: "sk-cs-secret",
      OPENAI_API_KEY: "",
      CODEX_API_KEY: ""
    });
    const xdg = await codexSecurityTool.launch(context([], { XDG_CONFIG_HOME: "/xdg" }));
    expect(xdg.env?.CODEX_SECURITY_STATE_DIR).toBe(path.join("/xdg", "zro", "codex-security"));
  });

  it.each([
    [["scan", "."], ["scan", ...PROFILE, "--auth", "api-key", "."]],
    [["patch", "F-1"], ["patch", ...PROFILE, "--auth", "api-key", "F-1"]],
    [["bulk-scan", "--csv", "r.csv"], ["bulk-scan", ...PROFILE, "--csv", "r.csv"]],
    [["classify-severity", "--scan", "latest"], ["classify-severity", "--model", "glm-5.3", "--scan", "latest"]],
    [["scan", "import", "f.csv"], ["scan", "import", "f.csv"]],
    [["scans", "rerun"], ["scans", "rerun"]],
    [["findings"], ["findings"]],
    [["--help"], ["--help"]],
    [[], []]
  ])("passes %j as %j", async (extraArgs, expected) => {
    const plan = await codexSecurityTool.launch(context(extraArgs));
    expect(plan.args).toEqual(expected);
  });
});

function context(extraArgs: string[] = [], env: NodeJS.ProcessEnv = {}): LaunchContext {
  return {
    apiKey: "sk-cs-secret",
    apiKeySource: "env",
    inferenceRoot: "https://zro.moonmath.ai",
    inferenceBaseUrl: "https://zro.moonmath.ai/v1",
    mcpUrl: "https://zro.moonmath.ai/mcp/zro",
    noAuth: false,
    env,
    model: "glm-5.3",
    models: TEST_MODELS,
    extraArgs,
    homeDir: HOME,
    cwd: HOME,
    tempDir: path.join(HOME, "session"),
    platform: "linux",
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough()
  };
}
