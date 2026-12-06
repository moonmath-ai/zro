export const DEFAULT_ENDPOINT_ROOT = "https://zro.moonmath.ai";
export const ENDPOINT_ROOT = DEFAULT_ENDPOINT_ROOT;
export const BASE_URL = `${DEFAULT_ENDPOINT_ROOT}/v1`;
export const MCP_URL = `${DEFAULT_ENDPOINT_ROOT}/mcp/zro`;
export const ZRO_ENV_KEY = "ZRO_API_KEY";
export const ZRO_QUEUE_HEADER = "x-zro-queue";
export const NO_AUTH_PLACEHOLDER_KEY = "zro-no-auth";
export const PROVIDER_ID = "zro";
export const PROVIDER_NAME = "Zro";

export function withZroQueueHeader(
  headers: Record<string, unknown>,
  queue: string,
): Record<string, unknown> {
  const next = { ...headers };
  delete next[ZRO_QUEUE_HEADER];
  if (queue !== "normal") next[ZRO_QUEUE_HEADER] = queue;
  return next;
}

export interface ZroReasoningLevel {
  id: string;
  description: string;
  codexEffort?: string;
  piLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  openCodeOptions: Readonly<Record<string, unknown>>;
}

export interface ZroReasoningConfig {
  defaultLevel: string;
  levels: readonly ZroReasoningLevel[];
}

export type ZroModality = "text" | "image" | "video" | "audio" | "pdf";

export interface ZroModalities {
  input: readonly ZroModality[];
  output: readonly ZroModality[];
}

export interface ZroModel {
  id: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  modalities: ZroModalities;
  reasoning: ZroReasoningConfig;
}

/** True when a model accepts non-text input (image/video/audio/pdf). */
export function supportsAttachments(model: Pick<ZroModel, "modalities">): boolean {
  return model.modalities.input.some((modality) => modality !== "text");
}

export const SUPPORTED_TOOLS = ["claude", "codex", "codex-app", "grok", "kilo", "omp", "opencode", "opencode2", "hermes", "openclaw", "pi", "prime"] as const;
