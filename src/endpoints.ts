import { DEFAULT_ENDPOINT_ROOT } from "./engine/constants.js";

export interface ResolvedInference {
  root: string;
  baseUrl: string;
  isOverride: boolean;
}

export function normalizeInferenceRoot(value: string, label = "inference URL"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${label}: ${value}. Use an http(s) URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Invalid ${label}: ${value}. Use an http(s) URL.`);
  }
  if (url.search || url.hash) {
    throw new Error(`Invalid ${label}: ${value}. Remove the query string and fragment.`);
  }

  let pathname = url.pathname.replace(/\/+$/, "");
  if (/\/v1$/i.test(pathname)) pathname = pathname.slice(0, -3);
  pathname = pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

export function resolveInference(
  env: NodeJS.ProcessEnv,
  flagValue?: string,
): ResolvedInference {
  const explicit = flagValue ?? env.ZRO_INFERENCE_URL;
  const raw = explicit ?? env.ZRO_ENDPOINT_ROOT ?? DEFAULT_ENDPOINT_ROOT;
  const root = normalizeInferenceRoot(raw);
  return { root, baseUrl: `${root}/v1`, isOverride: Boolean(explicit) };
}

export function resolveControlPlaneRoot(env: NodeJS.ProcessEnv): string {
  return normalizeInferenceRoot(
    env.ZRO_AUTH_URL || env.ZRO_ENDPOINT_ROOT || DEFAULT_ENDPOINT_ROOT,
    "control-plane URL",
  );
}

export function isCustomInferenceRoot(
  inferenceRoot: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!inferenceRoot) return false;
  const normalized = normalizeInferenceRoot(inferenceRoot);
  const defaultRoot = normalizeInferenceRoot(env.ZRO_ENDPOINT_ROOT ?? DEFAULT_ENDPOINT_ROOT);
  return normalized !== defaultRoot && normalized !== resolveControlPlaneRoot(env);
}

export function resolveMcpUrl(
  env: NodeJS.ProcessEnv,
  inference?: ResolvedInference,
  documentsOnly = false,
): string {
  const root = inference?.isOverride ? inference.root : resolveControlPlaneRoot(env);
  const url = env.ZRO_MCP_URL || `${root}/mcp/zro`;
  // The gateway drops the web tools at this address, since agents have no common way to hide a tool.
  // A gateway without it answers 404, so web search stays off there too.
  return documentsOnly ? `${url.replace(/\/+$/, "")}/documents` : url;
}
