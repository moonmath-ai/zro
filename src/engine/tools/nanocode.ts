import path from "node:path";
import { PROVIDER_ID, ZRO_ENV_KEY } from "../constants.js";
import { jsonSerializer } from "../serializers.js";
import type { ToolModule } from "../types.js";

const WIRE_MODEL_IDS: Readonly<Record<string, string>> = { "glm-5.3": `${PROVIDER_ID}/glm-5.3` };
const BUILT_IN_MODELS = new Set(["kimi-k3"]);

export const nanocodeTool: ToolModule = {
  id: "nanocode",
  label: "Nanocode",
  async launch(ctx) {
    const home = path.join(ctx.tempDir, "nanocode");
    const model = WIRE_MODEL_IDS[ctx.model] ?? ctx.model;
    const spec = ctx.models.find((candidate) => candidate.id === ctx.model);
    const contextWindow = spec && !BUILT_IN_MODELS.has(model)
      ? ["--context-window", String(spec.contextWindow)]
      : [];
    return {
      tool: "nanocode",
      label: "Nanocode",
      model: ctx.model,
      command: "nanocode",
      args: ["--harness", "codex", "--model", model, ...contextWindow, ...ctx.extraArgs],
      env: {
        NANOCODE_HOME: home,
        CODEX_HOME: path.join(home, "codex"),
        NANOCODE_OPENAI_BASE_URL: ctx.inferenceBaseUrl,
        NANOCODE_OPENAI_API_KEY: ctx.apiKey,
        [ZRO_ENV_KEY]: ctx.apiKey,
        NANOCODE_NO_TEMPO_TOOLS: "true",
        DO_NOT_TRACK: "1"
      },
      files: ctx.mcpUrl === null ? [] : [
        {
          path: path.join(home, "mcp.json"),
          contents: jsonSerializer.stringify({
            mcpServers: {
              [PROVIDER_ID]: {
                type: "http",
                url: ctx.mcpUrl,
                headers: { Authorization: `Bearer ${ctx.apiKey}` }
              }
            }
          })
        }
      ],
      message: "Launch Nanocode with Zro"
    };
  }
};
