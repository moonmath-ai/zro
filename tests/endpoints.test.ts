import { describe, expect, it } from "vitest";
import {
  isCustomInferenceRoot,
  normalizeInferenceRoot,
  resolveInference,
  resolveMcpUrl,
} from "../src/endpoints.js";

describe("inference endpoints", () => {
  it("accepts a root or a URL ending in /v1 and drops trailing slashes", () => {
    expect(normalizeInferenceRoot("https://gateway.example/")).toBe("https://gateway.example");
    expect(normalizeInferenceRoot("https://gateway.example/v1")).toBe("https://gateway.example");
    expect(normalizeInferenceRoot("https://gateway.example/v1/")).toBe("https://gateway.example");
    expect(normalizeInferenceRoot("http://localhost:8080/v1")).toBe("http://localhost:8080");
    expect(normalizeInferenceRoot("https://gateway.example/prefix/v1/")).toBe("https://gateway.example/prefix");
  });

  it("rejects invalid, non-http, or non-root URLs", () => {
    expect(() => normalizeInferenceRoot("not a url")).toThrow("Invalid inference URL");
    expect(() => normalizeInferenceRoot("ftp://gateway.example")).toThrow("Use an http(s) URL");
    expect(() => normalizeInferenceRoot("https://gateway.example/v1?key=value")).toThrow("Remove the query string");
    expect(() => normalizeInferenceRoot("https://gateway.example/v1#hash")).toThrow("Remove the query string");
  });

  it("resolves the inference root by flag, env, endpoint root, then default", () => {
    const env = {
      ZRO_INFERENCE_URL: "https://env.example/v1/",
      ZRO_ENDPOINT_ROOT: "https://endpoint.example",
    };
    expect(resolveInference(env, "https://flag.example/v1").root).toBe("https://flag.example");
    expect(resolveInference(env).root).toBe("https://env.example");
    expect(resolveInference({ ZRO_ENDPOINT_ROOT: "https://endpoint.example" }).root)
      .toBe("https://endpoint.example");
    expect(resolveInference({}).root).toBe("https://zro.moonmath.ai");
    expect(resolveInference(env, "https://flag.example").baseUrl).toBe("https://flag.example/v1");
  });

  it("identifies custom inference roots without mistaking ZRO_AUTH_URL overrides", () => {
    expect(isCustomInferenceRoot(undefined, {})).toBe(false);
    expect(isCustomInferenceRoot("https://zro.moonmath.ai", {})).toBe(false);
    expect(isCustomInferenceRoot("https://gateway.example", {})).toBe(true);
    expect(isCustomInferenceRoot("https://endpoint.example", {
      ZRO_ENDPOINT_ROOT: "https://endpoint.example",
    })).toBe(false);
    expect(isCustomInferenceRoot("https://zro.moonmath.ai", {
      ZRO_AUTH_URL: "https://auth.example",
    })).toBe(false);
    expect(isCustomInferenceRoot("https://gateway.example", {
      ZRO_AUTH_URL: "https://auth.example",
    })).toBe(true);
  });

  it("routes MCP to the inference override unless ZRO_MCP_URL is set", () => {
    const flagInference = resolveInference({}, "https://gateway.example/v1");
    expect(flagInference.isOverride).toBe(true);
    expect(resolveMcpUrl({}, flagInference)).toBe("https://gateway.example/mcp/zro");

    const envInference = resolveInference({ ZRO_INFERENCE_URL: "https://env.example/v1/" });
    expect(envInference.isOverride).toBe(true);
    expect(resolveMcpUrl({ ZRO_INFERENCE_URL: "https://env.example/v1/" }, envInference))
      .toBe("https://env.example/mcp/zro");

    expect(resolveMcpUrl({ ZRO_MCP_URL: "https://custom-mcp.example/mcp" }, flagInference))
      .toBe("https://custom-mcp.example/mcp");

    const authEnv = { ZRO_AUTH_URL: "https://auth.example" };
    const defaultInference = resolveInference(authEnv);
    expect(defaultInference.isOverride).toBe(false);
    expect(resolveMcpUrl(authEnv, defaultInference)).toBe("https://auth.example/mcp/zro");
    expect(resolveMcpUrl({})).toBe("https://zro.moonmath.ai/mcp/zro");
  });

  it("points at the documents-only MCP address when web search is off", () => {
    expect(resolveMcpUrl({}, undefined, true)).toBe("https://zro.moonmath.ai/mcp/zro/documents");
    expect(resolveMcpUrl({}, resolveInference({}, "https://gateway.example"), true))
      .toBe("https://gateway.example/mcp/zro/documents");
    expect(resolveMcpUrl({ ZRO_MCP_URL: "https://custom-mcp.example/mcp/" }, undefined, true))
      .toBe("https://custom-mcp.example/mcp/documents");
  });
});
