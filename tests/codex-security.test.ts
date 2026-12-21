import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { codexSecurityTool } from "../src/engine/tools/codex.js";
import { TEST_MODELS } from "./fixtures.js";
import type { LaunchContext } from "../src/engine/types.js";

const HOME = "/home/tester";
const PROFILE = ["--codex", 'profile="zro"', "--model", "glm-5.3"];
const SKILL = [
  "--codex", 'model_provider="zro"',
  "--codex",
  'model_providers.zro={ name = "Zro", base_url = "https://zro.moonmath.ai/v1", wire_api = "responses", env_key = "ZRO_API_KEY", supports_websockets = false }',
  "--model", "glm-5.3",
  "--auth", "api-key"
];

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
    expect(profile).toContain("[features]\nshell_snapshot = false");
    expect(files.get(path.join(codexHome, "config.toml"))).toBe(profile);
    expect(files.has(path.join(codexHome, "zro-models.json"))).toBe(true);
    expect([...files.values()].join("\n")).not.toContain("sk-cs-secret");
    expect(plan.files?.every((file) => !file.persistent)).toBe(true);
  });

  it("keeps --e2ee scans on the E2EE profile and closes that profile elsewhere", async () => {
    const codexHome = path.join(HOME, "session", "codex-security");
    const e2eeProfile = path.join(codexHome, "zro-e2ee.config.toml");
    const plain = await codexSecurityTool.launch(context(["scan", "."]));
    const closed = String(plain.files?.find((file) => file.path === e2eeProfile)?.contents);
    expect(closed).toContain('base_url = "http://127.0.0.1:9/v1"');
    expect(closed).toContain('env_key = "ZRO_E2EE_SESSION_REQUIRED"');
    expect(closed).not.toContain("mcp_servers");

    const e2ee = await codexSecurityTool.launch({
      ...context(["scan", "."]),
      e2ee: true,
      inferenceBaseUrl: "http://127.0.0.1:4567/v1"
    });
    const files = new Map((e2ee.files ?? []).map((file) => [file.path, String(file.contents)]));
    expect(e2ee.args?.slice(0, 3)).toEqual(["scan", "--codex", 'profile="zro-e2ee"']);
    expect(files.get(e2eeProfile)).toContain('base_url = "http://127.0.0.1:4567/v1"');
    expect(files.get(path.join(codexHome, "zro.config.toml"))).toBe(files.get(e2eeProfile));
  });

  it("refuses commands that would leave Zro", async () => {
    await expect(codexSecurityTool.launch(context(["dedupe", "--scan", "latest"]))).rejects.toThrow(/embeddings/);
    await expect(codexSecurityTool.launch(context(["install-hook", "."]))).rejects.toThrow(/zro cs -- scan/);
    expect((await codexSecurityTool.launch(context(["install-hook", "--help"]))).args).toEqual(["install-hook", "--help"]);
  });

  it("refuses leading options it cannot place", async () => {
    await expect(codexSecurityTool.launch(context(["--mcp"]))).rejects.toThrow(/after the codex-security command/);
    await expect(codexSecurityTool.launch(context(["--verbose", "scan", "."]))).rejects.toThrow(/--verbose/);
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
    expect(plan.privateDirs).toEqual([path.join(HOME, ".config", "zro", "codex-security")]);
    const xdg = await codexSecurityTool.launch(context([], { XDG_CONFIG_HOME: "/xdg" }));
    expect(xdg.env?.CODEX_SECURITY_STATE_DIR).toBe(path.join("/xdg", "zro", "codex-security"));
  });

  it.each([
    [["scan", "."], ["scan", ...PROFILE, "--auth", "api-key", "."]],
    [["policy", "."], ["policy", ...PROFILE, "--auth", "api-key", "."]],
    [["scan-components", "--auto"], ["scan-components", ...PROFILE, "--auth", "api-key", "--auto"]],
    [["patch", "F-1"], ["patch", ...SKILL, "F-1"]],
    [["validate", "f.json"], ["validate", ...SKILL, "f.json"]],
    [["verify-fix", "F-1"], ["verify-fix", ...SKILL, "F-1"]],
    [["bulk-scan", "--csv", "r.csv"], ["bulk-scan", ...PROFILE, "--csv", "r.csv"]],
    [["classify-severity", "--scan", "latest"], ["classify-severity", "--model", "glm-5.3", "--scan", "latest"]],
    [["scan", "import", "f.csv"], ["scan", "import", "f.csv"]],
    [["--json", "scan", "."], ["--json", "scan", ...PROFILE, "--auth", "api-key", "."]],
    [["--format", "json", "patch", "F-1"], ["--format", "json", "patch", ...SKILL, "F-1"]],
    [["--format=json", "classify-severity"], ["--format=json", "classify-severity", "--model", "glm-5.3"]],
    [["patch", "--resume-pr", "b"], ["patch", "--resume-pr", "b"]],
    [["patch", "--host"], ["patch", "--host"]],
    [["scan", "--host", "--diff", "main"], ["scan", "--host", "--diff", "main"]],
    [["validate", "--records"], ["validate", "--records"]],
    [["classify-severity", "--records"], ["classify-severity", "--records"]],
    [["validate", "--scan", "latest", "-c", "p.yml"], ["validate", "--scan", "latest", "-c", "p.yml"]],
    [["--version"], ["--version"]],
    [["scans", "rerun"], ["scans", "rerun"]],
    [["findings"], ["findings"]],
    [["scans", "match", "--all"], ["scans", "match", "--all"]],
    [["dedupe", "--records"], ["dedupe", "--records"]],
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
