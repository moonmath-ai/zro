import path from "node:path";
import { PROVIDER_ID, ZRO_ENV_KEY, withZroQueueHeader, type ZroModel } from "../constants.js";import { readConfig } from "../files.js";
import { yamlSerializer } from "../serializers.js";
import type { ApiKeySource, ToolModule } from "../types.js";
import { asPlainObject } from "./helpers.js";

export const hermesTool: ToolModule = {
  id: "hermes",
  label: "Hermes",
  async launch(ctx) {
    const tempHome = path.join(ctx.tempDir, "home");
    const filePath = path.join(tempHome, ".hermes", "config.yaml");
    const existing = await readConfig(path.join(ctx.homeDir, ".hermes", "config.yaml"), yamlSerializer);
    const nextConfig = buildHermesConfig(
      existing,
      ctx.apiKey,
      ctx.apiKeySource,
      ctx.models,
      ctx.model,
      ctx.queue,
      ctx.inferenceBaseUrl,
      ctx.mcpUrl,
      ctx.noAuth,
    );    return {
      tool: "hermes",
      label: "Hermes",
      model: ctx.model,
      command: "hermes",
      args: ["--provider", PROVIDER_ID, "--model", ctx.model, ...ctx.extraArgs],
      env: {
        HOME: tempHome,
        // Hermes resolves its home from HERMES_HOME on every platform; on Windows the
        // $HOME override above is ignored (%LOCALAPPDATA%\hermes is the default), so
        // without this the generated provider config is never loaded.
        HERMES_HOME: path.join(tempHome, ".hermes"),
        [ZRO_ENV_KEY]: ctx.apiKey
      },
      files: [{
        path: filePath,
        contents: yamlSerializer.stringify(nextConfig)
      }],
      message: "Launch Hermes with Zro"
    };
  }
};

function buildHermesConfig(
  existing: Record<string, unknown>,
  apiKey: string,
  apiKeySource: ApiKeySource,
  modelSpecs: readonly ZroModel[],
  selectedModel: string,
  queue: string,
  baseUrl: string,
  mcpUrl: string,
  noAuth: boolean,): Record<string, unknown> {
  const next = { ...existing };
  const providers = Array.isArray(next.custom_providers) ? [...next.custom_providers] : [];
  const providerIndex = providers.findIndex((entry) => asPlainObject(entry)?.name === PROVIDER_ID);
  const existingProvider = providerIndex >= 0 ? asPlainObject(providers[providerIndex]) ?? {} : {};
  const models = { ...(asPlainObject(existingProvider.models) ?? {}) };
  for (const model of modelSpecs) {
    models[model.id] = {
      ...(asPlainObject(models[model.id]) ?? {}),
      context_length: model.contextWindow
    };
  }

  const provider: Record<string, unknown> = {
    ...existingProvider,
    name: PROVIDER_ID,
    base_url: baseUrl,
    api_mode: "chat_completions",
    models
  };

  if (apiKeySource === "env") {
    delete provider.api_key;
    provider.key_env = ZRO_ENV_KEY;
  } else {
    delete provider.key_env;
    provider.api_key = apiKey;
  }

  if (providerIndex >= 0) {
    providers[providerIndex] = provider;
  } else {
    providers.push(provider);
  }

  const mcpServers = { ...(asPlainObject(next.mcp_servers) ?? {}) };
  if (noAuth && !mcpUrl) {
    delete mcpServers[PROVIDER_ID];
    if (Object.keys(mcpServers).length) next.mcp_servers = mcpServers;
    else delete next.mcp_servers;
  } else {
    const existingMcpServer = asPlainObject(mcpServers[PROVIDER_ID]) ?? {};
    const { Authorization: _staleAuthorization, ...existingHeaders } = asPlainObject(existingMcpServer.headers) ?? {};
    mcpServers[PROVIDER_ID] = {
      ...existingMcpServer,
      url: mcpUrl,
      enabled: true,
      headers: {
        ...existingHeaders,
        ...(noAuth ? {} : { Authorization: `Bearer \${${ZRO_ENV_KEY}}` })
      },
      tools: {
        ...(asPlainObject(existingMcpServer.tools) ?? {}),
        include: ["zro-web_search"],
        resources: false,
        prompts: false
      }
    };
    next.mcp_servers = mcpServers;
  }

  const existingModelConfig = asPlainObject(next.model) ?? {};
  // Hermes' per-launch output cap is top-level model.max_tokens (provider
  // entries accept only context_length). Unknown selections keep any user value.
  const selectedSpec = modelSpecs.find((model) => model.id === selectedModel);
  next.model = {
    ...existingModelConfig,
    default_headers: withZroQueueHeader({
      ...(asPlainObject(existingModelConfig.default_headers) ?? {}),
      "User-Agent": "hermes",
    }, queue),
    ...(selectedSpec ? { max_tokens: selectedSpec.maxOutputTokens } : {})
  };
  next.custom_providers = providers;
  return next;
}
