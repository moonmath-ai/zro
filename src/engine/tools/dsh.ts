import path from "node:path";
import YAML from "yaml";
import {
  BASE_URL,
  MCP_URL,
  PROVIDER_ID,
  PROVIDER_NAME,
  ZRO_ENV_KEY,
  type ZroModel,
} from "../constants.js";
import type { ToolModule } from "../types.js";

const DSH_MCP_SERVER_NAME = PROVIDER_ID;
const DSH_INPUT_MODALITIES = new Set(["text", "image"]);

export const dshTool: ToolModule = {
  id: "dsh",
  label: "DeepSeek Harness",
  async launch(ctx) {
    // DSH_HOME holds sessions, workspaces and UI settings, so it outlives the launch. It stays apart
    // from the user's own ~/.dsh. Zro's config is a per-launch overlay passed with --patch.
    const configRoot = ctx.env.XDG_CONFIG_HOME || path.join(ctx.homeDir, ".config");
    const dshHome = path.join(configRoot, "zro", "dsh");
    const patchPath = path.join(ctx.tempDir, "dsh", "zro.patch.yml");
    return {
      tool: "dsh",
      label: "DeepSeek Harness",
      model: ctx.model,
      command: "dsh",
      args: dshArgs(patchPath, ctx.extraArgs),
      env: {
        DSH_HOME: dshHome,
        [ZRO_ENV_KEY]: ctx.apiKey,
        DO_NOT_TRACK: "1"
      },
      files: [
        {
          path: patchPath,
          contents: buildDshPatch(ctx.model, ctx.models, {
            baseUrl: ctx.inferenceBaseUrl,
            mcpUrl: ctx.mcpUrl
          })
        }
      ],
      message: "Launch DeepSeek Harness with Zro"
    };
  }
};

/** Boots the web profile unless the user's own arguments already name one. */
function dshArgs(patchPath: string, extraArgs: readonly string[]): string[] {
  const [first, ...rest] = extraArgs;
  // `dsh plugin` manages a profile's packages and takes no overlay.
  if (first === "plugin") return [...extraArgs];
  const overlay = ["--patch", patchPath];
  if (first !== undefined && !first.startsWith("-")) return [first, ...overlay, ...rest];
  const namesProfile = extraArgs.some((arg) => arg === "--profile" || arg.startsWith("--profile="));
  return namesProfile ? [...overlay, ...extraArgs] : ["web", ...overlay, ...extraArgs];
}

export function buildDshPatch(
  model: string,
  modelSpecs: readonly ZroModel[],
  options: { baseUrl?: string; mcpUrl?: string | null } = {}
): string {
  const entries: unknown[] = [
    {
      id: "agent-default-model",
      config: {
        provider: PROVIDER_ID,
        model
      }
    },
    {
      id: "llm-pi-ai",
      config: {
        providers: {
          [PROVIDER_ID]: {
            displayName: PROVIDER_NAME,
            apiKeyEnv: ZRO_ENV_KEY,
            api: "openai-completions",
            baseURL: options.baseUrl ?? BASE_URL,
            compat: {
              supportsDeveloperRole: false,
              supportsReasoningEffort: modelSpecs.some((model) => model.reasoning.levels.length > 0),
              maxTokensField: "max_tokens"
            },
            models: modelSpecs.map(dshModel)
          }
        }
      }
    }
  ];

  // null means the launch turned Zro's web tools off.
  if (options.mcpUrl !== null) {
    const authorization = new YAML.Scalar(`"Bearer " + process.env.${ZRO_ENV_KEY}`);
    authorization.tag = "!!js";
    entries.push({
      insert: [
        {
          id: `${PROVIDER_ID}-mcp`,
          name: "@deepseek-ai/dsh-mcp-client",
          config: {
            transport: "streamable-http",
            serverName: DSH_MCP_SERVER_NAME,
            url: options.mcpUrl ?? MCP_URL,
            headers: { Authorization: authorization }
          }
        }
      ]
    });
  }

  return new YAML.Document(entries).toString({ lineWidth: 0 });
}

function dshModel(model: ZroModel): Record<string, unknown> {
  const input = model.modalities.input.filter((modality) => DSH_INPUT_MODALITIES.has(modality));
  const reasoningEfforts = Object.fromEntries(
    model.reasoning.levels.map((level) => [level.piLevel, level.id])
  );

  return {
    id: model.id,
    name: model.displayName,
    contextWindow: model.contextWindow,
    maxTokens: model.maxOutputTokens,
    input: input.length ? input : ["text"],
    ...(model.reasoning.levels.length ? { reasoningEfforts } : { reasoningEfforts: false })
  };
}
